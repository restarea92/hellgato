#pragma once

#include <windows.h>

#include <algorithm>
#include <array>
#include <cstdint>
#include <cstring>
#include <optional>

class FastInputInterval final {
public:
    ~FastInputInterval() { restore(); }
    FastInputInterval() = default;
    FastInputInterval(const FastInputInterval &) = delete;
    FastInputInterval &operator=(const FastInputInterval &) = delete;

    static constexpr int stockIntervalUs = 50'000;
    static constexpr std::array<int, 3> supportedIntervalsUs{125, 4'000, stockIntervalUs};

    static bool scanContext(const std::uint8_t *begin, const std::uint8_t *end,
                            const std::uint8_t *&match) {
        if (!begin || !end || end < begin) return false;
        const auto length = static_cast<std::size_t>(end - begin);
        if (length < defaultContext_.size()) return true;
        for (std::size_t offset = 0; offset <= length - defaultContext_.size(); ++offset) {
            const auto *at = begin + offset;
            if (at[0] != 0x0f || at[1] != 0x84 || at[6] != 0x0f || at[7] != 0x8c ||
                std::memcmp(at + 12, defaultContext_.data() + 12, defaultContext_.size() - 12) != 0) continue;
            // Both polling branches must resume at the same forward target.
            std::uint32_t equal = 0, less = 0;
            std::memcpy(&equal, at + 2, 4);
            std::memcpy(&less, at + 8, 4);
            if (less < defaultContext_.size() - 12 || less > 4096 ||
                equal != less + 6 || less >= length - offset - 12) continue;
            if (match) return false;
            match = at;
        }
        return true;
    }

    const char *update(int intervalUs) {
        if (std::find(supportedIntervalsUs.begin(), supportedIntervalsUs.end(), intervalUs) == supportedIntervalsUs.end())
            return "error";
        if (!located_) {
            context_ = locate();
            if (context_) std::memcpy(original_.data(), context_, original_.size());
            located_ = true;
        }
        if (!context_) return "unsupported";

        if (intervalUs == stockIntervalUs) return restore() && matches(original_) ? "inactive" : "error";
        const auto previous = contextFor(ownedIntervalUs_.value_or(stockIntervalUs));
        if (!matches(previous)) return "error";
        if (ownedIntervalUs_ == intervalUs) return finishWrite() ? "active" : "error";
        if (write(previous, intervalUs)) return "active";
        restore();
        return "error";
    }

    bool restore() {
        if (ownedIntervalUs_) {
            const auto owned = contextFor(*ownedIntervalUs_);
            if (matches(owned)) return write(owned, stockIntervalUs);
            ownedIntervalUs_.reset();
            if (!matches(original_)) {
                finishWrite();
                return false;
            }
        }
        return finishWrite();
    }

private:
    // ESDDeviceComm controller-poll success and idle rescheduling.
    static constexpr std::size_t immediateOffset_ = 15, immediateSize_ = 4;
    using Context = std::array<std::uint8_t, 28>;
    static constexpr Context defaultContext_{
        0x0f, 0x84, 0xd8, 0x00, 0x00, 0x00, 0x0f, 0x8c, 0xd2, 0x00, 0x00, 0x00, 0x48, 0x81, 0xc7, 0x80,
        0xf0, 0xfa, 0x02, 0x48, 0xb8, 0xdb, 0x34, 0xb6, 0xd7, 0x82, 0xde, 0x1b
    };

    Context contextFor(int intervalUs) const {
        auto context = original_;
        const auto nanoseconds = static_cast<std::uint32_t>(intervalUs) * 1'000;
        for (std::size_t index = 0; index < immediateSize_; ++index)
            context[immediateOffset_ + index] = static_cast<std::uint8_t>(nanoseconds >> (index * 8));
        return context;
    }

    static std::uint8_t *locate() {
        auto *image = reinterpret_cast<std::uint8_t *>(GetModuleHandleW(nullptr));
        if (!image) return nullptr;
        const auto *dos = reinterpret_cast<const IMAGE_DOS_HEADER *>(image);
        if (dos->e_magic != IMAGE_DOS_SIGNATURE || dos->e_lfanew < sizeof(IMAGE_DOS_HEADER) ||
            dos->e_lfanew > 0x1000) return nullptr;
        const auto *nt = reinterpret_cast<const IMAGE_NT_HEADERS64 *>(image + dos->e_lfanew);
        if (nt->Signature != IMAGE_NT_SIGNATURE || nt->FileHeader.Machine != IMAGE_FILE_MACHINE_AMD64 ||
            nt->OptionalHeader.Magic != IMAGE_NT_OPTIONAL_HDR64_MAGIC ||
            nt->OptionalHeader.SizeOfImage > 256 * 1024 * 1024 ||
            nt->OptionalHeader.SizeOfHeaders > nt->OptionalHeader.SizeOfImage ||
            nt->FileHeader.NumberOfSections == 0 || nt->FileHeader.NumberOfSections > 96 ||
            reinterpret_cast<const std::uint8_t *>(IMAGE_FIRST_SECTION(nt)) +
                nt->FileHeader.NumberOfSections * sizeof(IMAGE_SECTION_HEADER) >
                image + nt->OptionalHeader.SizeOfHeaders) return nullptr;
        auto *match = static_cast<const std::uint8_t *>(nullptr);
        const auto *sections = IMAGE_FIRST_SECTION(nt);
        for (unsigned index = 0; index < nt->FileHeader.NumberOfSections; ++index) {
            const auto &section = sections[index];
            if (!(section.Characteristics & IMAGE_SCN_MEM_EXECUTE)) continue;
            const auto start = static_cast<std::size_t>(section.VirtualAddress);
            const auto length = static_cast<std::size_t>(section.Misc.VirtualSize);
            if (!length || start >= nt->OptionalHeader.SizeOfImage ||
                length > nt->OptionalHeader.SizeOfImage - start) return nullptr;
            auto *cursor = image + start;
            const auto *end = cursor + length;
            while (cursor < end) {
                MEMORY_BASIC_INFORMATION region{};
                if (!VirtualQuery(cursor, &region, sizeof(region))) return nullptr;
                const auto regionEnd = reinterpret_cast<std::uintptr_t>(region.BaseAddress) + region.RegionSize;
                if (regionEnd <= reinterpret_cast<std::uintptr_t>(cursor)) return nullptr;
                auto *limit = std::min(end, reinterpret_cast<const std::uint8_t *>(regionEnd));
                if (region.State == MEM_COMMIT && region.Type == MEM_IMAGE &&
                    region.AllocationBase == image && !(region.Protect & (PAGE_GUARD | PAGE_NOACCESS)) &&
                    (region.Protect & 0xff) == PAGE_EXECUTE_READ) {
                    if (!scanContext(cursor, limit, match)) return nullptr;
                }
                cursor = const_cast<std::uint8_t *>(limit);
            }
        }
        return const_cast<std::uint8_t *>(match);
    }

    bool matches(const Context &expected) const {
        return std::memcmp(context_, expected.data(), expected.size()) == 0;
    }

    bool write(const Context &previous, int intervalUs) {
        auto *immediate = context_ + immediateOffset_;
        DWORD protection = 0;
        if (!VirtualProtect(immediate, immediateSize_, PAGE_EXECUTE_READWRITE, &protection)) return false;
        if (!originalProtection_) originalProtection_ = protection;
        if (!matches(previous)) {
            finishWrite();
            return false;
        }
        const auto expected = contextFor(intervalUs);
        std::memcpy(immediate, expected.data() + immediateOffset_, immediateSize_);
        ownedIntervalUs_ = intervalUs == stockIntervalUs ? std::nullopt : std::optional<int>(intervalUs);
        cacheDirty_ = true;
        return finishWrite() && matches(expected);
    }

    bool finishWrite() {
        if (cacheDirty_ && FlushInstructionCache(GetCurrentProcess(), context_ + immediateOffset_, immediateSize_))
            cacheDirty_ = false;
        DWORD unused = 0;
        if (originalProtection_ && VirtualProtect(context_ + immediateOffset_, immediateSize_, originalProtection_, &unused))
            originalProtection_ = 0;
        return !cacheDirty_ && !originalProtection_;
    }

    std::uint8_t *context_ = nullptr;
    Context original_{};
    bool located_ = false;
    std::optional<int> ownedIntervalUs_;
    bool cacheDirty_ = false;
    DWORD originalProtection_ = 0;
};

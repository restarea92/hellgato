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

    const char *update(bool verifiedBuild, int intervalUs) {
        if (!verifiedBuild) return "unsupported";
        if (std::find(supportedIntervalsUs.begin(), supportedIntervalsUs.end(), intervalUs) == supportedIntervalsUs.end())
            return "error";
        if (!context_) context_ = locate();
        if (!context_) return "unsupported";

        if (intervalUs == stockIntervalUs) return restore() && matches(defaultContext_) ? "inactive" : "error";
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
            if (!matches(defaultContext_)) {
                finishWrite();
                return false;
            }
        }
        return finishWrite();
    }

private:
    // Stream Deck 7.6.0.23012, ESDDeviceComm controller-poll success and idle rescheduling.
    static constexpr std::uintptr_t contextOffset_ = 0x5943A0;
    static constexpr std::size_t immediateOffset_ = 11, immediateSize_ = 4;
    using Context = std::array<std::uint8_t, 24>;
    static constexpr Context defaultContext_{
        0x00, 0x00, 0x0f, 0x8c, 0xd2, 0x00, 0x00, 0x00, 0x48, 0x81, 0xc7, 0x80,
        0xf0, 0xfa, 0x02, 0x48, 0xb8, 0xdb, 0x34, 0xb6, 0xd7, 0x82, 0xde, 0x1b
    };

    static Context contextFor(int intervalUs) {
        auto context = defaultContext_;
        const auto nanoseconds = static_cast<std::uint32_t>(intervalUs) * 1'000;
        for (std::size_t index = 0; index < immediateSize_; ++index)
            context[immediateOffset_ + index] = static_cast<std::uint8_t>(nanoseconds >> (index * 8));
        return context;
    }

    static std::uint8_t *locate() {
        const auto image = GetModuleHandleW(nullptr);
        if (!image) return nullptr;
        const auto address = reinterpret_cast<std::uintptr_t>(image) + contextOffset_;
        auto *context = reinterpret_cast<std::uint8_t *>(address);
        MEMORY_BASIC_INFORMATION region{};
        if (!VirtualQuery(context, &region, sizeof(region)) || region.State != MEM_COMMIT ||
            region.Type != MEM_IMAGE || region.AllocationBase != image ||
            (region.Protect & (PAGE_GUARD | PAGE_NOACCESS)) ||
            (region.Protect & 0xff) != PAGE_EXECUTE_READ ||
            address + defaultContext_.size() > reinterpret_cast<std::uintptr_t>(region.BaseAddress) + region.RegionSize)
            return nullptr;
        return context;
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
    std::optional<int> ownedIntervalUs_;
    bool cacheDirty_ = false;
    DWORD originalProtection_ = 0;
};

#include <windows.h>
#include <bcrypt.h>
#include <stdint.h>
#include <algorithm>
#include <array>
#include <cstring>
#include <cwchar>
#include <new>
#include <vector>
#include <string>
#include "view-prefix.h"

namespace {
constexpr DWORD kSchema = 1;
constexpr size_t kMaximumPlan = 2 * 1024 * 1024;
constexpr size_t kMaximumGuards = 64;
constexpr size_t kMaximumGuardBytes = 1024 * 1024;
constexpr size_t kAllocationSize = 0x3000;
constexpr DWORD kPreparing = 1, kReady = 2, kIncompatible = 3, kError = 4;
enum Error : DWORD { None, PlanMissing, PlanInvalid, HashMismatch, CodeMismatch,
    AllocationFailed, ModelMismatch, WriteFailed, UnexpectedState };

#pragma pack(push, 1)
struct Status {
    char magic[8];
    DWORD schema;
    DWORD pid;
    uint64_t created;
    volatile LONG state;
    DWORD error;
    uint64_t imageBase;
    uint64_t feedbackAllocation;
    uint64_t descriptor;
};
#pragma pack(pop)
static_assert(sizeof(Status) == 56, "Startup status contract changed");

struct Failure { Error error; };
struct Relocation { DWORD offset; DWORD kind; uint64_t addend; };
struct Guard { DWORD rva; std::vector<BYTE> expected; };
struct Patch {
    DWORD rva;
    std::vector<BYTE> expected;
    std::vector<BYTE> desired;
    std::vector<Relocation> relocations;
};
struct Plan {
    std::vector<BYTE> independentLayout;
    DWORD imageSize, timestamp, entryRva, constructorRva, gateRva, modelGuardRva;
    std::array<BYTE, 32> hash;
    std::vector<Guard> guards;
    std::vector<BYTE> feedback;
    std::vector<Relocation> relocations;
    std::vector<Patch> patches;
};
struct Runtime {
    Plan plan;
    BYTE* feedback = nullptr;
    size_t applied = 0;
    bool gateArmed = false;
    BYTE gateOriginal = 0;
    BYTE* descriptor = nullptr;
    std::array<BYTE, 80> originalDescriptor{};
    BYTE* replacement = nullptr;
    bool modelWritten = false;
#ifdef HELLGATO_LINEUP_TRIAL
    bool lineupGateArmed = false;
    BYTE lineupGateOriginal = 0;
    bool guiGateArmed = false;
    BYTE guiGateOriginal = 0;
    bool viewFactoryHooked = false;
    bool viewCompareArmed = false;
    std::array<BYTE, 32> viewFactoryOriginal{};
    size_t viewFactoryLength = 0;
    BYTE* viewFactoryTrampoline = nullptr;
#endif
};

HMODULE gModule;
BYTE* gImage;
DWORD gImageSize;
BYTE* gEntry;
BYTE gEntryOriginal;
PVOID gHandler;
Status* gStatus;
Runtime* gRuntime;
volatile LONG gEntryHandled;
volatile LONG gGateHandled;
void trace(const char* stage, uint64_t a = 0, uint64_t b = 0) {
    wchar_t path[MAX_PATH + 32]{};
    if (!GetTempPathW(MAX_PATH, path)) return;
    wcscat_s(path, L"hellgato-qa.log");
    HANDLE file = CreateFileW(path, FILE_APPEND_DATA, FILE_SHARE_READ | FILE_SHARE_WRITE, nullptr, OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (file == INVALID_HANDLE_VALUE) return;
    char message[160]{};
    const int length = sprintf_s(message, "PlusQA %lu %s %llu %llu\n",GetCurrentProcessId(),stage,a,b);
    DWORD written = 0;
    WriteFile(file, message, length, &written, nullptr);
    CloseHandle(file);
}
void check_field(bool condition, Error error, int line);
#define require(condition, error) check_field(condition, error, __LINE__)
bool copy_memory(const void* source, void* destination, size_t length);
bool image_range(DWORD rva, size_t size);
bool equal_memory(const void* source, const void* expected, size_t length);
bool write_code(BYTE* destination, const BYTE* bytes, size_t length);
#ifdef HELLGATO_LINEUP_TRIAL
volatile LONG gLineupHandled;
volatile LONG gLineupFailure;
volatile LONG gGuiHandled;
volatile LONG gUsbRegistered;
volatile LONG gGuiRegistered;
#pragma pack(push, 1)
struct LineupConfig {
    char modelId[16];
    char productName[64];
    uint16_t vendorId, productId;
    uint8_t columns, rows, encoders, reserved;
    uint16_t keyWidth, keyHeight, touchWidth, touchHeight;
    BYTE padding[32];
};
#pragma pack(pop)
static_assert(sizeof(LineupConfig) == 128, "Lineup config layout changed");
struct RegisteredModel {
    LineupConfig config{};
    alignas(8) BYTE model[0x58]{};
    alignas(8) BYTE gui[0x80]{};
    alignas(8) BYTE innerMap[0x40]{};
    BYTE* factory = nullptr;
};
std::vector<RegisteredModel> gModels;
struct LineupLayout {
    DWORD lineupGateRva, guiGateRva, guiRegistryConstructorRva, guiRegistryInsertRva;
    DWORD guiPairConstructorRva, viewFactoryRva, plusViewConstructorRva, hostAllocateRva;
    DWORD plusModelRva, modelIdRva, plusFactoryRva, modelMapConstructorRva;
    DWORD modelRegistryInsertRva, plusPairStackOffset;
    DWORD keyModelRva, keyModelIdRva, keyFactoryRva, keyPairStackOffset;
    DWORD splitGui = 0, gridOffset = 0x94, modelBytes = 0x58, pairBytes = 0x50;
    DWORD vectorModel = 0, controllerBytes = 0x50, valueMapConstructorRva = 0, viewArguments = 1;
    DWORD viewCompareCallRva = 0, viewCompareTargetRva = 0;
    DWORD modelInsertionKind = 0, modelRangeBeginRva = 0, modelRangeEndRva = 0;
};
static_assert(sizeof(LineupLayout) == 124, "Lineup layout contract changed");
LineupLayout gLayout{};

bool key_only(const LineupConfig& config) {
    return config.encoders == 0 && config.touchWidth == 0 && config.touchHeight == 0;
}

void read_lineup_config() {
    wchar_t path[MAX_PATH]{};
    DWORD length = GetModuleFileNameW(gModule, path, MAX_PATH);
    require(length && length < MAX_PATH, PlanInvalid);
    wchar_t* slash = wcsrchr(path, L'\\');
    require(slash && slash - path + 20 < MAX_PATH, PlanInvalid);
    wcscpy_s(slash + 1, MAX_PATH - (slash + 1 - path), L"HellgatoLineup.bin");
    HANDLE file = CreateFileW(path, GENERIC_READ, FILE_SHARE_READ, nullptr, OPEN_EXISTING,
                              FILE_ATTRIBUTE_NORMAL, nullptr);
    require(file != INVALID_HANDLE_VALUE, PlanMissing);
    const DWORD lengthBytes = GetFileSize(file, nullptr);
    if (lengthBytes < 124 || lengthBytes > 12 + 65534 * sizeof(LineupConfig) + 164) {
        CloseHandle(file);
        throw Failure{PlanInvalid};
    }
    std::vector<BYTE> storage(lengthBytes);
    BYTE* bytes = storage.data();
    DWORD received = 0;
    const bool complete = ReadFile(file, bytes, lengthBytes, &received, nullptr) &&
                          received == lengthBytes;
    BYTE extra = 0;
    DWORD trailing = 0;
    const bool noTrailing = ReadFile(file, &extra, 1, &trailing, nullptr) && trailing == 0;
    CloseHandle(file);
    const BYTE magic[]{'H','G','L','I','N','E','1',0};
    uint32_t count = 0;
    std::memcpy(&count, bytes + 8, sizeof(count));
    require(complete && noTrailing && std::memcmp(bytes, magic, sizeof(magic)) == 0 &&
            count <= 65534 && lengthBytes == 12 + count * sizeof(LineupConfig) + 164, PlanInvalid);
    gModels.resize(count);
    for (size_t i = 0; i < count; ++i)
        std::memcpy(&gModels[i].config, bytes + 12 + i * sizeof(LineupConfig), sizeof(LineupConfig));
    const size_t layoutOffset = 12 + count * sizeof(LineupConfig);
    const BYTE layoutMagic[]{'H','G','L','A','Y','T','3',0};
    require(std::memcmp(bytes + layoutOffset, layoutMagic, sizeof(layoutMagic)) == 0 &&
            std::memcmp(bytes + layoutOffset + 8, gRuntime->plan.hash.data(), 32) == 0,
            PlanInvalid);
    std::memcpy(&gLayout, bytes + layoutOffset + 40, sizeof(gLayout));
    const auto& layout = gRuntime->plan.independentLayout;
    if (!layout.empty()) {
        require(layout.size() == sizeof(gLayout) && !std::memcmp(layout.data(), &gLayout, sizeof(gLayout)) &&
                gLayout.lineupGateRva == gRuntime->plan.gateRva &&
                gLayout.guiGateRva == gRuntime->plan.modelGuardRva &&
                gLayout.plusFactoryRva == gRuntime->plan.constructorRva, PlanInvalid);
    }
    require(gLayout.splitGui <= 1 && gLayout.gridOffset >= 8 && gLayout.gridOffset <= 0xfffffff7 &&
            gLayout.gridOffset % 4 == 0 && gLayout.vectorModel <= 1 &&
            (gLayout.controllerBytes == 28 || gLayout.controllerBytes == 80) &&
            (gLayout.viewCompareCallRva ? (gLayout.viewArguments == 0 && gLayout.viewCompareCallRva < gImageSize &&
                                             gLayout.viewCompareTargetRva && gLayout.viewCompareTargetRva < gImageSize)
                                      : (gLayout.viewArguments == 1 || gLayout.viewArguments == 2)) &&
            (gLayout.vectorModel ? (gLayout.modelBytes == 0x30 && (gLayout.pairBytes == 40 || gLayout.pairBytes == 64 || gLayout.pairBytes == 80) &&
                                   gLayout.valueMapConstructorRva && gLayout.valueMapConstructorRva < gImageSize)
                                : (gLayout.modelBytes == 0x58 && gLayout.pairBytes == 0x50 && !gLayout.valueMapConstructorRva)), PlanInvalid);
    require(gLayout.modelInsertionKind <= 1 &&
            (!gLayout.modelInsertionKind || (gLayout.modelRangeBeginRva < gLayout.modelRangeEndRva &&
             image_range(gLayout.modelRangeBeginRva, gLayout.modelRangeEndRva - gLayout.modelRangeBeginRva) &&
             (gLayout.modelRangeEndRva - gLayout.modelRangeBeginRva) % gLayout.modelBytes == 0 &&
             gLayout.modelRangeEndRva - gLayout.modelRangeBeginRva <= 128 * gLayout.modelBytes)), PlanInvalid);
    const DWORD fields[] = {gLayout.lineupGateRva, gLayout.guiGateRva,
        gLayout.guiRegistryConstructorRva, gLayout.guiRegistryInsertRva,
        gLayout.guiPairConstructorRva, gLayout.viewFactoryRva,
        gLayout.plusViewConstructorRva, gLayout.hostAllocateRva,
        gLayout.plusModelRva, gLayout.modelIdRva, gLayout.plusFactoryRva,
        gLayout.modelMapConstructorRva, gLayout.modelRegistryInsertRva};
    for (DWORD rva : fields) require(rva && rva < gImageSize, PlanInvalid);
    require(gLayout.plusPairStackOffset >= 0x100 &&
            gLayout.plusPairStackOffset < 0x8000, PlanInvalid);
    for (size_t index = 0; index < gModels.size(); ++index) {
        const auto& gLineup = gModels[index].config;
        if (key_only(gLineup)) {
            for (DWORD rva : {gLayout.keyModelRva, gLayout.keyModelIdRva, gLayout.keyFactoryRva})
                require(rva && rva < gImageSize, PlanInvalid);
            require(gLayout.keyPairStackOffset >= 0x100 && gLayout.keyPairStackOffset < 0x8000 &&
                    equal_memory(gImage + gLayout.keyModelIdRva, "20GAT9901", 10), PlanInvalid);
        }
    require(gLineup.modelId[9] == 0 && gLineup.productName[0] &&
            std::memchr(gLineup.productName, 0, sizeof(gLineup.productName)) &&
            gLineup.vendorId && gLineup.vendorId != 0x0fd9 && gLineup.productId &&
            gLineup.rows && gLineup.columns && gLineup.rows * gLineup.columns <= 255 &&
            gLineup.encoders <= 4 && gLineup.keyWidth && gLineup.keyWidth <= 1024 &&
            gLineup.keyHeight && gLineup.keyHeight <= 1024 &&
            gLineup.touchWidth <= 4096 && gLineup.touchHeight <= 4096 &&
            (gLineup.touchWidth == 0) == (gLineup.touchHeight == 0), PlanInvalid);
    const uint32_t physicalWidth = (std::max)(static_cast<uint32_t>(gLineup.columns) * gLineup.keyWidth,
                                              static_cast<uint32_t>(gLineup.touchWidth));
    const uint32_t physicalHeight = static_cast<uint32_t>(gLineup.rows) * gLineup.keyHeight + gLineup.touchHeight;
    require(physicalWidth <= 8192 && physicalHeight <= 8192 &&
            static_cast<uint64_t>(physicalWidth) * physicalHeight <= 16777216, PlanInvalid);
    for (size_t i = 0; i < 9; ++i)
        require((gLineup.modelId[i] >= 'A' && gLineup.modelId[i] <= 'Z') ||
                (gLineup.modelId[i] >= '0' && gLineup.modelId[i] <= '9'), PlanInvalid);
        for (size_t previous = 0; previous < index; ++previous) {
            const auto& other = gModels[previous].config;
            require(std::memcmp(other.modelId, gLineup.modelId, 10) != 0 &&
                    (other.vendorId != gLineup.vendorId || other.productId != gLineup.productId), PlanInvalid);
        }
    }
}

void* stream_dog_view_factory(const BYTE* model, void* context) {
    uint64_t length = 0, capacity = 0;
    std::memcpy(&length, model + 0x10, sizeof(length));
    std::memcpy(&capacity, model + 0x18, sizeof(capacity));
    const char* value = capacity <= 15 ? reinterpret_cast<const char*>(model)
                                       : *reinterpret_cast<const char* const*>(model);
    const auto found = length == 9 && value ? std::find_if(gModels.begin(), gModels.end(),
        [value](const RegisteredModel& item) { return std::memcmp(value, item.config.modelId, 9) == 0; }) : gModels.end();
    if (found != gModels.end()) {
        if (key_only(found->config) || !gRuntime->plan.independentLayout.empty()) {
            struct HostString { char text[16]; uint64_t length, capacity; };
            const HostString base = key_only(found->config) ? HostString{"20GAT9901", 9, 15} : HostString{"20GBD9901", 9, 15};
            if (gLayout.viewArguments == 2) {
                using Original = void* (*)(const void*, void*);
                return reinterpret_cast<Original>(gRuntime->viewFactoryTrampoline)(&base, context);
            }
            using Original = void* (*)(const void*);
            return reinterpret_cast<Original>(gRuntime->viewFactoryTrampoline)(&base);
        }
        using Allocate = void* (*)(size_t);
        using Construct = void* (*)(void*);
        auto allocate = reinterpret_cast<Allocate>(gImage + gLayout.hostAllocateRva);
        auto construct = reinterpret_cast<Construct>(gImage + gLayout.plusViewConstructorRva);
        void* memory = allocate(0xb0);
        return memory ? construct(memory) : nullptr;
    }
    if (gLayout.viewArguments == 2) {
        using Original = void* (*)(const BYTE*, void*);
        return reinterpret_cast<Original>(gRuntime->viewFactoryTrampoline)(model, context);
    }
    using Original = void* (*)(const BYTE*);
    return reinterpret_cast<Original>(gRuntime->viewFactoryTrampoline)(model);
}

void install_view_factory_hook(Runtime& runtime) {
    if (gLayout.viewCompareCallRva) {
        auto* target = gImage + gLayout.viewCompareCallRva;
        int32_t displacement = 0;
        require(image_range(gLayout.viewCompareCallRva, 5) && *target == 0xe8 &&
                copy_memory(target + 1, &displacement, 4) &&
                target + 5 + displacement == gImage + gLayout.viewCompareTargetRva, CodeMismatch);
        const BYTE breakpoint = 0xcc;
        runtime.viewCompareArmed = true;
        require(write_code(target, &breakpoint, 1), WriteFailed);
        return;
    }
    require(image_range(gLayout.viewFactoryRva, 32), CodeMismatch);
    auto* target = gImage + gLayout.viewFactoryRva;
    BYTE prefix[32]{};
    require(copy_memory(target,prefix,sizeof(prefix)),CodeMismatch);
    const size_t length = view_prefix_length(prefix,sizeof(prefix));
    require(length >= 14 && length <= runtime.viewFactoryOriginal.size(),CodeMismatch);
    runtime.viewFactoryLength = length;
    const BYTE* expected = prefix;
    auto* trampoline = static_cast<BYTE*>(VirtualAlloc(nullptr, 64, MEM_COMMIT | MEM_RESERVE,
                                                       PAGE_EXECUTE_READWRITE));
    require(trampoline != nullptr, AllocationFailed);
    runtime.viewFactoryTrampoline = trampoline;
    std::memcpy(runtime.viewFactoryOriginal.data(), expected, length);
    std::memcpy(trampoline, expected, length);
    auto absolute_jump = [](BYTE* bytes, const void* destination) {
        constexpr BYTE head[]{0xff,0x25,0,0,0,0};
        std::memcpy(bytes, head, sizeof(head));
        const auto address = reinterpret_cast<uint64_t>(destination);
        std::memcpy(bytes + 6, &address, sizeof(address));
    };
    absolute_jump(trampoline + length, target + length);
    require(FlushInstructionCache(GetCurrentProcess(), trampoline, 64) != FALSE, WriteFailed);
    BYTE jump[32]{};
    absolute_jump(jump, reinterpret_cast<void*>(&stream_dog_view_factory));
    std::fill(jump + 14, jump + length, BYTE{0x90});
    runtime.viewFactoryHooked = true;
    require(write_code(target, jump, length), WriteFailed);
}

void* stream_dog_factory(void* descriptor, const LineupConfig* config) {
    using Factory = void* (*)(void*);
    auto factory = reinterpret_cast<Factory>(gImage +
        (key_only(*config) ? gLayout.keyFactoryRva : gLayout.plusFactoryRva));
    trace("device");
    auto* device = static_cast<BYTE*>(factory(descriptor));
    if (device) {
        const DWORD grid[]{config->columns, config->rows};
        std::memcpy(device + (key_only(*config) ? 0x94 : gLayout.gridOffset), grid, sizeof(grid));
        if (key_only(*config)) {
            // These field offsets are checked by key-only factory discovery.
            const DWORD imageSize[]{config->keyWidth, config->keyHeight};
            std::memcpy(device + 0xc4, imageSize, sizeof(imageSize));
        }
    }
    return device;
}

void set_host_string(BYTE* target, const char* text) {
    const uint64_t length = std::strlen(text), capacity = length <= 15 ? 15 : length;
    std::memset(target, 0, 32);
    if (length <= 15) std::memcpy(target, text, static_cast<size_t>(length));
    else {
        const auto pointer = reinterpret_cast<uint64_t>(text);
        std::memcpy(target, &pointer, 8);
    }
    std::memcpy(target + 16, &length, 8);
    std::memcpy(target + 24, &capacity, 8);
}

std::string read_host_string(const BYTE* value, size_t maximum) {
    uint64_t length = 0, capacity = 0, pointer = 0;
    require(copy_memory(value + 16, &length, 8) && copy_memory(value + 24, &capacity, 8) &&
            length <= maximum && capacity >= length, ModelMismatch);
    const BYTE* text = value;
    if (capacity > 15) {
        require(copy_memory(value, &pointer, 8) && pointer, ModelMismatch);
        text = reinterpret_cast<const BYTE*>(pointer);
    }
    std::string result(static_cast<size_t>(length), '\0');
    require(!length || copy_memory(text, result.data(), static_cast<size_t>(length)), ModelMismatch);
    return result;
}

DWORD pair_key(const BYTE* pair) {
    if (gLayout.pairBytes == 64) {
        const auto key = read_host_string(pair, 16);
        if (key == "$name") return 0;
        if (key == "$hvid") return 3;
        if (key == "$hpid") return 4;
        if (key == "$hman") return 5;
        throw Failure{ModelMismatch};
    }
    DWORD key = 0;
    require(copy_memory(pair, &key, 4), ModelMismatch);
    return key;
}

uint32_t decimal_usb_value(const BYTE* value) {
    uint64_t length = 0, capacity = 0, pointer = 0;
    require(copy_memory(value + 16, &length, 8) && copy_memory(value + 24, &capacity, 8) &&
            length && length <= 5 && capacity >= length, ModelMismatch);
    const BYTE* text = value;
    if (capacity > 15) {
        require(copy_memory(value, &pointer, 8) && pointer, ModelMismatch);
        text = reinterpret_cast<const BYTE*>(pointer);
    }
    char digits[5]{};
    require(copy_memory(text, digits, static_cast<size_t>(length)), ModelMismatch);
    uint32_t result = 0;
    for (size_t i = 0; i < length; ++i) {
        require(digits[i] >= '0' && digits[i] <= '9', ModelMismatch);
        result = result * 10 + digits[i] - '0';
    }
    require(result <= 65535, ModelMismatch);
    return result;
}

std::vector<const BYTE*> model_maps(const BYTE* record) {
    if (!gLayout.vectorModel) return {record + 0x18};
    uint64_t first = 0, end = 0;
    require(copy_memory(record + 0x18, &first, 8) && copy_memory(record + 0x20, &end, 8) &&
            end >= first && (end - first) % 64 == 0 && end - first <= 16 * 64, ModelMismatch);
    std::vector<const BYTE*> maps;
    for (auto at = first; at < end; at += 64) maps.push_back(reinterpret_cast<const BYTE*>(at));
    return maps;
}

void check_lineup_collision(const BYTE* begin, const BYTE* end, const LineupConfig& gLineup) {
    const auto stride = gLayout.modelBytes;
    require(begin && end && end > begin && (end - begin) % stride == 0 &&
            end - begin <= 128 * stride, ModelMismatch);
    const uint64_t requestedUsb = static_cast<uint64_t>(gLineup.productId) << 16 | gLineup.vendorId;
    for (auto* record = begin; record < end; record += stride) {
        uint64_t name = 0;
        require(copy_memory(record, &name, 8) && name, ModelMismatch);
        char id[10]{};
        require(copy_memory(reinterpret_cast<const void*>(name), id, sizeof(id)), ModelMismatch);
        require(std::memcmp(id, gLineup.modelId, sizeof(id)) != 0, ModelMismatch);
        for (const auto* map : model_maps(record)) {
            uint64_t sentinel = 0, count = 0, node = 0;
            require(copy_memory(map + 8, &sentinel, 8) && copy_memory(map + 16, &count, 8) &&
                    sentinel && count <= 16 && copy_memory(reinterpret_cast<void*>(sentinel), &node, 8), ModelMismatch);
            uint32_t vendor = 0, product = 0;
            bool hasVendor = false, hasProduct = false;
            for (uint64_t index = 0; index < count; ++index) {
                require(node && node != sentinel, ModelMismatch);
                const auto* pair = reinterpret_cast<const BYTE*>(node + 16);
                const DWORD key = pair_key(pair);
                const auto* value = pair + (gLayout.pairBytes == 64 ? 32 : 8);
                if (key == 3) {
                    if (gLayout.pairBytes != 80) {
                        vendor = decimal_usb_value(value);
                        hasVendor = true;
                    } else {
                        uint64_t usb = 0;
                        require(copy_memory(reinterpret_cast<void*>(node + 24), &usb, 8) && usb != requestedUsb, ModelMismatch);
                    }
                } else if (key == 4 && gLayout.pairBytes != 80) {
                    product = decimal_usb_value(value);
                    hasProduct = true;
                }
                require(copy_memory(reinterpret_cast<void*>(node), &node, 8), ModelMismatch);
            }
            require(node == sentinel && !(hasVendor && hasProduct &&
                    vendor == gLineup.vendorId && product == gLineup.productId), ModelMismatch);
        }
    }
}

void register_stream_dog_model(void* context, const BYTE* originalBegin, const BYTE* originalEnd,
                               RegisteredModel& registered) {
    const auto& gLineup = registered.config;
    auto& gStreamDogModel = registered.model;
    trace("model",gLayout.pairBytes,gLayout.modelBytes);
    check_lineup_collision(originalBegin, originalEnd, gLineup);
    using Insert = void (*)(void*, BYTE*, BYTE*);
    auto insert = reinterpret_cast<Insert>(gImage + gLayout.modelRegistryInsertRva);

    const bool keys = key_only(gLineup);
    const BYTE* base = gImage + (keys ? gLayout.keyModelRva : gLayout.plusModelRva);
    uint64_t model = 0, factory = 0, count = 0, sentinel = 0;
    require(copy_memory(base, &model, sizeof(model)) &&
            copy_memory(base + 8, &factory, sizeof(factory)) &&
            model == reinterpret_cast<uint64_t>(gImage + (keys ? gLayout.keyModelIdRva : gLayout.modelIdRva)) &&
            factory == reinterpret_cast<uint64_t>(gImage + (keys ? gLayout.keyFactoryRva : gLayout.plusFactoryRva)) &&
            (!keys || !gLayout.vectorModel), ModelMismatch);
    const auto maps = model_maps(base);
    uint64_t size = 0; if (!maps.empty()) copy_memory(maps[0]+16,&size,8); trace("maps",maps.size(),size);
    require(maps.size() == 1 && copy_memory(maps[0] + 8, &sentinel, 8) &&
            copy_memory(maps[0] + 16, &count, 8) && sentinel && (gLayout.vectorModel ? (count == 3 || count == 4) : count == (keys ? 2u : 4u)), ModelMismatch);
    std::vector<std::vector<BYTE>> pairs(static_cast<size_t>(count), std::vector<BYTE>(gLayout.pairBytes));
    const std::string vendor = std::to_string(gLineup.vendorId), product = std::to_string(gLineup.productId);
    uint64_t node = 0;
    require(copy_memory(reinterpret_cast<void*>(sentinel), &node, sizeof(node)), ModelMismatch);
    unsigned seen = 0;
    for (auto& pair : pairs) {
        require(node && node != sentinel && node % 8 == 0 &&
                copy_memory(reinterpret_cast<void*>(node + 0x10), pair.data(), pair.size()), ModelMismatch);
        const DWORD key = pair_key(pair.data());
        BYTE* value = pair.data() + (gLayout.pairBytes == 64 ? 32 : 8);
        trace("key",key);
        switch (key) {
        case 0: {
            require(!(seen & 1), ModelMismatch);
            seen |= 1;
            set_host_string(value, gLineup.productName);
            break;
        }
        case 3: {
            require(!(seen & 2), ModelMismatch);
            seen |= 2;
            if (gLayout.pairBytes != 80) {
                require(decimal_usb_value(value) == 0x0fd9, ModelMismatch);
                set_host_string(value, vendor.c_str());
            } else {
                const uint64_t usbId = static_cast<uint64_t>(gLineup.productId) << 16 | gLineup.vendorId;
                std::memcpy(pair.data() + 8, &usbId, sizeof(usbId));
            }
            break;
        }
        case 4:
            require(gLayout.pairBytes != 80 && !(seen & 4) && decimal_usb_value(value) == 0x84, ModelMismatch);
            seen |= 4; set_host_string(value, product.c_str()); break;
        case 5: {
            const unsigned bit = gLayout.pairBytes != 80 ? 8 : 4;
            require(!(seen & bit), ModelMismatch); seen |= bit; break;
        }
        case 6: require(gLayout.pairBytes == 80 && !(seen & 8), ModelMismatch); seen |= 8; break;
        default: throw Failure{ModelMismatch};
        }
        require(copy_memory(reinterpret_cast<void*>(node), &node, sizeof(node)), ModelMismatch);
    }
    require((gLayout.pairBytes != 80 ? ((seen & 7) == 7) :
             gLayout.vectorModel ? ((seen & 3) == 3) : seen == (keys ? 3u : 15u)) && node == sentinel, ModelMismatch);

    const uint64_t name = reinterpret_cast<uint64_t>(gLineup.modelId);
    // The host factory ABI has one argument. Bind this model as the second x64 argument.
    BYTE thunk[]{0x48, 0xba, 0,0,0,0,0,0,0,0, 0x48, 0xb8, 0,0,0,0,0,0,0,0, 0xff, 0xe0};
    const auto config = reinterpret_cast<uint64_t>(&registered.config);
    const auto factoryAddress = reinterpret_cast<uint64_t>(&stream_dog_factory);
    std::memcpy(thunk + 2, &config, 8);
    std::memcpy(thunk + 12, &factoryAddress, 8);
    registered.factory = static_cast<BYTE*>(VirtualAlloc(nullptr, sizeof(thunk),
        MEM_COMMIT | MEM_RESERVE, PAGE_READWRITE));
    require(registered.factory != nullptr, AllocationFailed);
    std::memcpy(registered.factory, thunk, sizeof(thunk));
    DWORD previousProtection = 0;
    require(VirtualProtect(registered.factory, sizeof(thunk), PAGE_EXECUTE_READ, &previousProtection) &&
            FlushInstructionCache(GetCurrentProcess(), registered.factory, sizeof(thunk)), WriteFailed);
    const uint64_t constructor = reinterpret_cast<uint64_t>(registered.factory);
    const uint64_t enabled = 1;
    std::memcpy(gStreamDogModel, &name, sizeof(name));
    std::memcpy(gStreamDogModel + 8, &constructor, sizeof(constructor));
    std::memcpy(gStreamDogModel + 0x10, &enabled, sizeof(enabled));
    std::vector<BYTE> flat;
    for (const auto& pair : pairs) flat.insert(flat.end(), pair.begin(), pair.end());
    BYTE* begin = flat.data();
    BYTE* end = begin + flat.size();
    BYTE* range[2]{begin, end};
    using ConstructMap = void* (*)(void*, const void*);
    auto constructMap = reinterpret_cast<ConstructMap>(gImage + gLayout.modelMapConstructorRva);
    if (gLayout.vectorModel) {
        auto constructStrings = reinterpret_cast<ConstructMap>(gImage + gLayout.valueMapConstructorRva);
        require(constructStrings(registered.innerMap, range) == registered.innerMap, ModelMismatch);
        BYTE* mapRange[2]{registered.innerMap, registered.innerMap + sizeof(registered.innerMap)};
        require(constructMap(gStreamDogModel + 0x18, mapRange) == gStreamDogModel + 0x18, ModelMismatch);
    } else {
        require(constructMap(gStreamDogModel + 0x18, range) == gStreamDogModel + 0x18, ModelMismatch);
    }
    if (gLayout.modelInsertionKind) {
        using SingleInsert = void* (*)(void*, void*, const void*);
        alignas(8) BYTE result[16]{};
        require(reinterpret_cast<SingleInsert>(insert)(context, result, gStreamDogModel) == result && result[8] == 1, ModelMismatch);
    } else {
        insert(context, gStreamDogModel, gStreamDogModel + gLayout.modelBytes);
    }
}

void register_stream_dog_gui_model(void* registry, const BYTE* basePair, RegisteredModel& registered) {
    const auto& gLineup = registered.config;
    const bool keys = key_only(gLineup);
    auto& gStreamDogGuiModel = registered.gui;
    using ConstructPair = void* (*)(void*, const void*, const void*);
    using Insert = void (*)(void*, BYTE*, BYTE*);
    auto construct = reinterpret_cast<ConstructPair>(gImage + gLayout.guiPairConstructorRva);
    auto insert = reinterpret_cast<Insert>(gImage + gLayout.guiRegistryInsertRva);
    const char* id = gLineup.modelId;
    if (gLayout.splitGui) {
        struct HostString { char text[16]; uint64_t length, capacity; };
        HostString name{};
        std::memcpy(name.text, id, 9);
        name.length = 9; name.capacity = 15;
        std::memcpy(gStreamDogGuiModel, &name, sizeof(name));
        using CopyValue = void* (*)(void*, const void*);
        auto copy = reinterpret_cast<CopyValue>(gImage + gLayout.guiPairConstructorRva);
        require(copy(gStreamDogGuiModel + 0x20, basePair + 0x20) == gStreamDogGuiModel + 0x20, ModelMismatch);
    } else {
        require(construct(gStreamDogGuiModel, &id, basePair + 0x20) == gStreamDogGuiModel, ModelMismatch);
    }
    BYTE* descriptors = nullptr;
    BYTE* descriptorsEnd = nullptr;
    require(copy_memory(gStreamDogGuiModel + 0x20, &descriptors, sizeof(descriptors)) &&
            copy_memory(gStreamDogGuiModel + 0x28, &descriptorsEnd, sizeof(descriptorsEnd)) &&
            descriptors && descriptorsEnd == descriptors + (keys ? gLayout.controllerBytes : gLayout.controllerBytes * 2), ModelMismatch);
    uint32_t columns = 0, rows = 0;
    require(copy_memory(descriptors + 4, &columns, sizeof(columns)) &&
            copy_memory(descriptors + 8, &rows, sizeof(rows)) && columns == (keys ? 8u : 4u) && rows == (keys ? 4u : 2u),
            ModelMismatch);
    if (gLayout.controllerBytes == 28) {
        require(!keys && descriptorsEnd == descriptors + 56, ModelMismatch);
        DWORD original[14]{};
        require(copy_memory(descriptors, original, sizeof(original)) &&
                original[0] == 1 && original[1] == 4 && original[2] == 2 &&
                original[7] == 2 && original[8] == 4 && original[9] == 1 &&
                original[10] == 0 && original[11] == 2, ModelMismatch);
        BYTE* source = nullptr;
        require(copy_memory(basePair + 0x20, &source, sizeof(source)) && source != descriptors, ModelMismatch);
        const DWORD width = gLineup.columns, height = gLineup.rows;
        std::memcpy(descriptors + 4, &width, 4);
        std::memcpy(descriptors + 8, &height, 4);
        if (gLineup.encoders) {
            const DWORD count = gLineup.encoders;
            std::memcpy(descriptors + 28 + 4, &count, 4);
            std::memcpy(descriptors + 28 + 16, &height, 4);
        } else {
            const BYTE* end = descriptors + 28;
            std::memcpy(gStreamDogGuiModel + 0x28, &end, 8);
        }
        insert(registry, gStreamDogGuiModel, gStreamDogGuiModel + sizeof(gStreamDogGuiModel));
        return;
    }
    BYTE* coordinates = nullptr;
    BYTE* coordinatesEnd = nullptr;
    require(copy_memory(descriptors + 56, &coordinates, sizeof(coordinates)) &&
            copy_memory(descriptors + 64, &coordinatesEnd, sizeof(coordinatesEnd)) &&
            coordinates && coordinatesEnd == coordinates + (keys ? 256 : 64), ModelMismatch);
    if (keys) {
        BYTE* originalDescriptors = nullptr;
        BYTE* originalCoordinates = nullptr;
        require(copy_memory(basePair + 0x20, &originalDescriptors, sizeof(originalDescriptors)) &&
                originalDescriptors && descriptors != originalDescriptors &&
                copy_memory(originalDescriptors + 56, &originalCoordinates, sizeof(originalCoordinates)) &&
                coordinates != originalCoordinates, ModelMismatch);
    }
    const size_t count = static_cast<size_t>(gLineup.columns) * gLineup.rows;
    auto* expanded = static_cast<BYTE*>(HeapAlloc(GetProcessHeap(), 0, count * 8));
    require(expanded != nullptr, AllocationFailed);
    // Keep the existing 10-key model's editor placement unchanged.
    const bool bundledGeometry = gLineup.columns == 5 && gLineup.rows == 2 &&
        gLineup.keyWidth == 120 && gLineup.keyHeight == 120 && gLineup.encoders == 4 &&
        gLineup.touchWidth == 800 && gLineup.touchHeight == 100;
    std::vector<int32_t> points(count * 2);
    for (size_t i = 0; i < count; ++i) {
        const auto col = static_cast<int32_t>(i % gLineup.columns);
        const auto row = static_cast<int32_t>(i / gLineup.columns);
        points[i * 2] = bundledGeometry ? 13 + col * 164 : col * gLineup.keyWidth;
        points[i * 2 + 1] = bundledGeometry ? 12 + row * 160 : row * gLineup.keyHeight;
    }
    std::memcpy(expanded, points.data(), count * 8);
    const uint32_t width = gLineup.columns, height = gLineup.rows;
    BYTE* end = expanded + count * 8;
    std::memcpy(descriptors + 4, &width, sizeof(width));
    std::memcpy(descriptors + 8, &height, sizeof(height));
    std::memcpy(descriptors + 56, &expanded, sizeof(expanded));
    std::memcpy(descriptors + 64, &end, sizeof(end));
    std::memcpy(descriptors + 72, &end, sizeof(end));
    if (!bundledGeometry) {
        const uint32_t keyWidth = gLineup.keyWidth, keyHeight = gLineup.keyHeight;
        const uint32_t stripHeight = gLineup.touchHeight;
        const uint32_t canvasWidth = (std::max)(width * keyWidth, static_cast<uint32_t>(gLineup.touchWidth));
        const uint32_t canvasHeight = height * keyHeight + stripHeight;
        std::memcpy(descriptors + 20, &canvasWidth, 4);
        std::memcpy(descriptors + 24, &canvasHeight, 4);
        for (size_t offset : {size_t{28}, size_t{36}}) std::memcpy(descriptors + offset, &keyWidth, 4);
        for (size_t offset : {size_t{32}, size_t{40}}) std::memcpy(descriptors + offset, &keyHeight, 4);
        if (gLineup.encoders) {
            const uint32_t encoders = gLineup.encoders;
            const uint32_t dialRow = height + (stripHeight ? 1 : 0);
            std::memcpy(descriptors + 80 + 16, &dialRow, 4);
            std::memcpy(descriptors + 80 + 4, &encoders, 4);
            const uint32_t stripWidth = gLineup.touchWidth;
            std::memcpy(descriptors + 80 + 20, &stripWidth, 4);
            std::memcpy(descriptors + 80 + 24, &stripHeight, 4);
            auto* strip = static_cast<int32_t*>(HeapAlloc(GetProcessHeap(), 0, 8));
            require(strip != nullptr, AllocationFailed);
            strip[0] = 0; strip[1] = static_cast<int32_t>(height * keyHeight);
            auto* stripEnd = strip + 2;
            std::memcpy(descriptors + 80 + 56, &strip, sizeof(strip));
            std::memcpy(descriptors + 80 + 64, &stripEnd, sizeof(stripEnd));
            std::memcpy(descriptors + 80 + 72, &stripEnd, sizeof(stripEnd));
        } else {
            // A key-only model must not inherit the Plus model's four dial controls.
            auto* controllerEnd = descriptors + 80;
            std::memcpy(gStreamDogGuiModel + 0x28, &controllerEnd, sizeof(controllerEnd));
        }
    }
    insert(registry, gStreamDogGuiModel, gStreamDogGuiModel + sizeof(gStreamDogGuiModel));
}
void register_stream_dog(void* context, const BYTE* begin, const BYTE* end) {
    for (auto& model : gModels) register_stream_dog_model(context, begin, end, model);
}

void register_stream_dog_gui(void* registry, const BYTE* stack) {
    for (auto& model : gModels) {
        const DWORD offset = key_only(model.config) ? gLayout.keyPairStackOffset : gLayout.plusPairStackOffset;
        register_stream_dog_gui_model(registry, stack + offset, model);
    }
}

#endif
INIT_ONCE gVersionOnce = INIT_ONCE_STATIC_INIT;
HMODULE gSystemVersion;

void check_field(bool condition, Error error, int line) {
    if (!condition) trace("reject", line, error);
    if (!condition) throw Failure{error};
}

bool readable(const void* source, size_t length) {
    uintptr_t cursor = reinterpret_cast<uintptr_t>(source);
    const uintptr_t end = cursor + length;
    if (end < cursor || !cursor) return false;
    while (cursor < end) {
        MEMORY_BASIC_INFORMATION region{};
        if (!VirtualQuery(reinterpret_cast<void*>(cursor), &region, sizeof(region))) return false;
        const DWORD access = region.Protect & 0xff;
        if (region.State != MEM_COMMIT || (region.Protect & PAGE_GUARD) ||
            (access != PAGE_READONLY && access != PAGE_READWRITE && access != PAGE_WRITECOPY &&
             access != PAGE_EXECUTE_READ && access != PAGE_EXECUTE_READWRITE &&
             access != PAGE_EXECUTE_WRITECOPY)) return false;
        const uintptr_t next = reinterpret_cast<uintptr_t>(region.BaseAddress) + region.RegionSize;
        if (next <= cursor) return false;
        cursor = next;
    }
    return true;
}

bool copy_memory(const void* source, void* destination, size_t length) {
    SIZE_T copied = 0;
    return readable(source, length) && ReadProcessMemory(GetCurrentProcess(), source, destination,
                                                       length, &copied) && copied == length;
}

bool equal_memory(const void* source, const void* expected, size_t length) {
    if (!readable(source, length)) return false;
    __try { return std::memcmp(source, expected, length) == 0; }
    __except (EXCEPTION_EXECUTE_HANDLER) { return false; }
}

bool write_code(BYTE* destination, const BYTE* bytes, size_t length) {
    DWORD old = 0;
    if (!VirtualProtect(destination, length, PAGE_EXECUTE_READWRITE, &old)) return false;
    SIZE_T copied = 0;
    const bool written = WriteProcessMemory(GetCurrentProcess(), destination, bytes, length, &copied)
        && copied == length;
    const bool flushed = FlushInstructionCache(GetCurrentProcess(), destination, length) != FALSE;
    DWORD ignored = 0;
    const bool restored = VirtualProtect(destination, length, old, &ignored) != FALSE;
    return written && flushed && restored && equal_memory(destination, bytes, length);
}

void publish(DWORD state, Error error = None) {
    trace("state",state,error);
    if (!gStatus) return;
    gStatus->error = error;
    MemoryBarrier();
    InterlockedExchange(&gStatus->state, state);
}

void create_status() {
    wchar_t name[96]{};
    swprintf_s(name, L"Local\\Hellgato.Startup.%lu", GetCurrentProcessId());
    HANDLE mapping = CreateFileMappingW(INVALID_HANDLE_VALUE, nullptr, PAGE_READWRITE, 0, sizeof(Status), name);
    require(mapping != nullptr, AllocationFailed);
    gStatus = static_cast<Status*>(MapViewOfFile(mapping, FILE_MAP_ALL_ACCESS, 0, 0, sizeof(Status)));
    if (!gStatus) { CloseHandle(mapping); throw Failure{AllocationFailed}; }
    // The handle and view intentionally retain process-lifetime readiness evidence.
    std::memset(gStatus, 0, sizeof(Status));
    std::memcpy(gStatus->magic, "HGREADY1", 8);
    gStatus->schema = kSchema;
    gStatus->pid = GetCurrentProcessId();
    FILETIME created{}, exited{}, kernel{}, user{};
    require(GetProcessTimes(GetCurrentProcess(), &created, &exited, &kernel, &user) != FALSE, UnexpectedState);
    gStatus->created = uint64_t(created.dwLowDateTime) | (uint64_t(created.dwHighDateTime) << 32);
    gStatus->imageBase = reinterpret_cast<uint64_t>(gImage);
    publish(kPreparing);
}

BOOL CALLBACK load_system_version(PINIT_ONCE, PVOID, PVOID*) {
    wchar_t path[MAX_PATH + 32]{};
    const UINT length = GetSystemDirectoryW(path, MAX_PATH);
    if (!length || length >= MAX_PATH) return FALSE;
    std::memcpy(path + length, L"\\version.dll", sizeof(L"\\version.dll"));
    gSystemVersion = LoadLibraryExW(path, nullptr, LOAD_LIBRARY_SEARCH_SYSTEM32);
    return gSystemVersion != nullptr;
}

FARPROC version_export(const char* name) {
    if (!InitOnceExecuteOnce(&gVersionOnce, load_system_version, nullptr, nullptr)) return nullptr;
    return GetProcAddress(gSystemVersion, name);
}

struct Reader {
    const std::vector<BYTE>& data;
    size_t position = 0;
    template<class T> T scalar() {
        require(position <= data.size() && sizeof(T) <= data.size() - position, PlanInvalid);
        T value;
        std::memcpy(&value, data.data() + position, sizeof(value));
        position += sizeof(value);
        return value;
    }
    std::vector<BYTE> bytes(size_t length) {
        require(position <= data.size() && length <= data.size() - position, PlanInvalid);
        std::vector<BYTE> result(data.begin() + position, data.begin() + position + length);
        position += length;
        return result;
    }
};

bool image_range(DWORD rva, size_t size) {
    return rva < gImageSize && size && size <= gImageSize - rva;
}

std::vector<Relocation> read_relocations(Reader& reader, size_t size) {
    DWORD count = reader.scalar<DWORD>();
    require(count <= 256, PlanInvalid);
    std::vector<Relocation> result;
    for (DWORD i = 0; i < count; ++i) {
        Relocation relocation{reader.scalar<DWORD>(), reader.scalar<DWORD>(), reader.scalar<uint64_t>()};
        require(relocation.offset <= size && 8 <= size - relocation.offset &&
                (relocation.kind == 1 || relocation.kind == 2), PlanInvalid);
        require(relocation.addend < (relocation.kind == 1 ? gImageSize : kAllocationSize), PlanInvalid);
        for (const auto& previous : result)
            require(relocation.offset + 8 <= previous.offset || previous.offset + 8 <= relocation.offset, PlanInvalid);
        result.push_back(relocation);
    }
    return result;
}

std::vector<BYTE> read_plan_file() {
    wchar_t path[32768]{};
    const DWORD length = GetModuleFileNameW(gModule, path, static_cast<DWORD>(std::size(path)));
    require(length > 0 && length < std::size(path), PlanMissing);
    wchar_t* separator = wcsrchr(path, L'\\');
    require(separator && (separator - path) + 23 < std::size(path), PlanMissing);
    wcscpy_s(separator + 1, std::size(path) - (separator + 1 - path), L"HellgatoStartup.plan");
    HANDLE file = CreateFileW(path, GENERIC_READ, FILE_SHARE_READ, nullptr, OPEN_EXISTING,
                              FILE_ATTRIBUTE_NORMAL, nullptr);
    require(file != INVALID_HANDLE_VALUE, PlanMissing);
    LARGE_INTEGER size{};
    if (!GetFileSizeEx(file, &size) || size.QuadPart < 72 || size.QuadPart > kMaximumPlan) {
        CloseHandle(file); throw Failure{PlanInvalid};
    }
    std::vector<BYTE> bytes(static_cast<size_t>(size.QuadPart));
    DWORD read = 0;
    const bool ok = ReadFile(file, bytes.data(), static_cast<DWORD>(bytes.size()), &read, nullptr)
        && read == bytes.size();
    CloseHandle(file);
    require(ok, PlanInvalid);
    return bytes;
}

Plan parse_plan(const std::vector<BYTE>& bytes) {
    Reader reader{bytes};
    require(reader.bytes(8) == std::vector<BYTE>({'H','G','S','T','A','R','T','1'}), PlanInvalid);
    const DWORD schema = reader.scalar<DWORD>();
#ifdef HELLGATO_LINEUP_TRIAL
    require(schema == kSchema || schema == 2 || schema == 3, PlanInvalid);
#else
    require(schema == kSchema, PlanInvalid);
#endif
    Plan plan{};
    plan.imageSize = reader.scalar<DWORD>();
    plan.timestamp = reader.scalar<DWORD>();
    plan.entryRva = reader.scalar<DWORD>();
    plan.constructorRva = reader.scalar<DWORD>();
    plan.gateRva = reader.scalar<DWORD>();
    plan.modelGuardRva = reader.scalar<DWORD>();
    const auto hash = reader.bytes(32);
    std::copy(hash.begin(), hash.end(), plan.hash.begin());
    require(plan.imageSize == gImageSize && image_range(plan.entryRva, 1) &&
            image_range(plan.constructorRva, 10) && image_range(plan.gateRva, 5) &&
            image_range(plan.modelGuardRva, 4) && gEntry == gImage + plan.entryRva, PlanInvalid);
    DWORD count = reader.scalar<DWORD>();
    require(count > 0 && count <= kMaximumGuards, PlanInvalid);
    size_t total = 0;
    for (DWORD i = 0; i < count; ++i) {
        DWORD rva = reader.scalar<DWORD>(), length = reader.scalar<DWORD>();
        require(image_range(rva, length) && length <= kMaximumGuardBytes &&
                total + length <= kMaximumGuardBytes, PlanInvalid);
        total += length;
        plan.guards.push_back({rva, reader.bytes(length)});
    }
#ifdef HELLGATO_LINEUP_TRIAL
    if (schema == 2 || schema == 3) {
        LineupLayout layout{};
        const auto layoutBytes = reader.bytes(schema == 2 ? 72 : sizeof(LineupLayout));
        std::memcpy(&layout, layoutBytes.data(), layoutBytes.size());
        const auto* begin = reinterpret_cast<const BYTE*>(&layout);
        plan.independentLayout.assign(begin, begin + sizeof(layout));
        require(reader.position == bytes.size() && image_range(plan.modelGuardRva, 5), PlanInvalid);
        return plan;
    }
#endif
    DWORD length = reader.scalar<DWORD>();
    require(length > 0 && length <= 4096, PlanInvalid);
    plan.feedback = reader.bytes(length);
    plan.relocations = read_relocations(reader, length);
    count = reader.scalar<DWORD>();
    require(count > 0 && count <= 32, PlanInvalid);
    bool constructorFound = false;
    for (DWORD i = 0; i < count; ++i) {
        DWORD rva = reader.scalar<DWORD>();
        length = reader.scalar<DWORD>();
        require(image_range(rva, length) && length <= 256, PlanInvalid);
        for (const auto& previous : plan.patches)
            require(uint64_t(rva) + length <= previous.rva ||
                    uint64_t(previous.rva) + previous.expected.size() <= rva, PlanInvalid);
        require(!(rva <= plan.gateRva && plan.gateRva < uint64_t(rva) + length) &&
                !(rva <= plan.entryRva && plan.entryRva < uint64_t(rva) + length), PlanInvalid);
        Patch patch{rva, reader.bytes(length), reader.bytes(length), {}};
        patch.relocations = read_relocations(reader, length);
        if (rva == plan.constructorRva) {
            static constexpr BYTE before[]{0xba,4,0,0,0,0x41,0xb8,2,0,0,0};
            static constexpr BYTE after[]{0xba,5,0,0,0,0x41,0xb8,2,0,0,0};
            require(patch.expected == std::vector<BYTE>(std::begin(before), std::end(before)) &&
                    patch.desired == std::vector<BYTE>(std::begin(after), std::end(after)) &&
                    patch.relocations.empty(), PlanInvalid);
            constructorFound = true;
        }
        plan.patches.push_back(std::move(patch));
    }
    require(constructorFound && reader.position == bytes.size(), PlanInvalid);
    return plan;
}

std::array<BYTE, 32> host_hash() {
    wchar_t path[32768]{};
    DWORD length = GetModuleFileNameW(nullptr, path, static_cast<DWORD>(std::size(path)));
    require(length > 0 && length < std::size(path), HashMismatch);
    HANDLE file = CreateFileW(path, GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_DELETE, nullptr,
                              OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
    require(file != INVALID_HANDLE_VALUE, HashMismatch);
    BCRYPT_ALG_HANDLE algorithm = nullptr;
    BCRYPT_HASH_HANDLE hash = nullptr;
    std::array<BYTE, 32> output{};
    bool ok = BCryptOpenAlgorithmProvider(&algorithm, BCRYPT_SHA256_ALGORITHM, nullptr, 0) >= 0;
    DWORD objectSize = 0, returned = 0;
    if (ok) ok = BCryptGetProperty(algorithm, BCRYPT_OBJECT_LENGTH,
                                  reinterpret_cast<BYTE*>(&objectSize), sizeof(objectSize), &returned, 0) >= 0;
    std::vector<BYTE> object;
    if (ok && objectSize <= 1024 * 1024) object.resize(objectSize); else ok = false;
    if (ok) ok = BCryptCreateHash(algorithm, &hash, object.data(), objectSize, nullptr, 0, 0) >= 0;
    std::array<BYTE, 65536> buffer{};
    while (ok) {
        DWORD read = 0;
        if (!ReadFile(file, buffer.data(), static_cast<DWORD>(buffer.size()), &read, nullptr)) { ok = false; break; }
        if (!read) break;
        ok = BCryptHashData(hash, buffer.data(), read, 0) >= 0;
    }
    if (ok) ok = BCryptFinishHash(hash, output.data(), static_cast<DWORD>(output.size()), 0) >= 0;
    if (hash) BCryptDestroyHash(hash);
    if (algorithm) BCryptCloseAlgorithmProvider(algorithm, 0);
    CloseHandle(file);
    require(ok, HashMismatch);
    return output;
}

void relocate(std::vector<BYTE>& bytes, const std::vector<Relocation>& relocations, BYTE* allocation) {
    for (const auto& relocation : relocations) {
        const uint64_t address = reinterpret_cast<uint64_t>(relocation.kind == 1 ? gImage : allocation) + relocation.addend;
        std::memcpy(bytes.data() + relocation.offset, &address, 8);
    }
}

bool rollback(Runtime* runtime) {
    if (!runtime) return true;
    bool ok = true;
    if (runtime->modelWritten) {
        SIZE_T written = 0;
        ok = WriteProcessMemory(GetCurrentProcess(), runtime->descriptor, runtime->originalDescriptor.data(),
                                runtime->originalDescriptor.size(), &written) &&
             written == runtime->originalDescriptor.size() &&
             equal_memory(runtime->descriptor, runtime->originalDescriptor.data(), runtime->originalDescriptor.size());
        runtime->modelWritten = false;
    }
    if (runtime->gateArmed) {
        ok = write_code(gImage + runtime->plan.gateRva, &runtime->gateOriginal, 1) && ok;
        runtime->gateArmed = false;
    }
#ifdef HELLGATO_LINEUP_TRIAL
    if (runtime->viewCompareArmed) {
        const BYTE original = 0xe8;
        ok = write_code(gImage + gLayout.viewCompareCallRva, &original, 1) && ok;
        runtime->viewCompareArmed = false;
    }
    if (runtime->viewFactoryHooked) {
        ok = write_code(gImage + gLayout.viewFactoryRva, runtime->viewFactoryOriginal.data(),
                        runtime->viewFactoryLength) && ok;
        runtime->viewFactoryHooked = false;
    }
    if (runtime->lineupGateArmed) {
        ok = write_code(gImage + gLayout.lineupGateRva, &runtime->lineupGateOriginal, 1) && ok;
        runtime->lineupGateArmed = false;
    }
    if (runtime->guiGateArmed) {
        ok = write_code(gImage + gLayout.guiGateRva, &runtime->guiGateOriginal, 1) && ok;
        runtime->guiGateArmed = false;
    }
#endif
    while (runtime->applied) {
        const auto& patch = runtime->plan.patches[--runtime->applied];
        ok = write_code(gImage + patch.rva, patch.expected.data(), patch.expected.size()) && ok;
    }
    // Trampolines and staged vectors remain valid until process exit even after rollback.
    return ok;
}

void prepare_code() {
    gRuntime = new Runtime;
    auto& runtime = *gRuntime;
    runtime.plan = parse_plan(read_plan_file());
    auto& plan = runtime.plan;
    const auto* dos = reinterpret_cast<IMAGE_DOS_HEADER*>(gImage);
    const auto* nt = reinterpret_cast<IMAGE_NT_HEADERS64*>(gImage + dos->e_lfanew);
    require(nt->FileHeader.TimeDateStamp == plan.timestamp && nt->OptionalHeader.SizeOfImage == plan.imageSize,
            CodeMismatch);
    require(host_hash() == plan.hash, HashMismatch);
    LONG initialized = 0;
    require(!plan.independentLayout.empty() || (copy_memory(gImage + plan.modelGuardRva, &initialized, sizeof(initialized)) && initialized == 0),
            UnexpectedState);
    for (const auto& guard : plan.guards)
        require(equal_memory(gImage + guard.rva, guard.expected.data(), guard.expected.size()), CodeMismatch);
    for (const auto& patch : plan.patches)
        require(equal_memory(gImage + patch.rva, patch.expected.data(), patch.expected.size()), CodeMismatch);
    require(*(gImage + plan.gateRva) == 0xe8, CodeMismatch);
#ifndef HELLGATO_LINEUP_TRIAL
    runtime.gateOriginal = 0xe8;
    runtime.feedback = static_cast<BYTE*>(VirtualAlloc(nullptr, kAllocationSize, MEM_COMMIT | MEM_RESERVE, PAGE_READWRITE));
    require(runtime.feedback != nullptr, AllocationFailed);
    relocate(plan.feedback, plan.relocations, runtime.feedback);
    std::memcpy(runtime.feedback, plan.feedback.data(), plan.feedback.size());
    DWORD old = 0;
    require(VirtualProtect(runtime.feedback, 4096, PAGE_EXECUTE_READ, &old) &&
            FlushInstructionCache(GetCurrentProcess(), runtime.feedback, 4096), WriteFailed);
    for (auto& patch : plan.patches) relocate(patch.desired, patch.relocations, runtime.feedback);
    for (const auto& patch : plan.patches) {
        ++runtime.applied;
        require(write_code(gImage + patch.rva, patch.desired.data(), patch.desired.size()), WriteFailed);
    }
    const BYTE breakpoint = 0xcc;
    runtime.gateArmed = true;
    require(write_code(gImage + plan.gateRva, &breakpoint, 1), WriteFailed);
#else
    read_lineup_config();
    install_view_factory_hook(runtime);
    const BYTE breakpoint = 0xcc;
    const BYTE* lineup = gImage + gLayout.lineupGateRva;
    int32_t relative = 0;
    require(copy_memory(lineup + 1, &relative, sizeof(relative)) && *lineup == 0xe8 &&
            lineup + 5 + relative == gImage + gLayout.modelRegistryInsertRva, CodeMismatch);
    runtime.lineupGateOriginal = 0xe8;
    runtime.lineupGateArmed = true;
    require(write_code(gImage + gLayout.lineupGateRva, &breakpoint, 1), WriteFailed);
    const BYTE* gui = gImage + gLayout.guiGateRva;
    require(copy_memory(gui + 1, &relative, sizeof(relative)) && *gui == 0xe8 &&
            gui + 5 + relative == gImage + gLayout.guiRegistryConstructorRva, CodeMismatch);
    runtime.guiGateOriginal = 0xe8;
    runtime.guiGateArmed = true;
    require(write_code(gImage + gLayout.guiGateRva, &breakpoint, 1), WriteFailed);
#endif
#ifndef HELLGATO_LINEUP_TRIAL
    gStatus->feedbackAllocation = reinterpret_cast<uint64_t>(runtime.feedback);
#endif
}

struct Candidate {
    BYTE* descriptor = nullptr;
    std::array<BYTE, 80> raw{};
    BYTE* coordinates = nullptr;
};

template<class T> T at(const BYTE* data, size_t offset) {
    T value;
    std::memcpy(&value, data + offset, sizeof(value));
    return value;
}

bool candidate_at(BYTE* node, Candidate& candidate) {
    std::array<BYTE, 80> model{};
    if (!copy_memory(node, model.data(), model.size())) return false;
    const auto begin = at<uint64_t>(model.data(), 48);
    if (!begin || begin % 8 || at<uint64_t>(model.data(), 56) != begin + 160 ||
        at<uint64_t>(model.data(), 64) != begin + 160) return false;
    std::array<BYTE, 160> descriptors{};
    if (!copy_memory(reinterpret_cast<void*>(begin), descriptors.data(), descriptors.size())) return false;
    constexpr uint32_t keys[]{1,4,2,0,0,800,480,120,120,120,120,100,100};
    constexpr uint32_t encoders[]{2,4,1,0,3,800,100,0xffffffff,0xffffffff,0xffffffff,0xffffffff,0xffffffff,0xffffffff};
    if (std::memcmp(descriptors.data(), keys, sizeof(keys)) ||
        std::memcmp(descriptors.data() + 80, encoders, sizeof(encoders))) return false;
    const auto coordinates = at<uint64_t>(descriptors.data(), 56);
    if (!coordinates || coordinates % 8 || at<uint64_t>(descriptors.data(), 64) != coordinates + 64 ||
        at<uint64_t>(descriptors.data(), 72) != coordinates + 64) return false;
    int32_t points[16]{};
    if (!copy_memory(reinterpret_cast<void*>(coordinates), points, sizeof(points))) return false;
    for (size_t i = 0; i < 8; ++i)
        if (points[i * 2] != 13 + static_cast<int32_t>(i % 4) * 219 ||
            points[i * 2 + 1] != 12 + static_cast<int32_t>(i / 4) * 160) return false;
    const auto encoder = at<uint64_t>(descriptors.data(), 80 + 56);
    if (!encoder || encoder % 8 || at<uint64_t>(descriptors.data(), 80 + 64) != encoder + 8 ||
        at<uint64_t>(descriptors.data(), 80 + 72) != encoder + 8) return false;
    int32_t strip[2]{};
    if (!copy_memory(reinterpret_cast<void*>(encoder), strip, sizeof(strip)) || strip[0] != 0 || strip[1] != 380) return false;
    candidate.descriptor = reinterpret_cast<BYTE*>(begin);
    std::copy_n(descriptors.data(), candidate.raw.size(), candidate.raw.begin());
    candidate.coordinates = reinterpret_cast<BYTE*>(coordinates);
    return true;
}

Candidate find_model() {
    BYTE marker[32]{};
    std::memcpy(marker, "20GBD9901", 9);
    marker[16] = 9;
    marker[24] = 15;
    std::vector<BYTE> buffer(65536);
    Candidate found;
    SYSTEM_INFO system{};
    GetSystemInfo(&system);
    uintptr_t cursor = reinterpret_cast<uintptr_t>(system.lpMinimumApplicationAddress);
    const uintptr_t maximum = reinterpret_cast<uintptr_t>(system.lpMaximumApplicationAddress);
    const ULONGLONG deadline = GetTickCount64() + 5000;
    size_t scanned = 0, regions = 0;
    while (cursor < maximum) {
        MEMORY_BASIC_INFORMATION region{};
        require(VirtualQuery(reinterpret_cast<void*>(cursor), &region, sizeof(region)) != 0, ModelMismatch);
        const uintptr_t end = reinterpret_cast<uintptr_t>(region.BaseAddress) + region.RegionSize;
        require(end > cursor && ++regions < 65536 && GetTickCount64() <= deadline, ModelMismatch);
        if (region.State == MEM_COMMIT && region.Type == MEM_PRIVATE &&
            (region.Protect == PAGE_READWRITE || region.Protect == PAGE_WRITECOPY)) {
            uintptr_t start = reinterpret_cast<uintptr_t>(region.BaseAddress);
            while (start < end) {
                const size_t count = (std::min)(buffer.size(), static_cast<size_t>(end - start));
                scanned += count;
                require(scanned <= size_t(1024) * 1024 * 1024 && GetTickCount64() <= deadline, ModelMismatch);
                SIZE_T copied = 0;
                if (ReadProcessMemory(GetCurrentProcess(), reinterpret_cast<void*>(start), buffer.data(), count, &copied)
                    && copied == count) {
                    for (size_t offset = 16; offset + sizeof(marker) <= count; ++offset) {
                        if ((start + offset) % 8 || buffer[offset] != marker[0] ||
                            std::memcmp(buffer.data() + offset, marker, sizeof(marker))) continue;
                        Candidate candidate;
                        if (!candidate_at(reinterpret_cast<BYTE*>(start + offset - 16), candidate)) continue;
                        require(!found.descriptor || candidate.descriptor == found.descriptor, ModelMismatch);
                        found = candidate;
                    }
                }
                if (count <= 256) break;
                start += count - 256;
            }
        }
        cursor = end;
    }
    require(found.descriptor != nullptr, ModelMismatch);
    return found;
}

void prepare_model() {
    auto& runtime = *gRuntime;
    LONG guard = 0;
    require(copy_memory(gImage + runtime.plan.modelGuardRva, &guard, sizeof(guard)) && guard == -1,
            UnexpectedState);
    Candidate candidate = find_model();
    require(HeapValidate(GetProcessHeap(), 0, candidate.coordinates) != FALSE, ModelMismatch);
    runtime.replacement = static_cast<BYTE*>(HeapAlloc(GetProcessHeap(), 0, 80));
    require(runtime.replacement != nullptr, AllocationFailed);
    int32_t points[20]{};
    for (size_t i = 0; i < 10; ++i) {
        points[i * 2] = 13 + static_cast<int32_t>(i % 5) * 164;
        points[i * 2 + 1] = 12 + static_cast<int32_t>(i / 5) * 160;
    }
    std::memcpy(runtime.replacement, points, sizeof(points));
    runtime.descriptor = candidate.descriptor;
    runtime.originalDescriptor = candidate.raw;
    require(equal_memory(candidate.descriptor, candidate.raw.data(), candidate.raw.size()), ModelMismatch);
    auto patched = candidate.raw;
    const uint32_t width = 5;
    const uint64_t begin = reinterpret_cast<uint64_t>(runtime.replacement), end = begin + 80;
    std::memcpy(patched.data() + 4, &width, 4);
    std::memcpy(patched.data() + 56, &begin, 8);
    std::memcpy(patched.data() + 64, &end, 8);
    std::memcpy(patched.data() + 72, &end, 8);
    runtime.modelWritten = true;
    SIZE_T written = 0;
    require(WriteProcessMemory(GetCurrentProcess(), candidate.descriptor, patched.data(), patched.size(), &written)
            && written == patched.size() && equal_memory(candidate.descriptor, patched.data(), patched.size())
            && equal_memory(runtime.replacement, points, sizeof(points)), WriteFailed);
#ifdef HELLGATO_STARTUP_TEST_HOST
    wchar_t injectedFailure[2]{};
    require(!GetEnvironmentVariableW(L"HELLGATO_STARTUP_FIXTURE_FAIL_AFTER_MODEL", injectedFailure,
                                     static_cast<DWORD>(std::size(injectedFailure))), WriteFailed);
#endif
    require(write_code(gImage + runtime.plan.gateRva, &runtime.gateOriginal, 1), WriteFailed);
    runtime.gateArmed = false;
    gStatus->descriptor = reinterpret_cast<uint64_t>(candidate.descriptor);
#ifdef HELLGATO_LINEUP_TRIAL
    if (gLineupFailure) publish(kError, ModelMismatch);
    else publish(kReady);
#else
    publish(kReady);
#endif
}

DWORD WINAPI initialize_native_controls(void*) {
    wchar_t path[32768]{};
    const DWORD length = GetModuleFileNameW(gModule, path, static_cast<DWORD>(std::size(path)));
    if (!length || length >= std::size(path)) return 1;
    auto* name = wcsrchr(path, L'\\');
    if (!name) return 1;
    const size_t capacity = std::size(path) - (++name - path);
    if (wcscpy_s(name, capacity, L"HellgatoNativeUiV2.dll")) return 1;
    // The GUI registration gate runs after host identity and layout validation.
    const auto module = LoadLibraryExW(path, nullptr, LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_DEFAULT_DIRS);
    if (!module) return 1;
    using Initialize = DWORD(WINAPI*)(void*);
    const auto initialize = reinterpret_cast<Initialize>(GetProcAddress(module, "HellgatoInitializePrepared"));
    if (!initialize || wcscpy_s(name, capacity, L"HellgatoNativeUi.json")) return 1;
    const ULONGLONG deadline = GetTickCount64() + 30000;
    do {
        const DWORD result = initialize(path);
        if (result != 1) return result;
        Sleep(100);
    } while (GetTickCount64() < deadline);
    return 1;
}

LONG CALLBACK exception_handler(EXCEPTION_POINTERS* exception) {
    if (!exception || exception->ExceptionRecord->ExceptionCode != EXCEPTION_BREAKPOINT)
        return EXCEPTION_CONTINUE_SEARCH;
    BYTE* address = static_cast<BYTE*>(exception->ExceptionRecord->ExceptionAddress);
#ifdef HELLGATO_LINEUP_TRIAL
    if (gRuntime && gRuntime->viewCompareArmed && address == gImage + gLayout.viewCompareCallRva) {
        auto* context = exception->ContextRecord;
        char identity[9]{};
        const bool custom = context->Rdx == reinterpret_cast<DWORD64>(gImage + gLayout.modelIdRva) &&
            context->R8 == 9 && copy_memory(reinterpret_cast<const void*>(context->Rcx), identity, sizeof(identity)) &&
            std::any_of(gModels.begin(), gModels.end(), [&identity](const RegisteredModel& model) {
                return std::memcmp(identity, model.config.modelId, sizeof(identity)) == 0;
            });
        int result = 0;
        if (!custom) {
            using Compare = int (*)(const void*, const void*, size_t);
            result = reinterpret_cast<Compare>(gImage + gLayout.viewCompareTargetRva)(
                reinterpret_cast<const void*>(context->Rcx), reinterpret_cast<const void*>(context->Rdx),
                static_cast<size_t>(context->R8));
        }
        context->Rax = static_cast<DWORD>(result);
        context->Rip = reinterpret_cast<DWORD64>(address + 5);
        return EXCEPTION_CONTINUE_EXECUTION;
    }
    if (gRuntime && gRuntime->guiGateArmed && address == gImage + gLayout.guiGateRva &&
        InterlockedCompareExchange(&gGuiHandled, 1, 0) == 0) {
        auto* context = exception->ContextRecord;
        const auto originalContext = reinterpret_cast<void*>(context->Rcx);
        const auto originalRange = reinterpret_cast<void*>(context->Rdx);
        const BYTE* stack = reinterpret_cast<BYTE*>(context->Rsp);
        context->Rip = reinterpret_cast<DWORD64>(address + 5);
        write_code(address, &gRuntime->guiGateOriginal, 1);
        gRuntime->guiGateArmed = false;
        try {
            using Construct = void (*)(void*, const void*);
            auto construct = reinterpret_cast<Construct>(gImage + gLayout.guiRegistryConstructorRva);
            if (gLayout.guiRegistryConstructorRva == gLayout.guiRegistryInsertRva) {
                using Insert = void (*)(void*, const void*, const void*);
                reinterpret_cast<Insert>(construct)(originalContext, originalRange, reinterpret_cast<const void*>(context->R8));
            } else {
                construct(originalContext, originalRange);
            }
            register_stream_dog_gui(gRuntime->plan.independentLayout.empty() ? nullptr : originalContext, stack);
            trace("gui-ready");
            InterlockedExchange(&gGuiRegistered, 1);
            QueueUserWorkItem(initialize_native_controls, nullptr, WT_EXECUTEDEFAULT);
            if (gUsbRegistered) publish(kReady);
        } catch (const Failure& failure) {
            InterlockedExchange(&gLineupFailure, 1);
            publish(kError, failure.error);
        } catch (...) {
            InterlockedExchange(&gLineupFailure, 1);
            publish(kError, ModelMismatch);
        }
        return EXCEPTION_CONTINUE_EXECUTION;
    }
    if (gRuntime && gRuntime->lineupGateArmed && address == gImage + gLayout.lineupGateRva &&
        InterlockedCompareExchange(&gLineupHandled, 1, 0) == 0) {
        auto* context = exception->ContextRecord;
        const auto originalContext = reinterpret_cast<void*>(context->Rcx);
        auto* originalBegin = reinterpret_cast<BYTE*>(context->Rdx);
        auto* originalEnd = reinterpret_cast<BYTE*>(context->R8);
        context->Rip = reinterpret_cast<DWORD64>(address + 5);
        write_code(address, &gRuntime->lineupGateOriginal, 1);
        gRuntime->lineupGateArmed = false;
        try {
            using Insert = void (*)(void*, BYTE*, BYTE*);
            auto insert = reinterpret_cast<Insert>(gImage + gLayout.modelRegistryInsertRva);
            if (gLayout.modelInsertionKind) {
                using SingleInsert = void* (*)(void*, void*, const void*);
                auto single = reinterpret_cast<SingleInsert>(insert);
                const auto begin = reinterpret_cast<const BYTE*>(gImage + gLayout.modelRangeBeginRva);
                const auto end = reinterpret_cast<const BYTE*>(gImage + gLayout.modelRangeEndRva);
                require(originalEnd >= begin && originalEnd < end && (originalEnd - begin) % gLayout.modelBytes == 0, ModelMismatch);
                const auto result = single(originalContext, const_cast<BYTE*>(originalBegin), originalEnd);
                require(result == originalBegin, ModelMismatch);
                context->Rax = reinterpret_cast<DWORD64>(result);
                register_stream_dog(originalContext, begin, end);
            } else {
                insert(originalContext, originalBegin, originalEnd);
                register_stream_dog(originalContext, originalBegin, originalEnd);
            }
            trace("usb-ready");
            InterlockedExchange(&gUsbRegistered, 1);
            if (gGuiRegistered) publish(kReady);
        } catch (const Failure& failure) {
            InterlockedExchange(&gLineupFailure, 1);
            publish(kError, failure.error);
        } catch (...) {
            InterlockedExchange(&gLineupFailure, 1);
            publish(kError, ModelMismatch);
        }
        return EXCEPTION_CONTINUE_EXECUTION;
    }
#endif
    if (address == gEntry && InterlockedCompareExchange(&gEntryHandled, 1, 0) == 0) {
        if (!write_code(gEntry, &gEntryOriginal, 1)) return EXCEPTION_CONTINUE_SEARCH;
        exception->ContextRecord->Rip = reinterpret_cast<DWORD64>(gEntry);
        try {
            create_status();
            // Version installation exports are resolved after the loader releases its lock.
            InitOnceExecuteOnce(&gVersionOnce, load_system_version, nullptr, nullptr);
            prepare_code();
        } catch (const Failure& failure) {
            const bool restored = rollback(gRuntime);
            publish(restored ? kIncompatible : kError, restored ? failure.error : WriteFailed);
        } catch (...) {
            rollback(gRuntime);
            publish(kError, AllocationFailed);
        }
        return EXCEPTION_CONTINUE_EXECUTION;
    }
    if (gRuntime && gRuntime->gateArmed && address == gImage + gRuntime->plan.gateRva &&
        InterlockedCompareExchange(&gGateHandled, 1, 0) == 0) {
        exception->ContextRecord->Rip = reinterpret_cast<DWORD64>(address);
        try {
            prepare_model();
        } catch (const Failure& failure) {
            const bool restored = rollback(gRuntime);
            publish(restored ? kIncompatible : kError, restored ? failure.error : WriteFailed);
        } catch (...) {
            rollback(gRuntime);
            publish(kError, AllocationFailed);
        }
        return EXCEPTION_CONTINUE_EXECUTION;
    }
    return EXCEPTION_CONTINUE_SEARCH;
}

bool supported_host() {
    wchar_t path[32768]{};
    DWORD length = GetModuleFileNameW(nullptr, path, static_cast<DWORD>(std::size(path)));
    if (!length || length >= std::size(path)) return false;
    const wchar_t* name = wcsrchr(path, L'\\');
    name = name ? name + 1 : path;
    if (_wcsicmp(name, L"StreamDeck.exe") == 0) return true;
#ifdef HELLGATO_STARTUP_TEST_HOST
    if (_wcsicmp(name, L"HellgatoStartupFixture.exe") == 0) return true;
#endif
    return false;
}

bool arm_entry() {
    __try {
        gImage = reinterpret_cast<BYTE*>(GetModuleHandleW(nullptr));
        const auto* dos = reinterpret_cast<const IMAGE_DOS_HEADER*>(gImage);
        if (!gImage || dos->e_magic != IMAGE_DOS_SIGNATURE || dos->e_lfanew < 64 || dos->e_lfanew > 1024 * 1024) return false;
        const auto* nt = reinterpret_cast<const IMAGE_NT_HEADERS64*>(gImage + dos->e_lfanew);
        if (nt->Signature != IMAGE_NT_SIGNATURE || nt->FileHeader.Machine != IMAGE_FILE_MACHINE_AMD64 ||
            nt->OptionalHeader.Magic != IMAGE_NT_OPTIONAL_HDR64_MAGIC ||
            nt->OptionalHeader.SizeOfImage > 256 * 1024 * 1024 ||
            nt->OptionalHeader.AddressOfEntryPoint >= nt->OptionalHeader.SizeOfImage) return false;
        gImageSize = nt->OptionalHeader.SizeOfImage;
        gEntry = gImage + nt->OptionalHeader.AddressOfEntryPoint;
        gEntryOriginal = *gEntry;
        if (gEntryOriginal == 0xcc) return false;
        gHandler = AddVectoredExceptionHandler(1, exception_handler);
        if (!gHandler) return false;
        const BYTE breakpoint = 0xcc;
        if (!write_code(gEntry, &breakpoint, 1)) {
            write_code(gEntry, &gEntryOriginal, 1);
            RemoveVectoredExceptionHandler(gHandler);
            gHandler = nullptr;
            return false;
        }
        return true;
    } __except (EXCEPTION_EXECUTE_HANDLER) { return false; }
}
}

extern "C" const char* WINAPI HellgatoStartupIdentity() {
    return "Hellgato.Startup.VERSION/1";
}

extern "C" DWORD WINAPI ForwardVerInstallFileA(DWORD flags, LPCSTR source, LPCSTR destination,
        LPCSTR sourceDirectory, LPCSTR destinationDirectory, LPCSTR currentDirectory,
        LPSTR temporary, PUINT length) {
    using Function = DWORD(WINAPI*)(DWORD, LPCSTR, LPCSTR, LPCSTR, LPCSTR, LPCSTR, LPSTR, PUINT);
    auto function = reinterpret_cast<Function>(version_export("VerInstallFileA"));
    return function ? function(flags, source, destination, sourceDirectory, destinationDirectory,
                               currentDirectory, temporary, length) : VIF_CANNOTREADSRC;
}

extern "C" DWORD WINAPI ForwardVerInstallFileW(DWORD flags, LPCWSTR source, LPCWSTR destination,
        LPCWSTR sourceDirectory, LPCWSTR destinationDirectory, LPCWSTR currentDirectory,
        LPWSTR temporary, PUINT length) {
    using Function = DWORD(WINAPI*)(DWORD, LPCWSTR, LPCWSTR, LPCWSTR, LPCWSTR, LPCWSTR, LPWSTR, PUINT);
    auto function = reinterpret_cast<Function>(version_export("VerInstallFileW"));
    return function ? function(flags, source, destination, sourceDirectory, destinationDirectory,
                               currentDirectory, temporary, length) : VIF_CANNOTREADSRC;
}

BOOL WINAPI DllMain(HINSTANCE module, DWORD reason, LPVOID) {
    if (reason == DLL_PROCESS_ATTACH) {
        gModule = module;
        if (supported_host()) arm_entry();
    }
    return TRUE;
}

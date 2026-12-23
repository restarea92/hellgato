#define HELLGATO_LINEUP_TRIAL
#include "startup.cpp"
#include <iostream>
#include <atomic>
#include <stdexcept>
#include <thread>
#include <type_traits>
#include <unordered_map>
#include <unordered_set>

extern "C" int FixtureCompareCaller(const void*, const void*);
extern "C" BYTE FixtureCompareSite;
extern "C" void* FixtureViewFactory(const void*,void*);
extern "C" void* FixtureModelGateCaller(void*,void*,const void*);
extern "C" BYTE FixtureModelGateSite;
extern "C" void FixtureGuiGateCaller(void*,BYTE*,BYTE*,const void*);
extern "C" BYTE FixtureGuiGateSite;
extern "C" __declspec(noinline) int FixtureCompareTarget(const void* a, const void* b, size_t count) {
    return std::memcmp(a, b, count);
}

namespace {
const char stockIdentity[] = "20GBD9901";
struct alignas(8) Bytes72 { BYTE value[72]{}; };
using Texts = std::unordered_map<std::string, std::string>;
using Strings = std::unordered_map<DWORD, std::string>;
using Values = std::unordered_map<DWORD, Bytes72>;
struct TextPair {std::string key,value;};
struct StringPair { DWORD key; std::string value; };
struct ValuePair { DWORD key; DWORD padding; Bytes72 value; };
template<class Map> struct VectorRecord {
    const char* id = stockIdentity;
    void* (*factory)(void*) = nullptr;
    uint64_t enabled = 1;
    std::vector<Map> maps;
};
struct InlineRecord {
    const char* id = stockIdentity;
    void* (*factory)(void*) = nullptr;
    uint64_t enabled = 1;
    Values map;
};
static_assert(sizeof(StringPair) == 40 && sizeof(ValuePair) == 80);
static_assert(sizeof(Strings) == 64 && sizeof(Values) == 64);
static_assert(sizeof(VectorRecord<Strings>) == 48 && sizeof(InlineRecord) == 88);
VectorRecord<Texts> textRecord;
VectorRecord<Strings> stringRecord;
VectorRecord<Values> vectorRecord;
InlineRecord inlineRecord;
BYTE deviceStorage[512];

void check(bool condition, const char* message) {
    if (!condition) throw std::runtime_error(message);
}
template<class T> DWORD rva(T* pointer) {
    const auto offset = reinterpret_cast<const BYTE*>(pointer) - gImage;
    check(offset > 0 && static_cast<uint64_t>(offset) < gImageSize, "fixture RVA");
    return static_cast<DWORD>(offset);
}
void* fixture_factory(void*) {
    std::memset(deviceStorage, 0xa5, sizeof(deviceStorage));
    const DWORD grid[]{4, 2};
    std::memcpy(deviceStorage + gLayout.gridOffset, grid, sizeof(grid));
    return deviceStorage;
}

template<class Map, class Pair> void* construct_map(void* target, const void* input) {
    const auto* range = static_cast<BYTE* const*>(input);
    auto* map = new (target) Map;
    for (const BYTE* at = range[0]; at < range[1]; at += sizeof(Pair)) {
        const auto* pair = reinterpret_cast<const Pair*>(at);
        map->emplace(pair->key, pair->value);
    }
    return target;
}
void* construct_texts(void* target, const void* input) { return construct_map<Texts, TextPair>(target, input); }
void* construct_strings(void* target, const void* input) { return construct_map<Strings, StringPair>(target, input); }
void* construct_values(void* target, const void* input) { return construct_map<Values, ValuePair>(target, input); }
template<class Map> void* construct_vector(void* target, const void* input) {
    const auto* range = static_cast<BYTE* const*>(input);
    new (target) std::vector<Map>(reinterpret_cast<Map*>(range[0]), reinterpret_cast<Map*>(range[1]));
    return target;
}
void* construct_text_vector(void* target, const void* input) { return construct_vector<Texts>(target, input); }
void* construct_string_vector(void* target, const void* input) { return construct_vector<Strings>(target, input); }
void* construct_value_vector(void* target, const void* input) { return construct_vector<Values>(target, input); }

struct Projection { std::string id, name; uint64_t usb; };
void insert_model(void* context, BYTE* begin, BYTE* end) {
    auto& out = *static_cast<std::vector<Projection>*>(context);
    check(end - begin == gLayout.modelBytes, "source record stride");
    if (gLayout.pairBytes == 64) {
        const auto& record = *reinterpret_cast<VectorRecord<Texts>*>(begin);
        const auto& map = record.maps.at(0);
        out.push_back({record.id,map.at("$name"),(std::stoull(map.at("$hpid"))<<16)|std::stoull(map.at("$hvid"))});
    } else if (gLayout.pairBytes == 40) {
        const auto& record = *reinterpret_cast<VectorRecord<Strings>*>(begin);
        check(record.maps.size() == 1, "string model vector");
        const auto& map = record.maps[0];
        out.push_back({record.id, map.at(0), (std::stoull(map.at(4)) << 16) | std::stoull(map.at(3))});
    } else {
        const char* id;
        const Values* map;
        if (gLayout.vectorModel) {
            const auto& record = *reinterpret_cast<VectorRecord<Values>*>(begin);
            check(record.maps.size() == 1, "value model vector");
            id = record.id; map = &record.maps[0];
        } else {
            const auto& record = *reinterpret_cast<InlineRecord*>(begin);
            id = record.id; map = &record.map;
        }
        const auto* name = reinterpret_cast<const std::string*>(map->at(0).value);
        uint64_t usb = 0;
        std::memcpy(&usb, map->at(3).value, 8);
        out.push_back({id, *name, usb});
    }
}

void* insert_single_model(void* context,void* out,const void* record) {
    insert_model(context,const_cast<BYTE*>(static_cast<const BYTE*>(record)),
        const_cast<BYTE*>(static_cast<const BYTE*>(record))+gLayout.modelBytes);
    std::memcpy(out,&record,8);
    static_cast<BYTE*>(out)[8]=1;
    return out;
}

void configure() {
    gLayout = LineupLayout{};
    gModels.clear(); gModels.resize(1);
    auto& config = gModels[0].config;
    std::memcpy(config.modelId, "N4PRO0001", 10);
    strcpy_s(config.productName, "Stream Dog fixture with a long product name");
    config.vendorId = 0x1234; config.productId = 0x5678;
    config.columns = 5; config.rows = 2; config.encoders = 4;
    config.keyWidth = config.keyHeight = 120;
    config.touchWidth = 800; config.touchHeight = 100;
    gLayout.modelIdRva = rva(stockIdentity);
    gLayout.plusFactoryRva = rva(fixture_factory);
    gLayout.modelRegistryInsertRva = rva(insert_model);
}

void model_case(bool vector, DWORD payload, DWORD grid, bool single=false) {
    configure();
    gLayout.vectorModel = vector; gLayout.modelBytes = vector ? 48 : 88;
    gLayout.pairBytes = payload; gLayout.gridOffset = grid;
    gLayout.modelInsertionKind = single;
    if(single) gLayout.modelRegistryInsertRva=rva(insert_single_model);
    Strings strings{{0, "Plus"}, {3, "4057"}, {4, "132"}, {5, "Elgato"}};
    Values values;
    set_host_string(values[0].value, "Plus");
    const uint64_t originalUsb = 0x840fd9;
    std::memcpy(values[3].value, &originalUsb, 8);
    values[5] = {}; values[6] = {};
    BYTE* original = nullptr;
    if (payload == 64) {
        textRecord.factory = fixture_factory;
        textRecord.maps = {{{"$name","Plus"},{"$hvid","4057"},{"$hpid","132"},{"$hman","Elgato"}}};
        original = reinterpret_cast<BYTE*>(&textRecord);
        gLayout.valueMapConstructorRva = rva(construct_texts);
        gLayout.modelMapConstructorRva = rva(construct_text_vector);
    } else if (payload == 40) {
        stringRecord.factory = fixture_factory; stringRecord.maps = {strings};
        original = reinterpret_cast<BYTE*>(&stringRecord);
        gLayout.valueMapConstructorRva = rva(construct_strings);
        gLayout.modelMapConstructorRva = rva(construct_string_vector);
    } else if (vector) {
        vectorRecord.factory = fixture_factory; vectorRecord.maps = {values};
        original = reinterpret_cast<BYTE*>(&vectorRecord);
        gLayout.valueMapConstructorRva = rva(construct_values);
        gLayout.modelMapConstructorRva = rva(construct_value_vector);
    } else {
        inlineRecord.factory = fixture_factory; inlineRecord.map = values;
        original = reinterpret_cast<BYTE*>(&inlineRecord);
        gLayout.modelMapConstructorRva = rva(construct_values);
    }
    gLayout.plusModelRva = rva(original);
    std::vector<Projection> registry;
    register_stream_dog_model(&registry, original, original + gLayout.modelBytes, gModels[0]);
    check(registry.size() == 1 && registry[0].id == "N4PRO0001" && registry[0].usb == 0x56781234 &&
          registry[0].name == gModels[0].config.productName, "registered model values");
    using Factory = void* (*)(void*);
    auto* device = static_cast<BYTE*>(reinterpret_cast<Factory>(gModels[0].factory)(nullptr));
    DWORD actual[2]{};
    std::memcpy(actual, device + grid, sizeof(actual));
    check(actual[0] == 5 && actual[1] == 2 && device[0] == 0xa5 && device[grid - 1] == 0xa5 && device[grid + 8] == 0xa5, "device grid field isolation");
    check(strings.at(3) == "4057", "source USB value preserved");
    bool collision = false;
    const auto priorVendor = gModels[0].config.vendorId, priorProduct = gModels[0].config.productId;
    gModels[0].config.vendorId = 0x0fd9; gModels[0].config.productId = 0x84;
    try { check_lineup_collision(original, original + gLayout.modelBytes, gModels[0].config); }
    catch (const Failure&) { collision = true; }
    check(collision, "physical USB collision rejected");
    gModels[0].config.vendorId = priorVendor; gModels[0].config.productId = priorProduct;
}

struct PlainController { DWORD words[7]; };
struct RichController { DWORD words[14]{}; std::vector<POINT> coordinates; };
template<class Controller> struct GuiValue {
    std::vector<Controller> controllers;
    DWORD flags = 129;
    std::unordered_set<std::string> features;
};
template<class Controller> using GuiPair = std::pair<std::string, GuiValue<Controller>>;
static_assert(sizeof(PlainController) == 28 && sizeof(RichController) == 80);
static_assert(sizeof(GuiValue<PlainController>) == 96 && sizeof(GuiPair<PlainController>) == 128);
template<class Controller> void* copy_gui(void* target, const void* source) {
    return new (target) GuiValue<Controller>(*static_cast<const GuiValue<Controller>*>(source));
}
void* copy_plain(void* target, const void* source) { return copy_gui<PlainController>(target, source); }
void* copy_rich(void* target, const void* source) { return copy_gui<RichController>(target, source); }
template<class Controller> void insert_gui(void* context, BYTE* begin, BYTE* end) {
    check(end - begin == 128, "GUI pair stride");
    static_cast<std::vector<GuiPair<Controller>>*>(context)->push_back(*reinterpret_cast<GuiPair<Controller>*>(begin));
}
void insert_plain_gui(void* context, BYTE* begin, BYTE* end) { insert_gui<PlainController>(context, begin, end); }
void insert_rich_gui(void* context, BYTE* begin, BYTE* end) { insert_gui<RichController>(context, begin, end); }

template<class Controller> void gui_case(bool encoders) {
    configure();
    gLayout.splitGui = 1; gLayout.controllerBytes = sizeof(Controller);
    gLayout.guiPairConstructorRva = sizeof(Controller) == 28 ? rva(copy_plain) : rva(copy_rich);
    gLayout.guiRegistryInsertRva = sizeof(Controller) == 28 ? rva(insert_plain_gui) : rva(insert_rich_gui);
    if (!encoders) { gModels[0].config.encoders = 0; }
    GuiPair<Controller> base;
    base.first = stockIdentity;
    base.second.controllers.resize(2);
    auto& keys = base.second.controllers[0]; auto& dials = base.second.controllers[1];
    keys.words[0] = 1; keys.words[1] = 4; keys.words[2] = 2; keys.words[5] = 800; keys.words[6] = 480;
    dials.words[0] = 2; dials.words[1] = 4; dials.words[2] = 1; dials.words[4] = 2;
    dials.words[5] = 800; dials.words[6] = 100;
    if constexpr (sizeof(Controller) == 80) { keys.coordinates.resize(8); dials.coordinates.resize(1); }
    base.second.features.insert("fixture-feature");
    std::vector<GuiPair<Controller>> registry;
    register_stream_dog_gui_model(&registry, reinterpret_cast<BYTE*>(&base), gModels[0]);
    check(registry.size() == 1 && registry[0].first == "N4PRO0001", "registered GUI identity");
    const auto& result = registry[0].second;
    check(result.controllers.size() == (encoders ? 2 : 1) && result.controllers[0].words[1] == 5 &&
          result.controllers[0].words[2] == 2 && result.features.count("fixture-feature"), "GUI geometry and features");
    check(base.second.controllers.size() == 2 && base.second.controllers[0].words[1] == 4, "source GUI remains unchanged");
    if constexpr (sizeof(Controller) == 80) { check(result.controllers[0].coordinates.size() == 10, "expanded coordinate ownership"); }
}

void comparison_case() {
    configure();
    Runtime runtime;
    runtime.plan.independentLayout.resize(1);
    gRuntime = &runtime;
    gLayout.viewArguments = 0;
    gLayout.viewCompareCallRva = rva(&FixtureCompareSite);
    gLayout.viewCompareTargetRva = rva(FixtureCompareTarget);
    const auto handler = AddVectoredExceptionHandler(1, exception_handler);
    check(handler != nullptr, "comparison handler installed");
    install_view_factory_hook(runtime);
    check(FixtureCompareCaller("N4PRO0001", stockIdentity) == 0, "custom comparison accepted");
    check(FixtureCompareCaller(stockIdentity, stockIdentity) == 0, "stock comparison preserved");
    check(FixtureCompareCaller("OTHER0001", stockIdentity) != 0, "unregistered comparison rejected");
    check(FixtureCompareCaller("N4PRO0001", "OTHER0001") != 0, "comparison target identity isolated");
    std::vector<std::thread> threads;
    std::atomic<bool> correct{true};
    for (int n = 0; n < 4; ++n) threads.emplace_back([&correct] {
        for (int i = 0; i < 100; ++i) if (FixtureCompareCaller("N4PRO0001", stockIdentity) != 0) correct = false;
    });
    for (auto& thread : threads) thread.join();
    check(correct, "concurrent comparisons preserved");
    check(rollback(&runtime) && FixtureCompareCaller("N4PRO0001", stockIdentity) != 0, "comparison rollback");
    RemoveVectoredExceptionHandler(handler);
    gRuntime = nullptr;
}
}

namespace {
bool viewNeedsContext = false;
BYTE viewMarker{};
}
extern "C" void* FixtureViewTarget(const void* identity,void* context) {
    if(std::memcmp(identity,stockIdentity,9)!=0) return nullptr;
    return viewNeedsContext ? context : &viewMarker;
}
extern "C" void FixtureGuiInsertTarget(void* context,BYTE* begin,BYTE* end) {
    insert_rich_gui(context,begin,end);
}
extern "C" void* FixtureSingleInsertTarget(void* registry,void* out,const void* record) {
    return insert_single_model(registry,out,record);
}

namespace {
void prologue_case() {
    for(const auto& item:std::vector<std::pair<std::string,size_t>>{
        {"48895c24104889742418574883ec40",15},
        {"40534883ec40488bd14c8b4910488bc1",16},
        {"48895c2410574883ec20488bd9488b7910",17},
        {"48895c24104889742418574883ec20",15},
        {"4883ec284c8b4110488bc14c8b4918",15},
        {"f30f1efa4157415641554154539090",14},
        {"488d05000000009090909090909090",0},
        {"e80000000090909090909090909090",0},
        {"eb0090909090909090909090909090",0},
        {"48895c",0},
    }) {
        std::vector<BYTE> bytes;
        for(size_t n=0;n<item.first.size();n+=2) bytes.push_back(static_cast<BYTE>(std::stoul(item.first.substr(n,2),nullptr,16)));
        check(view_prefix_length(bytes.data(),bytes.size())==item.second,"relocatable view prefix");
    }
}

void view_case(bool contextArgument) {
    configure();
    Runtime runtime;
    runtime.plan.independentLayout.resize(1);
    gRuntime=&runtime;
    gLayout.viewFactoryRva=rva(FixtureViewFactory);
    gLayout.viewArguments=contextArgument ? 2 : 1;
    viewNeedsContext=contextArgument;
    struct Identity {char text[16]; uint64_t length=9,capacity=15;};
    Identity custom{},stock{},other{};
    std::memcpy(custom.text,"N4PRO0001",9);
    std::memcpy(stock.text,stockIdentity,9);
    std::memcpy(other.text,"OTHER0001",9);
    BYTE marker{};
    check(FixtureViewFactory(&custom,&marker)==nullptr,"view baseline");
    install_view_factory_hook(runtime);
    const auto expected=contextArgument ? &marker : &viewMarker;
    check(FixtureViewFactory(&custom,&marker)==expected,"custom view and context");
    check(FixtureViewFactory(&stock,&marker)==expected,"stock view");
    check(FixtureViewFactory(&other,&marker)==nullptr,"unrelated view");
    check(rollback(&runtime)&&FixtureViewFactory(&custom,&marker)==nullptr,"view rollback");
    gRuntime=nullptr;
}

void gui_gate_case() {
    configure();
    Runtime runtime;
    runtime.plan.independentLayout.resize(1);
    gRuntime=&runtime;
    std::remove_pointer_t<decltype(gStatus)> status{};
    gStatus=&status;
    gLayout.splitGui=1;
    gLayout.guiPairConstructorRva=rva(copy_rich);
    gLayout.guiGateRva=rva(&FixtureGuiGateSite);
    gLayout.guiRegistryConstructorRva=rva(FixtureGuiInsertTarget);
    gLayout.guiRegistryInsertRva=gLayout.guiRegistryConstructorRva;
    gLayout.plusPairStackOffset=0x100;
    runtime.guiGateOriginal=0xe8;runtime.guiGateArmed=true;
    gGuiHandled=0;gUsbRegistered=0;gGuiRegistered=0;gLineupFailure=0;
    GuiPair<RichController> base;
    base.first=stockIdentity;
    base.second.controllers.resize(2);
    base.second.controllers[0].words[0]=1;
    base.second.controllers[0].words[1]=4;
    base.second.controllers[0].words[2]=2;
    base.second.controllers[0].coordinates.resize(8);
    base.second.controllers[1].words[0]=2;
    base.second.controllers[1].words[1]=4;
    base.second.controllers[1].words[2]=1;
    base.second.controllers[1].coordinates.resize(1);
    std::vector<GuiPair<RichController>> registry;
    const auto handler=AddVectoredExceptionHandler(1,exception_handler);
    check(handler!=nullptr,"GUI insertion handler");
    const BYTE breakpoint=0xcc;
    check(write_code(gImage+gLayout.guiGateRva,&breakpoint,1),"GUI insertion breakpoint");
    auto* begin=reinterpret_cast<BYTE*>(&base);
    FixtureGuiGateCaller(&registry,begin,begin+sizeof(base),&base);
    check(registry.size()==2&&registry[0].first==stockIdentity&&registry[1].first=="N4PRO0001","original and custom GUI insertion");
    check(registry[0].second.controllers[0].words[1]==4&&registry[1].second.controllers[0].words[1]==5,"GUI argument preservation");
    check(gGuiRegistered&&!gLineupFailure&&!runtime.guiGateArmed,"GUI insertion completion");
    RemoveVectoredExceptionHandler(handler);
    gRuntime=nullptr;gStatus=nullptr;
}

void single_gate_case() {
    model_case(true,80,0x94,true);
    Runtime runtime;
    runtime.plan.independentLayout.resize(1);
    gRuntime=&runtime;
    gLayout.lineupGateRva=rva(&FixtureModelGateSite);
    gLayout.modelRegistryInsertRva=rva(FixtureSingleInsertTarget);
    gLayout.modelRangeBeginRva=rva(&vectorRecord);
    gLayout.modelRangeEndRva=gLayout.modelRangeBeginRva+sizeof(vectorRecord);
    runtime.lineupGateOriginal=0xe8;
    runtime.lineupGateArmed=true;
    gLineupHandled=0;gUsbRegistered=0;gGuiRegistered=0;gLineupFailure=0;
    const auto handler=AddVectoredExceptionHandler(1,exception_handler);
    check(handler!=nullptr,"single insertion handler");
    const BYTE breakpoint=0xcc;
    check(write_code(gImage+gLayout.lineupGateRva,&breakpoint,1),"single insertion breakpoint");
    std::vector<Projection> registry;
    alignas(8) BYTE result[16]{};
    check(FixtureModelGateCaller(&registry,result,&vectorRecord)==result,"original insertion result preserved");
    check(result[8]==1&&registry.size()==2&&registry[0].id==stockIdentity&&registry[1].id=="N4PRO0001","original and custom insertion");
    check(gUsbRegistered&& !gLineupFailure&&!runtime.lineupGateArmed,"insertion completion");
    RemoveVectoredExceptionHandler(handler);
    gRuntime=nullptr;
}
}


int main() {
    try {
        gImage = reinterpret_cast<BYTE*>(GetModuleHandleW(nullptr));
        const auto* dos = reinterpret_cast<const IMAGE_DOS_HEADER*>(gImage);
        const auto* nt = reinterpret_cast<const IMAGE_NT_HEADERS64*>(gImage + dos->e_lfanew);
        gImageSize = nt->OptionalHeader.SizeOfImage;
        model_case(true, 64, 0x9c);
        model_case(true, 40, 0x9c);
        model_case(true, 40, 0x94);
        model_case(true, 80, 0x94);
        model_case(true, 80, 0x94, true);
        model_case(false, 80, 0x94);
        gui_case<PlainController>(true); gui_case<PlainController>(false);
        gui_case<RichController>(true); gui_case<RichController>(false);
        prologue_case();
        view_case(false); view_case(true);
        single_gate_case();
        gui_gate_case();
        comparison_case();
        std::cout << "{\"passed\":true,\"models\":6,\"guiLayouts\":4,\"concurrentComparisons\":400,\"rollback\":true,\"viewDelegation\":2,\"singleInsertionGate\":true,\"guiInsertionGate\":true}\n";
        return 0;
    } catch (const Failure& failure) { std::cerr << "native failure " << failure.error << '\n'; }
      catch (const std::exception& error) { std::cerr << error.what() << '\n'; }
    return 1;
}

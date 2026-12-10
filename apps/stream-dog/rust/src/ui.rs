use crate::{
    backend::{Backend, Command, Status},
    chrome::{self, *},
    update::{CheckSource, Updater},
    virtual_device::VirtualInputQueue,
};
use eframe::egui::{self, pos2, vec2, Color32, Rect, RichText};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    path::PathBuf,
    time::{Duration, Instant},
};

#[derive(Clone, Debug, PartialEq)]
pub enum Action {
    Api(&'static str, Value),
    Register,
    PrepareHost,
    SetAutostart(bool),
    CheckUpdates,
    BackupElsewhere(Value),
    Close,
    Quit,
    DismissPackage,
    DismissError,
    VirtualDevice(Value),
}
#[derive(Clone, Copy, PartialEq)]
enum Page {
    Device,
    Settings,
    Adapters,
    Backups,
}
pub struct View {
    selected: String,
    pub(crate) visible_stream: Option<Value>,
    page: Page,
    max_fps: u32,
    initialized: bool,
    about: bool,
    app_icon: egui::TextureHandle,
    dog_icon: egui::TextureHandle,
    samples: BTreeMap<String, (Instant, u64, f64)>,
    error_seen: Option<(String, Instant)>,
    backup_serial: String,
    include_plugin_files: bool,
    rename_backup: Option<(String, String)>,
    delete_backup: Option<(String, String)>,
    remove_adapter: Option<String>,
    pub hitboxes: BTreeMap<String, Rect>,
    pub layout: Option<chrome::Layout>,
}
pub struct StreamDog {
    backend: Backend,
    virtual_inputs: VirtualInputQueue,
    view: View,
    updater: Updater,
    closing: bool,
    hidden: bool,
    tray: Option<crate::tray::Tray>,
    virtuals:
        BTreeMap<String, std::sync::Arc<std::sync::Mutex<crate::virtual_device::VirtualDevice>>>,
    open_virtual_requested: bool,
}
pub fn string<'a>(value: &'a Value, key: &str) -> &'a str {
    value[key].as_str().unwrap_or("")
}
fn device_key(device: &Value) -> String {
    format!("{}:{}", string(device, "adapterId"), string(device, "id"))
}
fn device_params(device: &Value, mut fields: Value) -> Value {
    fields["adapterId"] = device["adapterId"].clone();
    fields["deviceId"] = device["id"].clone();
    fields
}
fn is_selected(state: &Value, adapter_id: &Value, device_id: &Value) -> bool {
    &state["settings"]["selectedAdapterId"] == adapter_id
        && &state["settings"]["selectedDeviceId"] == device_id
}
fn owner<'a>(value: &'a Value, adapter_id: &Value, device_id: &Value) -> Option<&'a Value> {
    std::iter::once(value)
        .chain(value["sessions"].as_array().into_iter().flatten())
        .find(|state| is_selected(state, adapter_id, device_id))
}
pub(crate) fn status(value: &Value) -> (&'static str, Color32) {
    if value["deviceConnected"] == true && (value["hostConnected"] == true || value["fake"] == true)
    {
        ("연결됨", SUCCESS)
    } else if value["hostConnected"] == true {
        ("가상 연결", SUCCESS)
    } else if value["settings"]["keepConnected"] == false && value["runtime"]["state"] == "waiting" {
        ("연결 안 됨", MUTED)
    } else if value["runtime"]["desired"] == true {
        ("연결 대기", WARNING)
    } else {
        ("연결 안 됨", MUTED)
    }
}
fn shows_virtual_controller(state: &Value) -> bool {
    state["schemaVersion"] == 1
}

fn local_error(message: &str) -> &str {
    if message.contains("USB_DRIVER_UNAVAILABLE") {
        "USB 연결에 필요한 usbip-win2 Windows 클라이언트를 확인해 주세요."
    } else if message.contains("Disconnect before") {
        "이 기기는 이미 연결되어 있습니다. 연결을 유지한 상태로 목록을 표시합니다."
    } else if message.contains("Select a device before opening its virtual controller") {
        "목록에서 가상 기기로 열 장치를 선택하세요."
    } else {
        message
    }
}
fn compatibility_warning(code: &str) -> Option<&'static str> {
    match code {
        "HOST_BUILD_UNTESTED" => Some("호환성을 확인하지 않은 Stream Deck 버전입니다. 일부 기능에 문제가 있을 수 있습니다."),
        "HOST_LAYOUT_UNPREPARED" => Some("Stream Deck 화면 확장이 준비되지 않았습니다. 키 배치가 다르게 표시될 수 있습니다."),
        "HOST_NATIVE_UI_UNAVAILABLE" => Some("Stream Deck 추가 설정을 연결하지 못했습니다. 노브 밝기 등 일부 기능을 사용할 수 없습니다."),
        "DEVICE_FIRMWARE_UNTESTED" => Some("호환성을 확인하지 않은 기기 펌웨어입니다. 일부 기능에 문제가 있을 수 있습니다."),
        _ => None,
    }
}
impl StreamDog {
    pub fn new(
        cc: &eframe::CreationContext<'_>,
        bundle: PathBuf,
        state: PathBuf,
        fake: bool,
        background: bool,
        virtual_on_start: bool,
    ) -> Self {
        chrome::configure(&cc.egui_ctx);
        let tray = crate::tray::Tray::new(&state, cc.egui_ctx.clone()).ok();
        let hidden = background && tray.is_some();
        if hidden {
            cc.egui_ctx
                .send_viewport_cmd(egui::ViewportCommand::Visible(false));
        }
        let mut updater = Updater::new(bundle.clone(), state.join("updates"));
        if !fake {
            updater.check(&cc.egui_ctx, CheckSource::Startup);
        }
        let backend = Backend::start(bundle, state, fake, cc.egui_ctx.clone());
        Self {
            updater,
            virtual_inputs: VirtualInputQueue::new(backend.commands.clone()),
            backend,
            view: View::new(&cc.egui_ctx),
            closing: false,
            hidden,
            tray,
            virtuals: BTreeMap::new(),
            open_virtual_requested: virtual_on_start,
        }
    }
    fn close(&mut self) {
        if !self.closing {
            self.closing = true;
            self.backend.shutdown();
        }
    }
    fn hide(&mut self, context: &egui::Context) {
        if self.tray.is_some() {
            self.hidden = true;
            if let Ok(mut state) = self.backend.state.lock() {
                state.stream_watch.set_visible(None);
            }
            context.send_viewport_cmd(egui::ViewportCommand::Visible(false));
        } else {
            self.close();
        }
    }
}
impl View {
    fn virtual_device_setting(&mut self, ui: &mut egui::Ui, value: &Value, available: bool, actions: &mut Vec<Action>) {
        let mut enabled = value["settings"]["virtualDeviceEnabled"].as_bool().unwrap_or(false);
        let response = ui.add_enabled(available, egui::Checkbox::new(&mut enabled, "가상 기기 사용"));
        self.hitboxes.insert("virtual-enabled".into(), response.rect);
        if response.changed() {
            actions.push(Action::Api("settings", json!({"virtualDeviceEnabled":enabled})));
        }
    }
    pub fn new(context: &egui::Context) -> Self {
        Self {
            selected: String::new(),
            visible_stream: None,
            page: Page::Device,
            max_fps: 60,
            initialized: false,
            about: false,
            app_icon: chrome::texture(context, "hellgato", APP_ICON),
            dog_icon: chrome::texture(context, "stream-dog", DOG_ICON),
            samples: BTreeMap::new(),
            error_seen: None,
            backup_serial: String::new(),
            include_plugin_files: false,
            rename_backup: None,
            delete_backup: None,
            remove_adapter: None,
            hitboxes: BTreeMap::new(),
            layout: None,
        }
    }
    pub fn open_settings(&mut self) {
        self.page = Page::Settings;
    }
    pub fn open_adapters(&mut self) {
        self.page = Page::Adapters;
    }
    pub fn open_backups(&mut self) { self.page = Page::Backups; }
    fn selected_device<'a>(&self, value: &'a Value) -> Option<&'a Value> {
        value["devices"].as_array()?.iter().find(|device| device_key(device) == self.selected)
    }
    pub(crate) fn virtual_shortcut(&self, value: &Value) -> Option<Value> {
        if let Some(device) = self.selected_device(value) {
            return Some(device_params(device, json!({})));
        }
        let settings = &value["settings"];
        if let Some(adapter) = settings["selectedAdapterId"].as_str() {
            let mut params = json!({"adapterId":adapter});
            if let Some(id) = settings["selectedDeviceId"].as_str() {
                params["deviceId"] = json!(id);
            }
            return Some(params);
        }
        let mut available = value["adapters"].as_array()?.iter().filter(|adapter| {
            adapter["available"] == true && (value["fake"] == true || adapter["id"] != "hellgato-simulator")
        });
        let adapter = available.next()?;
        available.next().is_none().then(|| json!({"adapterId":adapter["id"]}))
    }
    fn button(&mut self, ui: &mut egui::Ui, id: &str, text: &str, enabled: bool) -> bool {
        let response = ui.add_enabled(enabled, egui::Button::new(text));
        self.hitboxes.insert(id.into(), response.rect);
        response.clicked()
    }
    fn select(&mut self, value: &Value, device: &Value) {
        self.rename_backup = None;
        self.delete_backup = None;
        self.remove_adapter = None;
        self.selected = device_key(device);
        self.max_fps = owner(value, &device["adapterId"], &device["id"])
            .and_then(|state| state["settings"]["maxFps"].as_u64())
            .unwrap_or(60) as u32;
        self.page = Page::Device;
    }
    pub fn show(&mut self, ui: &mut egui::Ui, state: &Status, closing: bool) -> Vec<Action> {
        let value = &state.value;
        let mut actions = Vec::new();
        self.hitboxes.clear();
        self.visible_stream = None;
        if !self.initialized && value["schemaVersion"] == 1 {
            if let Some(device) = value["devices"].as_array().and_then(|items| {
                items
                    .iter()
                    .find(|device| is_selected(value, &device["adapterId"], &device["id"]))
                    .or_else(|| items.first())
            }) {
                self.select(value, device);
            }
            if value["devices"]
                .as_array()
                .is_none_or(|items| items.is_empty())
            {
                if let Some(adapter) = value["adapters"].as_array().and_then(|items| items.first())
                {
                    actions.push(Action::Api("discover", json!({"adapterId":adapter["id"]})));
                }
            }
            self.initialized = true;
        }
        if self.selected.is_empty() {
            if let Some(device) = value["devices"].as_array().and_then(|items| items.first()) {
                self.select(value, device);
            }
        }
        let selected = self.selected_device(value);
        let device = selected.unwrap_or(&Value::Null);
        let session = owner(value, &device["adapterId"], &device["id"]).unwrap_or(&Value::Null);
        let available = !closing && !state.starting && value["schemaVersion"] == 1;
        let show_virtual = shows_virtual_controller(value);
        let key = self.selected.clone();
        let counter = session["framesSubmitted"].as_u64().unwrap_or(0);
        let sample = self
            .samples
            .entry(key)
            .or_insert((Instant::now(), counter, 0.0));
        let elapsed = sample.0.elapsed().as_secs_f64();
        if elapsed >= 1.0 {
            sample.2 = counter.saturating_sub(sample.1) as f64 / elapsed;
            sample.0 = Instant::now();
            sample.1 = counter;
        }
        let fps = sample.2;
        let maximized = ui.ctx().input(|input| {
            input.viewport().maximized.unwrap_or(false)
                || input.viewport().fullscreen.unwrap_or(false)
        });
        let layout = chrome::Layout::new(ui.max_rect(), maximized);
        self.layout = Some(layout);
        layout.paint(ui);
        let mut close = false;
        chrome::caption(ui, layout, maximized, &mut close);
        if close {
            actions.push(Action::Close);
        }
        chrome::region(
            ui,
            "menus",
            Rect::from_min_size(layout.title.min + vec2(10.0, 0.0), vec2(220.0, TITLE_HEIGHT)),
            |ui| {
                ui.spacing_mut().item_spacing.x = 0.0;
                ui.spacing_mut().button_padding = vec2(7.0, 0.0);
                ui.style_mut()
                    .text_styles
                    .insert(egui::TextStyle::Button, egui::FontId::proportional(13.0));
                ui.spacing_mut().interact_size.y = TITLE_HEIGHT;
                let visuals = ui.visuals_mut();
                visuals.window_fill = FIELD;
                visuals.override_text_color = Some(Color32::from_gray(0xfa));
                let widgets = &mut visuals.widgets;
                widgets.noninteractive.bg_stroke = egui::Stroke::new(1.0, Color32::from_gray(0x3c));
                let highlight = Color32::from_gray(0x3d);
                for (widget, fill) in [
                    (&mut widgets.inactive, Color32::TRANSPARENT),
                    (&mut widgets.hovered, highlight),
                    (&mut widgets.active, highlight),
                    (&mut widgets.open, highlight),
                ] {
                    widget.bg_fill = fill;
                    widget.weak_bg_fill = fill;
                    widget.bg_stroke = egui::Stroke::NONE;
                    widget.corner_radius = egui::CornerRadius::ZERO;
                    widget.expansion = 0.0;
                }
                ui.horizontal_centered(|ui| {
                    ui.add(egui::Image::new((self.app_icon.id(), vec2(16.0, 16.0))));
                    ui.add_space(8.0);
                    let response = ui
                        .menu_button("파일", |ui| {
                            menu_style(ui);
                            if menu_item(ui, "어댑터 추가…", "", available).clicked() {
                                actions.push(Action::Register);
                                ui.close();
                            }
                            if menu_item(ui, "기기 백업…", "", available && !session.is_null()).clicked() {
                                self.page = Page::Backups;
                                ui.close();
                            }
                            menu_separator(ui);
                            if menu_item(ui, "설정…", "", true).clicked() {
                                self.page = Page::Settings;
                                ui.close();
                            }
                            let update = menu_item(ui, "업데이트 확인…", "", !closing);
                            self.hitboxes.insert("menu:check-updates".into(), update.rect);
                            if update.clicked() {
                                actions.push(Action::CheckUpdates);
                                ui.close();
                            }
                            if menu_item(ui, "프로그램 종료", "", true).clicked() {
                                actions.push(Action::Quit);
                                ui.close();
                            }
                        })
                        .response;
                    self.hitboxes.insert("menu:file".into(), response.rect);
                    let view = ui.menu_button("보기", |ui| {
                        menu_style(ui);
                        if menu_item(ui, "기기 관리", "", true).clicked() {
                            self.page = Page::Device;
                            ui.close();
                        }
                        if menu_item(ui, "어댑터 관리", "", true).clicked() {
                            self.page = Page::Adapters;
                            ui.close();
                        }
                    });
                    self.hitboxes.insert("menu:view".into(), view.response.rect);
                    let help = ui.menu_button("도움말", |ui| {
                        menu_style(ui);
                        let support = menu_item(ui, "MiraBox 지원 기기", "", true);
                        self.hitboxes.insert("menu:mirabox-support".into(), support.rect);
                        if support.clicked() {
                            self.page = Page::Adapters;
                            ui.close();
                        }
                        if menu_item(ui, "Stream Dog 정보", "", true).clicked() {
                            self.about = true;
                            ui.close();
                        }
                    });
                    self.hitboxes.insert("menu:help".into(), help.response.rect);
                });
            },
        );
        chrome::region(
            ui,
            "toolbar",
            layout.toolbar.shrink2(vec2(12.0, 4.0)),
            |ui| {
                ui.horizontal_centered(|ui| {
                    ui.add(egui::Image::new((self.dog_icon.id(), vec2(26.0, 26.0))));
                    ui.label(RichText::new("Stream Dog").strong().size(13.0));
                    separator(ui);
                    ui.add(
                        egui::Label::new(
                            RichText::new(format!(
                                "기기  ›  {}",
                                selected
                                    .map(|device| string(device, "displayName"))
                                    .unwrap_or("선택 없음")
                            ))
                            .size(11.0),
                        )
                        .truncate(),
                    );
                });
            },
        );
        chrome::region(
            ui,
            "sidebar",
            layout.sidebar.shrink2(vec2(12.0, 14.0)),
            |ui| {
                ui.label(RichText::new("기기").size(11.0).color(MUTED));
                ui.add_space(8.0);
                egui::ScrollArea::vertical()
                    .auto_shrink([false, false])
                    .show(ui, |ui| {
                        for entry in
                            value["devices"]
                                .as_array()
                                .into_iter()
                                .flatten()
                                .filter(|entry| {
                                    value["fake"] == true
                                        || string(entry, "adapterId") != "hellgato-simulator"
                                })
                        {
                            let id = device_key(entry);
                            let row = owner(value, &entry["adapterId"], &entry["id"]).unwrap_or(&Value::Null);
                            let (label, color) = status(row);
                            let (rect, response) = ui.allocate_exact_size(
                                vec2(ui.available_width(), 48.0),
                                egui::Sense::click(),
                            );
                            self.hitboxes.insert(format!("device:{id}"), rect);
                            if self.selected == id || response.hovered() {
                                ui.painter().rect_filled(
                                    rect,
                                    2,
                                    if self.selected == id {
                                        TABS
                                    } else {
                                        Color32::from_gray(0x5e)
                                    },
                                );
                            }
                            ui.painter().circle_filled(
                                pos2(rect.left() + 10.0, rect.top() + 16.0),
                                3.5,
                                color,
                            );
                            let painter = ui.painter().with_clip_rect(rect.shrink2(vec2(8.0, 0.0)));
                            painter.text(
                                pos2(rect.left() + 23.0, rect.top() + 15.0),
                                egui::Align2::LEFT_CENTER,
                                string(entry, "displayName"),
                                egui::FontId::proportional(12.0),
                                TEXT,
                            );
                            painter.text(
                                pos2(rect.left() + 23.0, rect.top() + 34.0),
                                egui::Align2::LEFT_CENTER,
                                label,
                                egui::FontId::proportional(10.0),
                                color,
                            );
                            if response.clicked() {
                                self.select(value, entry);
                            }
                            ui.add_space(3.0);
                        }
                        if value["devices"]
                            .as_array()
                            .is_none_or(|items| items.is_empty())
                        {
                            ui.weak("발견된 기기 없음");
                        }
                    });
            },
        );
        chrome::region(ui, "tabs", layout.tabs, |ui| {
            ui.spacing_mut().item_spacing.x = 0.0;
            ui.horizontal_centered(|ui| {
                for (label, page, id) in [
                    ("기기 관리", Page::Device, "tab:device"),
                    ("설정", Page::Settings, "settings"),
                    ("어댑터 관리", Page::Adapters, "adapters"),
                    ("백업", Page::Backups, "backups"),
                ] {
                    let width = ui
                        .painter()
                        .layout_no_wrap(label.into(), egui::FontId::proportional(12.0), TEXT)
                        .size()
                        .x
                        + 24.0;
                    let (rect, response) =
                        ui.allocate_exact_size(vec2(width, 28.0), egui::Sense::click());
                    self.hitboxes.insert(id.into(), rect);
                    ui.painter().rect_filled(
                        rect,
                        0,
                        if self.page == page {
                            SHELL
                        } else if response.hovered() {
                            Color32::from_gray(0x4b)
                        } else {
                            TABS
                        },
                    );
                    ui.painter().vline(
                        rect.right() - 0.5,
                        rect.y_range(),
                        egui::Stroke::new(1.0, DIVIDER),
                    );
                    ui.painter().text(
                        rect.center(),
                        egui::Align2::CENTER_CENTER,
                        label,
                        egui::FontId::proportional(12.0),
                        if self.page == page { TEXT } else { MUTED },
                    );
                    if response.clicked() {
                        self.page = page;
                    }
                }
            });
        });
        chrome::region(
            ui,
            "content",
            layout.content.shrink2(vec2(28.0, 24.0)),
            |ui| {
                ui.spacing_mut().scroll = egui::style::ScrollStyle::solid();
                egui::ScrollArea::vertical().auto_shrink([false,false]).show(ui,|ui|{
                match self.page {
                    Page::Backups=>{
                        ui.heading("기기 백업");ui.add_space(8.0);
                        ui.label(selected.map(|device|string(device,"displayName")).unwrap_or("기기를 선택하세요."));
                        ui.weak("기본 백업에는 프로필, 아이콘, 설정과 플러그인 목록이 포함됩니다.");
                        ui.weak("Stream Deck가 실행 중이어도 백업할 수 있습니다.");
                        let serial=string(&session["settings"]["identity"],"childSerial");
                        let params = device_params(device, json!({}));
                        let backups=&value["backups"];let busy=backups["busy"]==true;
                        let enabled=available && !session.is_null() && !busy;
                        if !serial.is_empty() && self.backup_serial!=serial && !busy {
                            self.backup_serial=serial.into();self.rename_backup=None;self.delete_backup=None;
                            actions.push(Action::Api("backup-list",params.clone()));
                        }
                        ui.add_space(12.0);
                        let full = ui.add_enabled(enabled, egui::Checkbox::new(&mut self.include_plugin_files, "전체 백업 (플러그인 파일 포함)"));
                        self.hitboxes.insert("backup-full".into(), full.rect);
                        let mut create_params = params.clone();
                        if self.include_plugin_files {
                            create_params["includePluginFiles"] = json!(true);
                        }
                        ui.horizontal_wrapped(|ui|{
                            if self.button(ui,"backup-create","기본 위치에 백업",enabled){actions.push(Action::Api("backup-create",create_params.clone()));}
                            if self.button(ui,"backup-external","다른 위치에 백업…",enabled){actions.push(Action::BackupElsewhere(create_params.clone()));}
                            if self.button(ui,"backup-refresh","새로고침",enabled){actions.push(Action::Api("backup-list",params.clone()));}
                        });
                        if busy{ui.horizontal(|ui|{ui.spinner();ui.label("백업 처리 중…");});}
                        if let Some(error)=backups["error"].as_str(){ui.colored_label(ERROR,format!("백업 처리 실패: {error}"));}
                        if let Some(path)=backups["lastPath"].as_str(){ui.colored_label(SUCCESS,"백업을 저장했습니다.");ui.weak(path);}
                        if let Some(links)=backups["skippedLinks"].as_array().filter(|links| !links.is_empty()){
                            ui.weak(format!("대상이 없는 링크 {}개를 건너뛰었습니다.",links.len()));
                        }
                        if string(backups,"serial")==serial {
                            if let Some(path)=backups["directory"].as_str(){ui.add_space(8.0);ui.weak(format!("기본 위치  {path}"));}
                            for (index,entry) in backups["entries"].as_array().into_iter().flatten().enumerate(){ui.add_space(10.0);card(ui,string(entry,"name"),|ui|{
                                ui.weak(if entry["includePluginFiles"] == false { "기본 백업" } else { "전체 백업" });
                                ui.weak(format!("{} · 프로필 {}개 · 파일 {}개 · {:.1} MB",string(entry,"createdLabel"),entry["profiles"].as_u64().unwrap_or(0),entry["fileCount"].as_u64().unwrap_or(0),entry["bytes"].as_f64().unwrap_or(0.0)/1048576.0));
                                let id=string(entry,"id");let mut command=params.clone();command["id"]=json!(id);
                                ui.horizontal_wrapped(|ui|{
                                    if self.button(ui,&format!("backup-up:{id}"),"↑",enabled && index>0){let mut p=command.clone();p["offset"]=json!(-1);actions.push(Action::Api("backup-move",p));}
                                    if self.button(ui,&format!("backup-down:{id}"),"↓",enabled && index+1<backups["entries"].as_array().map_or(0,Vec::len)){let mut p=command.clone();p["offset"]=json!(1);actions.push(Action::Api("backup-move",p));}
                                    if self.button(ui,&format!("backup-rename:{id}"),"이름 변경",enabled){self.rename_backup=Some((id.into(),string(entry,"name").into()));}
                                    if self.button(ui,&format!("backup-delete:{id}"),"삭제",enabled){self.delete_backup=Some((id.into(),string(entry,"name").into()));}
                                });
                            });}
                            if !busy && backups["entries"].as_array().is_some_and(Vec::is_empty){ui.add_space(16.0);ui.weak("이 기기에 저장된 백업이 없습니다.");}
                        }
                    }
                    Page::Adapters=>{
                        ui.heading("어댑터 관리");ui.add_space(16.0);ui.horizontal(|ui|{if self.button(ui,"check-adapters","설치 상태 검사",available){actions.push(Action::Api("check-adapters",json!({})));}
if self.button(ui,"register",".hga 추가…",available){actions.push(Action::Register);}});ui.add_space(12.0);
                        card(ui, "MiraBox 지원 기기", |ui| {
                            ui.label("N4 Pro E (5548:1021)는 기본 어댑터로 실기 화면 출력을 확인했습니다.");
                            ui.label("SDK에 등록된 다른 N4 Pro 모델과 XL·M3는 기기에 맞는 .hga가 있으면 화면 출력이 예상됩니다. 실기 검증 전입니다.");
                            ui.weak("전체 화면 JPEG를 전송할 수 없는 모델은 현재 실기 화면 출력을 지원하지 않습니다.");
                        });
                        ui.add_space(12.0);
                        for adapter in value["adapters"].as_array().into_iter().flatten().filter(|adapter|value["fake"]==true || string(adapter,"id")!="hellgato-simulator"){card(ui,string(adapter,"name"),|ui|{
                            ui.horizontal_wrapped(|ui|{ui.label(format!("v{}",string(adapter,"version")));adapter_provenance(ui, adapter);ui.colored_label(if adapter["available"]==true {SUCCESS}else{ERROR},if adapter["available"]==true {"설치 정상"}else{"파일 확인 필요"});});
                            if let Some(model) = value["lineups"].as_array().into_iter().flatten().find(|model| model["adapterIds"].as_array().is_some_and(|ids| ids.contains(&adapter["id"]))) {
                                ui.weak(format!("가상 USB 모델 {} · {:04X}:{:04X}", string(model, "modelId"),
                                    model["vendorId"].as_u64().unwrap_or_default(), model["productId"].as_u64().unwrap_or_default()));
                            }
                            if let Some(error)=adapter["error"].as_str(){ui.colored_label(ERROR,error);}
                            if self.button(ui,&format!("discover:{}",string(adapter,"id")),"기기 검색",available && adapter["available"]==true){actions.push(Action::Api("discover",json!({"adapterId":adapter["id"]})));}
                            if adapter["source"] == "user" {
                                let id = string(adapter, "id");
                                if self.remove_adapter.as_deref() == Some(id) {
                                    ui.label("이 어댑터를 사용하는 기기의 연결을 해제하고 설치된 어댑터를 제거합니다.");
                                    if self.button(ui, &format!("confirm-remove:{id}"), "제거 확인", available) {
                                        actions.push(Action::Api("unregister", json!({"adapterId": id})));
                                        self.remove_adapter = None;
                                    }
                                    if ui.button("취소").clicked() { self.remove_adapter = None; }
                                } else if self.button(ui, &format!("remove:{id}"), "어댑터 제거", available) {
                                    self.remove_adapter = Some(id.to_owned());
                                }
                            }
                            if show_virtual && self.button(ui,&format!("virtual:{}",string(adapter,"id")),"가상 기기 보기",available && adapter["available"]==true && value["settings"]["virtualDeviceEnabled"]==true){
                                let params = selected.filter(|device| device["adapterId"] == adapter["id"])
                                    .map(|device| device_params(device, json!({})))
                                    .unwrap_or_else(|| json!({"adapterId":adapter["id"]}));
                                actions.push(Action::Api("virtual-device", params));
                            }
                        });ui.add_space(10.0);}
                    }
                    Page::Settings=>{
                        ui.heading("설정");ui.add_space(16.0);
                        if !session.is_null() {
                            for official in value["adapters"].as_array().into_iter().flatten().filter(|item|
                                item["available"] == true && item["source"] == "official" &&
                                item["replacesAdapters"].as_array().is_some_and(|ids| ids.contains(&device["adapterId"]))) {
                                card(ui, "공식 어댑터", |ui| {
                                    ui.label("이 기기의 어댑터를 Hellgato에서 공식 제공합니다.");
                                    if self.button(ui, &format!("switch-official:{}", string(official, "id")), "공식 어댑터로 전환", available) {
                                        actions.push(Action::Api("switch-official", device_params(device, json!({"officialAdapterId": official["id"]}))));
                                    }
                                });
                            }
                        }
                        if let Some(autostart) = &state.autostart {
                            card(ui, "Windows", |ui| {
                                let mut enabled = autostart.as_ref().copied().unwrap_or(false);
                                let response = ui.add_enabled(!closing && autostart.is_ok(), egui::Checkbox::new(&mut enabled, "Windows 로그인 시 트레이로 실행"));
                                self.hitboxes.insert("autostart".into(), response.rect);
                                if response.changed() {
                                    actions.push(Action::SetAutostart(enabled));
                                }
                                if let Some(error) = state.autostart_error.as_ref().or(autostart.as_ref().err()) {
                                    ui.colored_label(ERROR, error);
                                }
                            });
                            ui.add_space(14.0);
                        }
                        card(ui,"연결",|ui|{
                            if value["hostTransport"] == "usb" {
                                ui.weak("Windows 가상 USB로 연결합니다. 앱을 종료하면 연결이 해제됩니다.");
                            }
                            let mut keep=if session.is_null(){value["settings"]["keepConnected"].as_bool().unwrap_or(true)}else{session["settings"]["keepConnected"].as_bool().unwrap_or(true)};
                            let response=ui.add_enabled(available,egui::Checkbox::new(&mut keep,"기기 연결이 해제되어도 Stream Deck 연결 유지"));self.hitboxes.insert("keep-connected".into(),response.rect);
                            if response.changed() {
                                let settings = json!({"keepConnected": keep});
                                actions.push(if session.is_null() {
                                    Action::Api("settings", settings)
                                } else {
                                    Action::Api("device-settings", device_params(device, settings))
                                });
                            }
                            ui.weak("기본값: 켜짐. 끄면 USB 분리 시 연결을 해제하고, 다시 연결하면 자동으로 연결합니다.");
                        });
                        if show_virtual {
                            ui.add_space(14.0);
                            card(ui,"가상 기기",|ui|{
                                self.virtual_device_setting(ui,value,available,&mut actions);
                                ui.weak("미사용 시 가상 창의 프레임 수신·디코딩을 중지합니다. 실제 기기의 출력과 연결은 유지합니다.");
                                let Some(previous) = value["settings"]["virtualDeviceScale"].as_f64() else { return };
                                let mut scale = previous;
                                ui.horizontal(|ui|{ui.label("크기");egui::ComboBox::from_id_salt("virtual-device-scale").selected_text(format!("{}%",(scale*100.0) as u32)).show_ui(ui,|ui|{for percent in [25,50,75,100,125,150]{ui.selectable_value(&mut scale,percent as f64/100.0,format!("{percent}%"));}});});
                                ui.weak("기본값: 50% · DPI에 맞춰 선명하게 표시합니다.");
                                if scale!=previous{actions.push(Action::Api("settings",json!({"virtualDeviceScale":scale})));}
                            });
                        }
                        ui.add_space(14.0);
                        card(ui, "성능", |ui| {
                                let saved_interval = value["settings"]["fastInputIntervalMs"]
                                    .as_f64().unwrap_or(4.0);
                                let label = ui.label("Stream Deck 성능 모드");
                                ui.horizontal_wrapped(|ui| {
                                    for (id, mode, interval) in [
                                        ("fast-input-maximum", "최고 성능 (0.125 ms)", 0.125),
                                        ("fast-input-high", "고성능 (4 ms)", 4.0),
                                        ("fast-input-off", "사용하지 않음 (Elgato 기본값)", 50.0),
                                    ] {
                                        let response = ui.add_enabled(
                                            available,
                                            egui::RadioButton::new(saved_interval == interval, mode),
                                        ).labelled_by(label.id);
                                        self.hitboxes.insert(id.into(), response.rect);
                                        if response.clicked() && interval != saved_interval {
                                            actions.push(Action::Api("settings", json!({"fastInputIntervalMs": interval})));
                                        }
                                    }
                                });
                                ui.weak("N4 Pro E USB 입력 상한은 8,000 Hz입니다.");
                                let status = match string(&value["fastInput"], "status") {
                                    "unsupported" => Some(("이 Stream Deck 버전에서는 사용할 수 없습니다.", WARNING)),
                                    "error" => Some(("Stream Deck 입력 간격을 변경하지 못했습니다.", ERROR)),
                                    "unavailable" if value["hostConnected"] == true => Some(("Stream Deck 적용 확인 중", MUTED)),
                                    "unavailable" => Some(("Stream Deck 연결 대기 중", MUTED)),
                                    _ => None,
                                };
                                if let Some((message, color)) = status {
                                    ui.colored_label(color, message);
                                }
                                ui.add_space(8.0);
                            ui.label(selected.map(|device| string(device, "displayName")).unwrap_or("기기를 선택하세요."));
                            ui.horizontal(|ui| {
                                ui.label("스트림 최대 FPS");
                                let response = ui.add(egui::Slider::new(&mut self.max_fps, 1..=60).suffix(" fps"));
                                self.hitboxes.insert("fps".into(), response.rect);
                            });
                            ui.weak("화면이 바뀔 때만 전송합니다.");
                            if self.button(ui, "save", "저장·적용", available && !session.is_null()) {
                                actions.push(Action::Api("device-settings", device_params(device, json!({"maxFps": self.max_fps}))));
                            }
                        });ui.add_space(14.0);card(ui,"Stream Deck",|ui|{ui.label("밝기·버튼 동작은 Stream Deck에서 설정합니다.");if self.button(ui,"prepare","Stream Deck 준비",available && value["fake"]!=true){actions.push(Action::PrepareHost);}});
                    }
                    Page::Device=>{
                        if let Some(device)=selected {
                            ui.heading(string(device,"displayName"));ui.add_space(6.0);ui.label(RichText::new(format!("모델  {}",string(device,"modelId"))).size(11.0).color(MUTED));
                            if let Some(adapter) = value["adapters"].as_array().and_then(|items| items.iter().find(|item| item["id"] == device["adapterId"])) {
                                ui.horizontal(|ui| {
                                    ui.label(string(adapter, "name"));
                                    adapter_provenance(ui, adapter);
                                });
                            }
                            let serial=string(&session["settings"]["identity"],"childSerial");ui.label(RichText::new(format!("가상 일련번호  {}",if serial.is_empty(){"연결 시 부여"}else{serial})).size(11.0).color(MUTED));ui.add_space(18.0);
                            card(ui,"연결",|ui|{let (label,color)=status(session);ui.colored_label(color,if closing {"연결 종료 중"}else{label});
                                if value["hostTransport"] == "usb" {
                                    ui.label("Windows 가상 USB");
                                }
                                if let Some(address)=session["networkAddress"].as_str(){ui.label(format!("네트워크 주소  {address}"));}
                                let (button, label, command) = if session["runtime"]["desired"] == true {
                                    ("disconnect", "연결 해제", "disconnect-device")
                                } else {
                                    ("connect", "연결", "connect-device")
                                };
                                if self.button(ui, button, label, available) {
                                    actions.push(Action::Api(command, device_params(device, json!({}))));
                                }
                                if session["legacyUsbPairing"] == true {
                                    ui.label("기기를 검색하고 실물 기기를 선택한 뒤 기존 설정으로 연결하세요.");
                                }
                                if session.is_null() && string(device, "id").starts_with("n4-serial-") {
                                    for previous in std::iter::once(value).chain(value["sessions"].as_array().into_iter().flatten())
                                        .filter(|previous| previous["legacyUsbPairing"] == true &&
                                            previous["settings"]["selectedAdapterId"] == device["adapterId"]) {
                                        let settings = &previous["settings"];
                                        let serial = string(&settings["identity"], "childSerial");
                                        let label = format!("기존 기기 {serial}의 설정으로 연결");
                                        if self.button(ui, &format!("reuse-{serial}"), &label, available) {
                                            actions.push(Action::Api("connect-device", device_params(device,
                                                json!({"previousSerial":serial}))));
                                        }
                                    }
                                }
                                if let Some(error)=session["runtime"]["error"].as_str(){ui.colored_label(ERROR,local_error(error));}
                                if let Some(firmware)=session["firmware"].as_str(){ui.weak(format!("펌웨어  {firmware}"));}
                                if show_virtual {
                                    self.virtual_device_setting(ui,value,available,&mut actions);
                                    if self.button(ui,"virtual-device","가상 기기 보기 / 숨기기",available && value["settings"]["virtualDeviceEnabled"]==true){
                                        actions.push(Action::VirtualDevice(device_params(device, json!({"displayName": device["displayName"]}))));
                                    }
                                }
                                if session["hostConnected"]==true && session["deviceConnected"]!=true{ui.weak("USB 기기 대기 중 · 가상 기기 연결 유지");}
                                if session["settings"]["keepConnected"]==false && session["runtime"]["desired"]==true && session["deviceConnected"]!=true{ui.weak("USB 재연결 시 자동으로 연결합니다.");}
                                for warning in session["warnings"].as_array().into_iter().flatten(){if let Some(message)=compatibility_warning(string(warning,"code")){ui.colored_label(WARNING,message);}}
                            });ui.add_space(14.0);
                            let stream = egui::CollapsingHeader::new("스트림").id_salt(("stream", &self.selected)).show(ui, |ui| {
                                let resolution=match(session["display"]["width"].as_u64(),session["display"]["height"].as_u64()){(Some(w),Some(h))=>format!("{w} × {h}"),_=>"연결 대기".into()};
                                metric(ui,"화면",&resolution);metric(ui,"전송",&format!("{fps:.1} fps  /  최대 {} fps",session["settings"]["maxFps"].as_u64().unwrap_or(60)));
                                let latency = state.stream_watch.latency_for(device, session)
                                    .map(|ms| format!("{ms:.1} ms")).unwrap_or_else(|| "—".into());
                                metric(ui, "처리 시간", &latency);
                                ui.label(RichText::new("화면 수신부터 USB 제출 완료까지 · 최근 1초 평균").size(10.0).color(MUTED));
                            });
                            self.hitboxes.insert("stream".into(), stream.header_response.rect);
                            if !closing && session.is_object() && stream.fully_open()
                                && stream.body_response.is_some_and(|body| ui.is_rect_visible(body.rect)) {
                                self.visible_stream = Some(device_params(device, json!({})));
                            }
                        }else{ui.heading("기기를 선택하세요");if self.button(ui,"open-adapters","어댑터 관리",true){self.page=Page::Adapters;}}
                    }
                }
                if !state.notice.is_empty(){ui.add_space(12.0);ui.label(&state.notice);}
                if state.error.is_empty(){self.error_seen=None;}else if self.error_seen.as_ref().is_none_or(|(message,_)|message!=&state.error){self.error_seen=Some((state.error.clone(),Instant::now()));}
                if self.error_seen.as_ref().is_some_and(|(_,at)|at.elapsed()<Duration::from_secs(8)){ui.add_space(12.0);ui.horizontal_wrapped(|ui|{ui.colored_label(ERROR,local_error(&state.error));if ui.small_button("닫기").clicked(){actions.push(Action::DismissError);}});}
            });
            },
        );
        chrome::region(ui, "status", layout.status.shrink2(vec2(10.0, 0.0)), |ui| {
            ui.horizontal_centered(|ui| {
                let (label, color) = status(session);
                ui.label(
                    RichText::new(if state.starting {
                        "코어 시작 중"
                    } else {
                        label
                    })
                    .size(10.0)
                    .color(color),
                );
                separator(ui);
                ui.label(
                    RichText::new(string(&session["settings"]["identity"], "childSerial"))
                        .size(10.0),
                );
                ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                    ui.label(RichText::new("Stream Dog").size(10.0));
                    separator(ui);
                    ui.label(
                        RichText::new(if session["hostConnected"] == true {
                            "Stream Deck 연결됨"
                        } else {
                            "Stream Deck 대기"
                        })
                        .size(10.0),
                    );
                });
            });
        });
        if self.about {
            egui::Window::new("Stream Dog 정보")
                .open(&mut self.about)
                .collapsible(false)
                .resizable(false)
                .show(ui.ctx(), |ui| {
                    ui.add(egui::Image::new((self.dog_icon.id(), vec2(48.0, 48.0))));
                    ui.strong("Hellgato Stream Dog");
                    ui.weak(env!("CARGO_PKG_VERSION"));
                });
        }
        if let Some((id, mut name)) = self.rename_backup.clone() {
            let mut done = false;
            egui::Modal::new(egui::Id::new("rename-backup")).show(ui.ctx(),|ui|{ui.heading("백업 이름 변경");ui.text_edit_singleline(&mut name);ui.horizontal(|ui|{
                if ui.button("취소").clicked(){done=true;}
                if ui.add_enabled(!name.trim().is_empty() && name.chars().count()<=100,egui::Button::new("저장")).clicked(){
                    actions.push(Action::Api("backup-rename", device_params(device, json!({"id": id, "name": name}))));
                    done = true;
                }
            });});
            self.rename_backup = if done { None } else { Some((id, name)) };
        }
        if let Some((id, name)) = self.delete_backup.clone() {
            egui::Modal::new(egui::Id::new("delete-backup")).show(ui.ctx(),|ui|{ui.heading("백업 삭제");ui.label(format!("‘{name}’ 백업을 삭제하시겠습니까?"));ui.weak("현재 프로필과 플러그인은 유지됩니다.");ui.horizontal(|ui|{
                if ui.button("취소").clicked(){self.delete_backup=None;}
                if ui.button("삭제").clicked(){
                    actions.push(Action::Api("backup-delete", device_params(device, json!({"id": id}))));
                    self.delete_backup = None;
                }
            });});
        }
        if state.review.is_object() {
            egui::Modal::new(egui::Id::new("external-adapter-review")).show(ui.ctx(), |ui| {
                ui.set_max_width(470.0);
                let profile = state.review["safety"] == "data-only";
                ui.heading(if profile { "기기 프로필 추가" } else { "외부 어댑터 설치" });
                ui.label(format!("{} · v{}", string(&state.review, "name"), string(&state.review, "version")));
                ui.add_space(10.0);
                let connect_profile = state.review["driver"] == "virtual-usb" || state.review["driver"] == "mirabox";
                if let Some(geometry) = state.review["geometry"].as_object() {
                    ui.label(format!("{} × {} 키 · 노브 {}개", geometry["rows"], geometry["columns"], geometry["encoderCount"]));
                }
                if profile { ui.label(string(&state.review, "driver")); }
                ui.colored_label(if profile { SUCCESS } else { ERROR }, string(&state.review, "warning"));
                egui::ScrollArea::vertical().max_height(180.0).show(ui, |ui| {
                    if let Some(entry) = state.review.get("entry") {
                        ui.label("실행할 워커");
                        ui.monospace(string(entry, "command"));
                        for (key, label) in [("args", "실행 인자"), ("fakeArgs", "모의 실행 인자")] {
                            if let Some(args) = entry[key].as_array().filter(|args| !args.is_empty()) {
                                ui.label(label);
                                for arg in args {
                                    ui.monospace(arg.to_string());
                                }
                            }
                        }
                    }
                    for dll in state.review["dlls"].as_array().into_iter().flatten() {
                        ui.weak(dll.as_str().unwrap_or(""));
                    }
                });
                ui.add_space(10.0);
                ui.label("해시 검사는 무결성 확인용이며 악성코드 검사나 안전성 인증이 아닙니다.");
                ui.horizontal(|ui| {
                    if self.button(ui, "cancel-package", "취소", true) {
                        actions.push(Action::DismissPackage);
                    }
                    if self.button(ui, "trust-package", if connect_profile { "추가하고 연결" } else if profile { "프로필 추가" } else { "출처를 신뢰하며 설치" }, state.review["supportsPlatform"] == true) {
                        actions.push(Action::Api("install-package", json!({
                            "path": state.review["path"], "packageHash": state.review["packageHash"],
                            "acknowledgeExternalCode": !profile, "connect": connect_profile
                        })));
                    }
                });
            });
        }
        chrome::resize_edges(ui, maximized);
        actions
    }
}
fn adapter_provenance(ui: &mut egui::Ui, adapter: &Value) {
    if adapter["source"] == "official" && adapter["available"] == true {
        ui.colored_label(SUCCESS, "✓ 인증됨").on_hover_text("Hellgato가 배포한 어댑터입니다.");
    } else if adapter["source"] != "official" {
        ui.weak("사용자 추가");
    }
}
fn menu_style(ui: &mut egui::Ui) {
    ui.set_width(MENU_WIDTH);
    ui.visuals_mut().override_text_color = Some(TEXT);
    ui.spacing_mut().item_spacing = vec2(0.0, 0.0);
    ui.spacing_mut().button_padding = vec2(0.0, 0.0);
    ui.visuals_mut().widgets.hovered.weak_bg_fill = Color32::from_gray(0x37);
}
fn menu_separator(ui: &mut egui::Ui) {
    let (rect, _) = ui.allocate_exact_size(vec2(MENU_WIDTH, 8.0), egui::Sense::hover());
    ui.painter().hline(rect.x_range().shrink(4.0), rect.center().y, egui::Stroke::new(1.0, DIVIDER));
}
fn menu_item(ui: &mut egui::Ui, label: &str, shortcut: &str, enabled: bool) -> egui::Response {
    let (rect, _) = ui.allocate_exact_size(vec2(MENU_WIDTH, 22.0), egui::Sense::hover());
    let response = ui.interact(
        rect,
        ui.id().with(label),
        if enabled {
            egui::Sense::click()
        } else {
            egui::Sense::hover()
        },
    );
    if enabled && response.hovered() {
        ui.painter().rect_filled(rect, 2, Color32::from_gray(0x37));
    }
    let color = if enabled {
        TEXT
    } else {
        Color32::from_gray(0x75)
    };
    ui.painter().text(
        rect.left_center() + vec2(28.0, 0.0),
        egui::Align2::LEFT_CENTER,
        label,
        egui::FontId::proportional(12.0),
        color,
    );
    ui.painter().text(
        rect.right_center() - vec2(14.0, 0.0),
        egui::Align2::RIGHT_CENTER,
        shortcut,
        egui::FontId::proportional(11.0),
        color,
    );
    response
}
fn separator(ui: &mut egui::Ui) {
    let (rect, _) = ui.allocate_exact_size(vec2(2.0, 20.0), egui::Sense::hover());
    ui.painter().rect_filled(rect, 0, DIVIDER);
    ui.painter().vline(
        rect.right() - 0.5,
        rect.y_range(),
        egui::Stroke::new(1.0, Color32::from_gray(0x60)),
    );
}
fn metric(ui: &mut egui::Ui, label: &str, value: &str) {
    ui.horizontal(|ui| {
        ui.add_sized(
            [100.0, 20.0],
            egui::Label::new(RichText::new(label).color(MUTED)),
        );
        ui.label(value);
    });
}
fn card(ui: &mut egui::Ui, title: &str, contents: impl FnOnce(&mut egui::Ui)) {
    egui::Frame::new()
        .fill(FIELD)
        .stroke(egui::Stroke::new(1.0, Color32::from_gray(0x48)))
        .corner_radius(5)
        .show(ui, |ui| {
            ui.set_width(ui.available_width());
            let (header, _) =
                ui.allocate_exact_size(vec2(ui.available_width(), 36.0), egui::Sense::hover());
            ui.painter().rect_filled(
                header,
                egui::CornerRadius {
                    nw: 5,
                    ne: 5,
                    sw: 0,
                    se: 0,
                },
                Color32::from_gray(0x3b),
            );
            ui.painter().text(
                header.min + vec2(14.0, 18.0),
                egui::Align2::LEFT_CENTER,
                title,
                egui::FontId::proportional(12.0),
                TEXT,
            );
            ui.painter().hline(
                header.x_range(),
                header.bottom(),
                egui::Stroke::new(1.0, Color32::from_gray(0x48)),
            );
            egui::Frame::new().inner_margin(14).show(ui, |ui| {
                ui.set_width(ui.available_width());
                contents(ui);
            });
        });
}
impl eframe::App for StreamDog {
    fn clear_color(&self, _visuals: &egui::Visuals) -> [f32; 4] {
        [0.0, 0.0, 0.0, 0.0]
    }
    fn logic(&mut self, context: &egui::Context, _: &mut eframe::Frame) {
        for event in self
            .tray
            .as_ref()
            .map(|tray| tray.events())
            .unwrap_or_default()
        {
            match event {
                crate::tray::Event::Show => {
                    self.hidden = false;
                    context
                        .send_viewport_cmd(egui::ViewportCommand::Visible(true));
                    context
                        .send_viewport_cmd(egui::ViewportCommand::Minimized(false));
                    context.send_viewport_cmd(egui::ViewportCommand::Focus);
                }
                crate::tray::Event::Quit => self.close(),
                crate::tray::Event::Virtual => {
                    self.hidden = false;
                    self.open_virtual_requested = true;
                    context.send_viewport_cmd(egui::ViewportCommand::Visible(true));
                },
            }
        }
        let Ok(state) = self.backend.state.lock() else { return };
        let settings = &state.value["settings"];
        if state.stopped { context.send_viewport_cmd(egui::ViewportCommand::Close); }
        let scale = settings["virtualDeviceScale"].as_f64();
        let enabled = settings["virtualDeviceEnabled"].as_bool();
        drop(state);
        if enabled == Some(false) {
            for window in std::mem::take(&mut self.virtuals).into_values() {
                if let Ok(mut window) = window.lock() { window.shutdown(context); }
            }
        }
        self.virtual_inputs.flush();
        for window in self.virtuals.values() {
            if let Ok(mut window) = window.lock() {
                if let Some(scale) = scale { window.set_preferred_scale(scale as f32, context); }
                window.reveal_when_sized(context);
            }
        }
    }
    fn ui(&mut self, ui: &mut egui::Ui, _: &mut eframe::Frame) {
        let state = self
            .backend
            .state
            .lock()
            .map(|state| state.clone())
            .unwrap_or_default();
        if ui.ctx().input(|input| input.viewport().close_requested()) && !state.stopped {
            ui.ctx()
                .send_viewport_cmd(egui::ViewportCommand::CancelClose);
            if !self.closing {
                self.hide(ui.ctx());
            }
        }
        if state.stopped {
            ui.ctx().send_viewport_cmd(egui::ViewportCommand::Close);
        }
        let virtual_enabled = shows_virtual_controller(&state.value) && state.value["settings"]["virtualDeviceEnabled"] == true;
        if self.open_virtual_requested && state.value["schemaVersion"] == 1 {
            self.open_virtual_requested = false;
            if virtual_enabled {
                if let Some(params) = self.view.virtual_shortcut(&state.value) {
                    self.backend.send(Command::Api("virtual-device", params));
                } else {
                    self.view.open_adapters();
                }
            }
        }
        for (adapter, id) in self.backend.opened_virtuals.try_iter() {
            if !virtual_enabled { continue; }
            let Some(scale) = state.value["settings"]["virtualDeviceScale"].as_f64() else { continue };
            let window = self.virtuals.entry(format!("{adapter}:{id}")).or_insert_with(|| {
                crate::virtual_device::VirtualDevice::start(adapter, id, scale as f32,
                    self.virtual_inputs.clone(), self.backend.state.clone(), ui.ctx().clone())
            });
            if let Ok(mut window) = window.lock() { window.visible = true; }
        }
        for window in self.virtuals.values() {
            crate::virtual_device::VirtualDevice::show_viewport(window.clone(), ui.ctx());
        }
        let mut actions = Vec::new();
        egui::CentralPanel::default()
            .frame(egui::Frame::NONE)
            .show(ui, |ui| {
                actions = self.view.show(ui, &state, self.closing);
            });
        let minimized = ui.ctx().input(|input| input.viewport().minimized.unwrap_or(false));
        if let Ok(mut state) = self.backend.state.lock() {
            let watch = if self.hidden || minimized { None } else { self.view.visible_stream.clone() };
            state.stream_watch.set_visible(watch);
        }
        for action in actions {
            match action {
                Action::Api(name, params) => self.backend.send(Command::Api(name, params)),
                Action::VirtualDevice(params) => {
                    if !virtual_enabled { continue; }
                    let key = format!("{}:{}", string(&params, "adapterId"), string(&params, "deviceId"));
                    if let Some(window) = self.virtuals.get(&key) {
                        if let Ok(mut window) = window.lock() {
                            if window.visible { window.hide(); } else { window.visible = true; }
                        }
                    } else {
                        self.backend.send(Command::Api("virtual-device", params));
                    }
                }
                Action::PrepareHost => self.backend.send(Command::PrepareHost),
                Action::SetAutostart(enabled) => self.backend.send(Command::SetAutostart(enabled)),
                Action::CheckUpdates => self.updater.check(ui.ctx(), CheckSource::Manual),
                Action::Register => {
                    if let Some(path) = rfd::FileDialog::new()
                        .add_filter("Hellgato Adapter", &["hga"])
                        .pick_file()
                    {
                        self.backend.send(Command::InspectPackage(path));
                    }
                }
                Action::BackupElsewhere(mut params) => {
                    if let Some(path) = rfd::FileDialog::new()
                        .set_title("백업을 저장할 폴더 선택")
                        .pick_folder()
                    {
                        params["destination"] = json!(path);
                        self.backend.send(Command::Api("backup-create", params));
                    }
                }
                Action::Close => self.hide(ui.ctx()),
                Action::Quit => self.close(),
                Action::DismissPackage => self.backend.send(Command::DismissPackage),
                Action::DismissError => self.backend.send(Command::DismissError),
            }
        }
        if !self.closing {
            self.updater.poll();
            self.updater.show(ui.ctx(), !self.hidden && !minimized);
        }
        ui.ctx().request_repaint_after(Duration::from_millis(250));
    }
}

use crate::{
    backend::{Backend, Command, Status},
    chrome::{self, *},
    i18n::{self, Language},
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
    SetLanguage(Language),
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
    selected_language: Language,
    language_save_failed: bool,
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
    state_dir: PathBuf,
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
        (tr!(connected), SUCCESS)
    } else if value["hostConnected"] == true {
        (tr!(virtually_connected), SUCCESS)
    } else if value["settings"]["keepConnected"] == false && value["runtime"]["state"] == "waiting" {
        (tr!(disconnected), MUTED)
    } else if value["runtime"]["desired"] == true {
        (tr!(waiting_for_connection), WARNING)
    } else {
        (tr!(disconnected), MUTED)
    }
}
fn shows_virtual_controller(state: &Value) -> bool {
    state["schemaVersion"] == 1
}

fn local_error(message: &str) -> &str {
    if message.contains("USB_DRIVER_UNAVAILABLE") {
        tr!(usb_driver_unavailable)
    } else if message.contains("Disconnect before") {
        tr!(already_connected)
    } else if message.contains("Select a device before opening its virtual controller") {
        tr!(select_virtual_device)
    } else {
        message
    }
}
fn compatibility_warning(code: &str) -> Option<&'static str> {
    match code {
        "HOST_BUILD_UNTESTED" => Some(tr!(host_build_untested)),
        "HOST_LAYOUT_UNPREPARED" => Some(tr!(host_layout_unprepared)),
        "HOST_NATIVE_UI_UNAVAILABLE" => Some(tr!(host_native_ui_unavailable)),
        "DEVICE_FIRMWARE_UNTESTED" => Some(tr!(device_firmware_untested)),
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
        let backend = Backend::start(bundle, state.clone(), fake, cc.egui_ctx.clone());
        Self {
            state_dir: state,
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
        let response = ui.add_enabled(available, egui::Checkbox::new(&mut enabled, tr!(enable_virtual_device)));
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
            selected_language: i18n::current(),
            language_save_failed: false,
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
        let button = egui::Button::new(text);
        let response = if enabled && matches!(id, "save" | "apply-language" | "connect" | "register" | "backup-create" | "trust-package") {
            chrome::primary_button(ui, button)
        } else {
            ui.add_enabled(enabled, button)
        };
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
                        .menu_button(tr!(file_menu), |ui| {
                            menu_style(ui, &[tr!(add_adapter_menu), tr!(device_backups_menu), tr!(settings_menu), tr!(check_for_updates), tr!(quit)]);
                            if menu_item(ui, tr!(add_adapter_menu), available).clicked() {
                                actions.push(Action::Register);
                                ui.close();
                            }
                            if menu_item(ui, tr!(device_backups_menu), available && !session.is_null()).clicked() {
                                self.page = Page::Backups;
                                ui.close();
                            }
                            menu_separator(ui);
                            if menu_item(ui, tr!(settings_menu), true).clicked() {
                                self.page = Page::Settings;
                                ui.close();
                            }
                            let update = menu_item(ui, tr!(check_for_updates), !closing);
                            self.hitboxes.insert("menu:check-updates".into(), update.rect);
                            if update.clicked() {
                                actions.push(Action::CheckUpdates);
                                ui.close();
                            }
                            if menu_item(ui, tr!(quit), true).clicked() {
                                actions.push(Action::Quit);
                                ui.close();
                            }
                        })
                        .response;
                    self.hitboxes.insert("menu:file".into(), response.rect);
                    let view = ui.menu_button(tr!(view_menu), |ui| {
                        menu_style(ui, &[tr!(manage_devices), tr!(manage_adapters)]);
                        if menu_item(ui, tr!(manage_devices), true).clicked() {
                            self.page = Page::Device;
                            ui.close();
                        }
                        if menu_item(ui, tr!(manage_adapters), true).clicked() {
                            self.page = Page::Adapters;
                            ui.close();
                        }
                    });
                    self.hitboxes.insert("menu:view".into(), view.response.rect);
                    let help = ui.menu_button(tr!(help_menu), |ui| {
                        menu_style(ui, &[tr!(mirabox_support), tr!(about_stream_dog)]);
                        let support = menu_item(ui, tr!(mirabox_support), true);
                        self.hitboxes.insert("menu:mirabox-support".into(), support.rect);
                        if support.clicked() {
                            self.page = Page::Adapters;
                            ui.close();
                        }
                        if menu_item(ui, tr!(about_stream_dog), true).clicked() {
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
                            RichText::new(tr!(
                                device_breadcrumb,
                                device = selected
                                    .map(|device| string(device, "displayName"))
                                    .unwrap_or(tr!(no_selection))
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
                ui.label(RichText::new(tr!(devices)).size(11.0).color(MUTED));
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
                            ui.weak(tr!(no_devices_found));
                        }
                    });
            },
        );
        chrome::region(ui, "tabs", layout.tabs, |ui| {
            ui.spacing_mut().item_spacing.x = 0.0;
            ui.horizontal_centered(|ui| {
                for (label, page, id) in [
                    (tr!(manage_devices), Page::Device, "tab:device"),
                    (tr!(settings), Page::Settings, "settings"),
                    (tr!(manage_adapters), Page::Adapters, "adapters"),
                    (tr!(backups), Page::Backups, "backups"),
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
                        ui.heading(tr!(device_backups));ui.add_space(8.0);
                        ui.label(selected.map(|device|string(device,"displayName")).unwrap_or(tr!(select_device_prompt)));
                        ui.weak(tr!(standard_backup_contents));
                        ui.weak(tr!(backup_while_running));
                        let serial=string(&session["settings"]["identity"],"childSerial");
                        let params = device_params(device, json!({}));
                        let backups=&value["backups"];let busy=backups["busy"]==true;
                        let enabled=available && !session.is_null() && !busy;
                        if !serial.is_empty() && self.backup_serial!=serial && !busy {
                            self.backup_serial=serial.into();self.rename_backup=None;self.delete_backup=None;
                            actions.push(Action::Api("backup-list",params.clone()));
                        }
                        ui.add_space(12.0);
                        let full = ui.add_enabled(enabled, egui::Checkbox::new(&mut self.include_plugin_files, tr!(include_plugin_files)));
                        self.hitboxes.insert("backup-full".into(), full.rect);
                        let mut create_params = params.clone();
                        if self.include_plugin_files {
                            create_params["includePluginFiles"] = json!(true);
                        }
                        ui.horizontal_wrapped(|ui|{
                            if self.button(ui,"backup-create",tr!(back_up_default),enabled){actions.push(Action::Api("backup-create",create_params.clone()));}
                            if self.button(ui,"backup-external",tr!(back_up_elsewhere),enabled){actions.push(Action::BackupElsewhere(create_params.clone()));}
                            if self.button(ui,"backup-refresh",tr!(refresh),enabled){actions.push(Action::Api("backup-list",params.clone()));}
                        });
                        if busy{ui.horizontal(|ui|{ui.spinner();ui.label(tr!(backup_in_progress));});}
                        if let Some(error) = backups["error"].as_str() {
                            let detail = match error {
                                "BACKUP_SOURCE_CHANGED" => tr!(backup_source_changed),
                                "BACKUP_NO_PROFILES" => tr!(backup_no_profiles),
                                "BACKUP_OUTSIDE_STREAM_DECK" => tr!(backup_outside_stream_deck),
                                "BACKUP_INVALID_NAME" => tr!(backup_invalid_name),
                                "BACKUP_CHOOSE_DIRECTORY" => tr!(backup_choose_directory),
                                _ => error,
                            };
                            ui.colored_label(ERROR, tr!(backup_failed, error = detail));
                        }
                        if let Some(path)=backups["lastPath"].as_str(){ui.colored_label(SUCCESS,tr!(backup_saved));ui.weak(path);}
                        if let Some(links)=backups["skippedLinks"].as_array().filter(|links| !links.is_empty()){
                            ui.weak(tr!(backup_skipped_links, count = links.len()));
                        }
                        if string(backups,"serial")==serial {
                            if let Some(path)=backups["directory"].as_str(){ui.add_space(8.0);ui.weak(tr!(backup_directory, path = path));}
                            for (index,entry) in backups["entries"].as_array().into_iter().flatten().enumerate(){ui.add_space(10.0);card(ui,string(entry,"name"),|ui|{
                                ui.weak(if entry["includePluginFiles"] == false { tr!(standard_backup) } else { tr!(full_backup) });
                                ui.weak(tr!(
                                    backup_summary,
                                    created = string(entry, "createdLabel"),
                                    profiles = entry["profiles"].as_u64().unwrap_or(0),
                                    files = entry["fileCount"].as_u64().unwrap_or(0),
                                    size = entry["bytes"].as_f64().unwrap_or(0.0) / 1048576.0
                                ));
                                let id=string(entry,"id");let mut command=params.clone();command["id"]=json!(id);
                                ui.horizontal_wrapped(|ui|{
                                    if self.button(ui,&format!("backup-up:{id}"),"↑",enabled && index>0){let mut p=command.clone();p["offset"]=json!(-1);actions.push(Action::Api("backup-move",p));}
                                    if self.button(ui,&format!("backup-down:{id}"),"↓",enabled && index+1<backups["entries"].as_array().map_or(0,Vec::len)){let mut p=command.clone();p["offset"]=json!(1);actions.push(Action::Api("backup-move",p));}
                                    if self.button(ui,&format!("backup-rename:{id}"),tr!(rename),enabled){self.rename_backup=Some((id.into(),string(entry,"name").into()));}
                                    if self.button(ui,&format!("backup-delete:{id}"),tr!(delete),enabled){self.delete_backup=Some((id.into(),string(entry,"name").into()));}
                                });
                            });}
                            if !busy && backups["entries"].as_array().is_some_and(Vec::is_empty){ui.add_space(16.0);ui.weak(tr!(no_device_backups));}
                        }
                    }
                    Page::Adapters=>{
                        ui.heading(tr!(manage_adapters));ui.add_space(16.0);ui.horizontal(|ui|{if self.button(ui,"check-adapters",tr!(check_installation),available){actions.push(Action::Api("check-adapters",json!({})));}
if self.button(ui,"register",tr!(add_adapter_file),available){actions.push(Action::Register);}});ui.add_space(12.0);
                        card(ui, tr!(mirabox_support), |ui| {
                            ui.label(tr!(mirabox_verified_model));
                            ui.label(tr!(mirabox_untested_models));
                            ui.weak(tr!(mirabox_jpeg_required));
                        });
                        ui.add_space(12.0);
                        for adapter in value["adapters"].as_array().into_iter().flatten().filter(|adapter|value["fake"]==true || string(adapter,"id")!="hellgato-simulator"){card(ui,string(adapter,"name"),|ui|{
                            ui.horizontal_wrapped(|ui|{ui.label(format!("v{}",string(adapter,"version")));adapter_provenance(ui, adapter);ui.colored_label(if adapter["available"]==true {SUCCESS}else{ERROR},if adapter["available"]==true {tr!(adapter_installed)}else{tr!(check_adapter_files)});});
                            if let Some(model) = value["lineups"].as_array().into_iter().flatten().find(|model| model["adapterIds"].as_array().is_some_and(|ids| ids.contains(&adapter["id"]))) {
                                ui.weak(tr!(
                                    virtual_usb_model,
                                    model = string(model, "modelId"),
                                    vendor = model["vendorId"].as_u64().unwrap_or_default(),
                                    product = model["productId"].as_u64().unwrap_or_default()
                                ));
                            }
                            if let Some(error)=adapter["error"].as_str(){ui.colored_label(ERROR,error);}
                            if self.button(ui,&format!("discover:{}",string(adapter,"id")),tr!(find_devices),available && adapter["available"]==true){actions.push(Action::Api("discover",json!({"adapterId":adapter["id"]})));}
                            if adapter["source"] == "user" {
                                let id = string(adapter, "id");
                                if self.remove_adapter.as_deref() == Some(id) {
                                    ui.label(tr!(remove_adapter_warning));
                                    if self.button(ui, &format!("confirm-remove:{id}"), tr!(confirm_removal), available) {
                                        actions.push(Action::Api("unregister", json!({"adapterId": id})));
                                        self.remove_adapter = None;
                                    }
                                    if ui.button(tr!(cancel)).clicked() { self.remove_adapter = None; }
                                } else if self.button(ui, &format!("remove:{id}"), tr!(remove_adapter), available) {
                                    self.remove_adapter = Some(id.to_owned());
                                }
                            }
                            if show_virtual && self.button(ui,&format!("virtual:{}",string(adapter,"id")),tr!(show_virtual_device),available && adapter["available"]==true && value["settings"]["virtualDeviceEnabled"]==true){
                                let params = selected.filter(|device| device["adapterId"] == adapter["id"])
                                    .map(|device| device_params(device, json!({})))
                                    .unwrap_or_else(|| json!({"adapterId":adapter["id"]}));
                                actions.push(Action::Api("virtual-device", params));
                            }
                        });ui.add_space(10.0);}
                    }
                    Page::Settings=>{
                        ui.heading(tr!(settings));
                        ui.add_space(12.0);
                        ui.horizontal_wrapped(|ui| {
                            let label = ui.label(tr!(language));
                            ui.add_enabled_ui(!closing, |ui| {
                                let combo = egui::ComboBox::from_id_salt("language")
                                    .width(180.0)
                                    .selected_text(self.selected_language.name)
                                    .show_ui(ui, |ui| {
                                        let languages = i18n::LANGUAGES;
                                        let korean = languages.iter().filter(|lang| lang.code == "ko");
                                        for &language in korean.chain(languages.iter().filter(|lang| lang.code != "ko")) {
                                            let option = ui.selectable_value(&mut self.selected_language, language, language.name);
                                            self.hitboxes.insert(format!("language:{}", language.code), option.rect);
                                            if option.changed() {
                                                self.language_save_failed = false;
                                            }
                                        }
                                    });
                                self.hitboxes.insert("language".into(), combo.response.labelled_by(label.id).rect);
                            });
                            if self.button(ui, "apply-language", tr!(save_and_apply), !closing && self.selected_language != i18n::current()) {
                                actions.push(Action::SetLanguage(self.selected_language));
                            }
                        });
                        if self.language_save_failed {
                            ui.colored_label(ERROR, tr!(language_save_failed));
                        }
                        ui.add_space(12.0);
                        if !session.is_null() {
                            for official in value["adapters"].as_array().into_iter().flatten().filter(|item|
                                item["available"] == true && item["source"] == "official" &&
                                item["replacesAdapters"].as_array().is_some_and(|ids| ids.contains(&device["adapterId"]))) {
                                card(ui, tr!(official_adapter), |ui| {
                                    ui.label(tr!(official_adapter_available));
                                    if self.button(ui, &format!("switch-official:{}", string(official, "id")), tr!(switch_official_adapter), available) {
                                        actions.push(Action::Api("switch-official", device_params(device, json!({"officialAdapterId": official["id"]}))));
                                    }
                                });
                            }
                        }
                        if let Some(autostart) = &state.autostart {
                            card(ui, "Windows", |ui| {
                                let mut enabled = autostart.as_ref().copied().unwrap_or(false);
                                let response = ui.add_enabled(!closing && autostart.is_ok(), egui::Checkbox::new(&mut enabled, tr!(start_in_tray)));
                                self.hitboxes.insert("autostart".into(), response.rect);
                                if response.changed() {
                                    actions.push(Action::SetAutostart(enabled));
                                }
                                if let Some(error) = state.autostart_error.as_ref().or(autostart.as_ref().err()) {
                                    ui.colored_label(ERROR, error.message());
                                }
                            });
                            ui.add_space(14.0);
                        }
                        card(ui,tr!(connection),|ui|{
                            if value["hostTransport"] == "usb" {
                                ui.weak(tr!(virtual_usb_connection));
                            }
                            let mut keep=if session.is_null(){value["settings"]["keepConnected"].as_bool().unwrap_or(true)}else{session["settings"]["keepConnected"].as_bool().unwrap_or(true)};
                            let response=ui.add_enabled(available,egui::Checkbox::new(&mut keep,tr!(keep_connected)));self.hitboxes.insert("keep-connected".into(),response.rect);
                            if response.changed() {
                                let settings = json!({"keepConnected": keep});
                                actions.push(if session.is_null() {
                                    Action::Api("settings", settings)
                                } else {
                                    Action::Api("device-settings", device_params(device, settings))
                                });
                            }
                            ui.weak(tr!(keep_connected_hint));
                        });
                        if show_virtual {
                            ui.add_space(14.0);
                            card(ui,tr!(virtual_device),|ui|{
                                self.virtual_device_setting(ui,value,available,&mut actions);
                                ui.weak(tr!(virtual_device_hint));
                                let Some(previous) = value["settings"]["virtualDeviceScale"].as_f64() else { return };
                                let mut scale = previous;
                                ui.horizontal(|ui|{ui.label(tr!(virtual_device_scale));egui::ComboBox::from_id_salt("virtual-device-scale").selected_text(format!("{}%",(scale*100.0) as u32)).show_ui(ui,|ui|{for percent in [25,50,75,100,125,150]{ui.selectable_value(&mut scale,percent as f64/100.0,format!("{percent}%"));}});});
                                ui.weak(tr!(virtual_device_scale_hint));
                                if scale!=previous{actions.push(Action::Api("settings",json!({"virtualDeviceScale":scale})));}
                            });
                        }
                        ui.add_space(14.0);
                        card(ui, tr!(performance), |ui| {
                                let saved_interval = value["settings"]["fastInputIntervalMs"]
                                    .as_f64().unwrap_or(4.0);
                                let label = ui.label(tr!(performance_mode));
                                ui.horizontal_wrapped(|ui| {
                                    for (id, mode, interval) in [
                                        ("fast-input-maximum", tr!(performance_maximum), 0.125),
                                        ("fast-input-high", tr!(performance_high), 4.0),
                                        ("fast-input-off", tr!(performance_off), 50.0),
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
                                ui.weak(tr!(usb_input_limit));
                                let status = match string(&value["fastInput"], "status") {
                                    "unsupported" => Some((tr!(performance_unsupported), WARNING)),
                                    "error" => Some((tr!(input_interval_failed), ERROR)),
                                    "unavailable" if value["hostConnected"] == true => Some((tr!(checking_input_interval), MUTED)),
                                    "unavailable" => Some((tr!(waiting_for_stream_deck), MUTED)),
                                    _ => None,
                                };
                                if let Some((message, color)) = status {
                                    ui.colored_label(color, message);
                                }
                                ui.add_space(8.0);
                            ui.label(selected.map(|device| string(device, "displayName")).unwrap_or(tr!(select_device_prompt)));
                            ui.horizontal(|ui| {
                                ui.label(tr!(max_stream_fps));
                                let response = ui.add(egui::Slider::new(&mut self.max_fps, 1..=60).suffix(" fps"));
                                self.hitboxes.insert("fps".into(), response.rect);
                            });
                            ui.weak(tr!(send_changed_frames));
                            if self.button(ui, "save", tr!(save_and_apply), available && !session.is_null()) {
                                actions.push(Action::Api("device-settings", device_params(device, json!({"maxFps": self.max_fps}))));
                            }
                        });ui.add_space(14.0);card(ui,"Stream Deck",|ui|{ui.label(tr!(stream_deck_settings_hint));if self.button(ui,"prepare",tr!(prepare_stream_deck),available && value["fake"]!=true){actions.push(Action::PrepareHost);}});
                    }
                    Page::Device=>{
                        if let Some(device)=selected {
                            ui.heading(string(device,"displayName"));ui.add_space(6.0);ui.label(RichText::new(tr!(device_model, model = string(device, "modelId"))).size(11.0).color(MUTED));
                            if let Some(adapter) = value["adapters"].as_array().and_then(|items| items.iter().find(|item| item["id"] == device["adapterId"])) {
                                ui.horizontal(|ui| {
                                    ui.label(string(adapter, "name"));
                                    adapter_provenance(ui, adapter);
                                });
                            }
                            let serial=string(&session["settings"]["identity"],"childSerial");ui.label(RichText::new(tr!(virtual_serial_number, serial = if serial.is_empty() { tr!(assigned_on_connection) } else { serial })).size(11.0).color(MUTED));ui.add_space(18.0);
                            card(ui,tr!(connection),|ui|{let (label,color)=status(session);ui.colored_label(color,if closing {tr!(disconnecting)}else{label});
                                if value["hostTransport"] == "usb" {
                                    ui.label(tr!(windows_virtual_usb));
                                }
                                if let Some(address)=session["networkAddress"].as_str(){ui.label(tr!(network_address, address = address));}
                                let (button, label, command) = if session["runtime"]["desired"] == true {
                                    ("disconnect", tr!(disconnect), "disconnect-device")
                                } else {
                                    ("connect", tr!(connect), "connect-device")
                                };
                                if self.button(ui, button, label, available) {
                                    actions.push(Action::Api(command, device_params(device, json!({}))));
                                }
                                if session["legacyUsbPairing"] == true {
                                    ui.label(tr!(legacy_pairing_hint));
                                }
                                if session.is_null() && string(device, "id").starts_with("n4-serial-") {
                                    for previous in std::iter::once(value).chain(value["sessions"].as_array().into_iter().flatten())
                                        .filter(|previous| previous["legacyUsbPairing"] == true &&
                                            previous["settings"]["selectedAdapterId"] == device["adapterId"]) {
                                        let settings = &previous["settings"];
                                        let serial = string(&settings["identity"], "childSerial");
                                        let label = tr!(reuse_device_settings, serial = serial);
                                        if self.button(ui, &format!("reuse-{serial}"), &label, available) {
                                            actions.push(Action::Api("connect-device", device_params(device,
                                                json!({"previousSerial":serial}))));
                                        }
                                    }
                                }
                                if let Some(error)=session["runtime"]["error"].as_str(){ui.colored_label(ERROR,local_error(error));}
                                if let Some(firmware)=session["firmware"].as_str(){ui.weak(tr!(device_firmware, firmware = firmware));}
                                if show_virtual {
                                    self.virtual_device_setting(ui,value,available,&mut actions);
                                    if self.button(ui,"virtual-device",tr!(toggle_virtual_device),available && value["settings"]["virtualDeviceEnabled"]==true){
                                        actions.push(Action::VirtualDevice(device_params(device, json!({"displayName": device["displayName"]}))));
                                    }
                                }
                                if session["hostConnected"]==true && session["deviceConnected"]!=true{ui.weak(tr!(waiting_for_usb_device));}
                                if session["settings"]["keepConnected"]==false && session["runtime"]["desired"]==true && session["deviceConnected"]!=true{ui.weak(tr!(reconnect_usb_hint));}
                                for warning in session["warnings"].as_array().into_iter().flatten(){if let Some(message)=compatibility_warning(string(warning,"code")){ui.colored_label(WARNING,message);}}
                            });ui.add_space(14.0);
                            let stream = egui::CollapsingHeader::new(tr!(stream)).id_salt(("stream", &self.selected)).show(ui, |ui| {
                                let resolution=match(session["display"]["width"].as_u64(),session["display"]["height"].as_u64()){(Some(w),Some(h))=>format!("{w} × {h}"),_=>tr!(waiting_for_connection).into()};
                                metric(ui,tr!(display),&resolution);metric(ui,tr!(frame_rate),&tr!(stream_fps, fps = fps, limit = session["settings"]["maxFps"].as_u64().unwrap_or(60)));
                                let latency = state.stream_watch.latency_for(device, session)
                                    .map(|ms| format!("{ms:.1} ms")).unwrap_or_else(|| "—".into());
                                metric(ui, tr!(processing_time), &latency);
                                ui.label(RichText::new(tr!(processing_time_hint)).size(10.0).color(MUTED));
                            });
                            self.hitboxes.insert("stream".into(), stream.header_response.rect);
                            if !closing && session.is_object() && stream.fully_open()
                                && stream.body_response.is_some_and(|body| ui.is_rect_visible(body.rect)) {
                                self.visible_stream = Some(device_params(device, json!({})));
                            }
                        }else{ui.heading(tr!(select_device_heading));if self.button(ui,"open-adapters",tr!(manage_adapters),true){self.page=Page::Adapters;}}
                    }
                }
                if let Some(notice) = state.notice {
                    ui.add_space(12.0);
                    ui.label(notice.text());
                }
                if state.error.is_empty(){self.error_seen=None;}else if self.error_seen.as_ref().is_none_or(|(message,_)|message!=&state.error){self.error_seen=Some((state.error.clone(),Instant::now()));}
                if self.error_seen.as_ref().is_some_and(|(_,at)|at.elapsed()<Duration::from_secs(8)){ui.add_space(12.0);ui.horizontal_wrapped(|ui|{ui.colored_label(ERROR,local_error(&state.error));if ui.small_button(tr!(close)).clicked(){actions.push(Action::DismissError);}});}
            });
            },
        );
        chrome::region(ui, "status", layout.status.shrink2(vec2(10.0, 0.0)), |ui| {
            ui.horizontal_centered(|ui| {
                let (label, color) = status(session);
                ui.label(
                    RichText::new(if state.starting {
                        tr!(starting_core)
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
                            tr!(stream_deck_connected)
                        } else {
                            tr!(stream_deck_waiting)
                        })
                        .size(10.0),
                    );
                });
            });
        });
        if self.about {
            egui::Window::new(tr!(about_stream_dog))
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
            egui::Modal::new(egui::Id::new("rename-backup")).show(ui.ctx(),|ui|{ui.heading(tr!(rename_backup));ui.text_edit_singleline(&mut name);ui.horizontal(|ui|{
                if ui.button(tr!(cancel)).clicked(){done=true;}
                if ui.add_enabled(!name.trim().is_empty() && name.chars().count()<=100,egui::Button::new(tr!(save))).clicked(){
                    actions.push(Action::Api("backup-rename", device_params(device, json!({"id": id, "name": name}))));
                    done = true;
                }
            });});
            self.rename_backup = if done { None } else { Some((id, name)) };
        }
        if let Some((id, name)) = self.delete_backup.clone() {
            egui::Modal::new(egui::Id::new("delete-backup")).show(ui.ctx(),|ui|{ui.heading(tr!(delete_backup));ui.label(tr!(delete_backup_prompt, name = name));ui.weak(tr!(delete_backup_hint));ui.horizontal(|ui|{
                if ui.button(tr!(cancel)).clicked(){self.delete_backup=None;}
                if ui.button(tr!(delete)).clicked(){
                    actions.push(Action::Api("backup-delete", device_params(device, json!({"id": id}))));
                    self.delete_backup = None;
                }
            });});
        }
        if state.review.is_object() {
            egui::Modal::new(egui::Id::new("external-adapter-review")).show(ui.ctx(), |ui| {
                ui.set_max_width(470.0);
                let profile = state.review["safety"] == "data-only";
                ui.heading(if profile { tr!(add_device_profile) } else { tr!(install_external_adapter) });
                ui.label(format!("{} · v{}", string(&state.review, "name"), string(&state.review, "version")));
                ui.add_space(10.0);
                let connect_profile = state.review["driver"] == "virtual-usb" || state.review["driver"] == "mirabox";
                if let Some(geometry) = state.review["geometry"].as_object() {
                    ui.label(tr!(device_geometry, rows = geometry["rows"], columns = geometry["columns"], knobs = geometry["encoderCount"]));
                }
                if profile { ui.label(string(&state.review, "driver")); }
                let warning = if profile {
                    if state.review["hostTargetRef"].is_string() {
                        tr!(profile_shared_model)
                    } else if state.review["driver"] == "virtual-usb" {
                        tr!(profile_virtual)
                    } else {
                        tr!(profile_mirabox)
                    }
                } else if state.review["dlls"].as_array().is_some_and(|dlls| !dlls.is_empty()) {
                    tr!(external_dll)
                } else {
                    tr!(external_code)
                };
                ui.colored_label(if profile { SUCCESS } else { ERROR }, warning);
                egui::ScrollArea::vertical().max_height(180.0).show(ui, |ui| {
                    if let Some(entry) = state.review.get("entry") {
                        ui.label(tr!(worker_command));
                        ui.monospace(string(entry, "command"));
                        for (key, label) in [("args", tr!(worker_arguments)), ("fakeArgs", tr!(simulated_worker_arguments))] {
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
                ui.label(tr!(package_hash_hint));
                ui.horizontal(|ui| {
                    if self.button(ui, "cancel-package", tr!(cancel), true) {
                        actions.push(Action::DismissPackage);
                    }
                    if self.button(ui, "trust-package", if connect_profile { tr!(add_and_connect) } else if profile { tr!(add_profile) } else { tr!(trust_and_install) }, state.review["supportsPlatform"] == true) {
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
        ui.colored_label(SUCCESS, tr!(adapter_verified)).on_hover_text(tr!(adapter_verified_hint));
    } else if adapter["source"] != "official" {
        ui.weak(tr!(user_added));
    }
}
fn menu_style(ui: &mut egui::Ui, labels: &[&str]) {
    let width = labels.iter().map(|label| {
        let text = ui.painter().layout_no_wrap((*label).into(), egui::FontId::proportional(12.0), TEXT);
        28.0 + text.size().x + 14.0
    }).fold(MENU_WIDTH, f32::max);
    ui.set_width(width);
    ui.visuals_mut().override_text_color = Some(TEXT);
    ui.spacing_mut().item_spacing = vec2(0.0, 0.0);
    ui.spacing_mut().button_padding = vec2(0.0, 0.0);
    ui.visuals_mut().widgets.hovered.weak_bg_fill = Color32::from_gray(0x37);
}
fn menu_separator(ui: &mut egui::Ui) {
    let (rect, _) = ui.allocate_exact_size(vec2(ui.available_width(), 8.0), egui::Sense::hover());
    ui.painter().hline(rect.x_range().shrink(4.0), rect.center().y, egui::Stroke::new(1.0, DIVIDER));
}
fn menu_item(ui: &mut egui::Ui, label: &str, enabled: bool) -> egui::Response {
    let color = if enabled { TEXT } else { Color32::from_gray(0x75) };
    let text = ui.painter().layout_no_wrap(label.into(), egui::FontId::proportional(12.0), color);
    let width = ui.available_width().max(28.0 + text.size().x + 14.0);
    let (rect, _) = ui.allocate_exact_size(vec2(width, 22.0), egui::Sense::hover());
    let response = ui.interact(
        rect,
        ui.id().with(label),
        if enabled { egui::Sense::click() } else { egui::Sense::hover() },
    );
    if enabled && response.hovered() {
        ui.painter().rect_filled(rect, 2, Color32::from_gray(0x37));
    }
    let origin = rect.left_center() + vec2(28.0, -text.size().y / 2.0);
    ui.painter().galley(origin, text, color);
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
fn reveal_main_window(context: &egui::Context, hidden: &mut bool) {
    *hidden = false;
    context.send_viewport_cmd(egui::ViewportCommand::Visible(true));
    context.send_viewport_cmd(egui::ViewportCommand::Minimized(false));
    context.send_viewport_cmd(egui::ViewportCommand::Focus);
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
                crate::tray::Event::Show => reveal_main_window(context, &mut self.hidden),
                crate::tray::Event::Quit => self.close(),
                crate::tray::Event::Virtual => {
                    self.hidden = false;
                    self.open_virtual_requested = true;
                    context.send_viewport_cmd(egui::ViewportCommand::Visible(true));
                },
            }
        }
        if !self.closing {
            self.updater.poll(|version| {
                reveal_main_window(context, &mut self.hidden);
                if let Some(tray) = &self.tray {
                    tray.notify_update(&tr!(update_new_version, version = version));
                }
            });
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
                Action::SetLanguage(language) => {
                    self.view.language_save_failed = i18n::select(&self.state_dir, language).is_err();
                    if !self.view.language_save_failed {
                        chrome::configure_fonts(ui.ctx());
                    }
                    let viewports = ui.ctx().input(|input| input.raw.viewports.keys().copied().collect::<Vec<_>>());
                    for viewport in viewports {
                        ui.ctx().request_repaint_of(viewport);
                    }
                }
                Action::SetAutostart(enabled) => self.backend.send(Command::SetAutostart(enabled)),
                Action::CheckUpdates => self.updater.check(ui.ctx(), CheckSource::Manual),
                Action::Register => {
                    if let Some(path) = rfd::FileDialog::new()
                        .add_filter(tr!(adapter_file_type), &["hga"])
                        .pick_file()
                    {
                        self.backend.send(Command::InspectPackage(path));
                    }
                }
                Action::BackupElsewhere(mut params) => {
                    if let Some(path) = rfd::FileDialog::new()
                        .set_title(tr!(choose_backup_folder))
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
            self.updater.show(ui.ctx(), !self.hidden && !minimized);
        }
        ui.ctx().request_repaint_after(Duration::from_millis(250));
    }
}

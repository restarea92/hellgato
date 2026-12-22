use crate::{
    backend::Status,
    chrome,
    ui::{Action, View},
};
use eframe::egui;
use serde_json::json;
use std::{
    path::PathBuf,
    time::{Duration, Instant},
};

pub fn fixture(connected: bool) -> Status {
    Status {
        value: json!({"schemaVersion":1,"fake":false,
        "settings":{"selectedAdapterId":"mirabox","selectedDeviceId":"n4-test","maxFps":60,"virtualDeviceEnabled":true,"virtualDeviceScale":0.5,"fastInputIntervalMs":4,"identity":{"childSerial":"HGMOCK000003"}},
        "adapters":[{"id":"mirabox","name":"Mirabox N4 Pro","version":"0.1.0","source":"official","available":true},{"id":"hellgato-simulator","name":"8-key simulator","version":"0.1.0","source":"official","available":true}],
        "devices":[{"id":"n4-test","adapterId":"mirabox","displayName":"N4 Pro · USB","modelId":"n4-pro"}],
        "runtime":{"desired":connected,"state":if connected { "running" } else { "idle" }},
        "deviceConnected":connected,"hostConnected":connected,"framesSubmitted":128,
        "fastInput":{"status":if connected { "active" } else { "unavailable" },"intervalMs":connected.then_some(4)},
        "display":{"width":800,"height":480},"streamLatencyMs":connected.then_some(12.4),
        "streamLatencyValidForMs":connected.then_some(1000)}),
        ..Default::default()
    }
}

struct RenderQa {
    view: View,
    state: Status,
    directory: PathBuf,
    frames: usize,
    requested: bool,
    started: Instant,
    scenario: String,
    active_stream: Option<u64>,
    virtual_view: Option<crate::virtual_device::VirtualDevice>,
}

pub fn run(directory: PathBuf, args: &[String]) -> eframe::Result {
    std::fs::create_dir_all(&directory).expect("QA directory");
    let option = |name: &str, fallback: &str| {
        args.iter()
            .position(|arg| arg == name)
            .and_then(|index| args.get(index + 1))
            .cloned()
            .unwrap_or_else(|| fallback.into())
    };
    let width = option("--qa-width", "960")
        .parse::<f32>()
        .expect("QA width");
    let height = option("--qa-height", "660")
        .parse::<f32>()
        .expect("QA height");
    let scale = option("--qa-scale", "1")
        .parse::<f32>()
        .expect("QA pixel scale");
    let scenario = option("--qa-case", "connected");
    assert!(
        ((if scenario.starts_with("virtual-"){200.0}else{720.0})..=1920.0).contains(&width)
            && ((if scenario.starts_with("virtual-"){180.0}else{500.0})..=1200.0).contains(&height)
            && (1.0..=2.0).contains(&scale)
    );
    let options = eframe::NativeOptions {
        viewport: egui::ViewportBuilder::default()
            .with_inner_size([width * scale, height * scale])
            .with_decorations(false)
            .with_transparent(scenario.starts_with("virtual-"))
            .with_icon(eframe::icon_data::from_png_bytes(chrome::APP_ICON).expect("app icon")),
        ..Default::default()
    };
    eframe::run_native(
        "Stream Dog UI QA",
        options,
        Box::new(move |cc| {
            chrome::configure(&cc.egui_ctx);
            cc.egui_ctx.set_pixels_per_point(scale);
            let mut state = fixture(scenario != "disconnected");
            if scenario == "error" {
                state.error = tr!(disconnected).into();
            }
            if scenario == "settings" {
                state.autostart = Some(Ok(true));
            }
            Ok(Box::new(RenderQa {
                view: View::new(&cc.egui_ctx),
                state,
                directory,
                frames: 0,
                requested: false,
                started: Instant::now(),
                active_stream: None,
                virtual_view: scenario.starts_with("virtual-").then(|| {
                    crate::virtual_device::VirtualDevice::fixture(
                        &cc.egui_ctx,
                        &scenario,
                    )
                }),
                scenario,
            }))
        }),
    )
}

impl eframe::App for RenderQa {
    fn clear_color(&self, _visuals: &egui::Visuals)->[f32;4]{
        if self.virtual_view.is_some(){[0.0;4]}else{egui::Color32::from_rgba_unmultiplied(12,12,12,180).to_normalized_gamma_f32()}
    }
    fn raw_input_hook(&mut self, _: &egui::Context, input: &mut egui::RawInput) {
        if self.scenario.starts_with("virtual-") {
            input.events.push(if self.scenario=="virtual-knob-hover" || self.scenario=="virtual-knob-pressed"{
                egui::Event::PointerMoved(egui::pos2(197.0,308.5))
            }else if self.scenario == "virtual-knob" {
                egui::Event::PointerMoved(egui::pos2(172.0,308.5))
            }else if self.scenario == "virtual-hover" {
                egui::Event::PointerMoved(egui::pos2(350.0, 250.0))
            } else {
                egui::Event::PointerGone
            });
        }
        if matches!(self.scenario.as_str(), "menu" | "stream") && (self.frames == 2 || self.frames == 3) {
            let hitbox = if self.scenario == "menu" { "menu:file" } else { "stream" };
            if let Some(rect) = self.view.hitboxes.get(hitbox) {
                let pos = rect.center();
                input.events.push(egui::Event::PointerMoved(pos));
                input.events.push(egui::Event::PointerButton {
                    pos,
                    button: egui::PointerButton::Primary,
                    pressed: self.frames == 2,
                    modifiers: egui::Modifiers::NONE,
                });
            }
        }
        if self.scenario == "menu-hover" {
            if let Some(rect) = self.view.hitboxes.get("menu:help") {
                input.events.push(egui::Event::PointerMoved(rect.center()));
            }
        }
    }
    fn ui(&mut self, ui: &mut egui::Ui, _: &mut eframe::Frame) {
        self.frames += 1;
        egui::CentralPanel::default()
            .frame(egui::Frame::NONE)
            .show(ui, |ui| {
                if let Some(view) = &mut self.virtual_view {
                    view.paint(ui);
                } else {
                    let actions = self.view.show(ui, &self.state, false);
                    assert!(!actions.contains(&Action::Close));
                }
            });
        if self.frames == 2 && self.scenario == "settings" {
            self.view.open_settings();
        }
        if self.frames == 2 && self.scenario == "adapters" {
            self.view.open_adapters();
        }
        if self.frames == 2 && self.scenario == "backups" { self.view.open_backups(); }
        if self.scenario == "stream" {
            self.state.stream_watch.set_visible(self.view.visible_stream.clone());
            self.state.stream_watch.poll(&mut self.active_stream);
            self.state.stream_watch.sampled_poll = self.active_stream.map(|generation| (generation, Instant::now()));
        }
        let screenshot = ui.ctx().input(|input| {
            input.events.iter().find_map(|event| {
                if let egui::Event::Screenshot { image, .. } = event {
                    Some(image.clone())
                } else {
                    None
                }
            })
        });
        if let Some(image) = screenshot {
            let bytes: Vec<u8> = image
                .pixels
                .iter()
                .flat_map(|pixel| pixel.to_srgba_unmultiplied())
                .collect();
            image::save_buffer(
                self.directory.join("window.png"),
                &bytes,
                image.size[0] as u32,
                image.size[1] as u32,
                image::ColorType::Rgba8,
            )
            .expect("rendered image");
            if self.virtual_view.is_some() {
                ui.ctx().send_viewport_cmd(egui::ViewportCommand::Close);
                return;
            }
            let layout = self.view.layout.expect("shell layout");
            let rectangle =
                |rect: egui::Rect| json!([rect.min.x, rect.min.y, rect.max.x, rect.max.y]);
            let value = json!({"scenario":self.scenario,"pixels":image.size,"pixelsPerPoint":ui.ctx().pixels_per_point(),
                "title":rectangle(layout.title),"toolbar":rectangle(layout.toolbar),"sidebar":rectangle(layout.sidebar),
                "boundary":rectangle(layout.boundary),"tabs":rectangle(layout.tabs),"content":rectangle(layout.content),"status":rectangle(layout.status),
                "hitboxes":self.view.hitboxes.iter().map(|(id,rect)| (id.clone(),rectangle(*rect))).collect::<serde_json::Map<_,_>>()});
            std::fs::write(
                self.directory.join("layout.json"),
                serde_json::to_vec_pretty(&value).unwrap(),
            )
            .expect("rendered layout");
            ui.ctx().send_viewport_cmd(egui::ViewportCommand::Close);
        } else if self.frames >= 20
            && self.started.elapsed() >= Duration::from_millis(500)
            && !self.requested
        {
            self.requested = true;
            ui.ctx()
                .send_viewport_cmd(egui::ViewportCommand::Screenshot(egui::UserData::default()));
        }
        if self.started.elapsed() > Duration::from_secs(15) {
            panic!("Native renderer did not return its frame");
        }
        ui.ctx().request_repaint_after(Duration::from_millis(20));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_support::{button, render};
    use egui::{pos2, vec2, Event, Rect};
    use serde_json::Value;

    struct Desktop {
        context: egui::Context,
        view: View,
        state: Status,
        labels: Vec<String>,
    }

    impl Desktop {
        fn new(state: Status) -> Self {
            let context = egui::Context::default();
            chrome::configure(&context);
            context.global_style_mut(|style| style.animation_time = 0.0);
            Self { view: View::new(&context), context, state, labels: Vec::new() }
        }

        fn frame(&mut self, events: Vec<Event>) -> Vec<Action> {
            let mut actions = Vec::new();
            let input = egui::RawInput {
                screen_rect: Some(Rect::from_min_size(egui::Pos2::ZERO, vec2(1100.0, 1200.0))),
                events,
                ..Default::default()
            };
            let output = render(&self.context, input, |ui| {
                egui::CentralPanel::default().frame(egui::Frame::NONE).show(ui, |ui| {
                    actions.extend(self.view.show(ui, &self.state, false));
                });
            });
            self.labels = output
                .shapes
                .into_iter()
                .filter_map(|shape| match shape.shape {
                    egui::Shape::Text(text) => Some(text.galley.job.text.clone()),
                    _ => None,
                })
                .collect();
            actions
        }

        fn click(&mut self, control: &str) -> Vec<Action> {
            self.frame(vec![]);
            let position = self.view.hitboxes[control].center();
            let mut actions = self.frame(vec![Event::PointerMoved(position), button(position, true)]);
            actions.extend(self.frame(vec![button(position, false)]));
            actions
        }
    }

    fn target(adapter: &str) -> Value {
        json!({"adapterId":adapter, "deviceId":"n4-test"})
    }

    #[test]
    fn device_commands_follow_selection_even_when_adapters_share_an_id() {
        let mut state = fixture(true);
        state.value["hostTransport"] = json!("usb");
        let mut other = fixture(false).value;
        other["settings"]["selectedAdapterId"] = json!("studio");
        other["settings"]["maxFps"] = json!(24);
        state.value["sessions"] = json!([other]);
        state.value["devices"]
            .as_array_mut()
            .unwrap()
            .insert(0, json!({"id":"n4-test","adapterId":"studio","displayName":"Studio USB"}));
        state.value["adapters"].as_array_mut().unwrap().push(json!({"id":"studio","available":true}));
        let mut app = Desktop::new(state);

        assert_eq!(app.click("disconnect"), [Action::Api("disconnect-device", target("mirabox"))]);
        assert!(app.click("device:studio:n4-test").is_empty());
        assert_eq!(app.click("connect"), [Action::Api("connect-device", target("studio"))]);
        assert_eq!(app.view.virtual_shortcut(&app.state.value), Some(target("studio")));
        assert_eq!(
            app.click("virtual-device"),
            [Action::VirtualDevice(json!({
                "adapterId":"studio","deviceId":"n4-test","displayName":"Studio USB"
            }))]
        );
        let tab_ids = ["tab:device", "settings", "adapters"];
        let tabs = tab_ids.map(|id| app.view.hitboxes[id]);
        app.frame(vec![Event::PointerMoved(tabs[1].center())]);
        assert_eq!(tab_ids.map(|id| app.view.hitboxes[id]), tabs);
        assert!(app.click("settings").is_empty());
        assert_eq!(
            app.click("save"),
            [Action::Api(
                "device-settings",
                json!({
                    "adapterId":"studio","deviceId":"n4-test","maxFps":24
                })
            )]
        );
        assert_eq!(
            app.click("keep-connected"),
            [Action::Api(
                "device-settings",
                json!({
                    "adapterId":"studio","deviceId":"n4-test","keepConnected":false
                })
            )]
        );
        assert!(app.click("adapters").is_empty());
        assert_eq!(app.click("virtual:studio"), [Action::Api("virtual-device", target("studio"))]);
        assert_eq!(app.click("discover:mirabox"), [Action::Api("discover", json!({"adapterId":"mirabox"}))]);
    }

    #[test]
    fn legacy_usb_pairing_is_an_explicit_choice_for_the_matching_adapter() {
        let mut state = fixture(false);
        state.value["devices"][0]["id"] = json!("n4-serial-new");
        state.value["legacyUsbPairing"] = json!(true);
        state.value["sessions"] = json!([{"legacyUsbPairing":true,"settings":{
            "selectedAdapterId":"other","identity":{"childSerial":"wrong"}
        }}]);
        let mut app = Desktop::new(state);
        assert_eq!(
            app.click("connect"),
            [Action::Api(
                "connect-device",
                json!({
                    "adapterId":"mirabox","deviceId":"n4-serial-new"
                })
            )]
        );
        assert!(!app.view.hitboxes.contains_key("reuse-wrong"));
        assert_eq!(
            app.click("reuse-HGMOCK000003"),
            [Action::Api(
                "connect-device",
                json!({
                    "adapterId":"mirabox","deviceId":"n4-serial-new","previousSerial":"HGMOCK000003"
                })
            )]
        );
    }

    #[test]
    fn usb_settings_keep_controller_and_performance_choices_independent() {
        let mut state = fixture(true);
        state.value["hostTransport"] = json!("usb");
        let mut app = Desktop::new(state);
        for enabled in [false, true] {
            assert_eq!(
                app.click("virtual-enabled"),
                [Action::Api("settings", json!({"virtualDeviceEnabled":enabled}))]
            );
            app.state.value["settings"]["virtualDeviceEnabled"] = json!(enabled);
            if !enabled {
                assert!(app.click("virtual-device").is_empty());
            }
        }
        app.state.autostart = Some(Ok(false));
        app.view.open_settings();
        assert!(app.click("apply-language").is_empty());
        assert!(app.click("language").is_empty());
        assert!(app.click("language:en").is_empty());
        assert!(app.view.hitboxes.contains_key("apply-language"));
        assert!(matches!(
            app.click("apply-language").as_slice(),
            [Action::SetLanguage(language)] if language.code == "en"
        ));
        for (control, interval) in
            [("fast-input-maximum", 0.125), ("fast-input-high", 4.0), ("fast-input-off", 50.0)]
        {
            assert_eq!(
                app.click(control),
                [Action::Api("settings", json!({"fastInputIntervalMs":interval}))]
            );
            app.state.value["settings"]["fastInputIntervalMs"] = json!(interval);
            assert!(app.click(control).is_empty());
        }
        for enabled in [true, false] {
            assert_eq!(app.click("autostart"), [Action::SetAutostart(enabled)]);
            app.state.autostart = Some(Ok(enabled));
        }
        assert_eq!(app.click("prepare"), [Action::PrepareHost]);
        for label in [tr!(virtual_usb_connection), tr!(virtual_device), tr!(virtual_device_scale)] {
            assert!(app.labels.iter().any(|text| text.contains(label)), "{label}");
        }
        app.state.value["settings"]["keepConnected"] = json!(false);
        app.state.value["deviceConnected"] = json!(false);
        app.state.value["hostConnected"] = json!(false);
        app.state.value["runtime"]["state"] = json!("waiting");
        assert_eq!(crate::ui::status(&app.state.value).0, tr!(disconnected));
    }

    #[test]
    fn opening_backups_lists_the_owner_once_and_export_requires_a_destination() {
        let mut state = fixture(true);
        state.value["devices"]
            .as_array_mut()
            .unwrap()
            .insert(0, json!({"adapterId":"studio","id":"n4-test"}));
        let mut app = Desktop::new(state);
        app.frame(vec![]);
        app.view.open_backups();
        assert_eq!(app.frame(vec![]), [Action::Api("backup-list", target("mirabox"))]);
        assert!(app.frame(vec![]).is_empty());
        let mut params = target("mirabox");
        for full in [false, true] {
            if full {
                assert!(app.click("backup-full").is_empty());
                params["includePluginFiles"] = json!(true);
            }
            assert_eq!(app.click("backup-create"), [Action::Api("backup-create", params.clone())]);
            assert_eq!(app.click("backup-external"), [Action::BackupElsewhere(params.clone())]);
        }
        app.state.value["backups"]["busy"] = json!(true);
        assert!(app.click("backup-create").is_empty());
    }

    #[test]
    fn a_visible_expanded_stream_card_subscribes_until_it_leaves_the_view() {
        let mut app = Desktop::new(fixture(true));
        app.frame(vec![]);
        assert_eq!(app.view.visible_stream, None);
        app.click("stream");
        app.frame(vec![]);
        assert_eq!(app.view.visible_stream, Some(target("mirabox")));
        app.state.value["warnings"] = json!(vec![json!({"code":"HOST_BUILD_UNTESTED"}); 60]);
        app.frame(vec![]);
        assert_eq!(app.view.visible_stream, None);
        app.state.value["warnings"] = json!([]);
        app.view.open_settings();
        app.frame(vec![]);
        assert_eq!(app.view.visible_stream, None);
    }

    #[test]
    fn before_discovery_the_shortcut_needs_one_target_and_menus_remain_available() {
        let mut state = fixture(false);
        state.value["devices"] = json!([]);
        let mut app = Desktop::new(state);
        assert_eq!(app.frame(vec![]), [Action::Api("discover", json!({"adapterId":"mirabox"}))]);
        assert_eq!(app.view.virtual_shortcut(&app.state.value), Some(target("mirabox")));
        app.state.value["settings"] = json!({});
        assert_eq!(app.view.virtual_shortcut(&app.state.value), Some(json!({"adapterId":"mirabox"})));
        app.state.value["adapters"].as_array_mut().unwrap().push(json!({"id":"studio","available":true}));
        assert_eq!(app.view.virtual_shortcut(&app.state.value), None);
        assert!(app.click("menu:file").is_empty());
        app.frame(vec![]);
        let width = app.view.hitboxes["menu:check-updates"].width();
        assert!((208.0..=260.0).contains(&width), "File menu width {width}");
        assert_eq!(app.click("menu:check-updates"), [Action::CheckUpdates]);
        assert!(app.click("menu:help").is_empty());
        assert!(app.click("menu:mirabox-support").is_empty());
        assert_eq!(app.click("check-adapters"), [Action::Api("check-adapters", json!({}))]);
    }

    #[test]
    fn package_confirmation_binds_the_reviewed_hash_and_trust_to_its_package_type() {
        let mut app = Desktop::new(fixture(false));
        app.state.review = json!({"path":"test.hga","packageHash":"reviewed","dlls":["vendor.dll"],"supportsPlatform":false});
        assert!(app.frame(vec![]).is_empty());
        assert!(app.click("trust-package").is_empty());
        assert_eq!(app.click("cancel-package"), [Action::DismissPackage]);
        app.state.review["supportsPlatform"] = json!(true);
        for profile in [false, true] {
            if profile {
                app.state.review["safety"] = json!("data-only");
                app.state.review["driver"] = json!("mirabox");
            }
            assert_eq!(
                app.click("trust-package"),
                [Action::Api(
                    "install-package",
                    json!({
                        "path":"test.hga","packageHash":"reviewed","acknowledgeExternalCode":!profile,"connect":profile
                    })
                )]
            );
        }
    }

    #[test]
    fn minimum_window_preserves_the_content_and_caption_in_both_window_modes() {
        let frame = Rect::from_min_size(pos2(10.0, 20.0), vec2(720.0, 500.0));
        for maximized in [false, true] {
            let layout = chrome::Layout::new(frame, maximized);
            assert_eq!(layout.workspace.left() == frame.left(), maximized);
            assert!(layout.title.bottom() < layout.toolbar.top());
            assert!(layout.sidebar.right() < layout.content.left());
            assert!(layout.tabs.bottom() < layout.content.top());
            assert!(layout.content.bottom() < layout.status.top());
            assert!(layout.content.width() >= 460.0 && layout.content.height() >= 360.0);
        }
    }
}

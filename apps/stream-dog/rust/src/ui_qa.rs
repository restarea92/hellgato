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
                state.error = "기기 연결이 끊겼습니다. USB 연결을 확인하세요.".into();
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
    use eframe::egui::vec2;
    fn draw(
        context: &egui::Context,
        view: &mut View,
        state: &Status,
        events: Vec<egui::Event>,
    ) -> Vec<Action> {
        let mut actions = Vec::new();
        let input = egui::RawInput {
            screen_rect: Some(egui::Rect::from_min_size(
                egui::Pos2::ZERO,
                vec2(960.0, 660.0),
            )),
            events,
            ..Default::default()
        };
        let mut output = context.run_ui(input, |ui| {
            egui::CentralPanel::default()
                .frame(egui::Frame::NONE)
                .show(ui, |ui| {
                    actions = view.show(ui, state, false);
                });
        });
        output.textures_delta.clear();
        actions
    }
    fn click(context: &egui::Context, view: &mut View, state: &Status, id: &str) -> Vec<Action> {
        let position = view.hitboxes[id].center();
        let event = |pressed| egui::Event::PointerButton {
            pos: position,
            button: egui::PointerButton::Primary,
            pressed,
            modifiers: egui::Modifiers::NONE,
        };
        draw(
            context,
            view,
            state,
            vec![egui::Event::PointerMoved(position), event(true)],
        );
        draw(context, view, state, vec![event(false)])
    }
    #[test]
    fn visible_stream_expires_a_late_poll_and_accepts_a_fresh_one() {
        let mut state = fixture(true);
        let device = state.value["devices"][0].clone();
        let target = json!({"adapterId":"mirabox","deviceId":"n4-test"});
        let watch = &mut state.stream_watch;
        watch.set_visible(Some(target.clone()));
        let mut active = None;
        assert_eq!(watch.poll(&mut active), Some(target.clone()));

        state.value["streamLatencyValidForMs"] = json!(200);
        let started = Instant::now() - Duration::from_millis(250);
        watch.sampled_poll = active.map(|generation| (generation, started));
        watch.set_visible(Some(target));
        assert_eq!(watch.latency_for(&device, &state.value), None);

        watch.sampled_poll = active.map(|generation| (generation, Instant::now()));
        state.value["streamLatencyValidForMs"] = json!(1000);
        assert_eq!(watch.latency_for(&device, &state.value), Some(12.4));
        state.value["streamLatencyValidForMs"] = json!(null);
        assert_eq!(watch.latency_for(&device, &state.value), None);
    }
    #[test]
    fn stream_latency_requires_an_expanded_visible_device_section() {
        let context = egui::Context::default();
        chrome::configure(&context);
        context.global_style_mut(|style| style.animation_time = 0.0);
        let mut view = View::new(&context);
        let mut state = fixture(true);
        for _ in 0..3 { draw(&context, &mut view, &state, vec![]); }
        assert!(view.visible_stream.is_none());

        click(&context, &mut view, &state, "stream");
        draw(&context, &mut view, &state, vec![]);
        let target = json!({"adapterId":"mirabox","deviceId":"n4-test"});
        assert_eq!(view.visible_stream.as_ref(), Some(&target));
        state.stream_watch.set_visible(view.visible_stream.clone());
        let mut active = None;
        assert_eq!(state.stream_watch.poll(&mut active), Some(target.clone()));
        state.stream_watch.sampled_poll = active.map(|generation| (generation, Instant::now()));
        assert_eq!(state.stream_watch.latency_for(&state.value["devices"][0], &state.value), Some(12.4));

        // A tall connection card pushes the still-expanded Stream section below the viewport.
        state.value["warnings"] = json!(vec![json!({"code":"HOST_BUILD_UNTESTED"}); 60]);
        draw(&context, &mut view, &state, vec![]);
        assert!(view.visible_stream.is_none());
        state.stream_watch.set_visible(None);
        assert_eq!(state.stream_watch.latency_for(&state.value["devices"][0], &state.value), None);
        // Reopening before the next poll must still end the earlier measurement once.
        state.stream_watch.set_visible(Some(target.clone()));
        assert_eq!(state.stream_watch.poll(&mut active), Some(json!({})));
        assert_eq!(state.stream_watch.poll(&mut active), Some(target));
        assert_eq!(state.stream_watch.latency_for(&state.value["devices"][0], &state.value), None);

        view.open_settings();
        draw(&context, &mut view, &state, vec![]);
        assert!(view.visible_stream.is_none());
        state.stream_watch.set_visible(None);
        assert_eq!(state.stream_watch.poll(&mut active), Some(json!({})));
        assert_eq!(state.stream_watch.poll(&mut active), None);
    }
    #[test]
    fn virtual_shortcut_and_adapter_card_follow_the_selected_device() {
        let context = egui::Context::default();
        chrome::configure(&context);
        let mut view = View::new(&context);
        let mut state = fixture(true);
        let mut second = state.value["devices"][0].clone();
        second["id"] = json!("second");
        let devices = state.value["devices"].as_array_mut().unwrap();
        devices.push(second.clone());
        second["adapterId"] = json!("external");
        devices.push(second);
        let expected = json!({"adapterId":"mirabox","deviceId":"second"});
        for _ in 0..3 { draw(&context, &mut view, &state, vec![]); }
        click(&context, &mut view, &state, "device:external:second");
        assert_eq!(view.virtual_shortcut(&state.value), Some(json!({"adapterId":"external","deviceId":"second"})));
        click(&context, &mut view, &state, "device:mirabox:second");
        assert_eq!(view.virtual_shortcut(&state.value), Some(expected.clone()));
        view.open_adapters();
        for _ in 0..3 { draw(&context, &mut view, &state, vec![]); }
        assert_eq!(click(&context, &mut view, &state, "virtual:mirabox"),
                   vec![Action::Api("virtual-device", expected)]);
    }
    #[test]
    fn virtual_shortcut_before_discovery_uses_only_an_unambiguous_adapter() {
        let context = egui::Context::default();
        chrome::configure(&context);
        let view = View::new(&context);
        let mut state = fixture(false).value;
        assert_eq!(view.virtual_shortcut(&state), Some(json!({"adapterId":"mirabox","deviceId":"n4-test"})));
        state["settings"] = json!({});
        state["devices"] = json!([]);
        assert_eq!(view.virtual_shortcut(&state), Some(json!({"adapterId":"mirabox"})));
        state["adapters"].as_array_mut().unwrap().push(json!({"id":"external","available":true}));
        assert_eq!(view.virtual_shortcut(&state), None);
    }
    #[test]
    fn update_check_is_available_from_the_file_menu_with_no_device_connected() {
        let context = egui::Context::default();
        chrome::configure(&context);
        let mut view = View::new(&context);
        let state = fixture(false);
        for _ in 0..3 {
            assert!(draw(&context, &mut view, &state, vec![]).is_empty());
        }
        assert!(click(&context, &mut view, &state, "menu:file").is_empty());
        draw(&context, &mut view, &state, vec![]);
        assert_eq!(
            click(&context, &mut view, &state, "menu:check-updates"),
            vec![Action::CheckUpdates]
        );
    }
    #[test]
    fn help_opens_mirabox_support_before_device_discovery() {
        let context = egui::Context::default();
        chrome::configure(&context);
        let mut view = View::new(&context);
        let mut state = fixture(false);
        state.value["devices"] = json!([]);
        for _ in 0..3 {
            draw(&context, &mut view, &state, vec![]);
        }
        assert!(!view.hitboxes.contains_key("check-adapters"));
        assert!(click(&context, &mut view, &state, "menu:help").is_empty());
        draw(&context, &mut view, &state, vec![]);
        assert!(click(&context, &mut view, &state, "menu:mirabox-support").is_empty());
        draw(&context, &mut view, &state, vec![]);
        assert!(view.hitboxes.contains_key("check-adapters"));
    }
    #[test]
    fn virtual_use_is_independent_of_visibility_and_offline_retention() {
        let context = egui::Context::default();
        chrome::configure(&context);
        let mut view = View::new(&context);
        let mut state = fixture(true);
        for _ in 0..3 { draw(&context, &mut view, &state, vec![]); }
        assert!(view.hitboxes["virtual-enabled"].bottom() <= view.hitboxes["virtual-device"].top());
        assert_eq!(click(&context, &mut view, &state, "virtual-enabled"), vec![Action::Api("settings", json!({"virtualDeviceEnabled":false}))]);
        state.value["settings"]["virtualDeviceEnabled"] = json!(false);
        draw(&context, &mut view, &state, vec![]);
        assert!(click(&context, &mut view, &state, "virtual-device").is_empty());
        assert_eq!(click(&context, &mut view, &state, "virtual-enabled"), vec![Action::Api("settings", json!({"virtualDeviceEnabled":true}))]);
        click(&context, &mut view, &state, "settings");
        for _ in 0..3 { draw(&context, &mut view, &state, vec![]); }
        assert_eq!(click(&context, &mut view, &state, "keep-connected"), vec![Action::Api("device-settings", json!({"adapterId":"mirabox","deviceId":"n4-test","keepConnected":false}))]);
        state.value["settings"]["keepConnected"] = json!(false);
        state.value["deviceConnected"] = json!(false);
        state.value["hostConnected"] = json!(false);
        state.value["runtime"]["state"] = json!("waiting");
        assert_eq!(crate::ui::status(&state.value).0, "연결 안 됨");
    }
    #[test]
    fn choosing_a_legacy_pairing_identifies_both_devices() {
        let context = egui::Context::default();
        chrome::configure(&context);
        let mut view = View::new(&context);
        let mut state = fixture(false);
        let device_id = format!("n4-serial-{}", "b".repeat(64));
        let previous_id = format!("n4-{}", "a".repeat(64));
        state.value["hostTransport"] = json!("usb");
        state.value["devices"][0]["id"] = json!(device_id);
        state.value["settings"]["selectedDeviceId"] = json!(previous_id);
        state.value["legacyUsbPairing"] = json!(true);
        for _ in 0..3 {
            draw(&context, &mut view, &state, vec![]);
        }
        assert_eq!(
            click(&context, &mut view, &state, "reuse-HGMOCK000003"),
            vec![Action::Api("connect-device", json!({
                "adapterId":"mirabox", "deviceId":device_id, "previousSerial":"HGMOCK000003"
            }))]
        );
        assert_eq!(
            click(&context, &mut view, &state, "connect"),
            vec![Action::Api("connect-device", json!({"adapterId":"mirabox","deviceId":device_id}))]
        );
    }
    #[test]
    fn usb_connection_preserves_existing_controller_and_performance_controls() {
        let context = egui::Context::default();
        chrome::configure(&context);
        let mut view = View::new(&context);
        let mut state = fixture(false);
        state.value["hostTransport"] = json!("usb");
        assert_eq!(state.value["settings"]["virtualDeviceEnabled"], true);
        for _ in 0..3 {
            draw(&context, &mut view, &state, vec![]);
        }
        assert!(view.hitboxes.contains_key("virtual-enabled"));
        assert!(view.hitboxes.contains_key("virtual-device"));
        assert_eq!(
            click(&context, &mut view, &state, "connect"),
            vec![Action::Api("connect-device", json!({"adapterId":"mirabox","deviceId":"n4-test"}))]
        );

        view.open_settings();
        draw(&context, &mut view, &state, vec![]);
        let output = context.run_ui(egui::RawInput::default(), |ui| {
            egui::CentralPanel::default().frame(egui::Frame::NONE).show(ui, |ui| {
                view.show(ui, &state, false);
            });
        });
        let labels: Vec<_> = output.shapes.iter().filter_map(|shape| {
            if let egui::Shape::Text(text) = &shape.shape {
                Some(text.galley.job.text.as_str())
            } else {
                None
            }
        }).collect();
        assert!(labels.iter().any(|label| label.contains("Windows 가상 USB")));
        assert!(labels.contains(&"가상 기기"));
        assert!(labels.contains(&"크기"));
        assert!(view.hitboxes.contains_key("virtual-enabled"));
        assert!(view.hitboxes.contains_key("keep-connected"));
        assert!(view.hitboxes.contains_key("fast-input-maximum"));
        assert!(view.hitboxes.contains_key("fast-input-high"));
        assert!(view.hitboxes.contains_key("fast-input-off"));

        view.open_adapters();
        draw(&context, &mut view, &state, vec![]);
        assert!(view.hitboxes.contains_key("discover:mirabox"));
        assert!(view.hitboxes.contains_key("virtual:mirabox"));
    }
    #[test]
    fn performance_modes_apply_the_three_presets() {
        let context = egui::Context::default();
        chrome::configure(&context);
        let mut view = View::new(&context);
        let mut state = fixture(true);
        draw(&context, &mut view, &state, vec![]);
        view.open_settings();
        draw(&context, &mut view, &state, vec![]);
        assert!(view.hitboxes["virtual-enabled"].bottom() < view.hitboxes["fast-input-maximum"].top());
        assert!(view.hitboxes["fast-input-off"].bottom() < view.hitboxes["fps"].top());
        assert!(click(&context, &mut view, &state, "fast-input-high").is_empty());
        for (id, interval) in [("fast-input-maximum", 0.125), ("fast-input-high", 4.0), ("fast-input-off", 50.0)] {
            assert_eq!(
                click(&context, &mut view, &state, id),
                vec![Action::Api("settings", json!({"fastInputIntervalMs": interval}))]
            );
            state.value["settings"]["fastInputIntervalMs"] = json!(interval);
            draw(&context, &mut view, &state, vec![]);
            assert!(click(&context, &mut view, &state, id).is_empty());
        }
    }
    #[test]
    fn windows_startup_checkbox_updates_the_shortcut_preference() {
        let context = egui::Context::default();
        chrome::configure(&context);
        let mut view = View::new(&context);
        let mut state = fixture(true);
        state.autostart = Some(Ok(false));
        for _ in 0..3 {
            draw(&context, &mut view, &state, vec![]);
        }
        view.open_settings();
        draw(&context, &mut view, &state, vec![]);
        assert_eq!(click(&context, &mut view, &state, "autostart"), vec![Action::SetAutostart(true)]);
        state.autostart = Some(Ok(true));
        assert_eq!(click(&context, &mut view, &state, "autostart"), vec![Action::SetAutostart(false)]);
    }
    #[test]
    fn backups_use_the_selected_device_and_keep_export_explicit() {
        let context=egui::Context::default();chrome::configure(&context);
        let mut view = View::new(&context);
        let mut state = fixture(false);
        state.value["devices"].as_array_mut().unwrap().insert(
            0,
            json!({"id":"n4-test","adapterId":"other","displayName":"Other adapter"}),
        );
        for _ in 0..3 { draw(&context,&mut view,&state,vec![]); }
        view.open_backups();
        let actions=draw(&context,&mut view,&state,vec![]);
        assert!(actions.iter().any(|action| matches!(action,Action::Api("backup-list",_))));
        state.value["backups"]=json!({"serial":"HGMOCK000003","entries":[],"busy":false});
        draw(&context,&mut view,&state,vec![]);
        assert_eq!(click(&context,&mut view,&state,"backup-create"),vec![Action::Api("backup-create",json!({"adapterId":"mirabox","deviceId":"n4-test"}))]);
        assert_eq!(click(&context,&mut view,&state,"backup-external"),vec![Action::BackupElsewhere(json!({"adapterId":"mirabox","deviceId":"n4-test"}))]);
        assert!(click(&context, &mut view, &state, "backup-full").is_empty());
        let full = json!({"adapterId":"mirabox","deviceId":"n4-test","includePluginFiles":true});
        assert_eq!(click(&context, &mut view, &state, "backup-create"), vec![Action::Api("backup-create", full.clone())]);
        assert_eq!(click(&context, &mut view, &state, "backup-external"), vec![Action::BackupElsewhere(full)]);
    }
    #[test]
    fn connect_disconnect_and_settings_use_the_rendered_controls() {
        let context = egui::Context::default();
        chrome::configure(&context);
        let mut view = View::new(&context);
        let mut state = fixture(false);
        for _ in 0..3 {
            draw(&context, &mut view, &state, vec![]);
        }
        let actions = click(&context, &mut view, &state, "connect");
        assert_eq!(
            actions,
            vec![Action::Api(
                "connect-device",
                json!({"adapterId":"mirabox","deviceId":"n4-test"})
            )]
        );
        state = fixture(true);
        draw(&context, &mut view, &state, vec![]);
        assert_eq!(
            click(&context, &mut view, &state, "disconnect"),
            vec![Action::Api(
                "disconnect-device",
                json!({"adapterId":"mirabox","deviceId":"n4-test"})
            )]
        );
        let tabs_before = [
            view.hitboxes["tab:device"],
            view.hitboxes["settings"],
            view.hitboxes["adapters"],
        ];
        let pointer = view.hitboxes["adapters"].center();
        draw(
            &context,
            &mut view,
            &state,
            vec![egui::Event::PointerMoved(pointer)],
        );
        assert_eq!(
            tabs_before,
            [
                view.hitboxes["tab:device"],
                view.hitboxes["settings"],
                view.hitboxes["adapters"]
            ]
        );
        click(&context, &mut view, &state, "adapters");
        draw(&context, &mut view, &state, vec![]);
        assert!(view.hitboxes.contains_key("check-adapters"));
        assert!(!view.hitboxes.contains_key("disconnect"));
        click(&context, &mut view, &state, "settings");
        draw(&context, &mut view, &state, vec![]);
        draw(&context,&mut view,&state,vec![egui::Event::PointerMoved(egui::pos2(600.0,400.0)),egui::Event::MouseWheel{unit:egui::MouseWheelUnit::Point,delta:vec2(0.0,-250.0),phase:egui::TouchPhase::Move,modifiers:egui::Modifiers::NONE}]);
        for _ in 0..20{draw(&context,&mut view,&state,vec![]);}
        assert_eq!(
            click(&context, &mut view, &state, "save"),
            vec![Action::Api(
                "device-settings",
                json!({"adapterId":"mirabox","deviceId":"n4-test","maxFps":60})
            )]
        );
    }
    #[test]
    fn minimum_size_and_maximized_layout_keep_regions_separate() {
        for size in [vec2(720.0, 500.0), vec2(960.0, 660.0), vec2(1256.0, 718.0)] {
            for maximized in [false, true] {
                let rect = egui::Rect::from_min_size(egui::Pos2::ZERO, size);
                let layout = chrome::Layout::new(rect, maximized);
                assert_eq!(layout.boundary.width(), 3.0);
                assert_eq!(layout.sidebar.width(), 244.0);
                assert_eq!(layout.title.height(), 34.0);
                assert_eq!(layout.status.height(), 28.0);
                assert!(layout.content.width() >= 460.0 && layout.content.height() >= 360.0);
                assert!(layout.content.bottom() < layout.status.top());
                let inset = if maximized { 0.0 } else { 4.0 };
                assert_eq!(layout.workspace.left() - layout.frame.left(), inset);
                assert_eq!(layout.frame.right() - layout.workspace.right(), inset);
                assert_eq!(layout.frame.bottom() - layout.status.bottom(), inset);
                assert_eq!(layout.toolbar.left(), layout.status.left());
            }
        }
    }
    #[test]
    fn an_external_dll_package_requires_the_explicit_confirmation_control() {
        let context = egui::Context::default();
        chrome::configure(&context);
        let mut view = View::new(&context);
        let mut state = fixture(false);
        state.review = json!({"id":"external","name":"External","version":"1.0.0","path":"C:/example.hga","packageHash":"reviewed-hash","supportsPlatform":true,"entry":{"command":"worker.exe","args":[]},"warning":"外部 DLL · 안전성 미확인","dlls":["vendor/transport.dll"]});
        for _ in 0..3 {
            draw(&context, &mut view, &state, vec![]);
        }
        let actions = click(&context, &mut view, &state, "trust-package");
        assert_eq!(
            actions,
            vec![Action::Api(
                "install-package",
                json!({"path":"C:/example.hga","packageHash":"reviewed-hash","acknowledgeExternalCode":true,"connect":false})
            )]
        );
        state.review["supportsPlatform"] = json!(false);
        draw(&context, &mut view, &state, vec![]);
        assert!(click(&context, &mut view, &state, "trust-package").is_empty());
    }
}

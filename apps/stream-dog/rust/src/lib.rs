#[macro_use]
pub mod i18n;

pub mod bundle;
mod autostart;
pub mod http;
pub mod tray;
pub mod chrome;
pub mod process;
pub mod backend;
#[cfg(windows)]
mod hid_arrival;
mod update;
pub mod ui;
pub mod smoke;
pub mod ui_qa;
pub mod virtual_device;
mod virtual_device_window;

#[cfg(test)]
#[path = "../../../../test/support/directory.rs"]
mod directory;

#[cfg(test)]
mod test_support {
    use eframe::egui;

    pub fn render(
        context: &egui::Context,
        input: egui::RawInput,
        draw: impl FnMut(&mut egui::Ui),
    ) -> egui::FullOutput {
        let mut output = context.run_ui(input, draw);
        output.textures_delta.clear();
        output
    }

    pub fn button(pos: egui::Pos2, pressed: bool) -> egui::Event {
        egui::Event::PointerButton {
            pos,
            button: egui::PointerButton::Primary,
            pressed,
            modifiers: egui::Modifiers::NONE,
        }
    }
}

use eframe::egui;
use serde::Deserialize;
use std::{
    fs,
    path::{Path, PathBuf},
    process::Command,
    sync::mpsc::{self, Receiver, TryRecvError},
};

#[derive(Deserialize)]
struct Release {
    version: String,
    sha256: String,
    size: u64,
}

#[derive(Deserialize)]
struct CheckResult {
    update: Option<Release>,
}

#[derive(Deserialize)]
struct DownloadResult {
    installer: PathBuf,
}

enum ResultMessage {
    Checked(Option<Release>),
    InstallerClosed,
}

#[derive(Clone, Copy)]
enum UpdateError {
    CheckFailed,
    DownloadFailed,
    Interrupted,
    #[cfg(windows)]
    InstallerStartFailed,
    #[cfg(windows)]
    InstallationIncomplete,
    #[cfg(not(windows))]
    InstallationUnsupported,
}

impl UpdateError {
    fn message(self) -> &'static str {
        match self {
            Self::CheckFailed => tr!(update_check_failed),
            Self::DownloadFailed => tr!(update_download_failed),
            Self::Interrupted => tr!(update_interrupted),
            #[cfg(windows)]
            Self::InstallerStartFailed => tr!(update_installer_start_failed),
            #[cfg(windows)]
            Self::InstallationIncomplete => tr!(update_installation_incomplete),
            #[cfg(not(windows))]
            Self::InstallationUnsupported => tr!(update_installation_windows),
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum CheckSource {
    Startup,
    Manual,
}

enum State {
    Idle,
    Checking(CheckSource),
    Latest,
    Available(Release),
    Installing,
    Failed(UpdateError),
}

enum DialogAction {
    None,
    Install,
    Dismiss,
}

pub(crate) struct Updater {
    bundle: PathBuf,
    downloads: PathBuf,
    state: State,
    result: Option<Receiver<Result<ResultMessage, UpdateError>>>,
}

impl Updater {
    pub(crate) fn new(bundle: PathBuf, downloads: PathBuf) -> Self {
        Self {
            bundle,
            downloads,
            state: State::Idle,
            result: None,
        }
    }

    pub(crate) fn check(&mut self, context: &egui::Context, source: CheckSource) {
        if let State::Checking(active_source) = &mut self.state {
            if source == CheckSource::Manual {
                *active_source = source;
            }
            return;
        }
        if !matches!(self.state, State::Idle) {
            return;
        }
        self.state = State::Checking(source);
        self.start(context, check_release);
    }

    fn install(&mut self, context: &egui::Context, release: Release) {
        let downloads = self.downloads.clone();
        self.state = State::Installing;
        self.start(context, move |worker| {
            let download: DownloadResult = run(worker
                .arg("download")
                .arg(&release.version)
                .arg(&release.sha256)
                .arg(release.size.to_string())
                .arg(&downloads))
            .ok_or(UpdateError::DownloadFailed)?;
            let closed = run_installer(&download.installer);
            let _ = fs::remove_file(&download.installer);
            if let Some(directory) = download
                .installer
                .parent()
                .filter(|path| *path != downloads)
            {
                let _ = fs::remove_dir(directory);
            }
            closed?;
            Ok(ResultMessage::InstallerClosed)
        });
    }

    fn start(
        &mut self,
        context: &egui::Context,
        operation: impl FnOnce(&mut Command) -> Result<ResultMessage, UpdateError> + Send + 'static,
    ) {
        let bundle = self.bundle.clone();
        let context = context.clone();
        let (sender, receiver) = mpsc::channel();
        self.result = Some(receiver);
        std::thread::spawn(move || {
            let mut worker = Command::new(bundle.join("node/node.exe"));
            worker
                .arg(bundle.join("runtime/frame-update.mjs"))
                .current_dir(bundle)
                .env_remove("NODE_OPTIONS")
                .env_remove("NODE_PATH");
            #[cfg(windows)]
            {
                use std::os::windows::process::CommandExt;
                use windows_sys::Win32::System::Threading::CREATE_NO_WINDOW;
                worker.creation_flags(CREATE_NO_WINDOW);
            }
            let _ = sender.send(operation(&mut worker));
            context.request_repaint();
        });
    }

    pub(crate) fn poll(&mut self, notify: impl FnOnce(&str)) {
        let Some(receiver) = &self.result else { return };
        let result = match receiver.try_recv() {
            Ok(result) => result,
            Err(TryRecvError::Empty) => return,
            Err(TryRecvError::Disconnected) => Err(UpdateError::Interrupted),
        };
        self.result = None;
        self.state = match result {
            Ok(ResultMessage::Checked(update)) => match (&self.state, update) {
                (State::Checking(source), Some(release)) => {
                    if *source == CheckSource::Startup {
                        notify(&release.version);
                    }
                    State::Available(release)
                }
                (State::Checking(CheckSource::Manual), None) => State::Latest,
                _ => State::Idle,
            },
            Ok(ResultMessage::InstallerClosed) => State::Idle,
            Err(_) if matches!(self.state, State::Checking(CheckSource::Startup)) => State::Idle,
            Err(error) => State::Failed(error),
        };
    }

    pub(crate) fn show(&mut self, context: &egui::Context, window_visible: bool) {
        if !window_visible {
            return;
        }
        if matches!(
            self.state,
            State::Idle | State::Checking(CheckSource::Startup)
        ) {
            return;
        }
        let frame = egui::Frame::new()
            .fill(crate::chrome::WORKSPACE)
            .stroke(egui::Stroke::new(1.0, crate::chrome::SHELL))
            .corner_radius(14)
            .inner_margin(28);
        let dialog = egui::Modal::new(egui::Id::new("stream-dog-update"))
            .backdrop_color(egui::Color32::from_black_alpha(178))
            .frame(frame)
            .show(context, |ui| {
                ui.set_width((context.content_rect().width() - 88.0).clamp(240.0, 400.0));
                ui.spacing_mut().item_spacing.y = 12.0;
                ui.vertical_centered(|ui| self.dialog_contents(ui)).inner
            });
        if matches!(dialog.inner, DialogAction::Install) {
            if let State::Available(release) = std::mem::replace(&mut self.state, State::Idle) {
                self.install(context, release);
            }
        } else if !matches!(self.state, State::Checking(_) | State::Installing)
            && (matches!(dialog.inner, DialogAction::Dismiss) || dialog.should_close())
        {
            self.state = State::Idle;
        }
    }

    fn dialog_contents(&self, ui: &mut egui::Ui) -> DialogAction {
        use crate::chrome::{ERROR, MUTED, SUCCESS};
        use egui::{vec2, RichText};
        let available = matches!(self.state, State::Available(_));
        let accent = egui::Color32::from_rgb(154, 201, 255);
        let color = match self.state {
            State::Latest => SUCCESS,
            State::Failed(_) => ERROR,
            _ => accent,
        };
        if matches!(self.state, State::Checking(_) | State::Installing) {
            ui.add(egui::Spinner::new().size(38.0).color(color));
        } else {
            let (rect, _) = ui.allocate_exact_size(vec2(52.0, 52.0), egui::Sense::hover());
            let center = rect.center();
            let painter = ui.painter();
            painter.circle_filled(center, 26.0, color.gamma_multiply(0.14));
            let line = |a, b| painter.line_segment([center + a, center + b], egui::Stroke::new(3.0, color));
            if available {
                line(vec2(0.0, -12.0), vec2(0.0, 5.0));
                line(vec2(-8.0, -3.0), vec2(0.0, 5.0));
                line(vec2(8.0, -3.0), vec2(0.0, 5.0));
                line(vec2(-11.0, 11.0), vec2(11.0, 11.0));
            } else if matches!(self.state, State::Latest) {
                line(vec2(-11.0, 0.0), vec2(-3.0, 8.0));
                line(vec2(-3.0, 8.0), vec2(12.0, -8.0));
            } else {
                line(vec2(0.0, -12.0), vec2(0.0, 3.0));
                painter.circle_filled(center + vec2(0.0, 10.0), 2.0, color);
            }
        }
        ui.label(RichText::new(tr!(update_title)).size(22.0).strong());
        let message = match &self.state {
            State::Checking(_) => tr!(update_checking),
            State::Latest => tr!(update_latest),
            State::Available(_) => tr!(update_available),
            State::Installing => tr!(update_preparing_installer),
            State::Failed(error) => error.message(),
            State::Idle => return DialogAction::None,
        };
        ui.label(RichText::new(message).size(16.0));
        match &self.state {
            State::Latest => {
                ui.colored_label(MUTED, concat!("Hellgato Stream Dog  v", env!("CARGO_PKG_VERSION")));
            }
            State::Available(release) => {
                ui.colored_label(accent, tr!(update_new_version, version = release.version));
                ui.colored_label(MUTED, tr!(update_apps_close));
            }
            State::Checking(_) | State::Installing => return DialogAction::None,
            _ => {}
        }
        ui.add_space(6.0);
        let button = |label: &str| egui::Button::new(RichText::new(label.to_owned()).size(15.0))
            .min_size(vec2(160.0, 40.0))
            .corner_radius(7);
        if available {
            if crate::chrome::primary_button(ui, button(tr!(update_install))).clicked() {
                return DialogAction::Install;
            }
            if ui.add(button(tr!(update_later)).frame(false)).clicked() {
                return DialogAction::Dismiss;
            }
        } else if crate::chrome::primary_button(ui, button(tr!(ok))).clicked() {
            return DialogAction::Dismiss;
        }
        DialogAction::None
    }
}

fn check_release(worker: &mut Command) -> Result<ResultMessage, UpdateError> {
    let check: CheckResult = run(worker.arg("check").arg(env!("CARGO_PKG_VERSION")))
        .ok_or(UpdateError::CheckFailed)?;
    Ok(ResultMessage::Checked(check.update))
}

fn run<T: for<'de> Deserialize<'de>>(command: &mut Command) -> Option<T> {
    let output = command.output().ok()?;
    if !output.status.success() {
        return None;
    }
    serde_json::from_slice(&output.stdout).ok()
}

#[cfg(windows)]
fn run_installer(path: &Path) -> Result<(), UpdateError> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::{
        Foundation::{CloseHandle, WAIT_OBJECT_0},
        System::Threading::{GetExitCodeProcess, WaitForSingleObject, INFINITE},
        UI::{
            Shell::{
                ShellExecuteExW, SEE_MASK_NOASYNC, SEE_MASK_NOCLOSEPROCESS, SHELLEXECUTEINFOW,
            },
            WindowsAndMessaging::SW_SHOWNORMAL,
        },
    };

    let installer: Vec<_> = path.as_os_str().encode_wide().chain(Some(0)).collect();
    // Inno Setup needs the caller's token to run its per-user upgrade steps.
    let verb: Vec<_> = "open".encode_utf16().chain(Some(0)).collect();
    let mut request = SHELLEXECUTEINFOW {
        cbSize: std::mem::size_of::<SHELLEXECUTEINFOW>() as u32,
        fMask: SEE_MASK_NOCLOSEPROCESS | SEE_MASK_NOASYNC,
        lpVerb: verb.as_ptr(),
        lpFile: installer.as_ptr(),
        nShow: SW_SHOWNORMAL,
        ..Default::default()
    };
    unsafe {
        if ShellExecuteExW(&mut request) == 0 || request.hProcess.is_null() {
            return Err(UpdateError::InstallerStartFailed);
        }
        let wait = WaitForSingleObject(request.hProcess, INFINITE);
        let mut code = 1;
        let read = GetExitCodeProcess(request.hProcess, &mut code);
        CloseHandle(request.hProcess);
        if wait != WAIT_OBJECT_0 || read == 0 || code != 0 {
            return Err(UpdateError::InstallationIncomplete);
        }
    }
    Ok(())
}

#[cfg(not(windows))]
fn run_installer(_: &Path) -> Result<(), UpdateError> {
    Err(UpdateError::InstallationUnsupported)
}

#[cfg(test)]
mod tests {
    use super::*;
    use CheckSource::{Manual, Startup};

    fn pending(
        directory: &Path,
        source: CheckSource,
    ) -> (Updater, mpsc::Sender<Result<ResultMessage, UpdateError>>) {
        let mut updater = Updater::new(PathBuf::new(), directory.to_owned());
        let (sender, receiver) = mpsc::channel();
        updater.state = State::Checking(source);
        updater.result = Some(receiver);
        (updater, sender)
    }

    fn modal_visible(updater: &mut Updater, visible: bool) -> bool {
        let context = egui::Context::default();
        crate::test_support::render(&context, Default::default(), |ui| updater.show(ui.ctx(), visible));
        context.memory(|memory| memory.top_modal_layer().is_some())
    }

    #[test]
    fn manual_checks_report_completion_and_take_over_the_pending_startup_worker() {
        for manual in [false, true] {
            for error in [None, Some(UpdateError::CheckFailed)] {
                let (mut updater, worker) = pending(Path::new(""), Startup);
                assert!(!modal_visible(&mut updater, true));
                if manual {
                    updater.check(&egui::Context::default(), Manual);
                    assert!(modal_visible(&mut updater, true));
                }
                worker
                    .send(match error {
                        None => Ok(ResultMessage::Checked(None)),
                        Some(error) => Err(error),
                    })
                    .unwrap();
                updater.poll(|_| panic!("Unexpected notification"));
                assert!(matches!(
                    (manual, error, &updater.state),
                    (false, _, State::Idle)
                        | (true, None, State::Latest)
                        | (
                            true,
                            Some(UpdateError::CheckFailed),
                            State::Failed(UpdateError::CheckFailed)
                        )
                ));
                assert_eq!(modal_visible(&mut updater, true), manual);
            }
        }
    }

    #[test]
    fn each_launch_notifies_once_and_keeps_the_offer_until_visible() {
        let temp = crate::directory::Directory::new();
        for source in [Startup, Startup, Manual] {
            let (mut updater, worker) = pending(&temp.0, source);
            let release = Release { version: "2.0".into(), sha256: "a".repeat(64), size: 10 };
            worker.send(Ok(ResultMessage::Checked(Some(release)))).unwrap();
            let mut notified = None;
            updater.poll(|version| notified = Some(version.to_owned()));
            assert_eq!(notified.as_deref(), (source == Startup).then_some("2.0"));
            updater.poll(|_| panic!("Duplicate notification"));
            assert!(!modal_visible(&mut updater, false));
            assert!(modal_visible(&mut updater, true));
        }
    }
}

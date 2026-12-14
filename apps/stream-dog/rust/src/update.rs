use eframe::egui;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::{
    fs, io,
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
    Found(Release, CheckSource),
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
        if let State::Checking(active_source) | State::Found(_, active_source) = &mut self.state {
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

    pub(crate) fn poll(&mut self) {
        let Some(receiver) = &self.result else { return };
        let result = match receiver.try_recv() {
            Ok(result) => result,
            Err(TryRecvError::Empty) => return,
            Err(TryRecvError::Disconnected) => Err(UpdateError::Interrupted),
        };
        self.result = None;
        self.state = match result {
            Ok(ResultMessage::Checked(update)) => match (&self.state, update) {
                (State::Checking(source), Some(release)) => State::Found(release, *source),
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
        self.state = match std::mem::replace(&mut self.state, State::Idle) {
            State::Found(release, source) => {
                if record_prompt(&self.downloads, &release.version) || source == CheckSource::Manual
                {
                    State::Available(release)
                } else {
                    State::Idle
                }
            }
            state => state,
        };
        if matches!(
            self.state,
            State::Idle | State::Checking(CheckSource::Startup)
        ) {
            return;
        }
        let dialog = egui::Modal::new(egui::Id::new("stream-dog-update")).show(context, |ui| {
            ui.heading(tr!(update_title));
            match &self.state {
                State::Checking(_) => {
                    ui.spinner();
                    ui.label(tr!(update_checking));
                    DialogAction::None
                }
                State::Latest => {
                    ui.label(tr!(update_latest));
                    dismiss_button(ui)
                }
                State::Available(release) => {
                    ui.label(tr!(update_available));
                    ui.label(tr!(update_new_version, version = release.version));
                    ui.label(tr!(update_apps_close));
                    ui.horizontal(|ui| {
                        if ui.button(tr!(update_install)).clicked() {
                            DialogAction::Install
                        } else if ui.button(tr!(update_later)).clicked() {
                            DialogAction::Dismiss
                        } else {
                            DialogAction::None
                        }
                    })
                    .inner
                }
                State::Installing => {
                    ui.spinner();
                    ui.label(tr!(update_preparing_installer));
                    DialogAction::None
                }
                State::Failed(error) => {
                    ui.colored_label(crate::chrome::ERROR, error.message());
                    dismiss_button(ui)
                }
                State::Idle | State::Found(..) => DialogAction::None,
            }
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
}

fn record_prompt(downloads: &Path, version: &str) -> bool {
    let directory = downloads.join("prompted-releases");
    let key = Sha256::digest(version.as_bytes());
    let recorded = fs::create_dir_all(&directory).and_then(|()| {
        match fs::File::create_new(directory.join(format!("{key:x}"))) {
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => Ok(false),
            result => result.map(|_| true),
        }
    });
    recorded.unwrap_or_else(|error| {
        eprintln!("Could not record update prompt for {version}: {error}");
        true
    })
}

fn dismiss_button(ui: &mut egui::Ui) -> DialogAction {
    if ui.button(tr!(ok)).clicked() {
        DialogAction::Dismiss
    } else {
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
                updater.poll();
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
    fn an_offer_is_recorded_when_shown_and_manual_checks_can_reopen_it() {
        let temp = crate::directory::Directory::new();
        let directory = temp.0.as_path();
        let offer = |directory: &Path, version: &str, source| {
            let (mut updater, worker) = pending(directory, source);
            let release = Release { version: version.into(), sha256: "a".repeat(64), size: 10 };
            worker.send(Ok(ResultMessage::Checked(Some(release)))).unwrap();
            updater.poll();
            assert!(matches!(&updater.state, State::Found(release, _) if release.version == version));
            updater
        };
        let mut first = offer(directory, "2.0", Startup);
        assert!(!modal_visible(&mut first, false));
        assert_eq!(fs::read_dir(directory).unwrap().count(), 0);
        assert!(modal_visible(&mut first, true));
        assert!(!modal_visible(&mut offer(directory, "2.0", Startup), true));
        assert!(modal_visible(&mut offer(directory, "2.0", Manual), true));
        assert!(modal_visible(&mut offer(directory, "2.1", Startup), true));
        let blocked = directory.join("file");
        fs::write(&blocked, b"").unwrap();
        assert!(modal_visible(&mut offer(&blocked, "2.2", Startup), true));
    }
}

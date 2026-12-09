use eframe::egui;
use serde::Deserialize;
use std::{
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

enum State {
    Idle,
    Checking,
    Latest,
    Available(Release),
    Installing,
    Failed(&'static str),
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
    result: Option<Receiver<Result<ResultMessage, &'static str>>>,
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

    pub(crate) fn check(&mut self, context: &egui::Context) {
        if !matches!(self.state, State::Idle) {
            return;
        }
        self.state = State::Checking;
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
            .ok_or("설치 파일을 다운로드하거나 검증하지 못했습니다.")?;
            let closed = run_installer(&download.installer);
            let _ = std::fs::remove_file(&download.installer);
            if let Some(directory) = download
                .installer
                .parent()
                .filter(|path| *path != downloads)
            {
                let _ = std::fs::remove_dir(directory);
            }
            closed?;
            Ok(ResultMessage::InstallerClosed)
        });
    }

    fn start(
        &mut self,
        context: &egui::Context,
        operation: impl FnOnce(&mut Command) -> Result<ResultMessage, &'static str> + Send + 'static,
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
            Err(TryRecvError::Disconnected) => Err("업데이트 작업이 중단됐습니다."),
        };
        self.result = None;
        self.state = match result {
            Ok(ResultMessage::Checked(Some(release))) => State::Available(release),
            Ok(ResultMessage::Checked(None)) => State::Latest,
            Ok(ResultMessage::InstallerClosed) => State::Idle,
            Err(message) => State::Failed(message),
        };
    }

    pub(crate) fn show(&mut self, context: &egui::Context) {
        if matches!(self.state, State::Idle) {
            return;
        }
        let dialog = egui::Modal::new(egui::Id::new("stream-dog-update")).show(context, |ui| {
            ui.heading("업데이트 확인");
            match &self.state {
                State::Checking => {
                    ui.spinner();
                    ui.label("최신 버전을 확인하는 중입니다…");
                    DialogAction::None
                }
                State::Latest => {
                    ui.label("이미 최신 버전입니다.");
                    dismiss_button(ui)
                }
                State::Available(release) => {
                    ui.label(format!("새 버전 {}을 설치하시겠습니까?", release.version));
                    ui.label("설치 중 Stream Dog와 Stream Deck이 잠시 종료됩니다.");
                    ui.horizontal(|ui| {
                        if ui.button("업데이트 설치").clicked() {
                            DialogAction::Install
                        } else if ui.button("나중에").clicked() {
                            DialogAction::Dismiss
                        } else {
                            DialogAction::None
                        }
                    })
                    .inner
                }
                State::Installing => {
                    ui.spinner();
                    ui.label("설치 파일을 준비하고 있습니다. 설치 창이 열리면 안내에 따라 진행해 주세요.");
                    DialogAction::None
                }
                State::Failed(message) => {
                    ui.colored_label(crate::chrome::ERROR, *message);
                    dismiss_button(ui)
                }
                State::Idle => DialogAction::None,
            }
        });
        if matches!(dialog.inner, DialogAction::Install) {
            if let State::Available(release) = std::mem::replace(&mut self.state, State::Idle) {
                self.install(context, release);
            }
        } else if !matches!(self.state, State::Checking | State::Installing)
            && (matches!(dialog.inner, DialogAction::Dismiss) || dialog.should_close())
        {
            self.state = State::Idle;
        }
    }
}

fn dismiss_button(ui: &mut egui::Ui) -> DialogAction {
    if ui.button("확인").clicked() {
        DialogAction::Dismiss
    } else {
        DialogAction::None
    }
}

fn check_release(worker: &mut Command) -> Result<ResultMessage, &'static str> {
    let check: CheckResult = run(worker.arg("check").arg(env!("CARGO_PKG_VERSION")))
        .ok_or("업데이트를 확인하지 못했습니다. 잠시 후 다시 시도해 주세요.")?;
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
fn run_installer(path: &Path) -> Result<(), &'static str> {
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
            return Err("설치 프로그램을 시작하지 못했습니다.");
        }
        let wait = WaitForSingleObject(request.hProcess, INFINITE);
        let mut code = 1;
        let read = GetExitCodeProcess(request.hProcess, &mut code);
        CloseHandle(request.hProcess);
        if wait != WAIT_OBJECT_0 || read == 0 || code != 0 {
            return Err("설치가 취소됐거나 완료되지 않았습니다.");
        }
    }
    Ok(())
}

#[cfg(not(windows))]
fn run_installer(_: &Path) -> Result<(), &'static str> {
    Err("업데이트 설치는 Windows에서 사용할 수 있습니다.")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn release(version: &str) -> Release {
        Release {
            version: version.into(),
            sha256: "a".repeat(64),
            size: 100,
        }
    }

    fn complete_check(updater: &mut Updater, result: Result<ResultMessage, &'static str>) {
        let (sender, receiver) = mpsc::channel();
        updater.result = Some(receiver);
        sender.send(result).unwrap();
        updater.poll();
        assert!(updater.result.is_none());
    }

    #[test]
    fn manual_check_results_are_ready_without_drawing_the_dialog() {
        let mut updater = Updater::new(PathBuf::new(), PathBuf::new());
        updater.state = State::Checking;
        complete_check(&mut updater, Ok(ResultMessage::Checked(None)));
        assert!(matches!(updater.state, State::Latest));

        updater.state = State::Checking;
        complete_check(&mut updater, Ok(ResultMessage::Checked(Some(release("1.2.3")))));
        assert!(matches!(updater.state, State::Available(release) if release.version == "1.2.3"));

        updater.state = State::Checking;
        complete_check(&mut updater, Err("offline"));
        assert!(matches!(updater.state, State::Failed("offline")));
    }
}

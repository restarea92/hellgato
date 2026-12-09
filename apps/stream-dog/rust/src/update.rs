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
            .ok_or("설치 파일을 다운로드하거나 검증하지 못했습니다.")?;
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
            Ok(ResultMessage::Checked(update)) => match (&self.state, update) {
                (State::Checking(source), Some(release)) => State::Found(release, *source),
                (State::Checking(CheckSource::Manual), None) => State::Latest,
                _ => State::Idle,
            },
            Ok(ResultMessage::InstallerClosed) => State::Idle,
            Err(_) if matches!(self.state, State::Checking(CheckSource::Startup)) => State::Idle,
            Err(message) => State::Failed(message),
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
            ui.heading("업데이트 확인");
            match &self.state {
                State::Checking(_) => {
                    ui.spinner();
                    ui.label("최신 버전을 확인하는 중입니다…");
                    DialogAction::None
                }
                State::Latest => {
                    ui.label("이미 최신 버전입니다.");
                    dismiss_button(ui)
                }
                State::Available(release) => {
                    ui.label("새 업데이트가 있습니다. 설치할까요?");
                    ui.label(format!("새 버전: {}", release.version));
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
        updater.state = State::Checking(CheckSource::Manual);
        complete_check(&mut updater, Ok(ResultMessage::Checked(None)));
        assert!(matches!(updater.state, State::Latest));

        updater.state = State::Checking(CheckSource::Manual);
        complete_check(
            &mut updater,
            Ok(ResultMessage::Checked(Some(release("1.2.3")))),
        );
        assert!(
            matches!(updater.state, State::Found(release, CheckSource::Manual) if release.version == "1.2.3")
        );

        updater.state = State::Checking(CheckSource::Manual);
        complete_check(&mut updater, Err("offline"));
        assert!(matches!(updater.state, State::Failed("offline")));
    }

    fn draw(
        updater: &mut Updater,
        context: &egui::Context,
        visible: bool,
        events: Vec<egui::Event>,
    ) -> egui::FullOutput {
        let input = egui::RawInput {
            screen_rect: Some(egui::Rect::from_min_size(
                egui::Pos2::ZERO,
                egui::vec2(800.0, 600.0),
            )),
            events,
            ..Default::default()
        };
        let mut output = context.run_ui(input, |ui| updater.show(ui.ctx(), visible));
        output.textures_delta.clear();
        output
    }

    fn click_button(updater: &mut Updater, context: &egui::Context, label: &str) {
        draw(updater, context, true, vec![]);
        let output = draw(updater, context, true, vec![]);
        let position = output
            .shapes
            .iter()
            .find_map(|shape| match &shape.shape {
                egui::Shape::Text(text) if text.galley.job.text == label => {
                    Some(text.visual_bounding_rect().center())
                }
                _ => None,
            })
            .expect("visible update dialog button");
        for pressed in [true, false] {
            draw(
                updater,
                context,
                true,
                vec![
                    egui::Event::PointerMoved(position),
                    egui::Event::PointerButton {
                        pos: position,
                        button: egui::PointerButton::Primary,
                        pressed,
                        modifiers: egui::Modifiers::NONE,
                    },
                ],
            );
        }
    }

    #[test]
    fn startup_offers_each_release_once_when_visible_and_waits_for_install() {
        let directory = std::env::temp_dir().join(format!(
            "hellgato-update-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos(),
        ));
        let context = egui::Context::default();
        let checked = |source, version| {
            let mut updater = Updater::new(directory.join("missing-bundle"), directory.clone());
            updater.state = State::Checking(source);
            complete_check(
                &mut updater,
                Ok(ResultMessage::Checked(Some(release(version)))),
            );
            updater
        };
        let mut first = checked(CheckSource::Startup, "1.2.3");
        draw(&mut first, &context, false, vec![]);
        assert!(!directory.exists());
        assert!(matches!(first.state, State::Found(_, CheckSource::Startup)));

        draw(&mut first, &context, true, vec![]);
        assert!(matches!(first.state, State::Available(_)));
        assert!(first.result.is_none());
        click_button(&mut first, &context, "나중에");
        assert!(matches!(first.state, State::Idle));
        draw(&mut first, &context, false, vec![]);
        draw(&mut first, &context, true, vec![]);
        assert!(matches!(first.state, State::Idle));
        assert!(first.result.is_none());

        let mut restarted = checked(CheckSource::Startup, "1.2.3");
        draw(&mut restarted, &context, true, vec![]);
        assert!(matches!(restarted.state, State::Idle));
        let mut manual = checked(CheckSource::Manual, "1.2.3");
        click_button(&mut manual, &context, "나중에");
        assert!(matches!(manual.state, State::Idle));

        let mut next = checked(CheckSource::Startup, "1.2.4");
        draw(&mut next, &context, true, vec![]);
        assert!(matches!(next.state, State::Available(_)));
        assert!(next.result.is_none());
        click_button(&mut next, &context, "업데이트 설치");
        assert!(matches!(next.state, State::Installing));
        assert!(next.result.is_some());
        fs::remove_dir_all(&directory).unwrap();
        fs::write(&directory, b"unavailable prompt storage").unwrap();
        let mut unwritable = checked(CheckSource::Startup, "1.2.5");
        click_button(&mut unwritable, &context, "나중에");
        assert!(matches!(unwritable.state, State::Idle));
        assert!(unwritable.result.is_none());
        fs::remove_file(directory).unwrap();
    }

    #[test]
    fn startup_checks_are_quiet_and_manual_checks_can_take_over() {
        let context = egui::Context::default();
        let mut updater = Updater::new(PathBuf::new(), PathBuf::new());
        updater.state = State::Checking(CheckSource::Startup);
        let output = draw(&mut updater, &context, true, vec![]);
        assert!(!output
            .shapes
            .iter()
            .any(|shape| matches!(&shape.shape, egui::Shape::Text(_))));
        complete_check(&mut updater, Err("offline"));
        assert!(matches!(updater.state, State::Idle));
        updater.state = State::Checking(CheckSource::Startup);
        complete_check(&mut updater, Ok(ResultMessage::Checked(None)));
        assert!(matches!(updater.state, State::Idle));

        updater.state = State::Checking(CheckSource::Startup);
        let (sender, receiver) = mpsc::channel();
        updater.result = Some(receiver);
        updater.check(&context, CheckSource::Manual);
        sender.send(Err("offline")).unwrap();
        updater.poll();
        assert!(matches!(updater.state, State::Failed("offline")));
    }
}

use crate::{http, process::CoreProcess};
use eframe::egui;
use serde_json::{json, Value};
use std::{
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc::{self, Receiver, SyncSender},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};

pub enum Command {
    Api(&'static str, Value),
    Shutdown,
    PrepareHost,
    SetAutostart(bool),
    InspectPackage(PathBuf),
    DismissPackage,
    DismissError,
}
#[derive(Clone, Default)]
pub struct StreamWatch {
    visible: Option<(Value, Instant)>,
    generation: u64,
    pub(crate) sampled_poll: Option<(u64, Instant)>,
}

impl StreamWatch {
    fn expired(&self) -> bool {
        self.visible.as_ref().is_some_and(|(_, at)| at.elapsed() >= Duration::from_secs(1))
    }

    pub fn set_visible(&mut self, device: Option<Value>) {
        if self.visible.as_ref().map(|(params, _)| params) != device.as_ref() || self.expired() {
            self.generation += 1;
        }
        self.visible = device.map(|params| (params, Instant::now()));
    }

    pub(crate) fn poll(&mut self, active: &mut Option<u64>) -> Option<Value> {
        if self.expired() {
            self.set_visible(None);
        }
        if active.is_some() && *active != Some(self.generation) {
            // Release the old observation even if the same card was reopened between polls.
            *active = None;
            return Some(json!({}));
        }
        self.visible.as_ref().map(|(params, _)| {
            *active = Some(self.generation);
            params.clone()
        })
    }

    pub fn latency_for(&self, device: &Value, session: &Value) -> Option<f64> {
        let (generation, started) = self.sampled_poll?;
        let (params, _) = self.visible.as_ref()?;
        let valid_for_ms = session["streamLatencyValidForMs"].as_f64()?.min(1000.0);
        if generation != self.generation || self.expired()
            || started.elapsed().as_secs_f64() * 1000.0 >= valid_for_ms
            || params["adapterId"] != device["adapterId"] || params["deviceId"] != device["id"]
        {
            return None;
        }
        session["streamLatencyMs"].as_f64()
    }
}

#[derive(Clone, Copy)]
pub enum Notice {
    HostAlreadyPrepared,
    HostPrepared,
}

impl Notice {
    pub fn text(self) -> &'static str {
        match self {
            Self::HostAlreadyPrepared => tr!(backend_host_already_prepared),
            Self::HostPrepared => tr!(backend_host_prepared),
        }
    }
}

#[derive(Clone, Default)]
pub struct Status {
    pub value: Value,
    pub stream_watch: StreamWatch,
    pub error: String,
    pub starting: bool,
    pub stopped: bool,
    pub notice: Option<Notice>,
    pub review: Value,
    pub endpoint: String,
    pub token: String,
    pub autostart: Option<Result<bool, crate::autostart::Error>>,
    pub autostart_error: Option<crate::autostart::Error>,
}
pub struct Backend {
    pub commands: SyncSender<Command>,
    shutdown_requested: Arc<AtomicBool>,
    pub state: Arc<Mutex<Status>>,
    pub opened_virtuals: Receiver<(String, String)>,
}

impl Backend {
    pub fn start(bundle: PathBuf, state_dir: PathBuf, fake: bool, context: egui::Context) -> Self {
        let (sender, receiver) = mpsc::sync_channel(16);
        let state = Arc::new(Mutex::new(Status {
            starting: true,
            ..Default::default()
        }));
        let worker_state = state.clone();
        let shutdown_requested = Arc::new(AtomicBool::new(false));
        let commands = CommandReceiver { receiver, shutdown_requested: shutdown_requested.clone() };
        let (opened, opened_virtuals) = mpsc::channel();
        std::thread::spawn(move || run(bundle, state_dir, fake, commands, worker_state, context, opened));
        Self {
            commands: sender,
            shutdown_requested,
            state,
            opened_virtuals,
        }
    }
    pub fn shutdown(&self) {
        self.shutdown_requested.store(true, Ordering::Release);
        // Wake an idle receiver. A full queue already wakes it.
        let _ = self.commands.try_send(Command::Shutdown);
    }
    pub fn send(&self, command: Command) {
        if self.commands.try_send(command).is_err() {
            if let Ok(mut state) = self.state.lock() {
                state.error = tr!(backend_busy).into();
            }
        }
    }
}

struct CommandReceiver {
    receiver: Receiver<Command>,
    shutdown_requested: Arc<AtomicBool>,
}

impl CommandReceiver {
    fn recv_timeout(&self, timeout: Duration) -> Result<Command, mpsc::RecvTimeoutError> {
        let command = self.receiver.recv_timeout(timeout);
        if self.shutdown_requested.load(Ordering::Acquire) {
            Ok(Command::Shutdown)
        } else {
            command
        }
    }
}

fn run(
    bundle: PathBuf,
    state_dir: PathBuf,
    fake: bool,
    commands: CommandReceiver,
    state: Arc<Mutex<Status>>,
    context: egui::Context,
    opened_virtual: mpsc::Sender<(String, String)>,
) {
    if !fake {
        let autostart = crate::autostart::configure(None);
        if let Ok(mut value) = state.lock() {
            value.autostart = Some(autostart);
        }
        context.request_repaint();
    }
    #[cfg(windows)]
    let arrivals = if fake { None } else {
        crate::hid_arrival::Subscription::register()
            .inspect_err(|code| eprintln!("HID notification registration failed: {code}"))
            .ok()
    };
    while !commands.shutdown_requested.load(Ordering::Acquire) {
        let mut core = match CoreProcess::start(&bundle, &state_dir, fake) {
            Ok(core) => core,
            Err(error) => {
                if let Ok(mut value) = state.lock() {
                    value.starting = false;
                    value.error = error;
                }
                context.request_repaint();
                match commands.recv_timeout(Duration::from_secs(2)) {
                    Ok(Command::Shutdown) | Err(mpsc::RecvTimeoutError::Disconnected) => break,
                    Ok(Command::SetAutostart(enabled)) if !fake => set_autostart(&state, enabled),
                    _ => {}
                }
                continue;
            }
        };
        if let Ok(mut value) = state.lock() {
            value.starting = false;
            value.error.clear();
            value.endpoint = core.endpoint.clone();
            value.token = core.token.clone();
        }
        let mut active_stream = None;
        let shutdown = loop {
            match commands.recv_timeout(Duration::from_millis(250)) {
                Ok(Command::Shutdown) | Err(mpsc::RecvTimeoutError::Disconnected) => {
                    break true;
                }
                Ok(Command::Api(action, params)) => {
                    let result = http::request(&core.endpoint, &core.token, Some((action, &params)))
                        .and_then(|reply| {
                            if action == "virtual-device" {
                                let device = &reply["result"]["device"];
                                let (Some(adapter), Some(id)) = (device["adapterId"].as_str(), device["id"].as_str()) else {
                                    return Err(tr!(backend_virtual_device_id_missing).into());
                                };
                                let _ = opened_virtual.send((adapter.into(), id.into()));
                            }
                            Ok(())
                        });
                    if let Ok(mut value) = state.lock() {
                        if action == "install-package" && result.is_ok() {
                            value.review = Value::Null;
                        }
                        value.error = result.err().unwrap_or_default();
                    }
                }
                Ok(Command::InspectPackage(path)) => {
                    let result = http::request(
                        &core.endpoint,
                        &core.token,
                        Some(("inspect-package", &serde_json::json!({"path":path}))),
                    );
                    if let Ok(mut value) = state.lock() {
                        match result {
                            Ok(mut result) => {
                                result["result"]["path"] = serde_json::json!(path);
                                value.review = result["result"].clone();
                                value.error.clear();
                            }
                            Err(error) => value.error = error,
                        }
                    }
                }
                Ok(Command::DismissPackage) => {
                    if let Ok(mut value) = state.lock() {
                        value.review = Value::Null;
                    }
                }
                Ok(Command::DismissError) => {
                    if let Ok(mut value) = state.lock() {
                        value.error.clear();
                    }
                }
                Ok(Command::PrepareHost) => {
                    let result = http::request(
                        &core.endpoint, &core.token, Some(("prepare-host", &json!({}))),
                    );
                    if let Ok(mut value) = state.lock() {
                        match result {
                            Ok(reply) => {
                                value.notice = Some(if reply["result"]["changed"] == false {
                                    Notice::HostAlreadyPrepared
                                } else {
                                    Notice::HostPrepared
                                });
                                value.error.clear();
                            }
                            Err(error) => {
                                value.notice = None;
                                value.error = error;
                            }
                        }
                    }
                }
                Ok(Command::SetAutostart(enabled)) => {
                    if !fake {
                        set_autostart(&state, enabled);
                    }
                }
                Err(mpsc::RecvTimeoutError::Timeout) => {}
            }
            if commands.shutdown_requested.load(Ordering::Acquire) {
                break true;
            }
            #[cfg(windows)]
            if arrivals.as_ref().is_some_and(|watch| watch.take()) {
                if let Err(error) = http::request(&core.endpoint, &core.token, Some(("usb-arrival", &json!({})))) {
                    eprintln!("HID arrival delivery failed: {error}");
                }
            }
            let params = state.lock().ok().and_then(|mut status| status.stream_watch.poll(&mut active_stream));
            let request = params.as_ref().map(|params| ("stream-state", params));
            let sampled_poll = active_stream.map(|generation| (generation, Instant::now()));
            match http::request(&core.endpoint, &core.token, request) {
                Ok(mut value) => {
                    if let Ok(mut status) = state.lock() {
                        status.value = if request.is_some() { value["result"].take() } else { value };
                        status.stream_watch.sampled_poll = sampled_poll;
                    }
                }
                Err(error) => {
                    if let Ok(mut value) = state.lock() {
                        value.stream_watch.sampled_poll = None;
                        value.error = error;
                    }
                }
            }
            context.request_repaint();
            if !core.is_running() {
                break false;
            }
        };
        core.stop();
        if shutdown {
            break;
        }
        if let Ok(mut value) = state.lock() {
            value.starting = true;
            value.stream_watch.sampled_poll = None;
            value.error = tr!(backend_reconnecting).into();
        }
        context.request_repaint();
    }
    if let Ok(mut value) = state.lock() {
        value.stopped = true;
    }
    context.request_repaint();
}

fn set_autostart(state: &Mutex<Status>, enabled: bool) {
    let result = crate::autostart::configure(Some(enabled));
    if let Ok(mut status) = state.lock() {
        match result {
            Ok(enabled) => {
                status.autostart = Some(Ok(enabled));
                status.autostart_error = None;
            }
            Err(error) => status.autostart_error = Some(error),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn latency_belongs_to_one_visible_device_and_one_observation() {
        let mut watch = StreamWatch::default();
        let mut active = None;
        let target = json!({"adapterId":"left","deviceId":"shared"});
        let device = json!({"adapterId":"left","id":"shared"});
        let session = json!({"streamLatencyMs":7.5,"streamLatencyValidForMs":250});
        watch.set_visible(Some(target.clone()));
        assert_eq!(watch.poll(&mut active), Some(target.clone()));
        let generation = active.unwrap();
        watch.sampled_poll = Some((generation, Instant::now()));
        watch.set_visible(Some(target.clone()));
        assert_eq!(watch.latency_for(&device, &session), Some(7.5));
        for other in [json!({"adapterId":"right","id":"shared"}), json!({"adapterId":"left","id":"other"})] {
            assert_eq!(watch.latency_for(&other, &session), None);
        }
        assert_eq!(watch.latency_for(&device, &json!({"streamLatencyMs":7.5})), None);
        watch.sampled_poll = Some((generation, Instant::now() - Duration::from_millis(251)));
        assert_eq!(watch.latency_for(&device, &session), None);

        watch.sampled_poll = Some((generation, Instant::now()));
        watch.set_visible(None);
        watch.set_visible(Some(target.clone()));
        assert_eq!(watch.poll(&mut active), Some(json!({})));
        assert_eq!(watch.poll(&mut active), Some(target));
        assert_eq!(watch.latency_for(&device, &session), None);

        watch.visible.as_mut().unwrap().1 = Instant::now() - Duration::from_secs(2);
        assert_eq!(watch.poll(&mut active), Some(json!({})));
        assert_eq!(watch.poll(&mut active), None);
    }

    #[test]
    fn quit_preempts_pending_work_even_when_the_queue_is_full() {
        let (commands, receiver) = mpsc::sync_channel(1);
        let backend = Backend {
            commands,
            opened_virtuals: mpsc::channel().1,
            state: Arc::default(),
            shutdown_requested: Arc::default(),
        };
        let worker = CommandReceiver { receiver, shutdown_requested: backend.shutdown_requested.clone() };
        backend.send(Command::PrepareHost);
        backend.shutdown();
        assert!(matches!(worker.recv_timeout(Duration::ZERO), Ok(Command::Shutdown)));
        assert!(backend.state.lock().unwrap().error.is_empty());
    }
}

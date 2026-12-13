use hellgato_mirabox_rust::{
    descriptor,
    native::{Backend, NativeBackend},
    protocol::{emit, read_request, reserve_output, Controller, FakeBackend, Request},
    AdapterError,
};
use serde_json::json;
#[cfg(windows)]
use std::sync::Arc;
use std::{
    path::PathBuf,
    sync::mpsc::{self, Receiver, RecvTimeoutError},
    time::Duration,
};

type Command = hellgato_mirabox_rust::Result<Request>;

enum Work {
    Command(Command),
    Poll,
    Disconnected,
}

fn wait_on_channel(receiver: &Receiver<Command>, timeout: Option<Duration>) -> Work {
    let received = match timeout {
        Some(timeout) => receiver.recv_timeout(timeout),
        None => receiver.recv().map_err(|_| RecvTimeoutError::Disconnected),
    };
    match received {
        Ok(command) => Work::Command(command),
        Err(RecvTimeoutError::Timeout) => Work::Poll,
        Err(RecvTimeoutError::Disconnected) => Work::Disconnected,
    }
}

#[cfg(windows)]
mod windows_wait {
    use super::{Command, Work};
    use std::{
        ffi::c_void,
        io,
        os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle, RawHandle},
        ptr,
        sync::mpsc::{Receiver, TryRecvError},
        time::{Duration, Instant},
    };

    const WAIT_OBJECT_0: u32 = 0;
    const WAIT_OBJECT_1: u32 = 1;
    const WAIT_TIMEOUT: u32 = 258;
    const WAIT_FAILED: u32 = u32::MAX;
    const INFINITE: u32 = u32::MAX;

    #[link(name = "kernel32")]
    extern "system" {
        fn CreateEventW(
            attributes: *mut c_void,
            manual_reset: i32,
            initial_state: i32,
            name: *const u16,
        ) -> RawHandle;
        fn SetEvent(event: RawHandle) -> i32;
        fn WaitForMultipleObjects(
            count: u32,
            handles: *const RawHandle,
            wait_all: i32,
            milliseconds: u32,
        ) -> u32;
    }

    fn wait_milliseconds(timeout: Option<Duration>) -> u32 {
        timeout.map_or(INFINITE, |duration| {
            duration
                .as_nanos()
                .div_ceil(1_000_000)
                .min(u128::from(INFINITE - 1)) as u32
        })
    }

    pub(super) struct CommandWake(OwnedHandle);

    impl CommandWake {
        pub(super) fn new() -> io::Result<Self> {
            let event = unsafe { CreateEventW(ptr::null_mut(), 0, 0, ptr::null()) };
            if event.is_null() {
                return Err(io::Error::last_os_error());
            }
            Ok(Self(unsafe { OwnedHandle::from_raw_handle(event) }))
        }

        pub(super) fn signal(&self) -> io::Result<()> {
            if unsafe { SetEvent(self.0.as_raw_handle()) } == 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        }

        pub(super) fn wait(
            &self,
            receiver: &Receiver<Command>,
            input_ready: RawHandle,
            timeout: Option<Duration>,
        ) -> io::Result<Work> {
            let handles = [self.0.as_raw_handle(), input_ready];
            let started = Instant::now();
            loop {
                match receiver.try_recv() {
                    Ok(command) => return Ok(Work::Command(command)),
                    Err(TryRecvError::Disconnected) => return Ok(Work::Disconnected),
                    Err(TryRecvError::Empty) => {}
                }
                let remaining = timeout.map(|duration| duration.saturating_sub(started.elapsed()));
                match unsafe {
                    WaitForMultipleObjects(2, handles.as_ptr(), 0, wait_milliseconds(remaining))
                } {
                    WAIT_OBJECT_0 => continue,
                    WAIT_OBJECT_1 => return Ok(Work::Poll),
                    WAIT_TIMEOUT
                        if timeout.is_some_and(|duration| started.elapsed() >= duration) =>
                    {
                        return Ok(Work::Poll)
                    }
                    WAIT_TIMEOUT => continue,
                    WAIT_FAILED => return Err(io::Error::last_os_error()),
                    _ => return Err(io::Error::other("Unexpected command or HID wait result")),
                }
            }
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use crate::Request;
        use serde_json::json;
        use std::sync::mpsc;

        #[test]
        fn queued_command_wins_over_ready_input_and_disconnect_is_observable() {
            let wake = CommandWake::new().unwrap();
            let input = CommandWake::new().unwrap();
            let (sender, receiver) = mpsc::channel();
            let timeout = Some(Duration::from_secs(1));
            input.signal().unwrap();
            for id in 1..=2 {
                assert!(sender
                    .send(Ok(Request {
                        id: json!(id),
                        method: "describe".into(),
                        params: json!(null),
                    }))
                    .is_ok());
                wake.signal().unwrap();
            }
            for id in 1..=2 {
                assert!(
                    matches!(wake.wait(&receiver, input.0.as_raw_handle(), timeout),
                    Ok(Work::Command(Ok(request))) if request.id == id)
                );
            }
            assert!(matches!(
                wake.wait(&receiver, input.0.as_raw_handle(), timeout)
                    .unwrap(),
                Work::Poll
            ));
            drop(sender);
            wake.signal().unwrap();
            assert!(matches!(
                wake.wait(&receiver, input.0.as_raw_handle(), timeout)
                    .unwrap(),
                Work::Disconnected
            ));
        }

        #[test]
        fn finite_wait_rounds_up_and_cannot_become_infinite() {
            for (timeout, milliseconds) in [
                (None, INFINITE),
                (Some(Duration::ZERO), 0),
                (Some(Duration::from_micros(1)), 1),
                (Some(Duration::from_micros(1001)), 2),
                (Some(Duration::MAX), INFINITE - 1),
            ] {
                assert_eq!(wait_milliseconds(timeout), milliseconds);
            }
        }
    }
}

fn run<B: Backend>(backend: B, fake: bool) -> Result<(), Box<dyn std::error::Error>> {
    reserve_output()?;
    let (sender, receiver) = mpsc::sync_channel(4);
    #[cfg(windows)]
    let command_wake = Arc::new(windows_wait::CommandWake::new()?);
    #[cfg(windows)]
    let read_wake = Arc::clone(&command_wake);
    std::thread::spawn(move || {
        let stdin = std::io::stdin();
        let mut input = stdin.lock();
        while let Some(command) = read_request(&mut input).transpose() {
            let failed = command.is_err();
            if sender.send(command).is_err() {
                return;
            }
            if failed {
                break;
            }
            #[cfg(windows)]
            if let Err(error) = read_wake.signal() {
                eprintln!("Cannot signal a queued command: {error}");
                break;
            }
        }
        drop(sender);
        #[cfg(windows)]
        if let Err(error) = read_wake.signal() {
            eprintln!("Cannot signal the end of the command stream: {error}");
        }
    });
    let mut ready = descriptor();
    ready["event"] = json!("ready");
    ready["simulation"] = json!(fake);
    emit(&ready)?;
    let mut controller = Controller::new(backend);
    let execution = (|| -> Result<(), Box<dyn std::error::Error>> {
        loop {
            let timeout = controller.poll_timeout();
            #[cfg(windows)]
            let work = match controller.input_ready_event() {
                Some(event) => command_wake.wait(&receiver, event, timeout)?,
                None => wait_on_channel(&receiver, timeout),
            };
            #[cfg(not(windows))]
            let work = wait_on_channel(&receiver, timeout);
            match work {
                Work::Command(Ok(request)) => emit(&controller.execute(&request))?,
                Work::Command(Err(error)) => {
                    emit(&json!({"id":null,"error":error}))?;
                    return Err(Box::new(error));
                }
                Work::Disconnected => break,
                Work::Poll => {}
            }
            for event in controller.poll()? {
                emit(&event)?;
            }
        }
        Ok(())
    })();
    let closed = controller.close();
    if let Err(error) = &closed {
        let _ = emit(&json!({"event":"state","state":"failed","error":error}));
    }
    execution?;
    closed?;
    Ok(())
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut args = std::env::args().skip(1);
    let mut dll = None;
    let mut fake = false;
    let mut describe = false;
    let mut usb_serial_identity = false;
    while let Some(argument) = args.next() {
        match argument.as_str() {
            "--describe" => {
                describe = true;
            }
            "--n4-profile" => hellgato_mirabox_rust::model::select_profile(
                &args.next().ok_or("Missing N4 profile")?,
            )?,
            "--compat-model" => {
                hellgato_mirabox_rust::model::select(&args.next().ok_or("Missing model")?)?
            }
            "--dll" => dll = Some(PathBuf::from(args.next().ok_or("Missing DLL path")?)),
            "--usb-serial-identity" => usb_serial_identity = true,
            "--fake" => fake = true,
            _ => {
                return Err(Box::new(AdapterError::new(
                    "ERR_ARGUMENT",
                    "Use --describe, --fake, or --dll ABSOLUTE_PATH [--usb-serial-identity]",
                )))
            }
        }
    }
    if describe {
        emit(&descriptor())?;
        return Ok(());
    }
    if fake {
        run(FakeBackend::default(), true)
    } else {
        run(
            NativeBackend::new(
                dll.ok_or("An explicit --dll path is required")?,
                usb_serial_identity,
            ),
            false,
        )
    }
}

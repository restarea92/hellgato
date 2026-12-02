mod device;
mod protocol;
mod transport;

use serde_json::{json, Value};
use std::collections::VecDeque;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use std::{env, process::ExitCode, thread};

use device::{descriptor, Device, DEVICE_ID};
use protocol::{bounded_string, envelope, Error, MAX_FRAME, MAX_MESSAGE};

const FEATURES: [&str; 3] = ["deadlines", "generation", "base64-frames"];
const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;

struct Options {
    build_id: String,
    delay: Duration,
    inputs: usize,
}

impl Options {
    fn parse(args: impl Iterator<Item = String>) -> Result<Self, &'static str> {
        let mut opts = Self {
            build_id: "source-candidate".into(),
            delay: Duration::ZERO,
            inputs: 0,
        };
        let mut fake = false;
        let mut args = args;
        while let Some(argument) = args.next() {
            let (flag, value) = match argument.split_once('=') {
                Some((flag, value)) => (flag, value.to_owned()),
                None => (
                    argument.as_str(),
                    args.next().ok_or("Missing option value")?,
                ),
            };
            match flag {
                "--backend" if value == "fake" => fake = true,
                "--build-id" if (1..=128).contains(&value.chars().count()) => opts.build_id = value,
                "--fake-write-delay-ms" | "--fake-input-count" => {
                    let n = value
                        .parse::<u16>()
                        .ok()
                        .filter(|n| *n <= 10_000)
                        .ok_or("Expected a number from 0 to 10000")?;
                    if flag == "--fake-input-count" {
                        opts.inputs = usize::from(n);
                    } else {
                        opts.delay = Duration::from_millis(n.into());
                    }
                }
                "--lcd-mode" if matches!(value.as_str(), "normal" | "stream-screensaver") => (),
                "--strip-mode" if matches!(value.as_str(), "frame" | "panels") => (),
                _ => return Err("Unsupported test worker option or value"),
            }
        }
        if !fake {
            return Err("Use --backend fake");
        }
        Ok(opts)
    }
}

struct Worker {
    options: Options,
    device: Device,
    connected: bool,
    generation: u64,
    last_sequence: Option<u64>,
    seen: VecDeque<String>,
    negotiated: bool,
    limit: usize,
}

fn deadline(p: &Value, stopped: &impl Fn() -> bool) -> Result<(), Error> {
    if stopped() {
        return Err(Error::new("ERR_WORKER_STOPPED", "Worker stopping"));
    }
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64;
    let end = p["deadlineAt"]
        .as_u64()
        .filter(|v| *v <= now + 60_000)
        .ok_or(Error::protocol("Invalid request deadline"))?;
    if end <= now {
        return Err(Error {
            code: "ERR_REQUEST_TIMEOUT",
            rpc: -32002,
            message: "Request deadline exceeded before device write",
        });
    }
    Ok(())
}

impl Worker {
    fn new(options: Options) -> Self {
        Self {
            options,
            device: Device::default(),
            connected: false,
            generation: 0,
            last_sequence: None,
            seen: VecDeque::new(),
            negotiated: false,
            limit: MAX_MESSAGE,
        }
    }

    fn active(&self, p: &Value) -> Result<(), Error> {
        if !self.connected {
            return Err(Error::new("ERR_DEVICE_CLOSED", "No open device"));
        }
        if p["deviceId"] != DEVICE_ID {
            return Err(Error::new("ERR_DEVICE_ID", "Unknown open device"));
        }
        if p["generation"].as_u64() != Some(self.generation) {
            return Err(Error::new(
                "ERR_STALE_GENERATION",
                "Stale session generation",
            ));
        }
        Ok(())
    }

    fn hello(&mut self, p: &Value) -> Result<Value, Error> {
        if self.negotiated {
            return Err(Error::protocol("Hello was already negotiated"));
        }
        let supported = p.get("requiredFeatures").is_none_or(|features| {
            features.as_array().is_some_and(|features| {
                features
                    .iter()
                    .all(|item| item.as_str().is_some_and(|s| FEATURES.contains(&s)))
            })
        });
        if p["protocol"]["major"].as_u64() != Some(1)
            || p["protocol"]["minor"].as_u64().is_none()
            || !supported
        {
            return Err(Error {
                code: "ERR_IPC_VERSION",
                rpc: -32001,
                message: "Incompatible IPC version or required features",
            });
        }
        if let Some(requested) = p.get("maxMessageBytes") {
            self.limit = requested
                .as_u64()
                .filter(|n| (1024..=MAX_MESSAGE as u64).contains(n))
                .ok_or(Error::protocol("Invalid negotiated message limit"))?
                as usize;
        }
        self.negotiated = true;
        Ok(
            json!({"protocol":{"major":1,"minor":0}, "implementationVersion":"0.0.0.dev0", "buildId":self.options.build_id,"features":FEATURES,"maxMessageBytes":self.limit,"maxFrameBytes":MAX_FRAME,"supportStatus":"experimental"}),
        )
    }

    fn dispatch(
        &mut self,
        request: &Value,
        stopped: &impl Fn() -> bool,
        send: &mut impl FnMut(Value, usize) -> Result<(), Error>,
    ) -> Result<Value, Error> {
        envelope(request)?;
        let id = request["id"]
            .as_str()
            .ok_or(Error::protocol("Only requests with IDs are accepted"))?;
        let method = request["method"]
            .as_str()
            .ok_or(Error::protocol("Only requests with IDs are accepted"))?;
        if self.seen.iter().any(|seen| seen == id) {
            return Err(Error::new("ERR_DUPLICATE_REQUEST", "Duplicate request ID"));
        }
        if self.seen.len() == 1024 {
            self.seen.pop_front();
        }
        self.seen.push_back(id.to_owned());
        if !matches!(
            method,
            "hello" | "discover" | "open" | "close" | "getState" | "setOutput" | "setControl"
        ) {
            return Err(Error::unsupported("Unknown operation"));
        }
        let p = &request["params"];
        deadline(p, stopped)?;
        if method == "hello" {
            return self.hello(p);
        }
        if !self.negotiated {
            return Err(Error::new(
                "ERR_HANDSHAKE_REQUIRED",
                "hello required before device operations",
            ));
        }
        match method {
            "discover" => Ok(json!([descriptor()])),
            "open" => {
                if self.connected {
                    return Err(Error::new("ERR_DEVICE_BUSY", "Device already open"));
                }
                if !bounded_string(&p["deviceId"], 128) {
                    return Err(Error::protocol("Explicit device ID required"));
                }
                let next = p["generation"]
                    .as_u64()
                    .filter(|n| *n > self.generation && *n <= MAX_SAFE_INTEGER)
                    .ok_or(Error::new(
                        "ERR_STALE_GENERATION",
                        "Open requires a newer generation",
                    ))?;
                if !p["sessionId"].is_null() && !bounded_string(&p["sessionId"], 128) {
                    return Err(Error::protocol("Invalid session ID"));
                }
                self.generation = next;
                if p["deviceId"] != DEVICE_ID {
                    return Err(Error::new("ERR_DEVICE_NOT_FOUND", "Unknown device"));
                }
                self.device = Device::default();
                self.last_sequence = None;
                for index in 0..self.options.inputs {
                    deadline(p, stopped)?;
                    let mut event = json!({"type":"key","index":0,"state":if index%2==0 {"down"} else {"up"},"generation":next,"deviceId":DEVICE_ID,"sequence":index+1});
                    if !p["sessionId"].is_null() {
                        event["sessionId"] = p["sessionId"].clone();
                    }
                    send(
                        json!({"jsonrpc":"2.0","method":"input","params":event}),
                        self.limit,
                    )?;
                }
                self.connected = true;
                Ok(
                    json!({"status":"open","generation":next,"deviceId":DEVICE_ID,"descriptor":descriptor()}),
                )
            }
            "getState" => {
                if p.get("deviceId").is_some() {
                    self.active(p)?;
                }
                let mut result = self.device.state(self.connected);
                result["deviceId"] = json!(self.connected.then_some(DEVICE_ID));
                result["generation"] = self.generation.into();
                Ok(result)
            }
            "close" => {
                self.active(p)?;
                if !p["releaseReason"].is_null() && p["releaseReason"] != "host-exit" {
                    return Err(Error::contract("Unknown device release reason"));
                }
                self.connected = false;
                Ok(json!({"status":"closed","generation":self.generation}))
            }
            _ => self.write(method, p, stopped),
        }
    }

    fn write(
        &mut self,
        method: &str,
        p: &Value,
        stopped: &impl Fn() -> bool,
    ) -> Result<Value, Error> {
        self.active(p)?;
        let frame = method == "setOutput";
        protocol::validate_write(frame, p)?;
        let sequence = p["sequence"].as_u64();
        if sequence
            .zip(self.last_sequence)
            .is_some_and(|(new, old)| new <= old)
        {
            return Err(Error::new(
                "ERR_OUTPUT_ORDER",
                "Output sequence is not increasing",
            ));
        }
        if let Some(surface) = p.get("surfaceId") {
            if !matches!(surface.as_str(), Some("key:0" | "key:1")) {
                return Err(Error::new(
                    "ERR_UNSUPPORTED_OPERATION",
                    "Unknown display surface",
                ));
            }
            if !frame && !matches!(p["control"].as_str(), Some("clear" | "fill")) {
                return Err(Error::new(
                    "ERR_UNSUPPORTED_OPERATION",
                    "This control is device-wide",
                ));
            }
        }
        if frame && (p["width"] != 4 || p["height"] != 4 || p["format"] != "rgb888") {
            return Err(Error::contract("Frame differs from display capabilities"));
        }
        if sequence.is_some() {
            self.last_sequence = sequence;
        }
        if !frame && p["control"] == "showLogo" {
            return Err(Error::unsupported(
                "Control not implemented by fake backend",
            ));
        }
        let end = Instant::now() + self.options.delay;
        loop {
            deadline(p, stopped)?;
            let remaining = end.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                break;
            }
            thread::sleep(remaining.min(Duration::from_millis(10)));
        }
        let mut result = if frame {
            self.device.output(p, sequence)?
        } else {
            self.device.control(p, sequence)?
        };
        result["generation"] = self.generation.into();
        result["sequence"] = json!(sequence);
        Ok(result)
    }
}

fn main() -> ExitCode {
    match Options::parse(env::args().skip(1)) {
        Ok(options) => transport::run(Worker::new(options)),
        Err(reason) => {
            eprintln!("{reason}");
            ExitCode::from(2)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(args: &str) -> Result<Options, &'static str> {
        Options::parse(args.split_whitespace().map(String::from))
    }

    #[test]
    fn cli_requires_the_fake_backend_and_bounds_its_options() {
        assert_eq!(
            parse("--backend=fake").unwrap().build_id,
            "source-candidate"
        );
        for args in [
            "",
            "--backend mirabox",
            "--backend fake --fake-input-count 10001",
            "--backend fake --fake-write-delay-ms -1",
            "--backend fake --lcd-mode other",
            "--backend fake --sdk-path here",
            "--backend fake --build-id",
        ] {
            assert!(parse(args).is_err(), "{args}");
        }
    }

    #[test]
    fn failed_open_keeps_its_generation_and_request_ids_cannot_repeat() {
        let mut worker = Worker::new(parse("--backend fake").unwrap());
        let mut request = |id: &str, method: &str, mut params: Value| {
            params["deadlineAt"] = json!(
                SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .unwrap()
                    .as_millis() as u64
                    + 3000
            );
            worker.dispatch(
                &json!({"jsonrpc":"2.0","id":id,"method":method,"params":params}),
                &|| false,
                &mut |_, _| Ok(()),
            )
        };
        let hello = request("1", "hello", json!({"protocol":{"major":1,"minor":2}})).unwrap();
        assert_eq!(hello["protocol"]["minor"], 0);
        assert_eq!(
            request("2", "open", json!({"deviceId":"unknown","generation":1}))
                .unwrap_err()
                .code,
            "ERR_DEVICE_NOT_FOUND"
        );
        assert_eq!(
            request("3", "open", json!({"deviceId":DEVICE_ID,"generation":1}))
                .unwrap_err()
                .code,
            "ERR_STALE_GENERATION"
        );
        assert_eq!(
            request("2", "getState", json!({})).unwrap_err().code,
            "ERR_DUPLICATE_REQUEST"
        );
        assert_eq!(
            request("4", "open", json!({"deviceId":DEVICE_ID,"generation":2})).unwrap()
                ["generation"],
            2
        );
    }
}

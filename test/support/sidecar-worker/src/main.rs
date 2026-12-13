//! An independent JSONL peer for the public SDK tests. No hardware or background tasks.
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::io::{self, BufRead, Read, Write};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const DEVICE: &str = "fake:buttons-dial";
const SIDE: usize = 4;
const MESSAGE_LIMIT: u64 = 1_500_000;
const INVALID: &str = "ERR_CONTRACT";
const UNSUPPORTED: &str = "ERR_UNSUPPORTED_OPERATION";
const PROTOCOL: &str = "ERR_IPC_PROTOCOL";
type Reply = Result<Value, &'static str>;

fn descriptor() -> Value {
    json!({
        "id": DEVICE, "adapterId": "hellgato.fake-sidecar", "modelId": "buttons-dial",
        "capabilities": {
            "keys": 1, "dials": 1, "touch": null, "dialPress": "native", "dialRelease": "native",
            "displays": [{"id":"key:0", "width":SIDE, "height":SIDE, "format":"rgb888", "partial":true}],
            "features": {"simulation":{"status":"native"}, "brightness":{"status":"emulated"}}
        }
    })
}

fn check_deadline(params: &Value) -> Result<(), &'static str> {
    let end = params["deadlineAt"].as_u64().ok_or(PROTOCOL)?;
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_millis();
    if u128::from(end) <= now {
        return Err("ERR_REQUEST_TIMEOUT");
    }
    Ok(())
}

fn draw(frame: &Value, side: usize, pixels: &mut [u8]) -> Result<(), &'static str> {
    if frame["type"] != "frame"
        || frame["format"] != "rgb888"
        || frame["width"] != side
        || frame["height"] != side
    {
        return Err(INVALID);
    }
    let (x, y, width, height) = if let Some(region) = frame.get("region") {
        let field = |key: &str| {
            region[key]
                .as_u64()
                .and_then(|n| usize::try_from(n).ok())
                .filter(|&n| n <= side)
                .ok_or(INVALID)
        };
        (field("x")?, field("y")?, field("width")?, field("height")?)
    } else {
        (0, 0, side, side)
    };
    let bytes = STANDARD
        .decode(frame["data"].as_str().ok_or(INVALID)?)
        .map_err(|_| INVALID)?;
    if width == 0
        || height == 0
        || x + width > side
        || y + height > side
        || bytes.len() != width * height * 3
    {
        return Err(INVALID);
    }
    for (row, colors) in bytes.chunks_exact(width * 3).enumerate() {
        let offset = ((y + row) * side + x) * 3;
        pixels[offset..offset + colors.len()].copy_from_slice(colors);
    }
    Ok(())
}

fn control(params: &Value) -> Result<&str, &'static str> {
    if params["type"] != "control" {
        return Err(INVALID);
    }
    let name = params["control"].as_str().ok_or(INVALID)?;
    let valid = match name {
        "brightness" | "knobBrightness" => params["value"].as_u64().is_some_and(|v| v <= 100),
        "followDisplayBrightness" => params["value"].is_boolean(),
        "clear" | "screensaver" => params.get("value").is_none() && params.get("path").is_none(),
        _ => return Err(UNSUPPORTED),
    };
    valid.then_some(name).ok_or(INVALID)
}

struct Peer {
    ready: bool,
    generation: u64,
    connected: bool,
    sequence: Option<u64>,
    pixels: [u8; SIDE * SIDE * 3],
    brightness: Value,
    writes: Vec<Value>,
    emit_keys: bool,
    slow: bool,
}

impl Peer {
    fn open(&mut self, params: &Value, output: &mut impl Write) -> Reply {
        if self.connected {
            return Err("ERR_DEVICE_BUSY");
        }
        let generation = params["generation"].as_u64().ok_or(PROTOCOL)?;
        if generation <= self.generation {
            return Err("ERR_STALE_GENERATION");
        }
        self.generation = generation;
        if params["deviceId"] != DEVICE {
            return Err("ERR_DEVICE_NOT_FOUND");
        }
        self.connected = true;
        self.sequence = None;
        self.pixels.fill(0);
        self.brightness = Value::Null;
        self.writes.clear();
        if self.emit_keys {
            for (index, state) in ["down", "up", "down", "up"].into_iter().enumerate() {
                let event = json!({"jsonrpc":"2.0", "method":"input", "params":{
                    "type":"key", "index":0, "state":state, "sequence":index+1,
                    "deviceId":DEVICE, "generation":generation, "sessionId":params["sessionId"]
                }});
                writeln!(output, "{event}").map_err(|_| "ERR_WORKER_PIPE")?;
            }
        }
        Ok(json!({"status":"open", "deviceId":DEVICE, "generation":generation}))
    }

    fn write(&mut self, method: &str, params: &Value) -> Reply {
        let sequence = params
            .get("sequence")
            .map(|n| n.as_u64().ok_or(INVALID))
            .transpose()?;
        if sequence
            .zip(self.sequence)
            .is_some_and(|(next, last)| next <= last)
        {
            return Err("ERR_OUTPUT_ORDER");
        }
        if self.slow {
            // Model a pending device transfer. The deadline must still be valid at commit.
            std::thread::sleep(Duration::from_millis(200));
            check_deadline(params)?;
        }
        let entry = if method == "setOutput" {
            if params["surfaceId"] != "key:0" {
                return Err(UNSUPPORTED);
            }
            draw(params, SIDE, &mut self.pixels)?;
            json!({"type":"frame"})
        } else {
            let name = control(params)?;
            match name {
                "clear" => self.pixels.fill(0),
                "brightness" => self.brightness = params["value"].clone(),
                _ => {}
            }
            json!({"type":"control", "control":name})
        };
        self.sequence = sequence.or(self.sequence);
        self.writes.push(entry);
        Ok(json!({"status":"applied", "sequence":sequence, "generation":self.generation}))
    }

    fn dispatch(&mut self, request: &Value, output: &mut impl Write) -> Reply {
        let method = request["method"].as_str().ok_or(PROTOCOL)?;
        let params = &request["params"];
        check_deadline(params)?;
        if method == "hello" {
            if self.ready || params["protocol"]["major"] != 1 {
                return Err("ERR_IPC_VERSION");
            }
            self.ready = true;
            return Ok(json!({
                "protocol":{"major":1,"minor":0}, "buildId":env!("CARGO_PKG_NAME"),
                "implementationVersion":env!("CARGO_PKG_VERSION"),
                "features":["deadlines","generation","base64-frames"],
                "maxMessageBytes":MESSAGE_LIMIT, "maxFrameBytes":1_048_576
            }));
        }
        if !self.ready {
            return Err("ERR_HANDSHAKE_REQUIRED");
        }
        match method {
            "discover" => return Ok(json!([descriptor()])),
            "open" => return self.open(params, output),
            "getState" if !self.connected => return Ok(json!({"state":"disconnected"})),
            _ => {}
        }
        if !self.connected {
            return Err("ERR_DEVICE_CLOSED");
        }
        if params["deviceId"] != DEVICE {
            return Err("ERR_DEVICE_ID");
        }
        if params["generation"] != self.generation {
            return Err("ERR_STALE_GENERATION");
        }
        match method {
            "getState" => Ok(json!({
                "state":"connected", "generation":self.generation, "deviceId":DEVICE,
                "brightness":self.brightness, "writes":self.writes, "writeCount":self.writes.len(),
                "frames":{"key:0":STANDARD.encode(self.pixels)}
            })),
            "close" => {
                self.connected = false;
                Ok(json!({"status":"closed"}))
            }
            "setOutput" | "setControl" => self.write(method, params),
            _ => Err(UNSUPPORTED),
        }
    }
}

fn main() -> io::Result<()> {
    let mut peer = Peer {
        ready: false,
        connected: false,
        generation: 0,
        sequence: None,
        pixels: [0; SIDE * SIDE * 3],
        writes: Vec::new(),
        brightness: Value::Null,
        emit_keys: false,
        slow: false,
    };
    for arg in std::env::args().skip(1) {
        match arg.as_str() {
            "--emit-keys" => peer.emit_keys = true,
            "--slow-output" => peer.slow = true,
            _ => return Err(io::Error::new(io::ErrorKind::InvalidInput, arg)),
        }
    }
    let mut ids = HashSet::new();
    let mut input = io::stdin().lock();
    let mut output = io::stdout().lock();
    let mut line = Vec::new();
    loop {
        line.clear();
        if input
            .by_ref()
            .take(MESSAGE_LIMIT)
            .read_until(b'\n', &mut line)?
            == 0
        {
            return Ok(());
        }
        if !line.ends_with(b"\n") || ids.len() >= 1024 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "Test stream exceeded its bounds",
            ));
        }
        let request: Value = serde_json::from_slice(&line)?;
        let id = request["id"]
            .as_str()
            .filter(|id| (1..=128).contains(&id.len()))
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "Missing request ID"))?;
        let result = if request["jsonrpc"] != "2.0"
            || !request["params"].is_object()
            || request.get("result").is_some()
            || request.get("error").is_some()
        {
            Err(PROTOCOL)
        } else if !ids.insert(id.to_owned()) {
            Err("ERR_DUPLICATE_REQUEST")
        } else {
            peer.dispatch(&request, &mut output)
        };
        let reply = match result {
            Ok(value) => json!({"jsonrpc":"2.0", "id":id, "result":value}),
            Err(code) => {
                json!({"jsonrpc":"2.0","id":id,"error":{"code":-32000,"message":code,"data":{"code":code}}})
            }
        };
        writeln!(output, "{reply}")?;
        output.flush()?;
    }
}

#[test]
fn sdk_examples_match_native_rgb_and_control_decoding() {
    let examples: Value = serde_json::from_str(include_str!(
        "../../../fixtures/architecture-contracts.json"
    ))
    .unwrap();
    for group in ["valid", "invalid"] {
        for example in examples[group].as_array().unwrap() {
            let value = &example["value"];
            let accepted = match example["contract"].as_str() {
                Some("DisplayFrame") if value["format"] == "rgb888" => {
                    draw(value, 2, &mut [0; 12]).is_ok()
                }
                Some("ControlCommand") => control(value).is_ok(),
                _ => continue,
            };
            assert_eq!(accepted, group == "valid", "{value}");
        }
    }
}

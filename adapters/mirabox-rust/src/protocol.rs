use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    io::{self, BufRead, Write},
    time::{Duration, Instant},
};

use crate::{
    descriptor, frame::decode_frame, input::InputDecoder, native::Backend, AdapterError, Result,
    MAX_MESSAGE_BYTES,
};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Request {
    pub id: Value,
    pub method: String,
    #[serde(default)]
    pub params: Value,
}

impl Request {
    pub fn parse(bytes: &[u8]) -> Result<Self> {
        if bytes.len() > MAX_MESSAGE_BYTES {
            return Err(AdapterError::new(
                "ERR_PROTOCOL",
                "Message exceeds its byte limit",
            ));
        }
        let request: Self = serde_json::from_slice(bytes)
            .map_err(|_| AdapterError::new("ERR_PROTOCOL", "Invalid request JSON"))?;
        let valid_id = request
            .id
            .as_str()
            .is_some_and(|value| !value.is_empty() && value.len() <= 128)
            || request
                .id
                .as_u64()
                .is_some_and(|value| value <= 9_007_199_254_740_991);
        if !valid_id
            || request.method.is_empty()
            || request.method.len() > 64
            || (!request.params.is_null() && !request.params.is_object())
        {
            return Err(AdapterError::new(
                "ERR_PROTOCOL",
                "Invalid request envelope",
            ));
        }
        Ok(request)
    }
}

pub fn read_request(reader: &mut impl BufRead) -> Result<Option<Request>> {
    let mut line = Vec::new();
    let read = std::io::Read::take(&mut *reader, (MAX_MESSAGE_BYTES + 1) as u64)
        .read_until(b'\n', &mut line)
        .map_err(|_| AdapterError::new("ERR_PROTOCOL", "Cannot read command stream"))?;
    if read == 0 {
        return Ok(None);
    }
    if line.len() > MAX_MESSAGE_BYTES {
        return Err(AdapterError::new(
            "ERR_PROTOCOL",
            "Message exceeds its byte limit",
        ));
    }
    Request::parse(&line).map(Some)
}

fn string<'a>(params: &'a Value, key: &str) -> Result<&'a str> {
    params
        .get(key)
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty() && value.len() <= 128)
        .ok_or_else(|| AdapterError::new("ERR_CONTRACT", format!("Missing or invalid {key}")))
}

fn brightness(value: Option<&Value>) -> Result<u8> {
    value
        .and_then(Value::as_u64)
        .filter(|value| *value <= 100)
        .map(|value| value as u8)
        .ok_or_else(|| {
            AdapterError::new(
                "ERR_CONTRACT",
                "Brightness must be an integer between 0 and 100",
            )
        })
}

pub struct Controller<B: Backend> {
    backend: B,
    device: Option<String>,
    generation: u64,
    session_id: Option<String>,
    sequence: u64,
    started: Instant,
    decoder: InputDecoder,
}

impl<B: Backend> Controller<B> {
    pub fn new(backend: B) -> Self {
        Self {
            backend,
            device: None,
            generation: 0,
            session_id: None,
            sequence: 0,
            started: Instant::now(),
            decoder: InputDecoder::default(),
        }
    }
    pub fn execute(&mut self, request: &Request) -> Value {
        match self.dispatch(&request.method, &request.params) {
            Ok(result) => json!({"id":request.id,"result":result}),
            Err(error) => json!({"id":request.id,"error":error}),
        }
    }
    fn check_output_context(&self, params: &Value) -> Result<()> {
        if let Some(generation) = params.get("generation") {
            if generation.as_u64() != Some(self.generation) {
                return Err(AdapterError::new(
                    "ERR_STALE_GENERATION",
                    "Output belongs to a different device generation",
                ));
            }
        }
        if let Some(device_id) = params.get("deviceId") {
            if device_id.as_str() != self.device.as_deref() {
                return Err(AdapterError::new(
                    "ERR_DEVICE_ID",
                    "Output belongs to a different device",
                ));
            }
        }
        if let Some(session_id) = params.get("sessionId") {
            if session_id.as_str() != self.session_id.as_deref() {
                return Err(AdapterError::new(
                    "ERR_SESSION",
                    "Output belongs to a different session",
                ));
            }
        }
        Ok(())
    }
    fn dispatch(&mut self, method: &str, params: &Value) -> Result<Value> {
        match method {
            "describe" => Ok(descriptor()),
            "discover" => Ok(json!({"devices":self.backend.discover()?})),
            "open" => {
                if self.device.is_some() {
                    return Err(AdapterError::new(
                        "ERR_STATE",
                        "Close the current device before opening",
                    ));
                }
                let device_id = string(params, "deviceId")?;
                let level = if params.get("brightness").is_some() {
                    brightness(params.get("brightness"))?
                } else {
                    52
                };
                let generation = match params.get("generation") {
                    Some(value) => value.as_u64().filter(|value| {
                        *value > self.generation && *value <= 9_007_199_254_740_991
                    }),
                    None => self.generation.checked_add(1),
                }
                .ok_or_else(|| {
                    AdapterError::new("ERR_CONTRACT", "Generation must increase on every open")
                })?;
                let session_id = if params.get("sessionId").is_some() {
                    Some(string(params, "sessionId")?.to_owned())
                } else {
                    None
                };
                self.backend.open(device_id, level)?;
                self.device = Some(device_id.to_owned());
                self.generation = generation;
                self.session_id = session_id;
                self.sequence = 0;
                self.decoder = InputDecoder::default();
                let firmware = self.backend.firmware();
                let warnings = if crate::model::current().recognizes_firmware(firmware) {
                    vec![]
                } else {
                    vec![
                        json!({"code":"DEVICE_FIRMWARE_UNTESTED","observed":firmware,"tested":crate::model::current().firmware()}),
                    ]
                };
                let vibration_status = if self.backend.vibration_supported() {
                    "native"
                } else {
                    "unsupported"
                };
                Ok(
                    json!({"status":"open","deviceId":device_id,"generation":generation,"sessionId":self.session_id,"firmware":firmware,"warnings":warnings,
                        "capabilities":{"features":{"vibration":{"status":vibration_status}}}}),
                )
            }
            "frame" => {
                if self.device.is_none() {
                    return Err(AdapterError::new("ERR_DEVICE_CLOSED", "Device is not open"));
                }
                self.check_output_context(params)?;
                if params.get("region").is_some() {
                    return Err(AdapterError::new(
                        "ERR_FRAME",
                        "Partial hardware output is unsupported",
                    ));
                }
                let encoded = params
                    .get("jpeg")
                    .and_then(Value::as_str)
                    .ok_or_else(|| AdapterError::new("ERR_FRAME", "Missing JPEG frame"))?;
                let bytes = decode_frame(
                    encoded,
                    params.get("width").and_then(Value::as_u64).unwrap_or(0),
                    params.get("height").and_then(Value::as_u64).unwrap_or(0),
                )?;
                let started = Instant::now();
                self.backend.frame(&bytes)?;
                Ok(
                    json!({"status":if self.backend.simulated() {"applied"} else {"submitted"},"verification":if self.backend.simulated() {"simulation"} else {"unconfirmed"},"bytes":bytes.len(),"submitMs":started.elapsed().as_secs_f64()*1000.0,
                    "deviceId":self.device,"generation":self.generation}),
                )
            }
            "control" => {
                if self.device.is_none() {
                    return Err(AdapterError::new("ERR_DEVICE_CLOSED", "Device is not open"));
                }
                self.check_output_context(params)?;
                let name = string(params, "control")?;
                match name {
                    "brightness" => {
                        self.backend.control(name, Some(brightness(params.get("value"))?))?;
                    }
                    "knobBrightness" if crate::model::current() == crate::model::Model::Pro => {
                        self.backend.control(name, Some(brightness(params.get("value"))?))?;
                    }
                    "sleep" | "wake" => self.backend.control(name, None)?,
                    "vibration" => {
                        let enabled = params
                            .get("value")
                            .and_then(Value::as_bool)
                            .ok_or_else(|| {
                                AdapterError::new("ERR_CONTRACT", "Vibration must be a boolean")
                            })?;
                        self.backend.set_vibration(enabled)?;
                    }
                    _ => {
                        return Err(AdapterError::new(
                            "ERR_UNSUPPORTED",
                            "Unsupported volatile control for this model",
                        ))
                    }
                }
                Ok(
                    json!({"status":if self.backend.simulated() {"applied"} else {"submitted"},"verification":if self.backend.simulated() {"simulation"} else {"unconfirmed"}}),
                )
            }
            "close" => {
                self.close()?;
                Ok(json!({"status":"closed"}))
            }
            _ => Err(AdapterError::new("ERR_METHOD", "Unknown adapter method")),
        }
    }
    pub fn poll_timeout(&self) -> Option<Duration> {
        self.device.as_ref().map(|_| self.backend.poll_timeout())
    }
    #[cfg(windows)]
    pub fn input_ready_event(&self) -> Option<*mut std::ffi::c_void> {
        self.device.as_ref()?;
        self.backend.input_ready_event()
    }
    pub fn poll(&mut self) -> Result<Vec<Value>> {
        let mut events = Vec::new();
        self.backend.maintain()?;
        for packet in self.backend.poll()? {
            for mut input in self
                .decoder
                .decode(&packet, self.started.elapsed().as_secs_f64())
            {
                let Some(device) = &self.device else {
                    continue;
                };
                self.sequence += 1;
                input["event"] = json!(if input["type"] == "touchPoint" {
                    "touchPoint"
                } else {
                    "input"
                });
                input["deviceId"] = json!(device);
                input["generation"] = json!(self.generation);
                input["sessionId"] = json!(self.session_id);
                input["sequence"] = json!(self.sequence);
                events.push(input);
            }
        }
        Ok(events)
    }
    pub fn close(&mut self) -> Result<()> {
        let result = self.backend.close();
        self.device = None;
        self.decoder = InputDecoder::default();
        result
    }
}

#[derive(Default)]
pub struct FakeBackend {
    opened: bool,
    firmware: Option<String>,
}
impl Backend for FakeBackend {
    fn firmware(&self) -> &str {
        self.firmware
            .as_deref()
            .unwrap_or(crate::model::current().firmware())
    }
    fn simulated(&self) -> bool {
        true
    }
    fn discover(&mut self) -> Result<Vec<Value>> {
        Ok(vec![crate::device_descriptor("fake-n4-pro", true)])
    }
    fn open(&mut self, id: &str, _: u8) -> Result<()> {
        if id != "fake-n4-pro" || self.opened {
            return Err(AdapterError::new(
                "ERR_DEVICE_OPEN",
                "Invalid fake device or open state",
            ));
        }
        self.opened = true;
        Ok(())
    }
    fn frame(&mut self, _: &[u8]) -> Result<()> {
        Ok(())
    }
    fn control(&mut self, _: &str, _: Option<u8>) -> Result<()> {
        Ok(())
    }
    fn vibration_supported(&self) -> bool {
        self.opened && crate::model::current().supports_vibration(self.firmware())
    }
    fn set_vibration(&mut self, _: bool) -> Result<()> {
        if !self.vibration_supported() {
            return Err(AdapterError::new(
                "ERR_UNSUPPORTED",
                "Vibration control is unavailable",
            ));
        }
        Ok(())
    }
    fn poll(&mut self) -> Result<Vec<Vec<u8>>> {
        Ok(Vec::new())
    }
    fn maintain(&mut self) -> Result<()> {
        Ok(())
    }
    fn close(&mut self) -> Result<()> {
        self.opened = false;
        Ok(())
    }
}

pub fn emit(value: &Value) -> io::Result<()> {
    #[cfg(windows)]
    if let Some(output) = RESERVED_OUTPUT.get() {
        let mut output = output
            .lock()
            .map_err(|_| io::Error::other("JSON output lock was poisoned"))?;
        serde_json::to_writer(&mut *output, value)?;
        output.write_all(b"\n")?;
        return output.flush();
    }
    let stdout = io::stdout();
    let mut output = stdout.lock();
    serde_json::to_writer(&mut output, value)?;
    output.write_all(b"\n")?;
    output.flush()
}

#[cfg(windows)]
static RESERVED_OUTPUT: std::sync::OnceLock<std::sync::Mutex<std::fs::File>> =
    std::sync::OnceLock::new();

#[cfg(windows)]
pub fn reserve_output() -> Result<()> {
    use std::{ffi::c_void, os::windows::io::FromRawHandle, ptr};
    #[link(name = "kernel32")]
    extern "system" {
        fn GetStdHandle(which: u32) -> *mut c_void;
        fn SetStdHandle(which: u32, handle: *mut c_void) -> i32;
        fn GetCurrentProcess() -> *mut c_void;
        fn DuplicateHandle(
            source_process: *mut c_void,
            source: *mut c_void,
            target_process: *mut c_void,
            target: *mut *mut c_void,
            access: u32,
            inherit: i32,
            options: u32,
        ) -> i32;
        fn CloseHandle(handle: *mut c_void) -> i32;
    }
    #[link(name = "ucrt")]
    extern "C" {
        fn _dup2(source: i32, target: i32) -> i32;
    }
    if RESERVED_OUTPUT.get().is_some() {
        return Ok(());
    }
    unsafe {
        let process = GetCurrentProcess();
        let original = GetStdHandle(-11_i32 as u32);
        let stderr = GetStdHandle(-12_i32 as u32);
        let mut reserved = ptr::null_mut();
        if original.is_null()
            || original as isize == -1
            || stderr.is_null()
            || stderr as isize == -1
            || DuplicateHandle(process, original, process, &mut reserved, 0, 0, 2) == 0
        {
            return Err(AdapterError::new(
                "ERR_PROTOCOL",
                "Cannot reserve JSON output handle",
            ));
        }
        if _dup2(2, 1) != 0 || SetStdHandle(-11_i32 as u32, stderr) == 0 {
            CloseHandle(reserved);
            return Err(AdapterError::new(
                "ERR_PROTOCOL",
                "Cannot isolate vendor stdout",
            ));
        }
        let file = std::fs::File::from_raw_handle(reserved);
        RESERVED_OUTPUT
            .set(std::sync::Mutex::new(file))
            .map_err(|_| AdapterError::new("ERR_PROTOCOL", "JSON output was already reserved"))?;
    }
    Ok(())
}

#[cfg(not(windows))]
pub fn reserve_output() -> Result<()> {
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::{engine::general_purpose::STANDARD, Engine};
    use image::{codecs::jpeg::JpegEncoder, Rgb, RgbImage};
    use std::io::Cursor;

    #[test]
    fn jsonl_accepts_the_line_limit_and_rejects_invalid_envelopes() {
        let mut line = br#"{"id":9007199254740991,"method":"describe"}"#.to_vec();
        line.resize(MAX_MESSAGE_BYTES - 1, b' ');
        line.push(b'\n');
        let mut input = Cursor::new(&line);
        assert_eq!(
            read_request(&mut input).unwrap().unwrap().method,
            "describe"
        );
        assert!(read_request(&mut input).unwrap().is_none());
        line.insert(MAX_MESSAGE_BYTES - 1, b' ');
        assert_eq!(
            read_request(&mut Cursor::new(line)).err().unwrap().code,
            "ERR_PROTOCOL"
        );

        for request in [
            json!({"id":null,"method":"describe"}),
            json!({"id":-1,"method":"describe"}),
            json!({"id":9_007_199_254_740_992_u64,"method":"describe"}),
            json!({"id":1.5,"method":"describe"}),
            json!({"id":"","method":"describe"}),
            json!({"id":"a".repeat(129),"method":"describe"}),
            json!({"id":1,"method":""}),
            json!({"id":1,"method":"describe","params":[]}),
            json!({"id":1,"method":"describe","extra":true}),
        ] {
            let bytes = serde_json::to_vec(&request).unwrap();
            assert!(Request::parse(&bytes).is_err(), "{request}");
        }
    }

    #[derive(Default)]
    struct ObservedBackend {
        submissions: Vec<Vec<u8>>,
        controls: Vec<(String, Option<u8>)>,
        reports: Vec<Vec<u8>>,
    }

    impl Backend for ObservedBackend {
        fn discover(&mut self) -> Result<Vec<Value>> {
            Ok(vec![])
        }
        fn firmware(&self) -> &str {
            "V4.N4 Pro E.02.099"
        }
        fn open(&mut self, _: &str, _: u8) -> Result<()> {
            Ok(())
        }
        fn frame(&mut self, jpeg: &[u8]) -> Result<()> {
            self.submissions.push(jpeg.to_vec());
            Ok(())
        }
        fn control(&mut self, name: &str, level: Option<u8>) -> Result<()> {
            self.controls.push((name.into(), level));
            Ok(())
        }
        fn poll(&mut self) -> Result<Vec<Vec<u8>>> {
            Ok(std::mem::take(&mut self.reports))
        }
        fn maintain(&mut self) -> Result<()> {
            Ok(())
        }
        fn close(&mut self) -> Result<()> {
            Ok(())
        }
    }

    fn execute(controller: &mut Controller<impl Backend>, method: &str, params: Value) -> Value {
        controller.execute(&Request {
            id: json!("request"),
            method: method.into(),
            params,
        })
    }

    #[test]
    fn output_requires_the_active_session_and_passes_the_wire_frame_once() {
        let mut controller = Controller::new(ObservedBackend::default());
        let open = |generation, session| json!({"deviceId":"selected","generation":generation,"sessionId":session});
        execute(&mut controller, "open", open(7, "prior"));
        controller.close().unwrap();
        for (method, params, expected) in [
            ("frame", json!({}), "ERR_DEVICE_CLOSED"),
            ("open", open(7, "prior"), "ERR_CONTRACT"),
        ] {
            assert_eq!(
                execute(&mut controller, method, params)["error"]["code"],
                expected
            );
        }
        let open = execute(&mut controller, "open", open(8, "active"));
        assert_eq!(
            open["result"]["warnings"],
            json!([{
                "code":"DEVICE_FIRMWARE_UNTESTED","observed":"V4.N4 Pro E.02.099","tested":crate::EXPECTED_FIRMWARE
            }])
        );

        for (params, expected) in [
            (json!({"generation":7}), "ERR_STALE_GENERATION"),
            (json!({"deviceId":"other"}), "ERR_DEVICE_ID"),
            (json!({"sessionId":"prior"}), "ERR_SESSION"),
            (json!({"control":"brightness","value":101}), "ERR_CONTRACT"),
            (
                json!({"control":"knobBrightness","value":true}),
                "ERR_CONTRACT",
            ),
            (json!({"control":"vibration","value":1}), "ERR_CONTRACT"),
            (json!({"control":"setStandbyImage"}), "ERR_UNSUPPORTED"),
        ] {
            assert_eq!(
                execute(&mut controller, "control", params)["error"]["code"],
                expected
            );
        }
        let partial = execute(&mut controller, "frame", json!({"region":[0,0,800,480]}));
        assert_eq!(partial["error"]["code"], "ERR_FRAME");
        let image = RgbImage::from_fn(800, 480, |x, _| {
            if x < 400 {
                Rgb([240, 8, 2])
            } else {
                Rgb([5, 6, 177])
            }
        });
        let mut jpeg = Vec::new();
        JpegEncoder::new(&mut jpeg).encode_image(&image).unwrap();
        let reply = execute(
            &mut controller,
            "frame",
            json!({
                "jpeg":STANDARD.encode(&jpeg),"width":800,"height":480,
                "deviceId":"selected","generation":8,"sessionId":"active"
            }),
        );
        assert_eq!(reply["id"], "request");
        let result = &reply["result"];
        for (field, expected) in [
            ("status", json!("submitted")),
            ("verification", json!("unconfirmed")),
            ("bytes", json!(jpeg.len())),
            ("deviceId", json!("selected")),
            ("generation", json!(8)),
        ] {
            assert_eq!(result[field], expected, "{field}");
        }
        let control = execute(
            &mut controller,
            "control",
            json!({"control":"knobBrightness","value":0}),
        );
        assert_eq!(control["result"]["status"], "submitted");
        assert_eq!(controller.backend.submissions, [jpeg]);
        assert_eq!(
            controller.backend.controls,
            [("knobBrightness".into(), Some(0))]
        );
    }

    #[test]
    fn input_events_are_sequenced_again_from_one_after_reopen() {
        let mut controller = Controller::new(ObservedBackend::default());
        let key = b"ACK\0\0OK\0\0\x01\x01".to_vec();
        let point = b"ACK\0ARX\0\0\0\x00\x20\x00\x38".to_vec();
        for (generation, session) in [(1, "first"), (2, "next")] {
            execute(
                &mut controller,
                "open",
                json!({"deviceId":"selected","sessionId":session}),
            );
            controller
                .backend
                .reports
                .extend([point.clone(), key.clone()]);
            assert_eq!(
                controller.poll().unwrap(),
                [
                    json!({"event":"touchPoint","type":"touchPoint","x":32,"y":50,"rawY":56,
                    "deviceId":"selected","generation":generation,"sessionId":session,"sequence":1}),
                    json!({"event":"input","type":"key","index":0,"state":"down","raw":{"code":1,"state":1},
                    "deviceId":"selected","generation":generation,"sessionId":session,"sequence":2}),
                ]
            );
            controller.close().unwrap();
            controller.backend.reports.push(key.clone());
            assert!(controller.poll().unwrap().is_empty());
        }
    }

    #[test]
    fn verified_pro_firmware_supports_vibration() {
        for firmware in crate::VERIFIED_PRO_FIRMWARE {
            assert!(crate::model::Model::Pro.supports_vibration(firmware), "{firmware}");
        }
    }

    #[test]
    fn firmware_recognition_and_vibration_support_use_distinct_versions() {
        for (firmware, verified, vibration) in [
            ("V4.N4 Pro E.02.010", true, true),
            ("V4.N4 Pro E_HJDF.02.015", true, true),
            ("V4.N4 Pro E_HJDF.02.005", false, false),
            ("V4.N4 Pro E_HJDF.02.006", false, true),
            ("V4.N4 Pro E_HJDF.02.016", false, true),
            ("V4.N4 Pro E_HJDF.02.015.beta", false, false),
            ("V4.N4 Pro E_HJDF2.02.015", false, false),
            ("V4.N4 Pro_HJDF.02.015", true, true),
            ("V4.N4 Pro_HJDF.02.005", false, false),
            ("V4.N4 Pro_HJDF.02.006", false, true),
            ("V4.N4 Pro E.02.005", false, false),
            ("V4.N4 Pro E.02.006", false, true),
            ("V4.N4 Pro.02.010", false, true),
            ("V4.Unknown.02.010", false, false),
            ("V4.N4 Pro E.02.010.beta", false, false),
        ] {
            let mut worker = Controller::new(FakeBackend {
                firmware: Some(firmware.into()),
                ..FakeBackend::default()
            });
            let opened = execute(&mut worker, "open", json!({"deviceId":"fake-n4-pro"}));
            let result = &opened["result"];
            assert_eq!(result["warnings"] == json!([]), verified, "{firmware}");
            assert_eq!(
                result["capabilities"]["features"]["vibration"]["status"],
                if vibration { "native" } else { "unsupported" },
                "{firmware}"
            );
            for enabled in [true, false] {
                let request = json!({"control":"vibration","value":enabled});
                let reply = execute(&mut worker, "control", request);
                if vibration {
                    assert_eq!(reply["result"]["status"], "applied", "{firmware}");
                } else {
                    assert_eq!(reply["error"]["code"], "ERR_UNSUPPORTED", "{firmware}");
                }
            }
        }
    }
}

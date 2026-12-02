use std::collections::VecDeque;
use std::time::{Duration, Instant};

use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Map, Value};

use crate::Error;

pub(crate) const DEVICE_ID: &str = "fake:buttons-dial";
const SURFACES: [&str; 2] = ["key:0", "key:1"];
const SIDE: usize = 4;
const CHANNELS: usize = 3;
type Pixels = [u8; SIDE * SIDE * CHANNELS];

pub(crate) fn descriptor() -> Value {
    let mut features = Map::new();
    for name in [
        "brightness",
        "clear",
        "fill",
        "sleep",
        "wake",
        "sleepDuration",
        "screensaver",
        "knobBrightness",
        "followDisplayBrightness",
    ] {
        features.insert(
            name.into(),
            json!({"status":"emulated","limitations":["In-memory simulation only"]}),
        );
    }
    features.insert(
        "simulation".into(),
        json!({"status":"native","limitations":["No physical hardware evidence"]}),
    );
    let displays = SURFACES
        .map(|id| json!({"id":id,"width":SIDE,"height":SIDE,"format":"rgb888","partial":true}));
    json!({
        "id": DEVICE_ID, "adapterId": "hellgato.fake-sidecar", "modelId": "buttons-dial",
        "firmware": "simulation", "capabilities": {
            "keys": 2, "dials": 1, "touch": null, "displays": displays,
            "dialPress": "native", "dialRelease": "native", "features": features
        }
    })
}

pub(crate) struct Device {
    frames: [Option<Pixels>; 2],
    writes: VecDeque<Value>,
    write_count: u64,
    brightness: u8,
    knob_brightness: Option<u8>,
    sleeping: bool,
    sleep_seconds: u64,
    last_activity: Instant,
}

impl Default for Device {
    fn default() -> Self {
        Self {
            frames: [None; 2],
            writes: VecDeque::new(),
            write_count: 0,
            brightness: 100,
            knob_brightness: None,
            sleeping: false,
            sleep_seconds: 0,
            last_activity: Instant::now(),
        }
    }
}

fn surface(id: &Value) -> Result<usize, Error> {
    SURFACES
        .iter()
        .position(|name| Some(*name) == id.as_str())
        .ok_or_else(|| Error::unsupported("Unknown display surface"))
}

fn coordinate(value: &Value) -> Result<usize, Error> {
    value
        .as_u64()
        .filter(|&n| n <= SIDE as u64)
        .map(|n| n as usize)
        .ok_or_else(|| Error::contract("Invalid frame region"))
}

fn level(value: &Value) -> Result<u8, Error> {
    value
        .as_u64()
        .filter(|&n| n <= 100)
        .map(|n| n as u8)
        .ok_or_else(|| Error::contract("Invalid brightness"))
}

impl Device {
    fn poll_idle(&mut self) {
        if self.sleep_seconds != 0
            && self.last_activity.elapsed() >= Duration::from_secs(self.sleep_seconds)
        {
            self.sleeping = true;
        }
    }

    fn record(&mut self, write: Value) {
        if self.writes.len() == 64 {
            self.writes.pop_front();
        }
        self.writes.push_back(write);
        self.write_count += 1;
    }

    pub(crate) fn state(&mut self, connected: bool) -> Value {
        if connected {
            self.poll_idle();
        }
        let knob = self.knob_brightness.unwrap_or(self.brightness);
        let frames: Map<String, Value> = SURFACES
            .iter()
            .zip(&self.frames)
            .filter_map(|(id, frame)| {
                frame
                    .as_ref()
                    .map(|pixels| ((*id).into(), json!(STANDARD.encode(pixels))))
            })
            .collect();
        json!({
            "connected": connected, "brightness": self.brightness, "screenBrightness": self.brightness,
            "sleeping": self.sleeping, "idle": self.sleeping, "sleepDuration": self.sleep_seconds,
            "screensaverReady": false, "screensaverActive": false,
            "knobBrightness": knob, "followDisplayBrightness": self.knob_brightness.is_none(),
            "knobBrightnessLevel": if self.sleeping { 0 } else { knob },
            "stateVerification": "simulation", "writeCount": self.write_count, "writes": self.writes,
            "frames": frames
        })
    }

    pub(crate) fn output(&mut self, p: &Value, sequence: Option<u64>) -> Result<Value, Error> {
        let index = surface(&p["surfaceId"])?;
        let (x, y, width, height) = match p.get("region") {
            Some(region) => (
                coordinate(&region["x"])?,
                coordinate(&region["y"])?,
                coordinate(&region["width"])?,
                coordinate(&region["height"])?,
            ),
            None => (0, 0, coordinate(&p["width"])?, coordinate(&p["height"])?),
        };
        if width == 0 || height == 0 || x + width > SIDE || y + height > SIDE {
            return Err(Error::contract("Invalid frame region"));
        }
        let data = p["data"]
            .as_str()
            .ok_or_else(|| Error::contract("Missing frame data"))?;
        let pixels = STANDARD
            .decode(data)
            .map_err(|_| Error::contract("Invalid frame data"))?;
        let stride = width * CHANNELS;
        if pixels.len() != stride * height {
            return Err(Error::contract("Frame size does not match its region"));
        }
        self.poll_idle();
        let frame = self.frames[index].get_or_insert([0; SIDE * SIDE * CHANNELS]);
        for (row, patch) in pixels.chunks_exact(stride).enumerate() {
            let start = ((row + y) * SIDE + x) * CHANNELS;
            frame[start..start + stride].copy_from_slice(patch);
        }
        self.record(json!({"type":"frame","surfaceId":SURFACES[index],"sequence":sequence}));
        Ok(json!({"status":"applied","verification":"simulation"}))
    }

    pub(crate) fn control(&mut self, p: &Value, sequence: Option<u64>) -> Result<Value, Error> {
        let kind = p["control"]
            .as_str()
            .ok_or_else(|| Error::contract("Missing control"))?;
        self.poll_idle();
        let mut result = json!({"status":"applied","verification":"simulation","screensaverActive":false,"logoActive":false});
        match kind {
            "brightness" => {
                let value = level(&p["value"])?;
                if value == 0 {
                    self.sleeping = true;
                } else if !self.sleeping || value >= self.brightness {
                    self.brightness = value;
                    self.sleeping = false;
                    self.last_activity = Instant::now();
                }
            }
            "sleepDuration" => {
                self.sleep_seconds = p["value"]
                    .as_u64()
                    .ok_or_else(|| Error::contract("Invalid sleep duration"))?;
                self.last_activity = Instant::now();
            }
            "sleep" | "screensaver" => self.sleeping = true,
            "wake" => {
                self.sleeping = false;
                self.last_activity = Instant::now();
            }
            "knobBrightness" => self.knob_brightness = Some(level(&p["value"])?),
            "followDisplayBrightness" => {
                let follow = p["value"]
                    .as_bool()
                    .ok_or_else(|| Error::contract("Invalid follow setting"))?;
                self.knob_brightness = if follow {
                    None
                } else {
                    Some(self.knob_brightness.unwrap_or(self.brightness))
                };
            }
            "clear" | "fill" => {
                let color: [u8; CHANNELS] = if kind == "clear" {
                    [0; CHANNELS]
                } else {
                    serde_json::from_value(p["color"].clone())
                        .map_err(|_| Error::contract("Invalid fill color"))?
                };
                let mut pixels = [0; SIDE * SIDE * CHANNELS];
                pixels.as_chunks_mut::<CHANNELS>().0.fill(color);
                if let Some(id) = p.get("surfaceId") {
                    self.frames[surface(id)?] = Some(pixels);
                    result["normalStateEffect"] = json!("surface");
                } else {
                    self.frames.fill(Some(pixels));
                    result["normalStateEffect"] = json!("replace-all");
                }
            }
            _ => {
                return Err(Error::unsupported(
                    "Control not implemented by fake backend",
                ))
            }
        }
        self.record(json!({"type":"control","control":kind,"sequence":sequence}));
        result["idle"] = json!(self.sleeping);
        result["sleeping"] = json!(self.sleeping);
        Ok(result)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sleeping_remembers_brightness_and_restores_independent_knob_level() {
        let mut device = Device::default();
        for (name, value) in [
            ("brightness", 80),
            ("knobBrightness", 40),
            ("sleepDuration", 2),
        ] {
            device
                .control(&json!({"control":name,"value":value}), None)
                .unwrap();
        }
        device.last_activity = Instant::now() - Duration::from_secs(3);
        assert_eq!(device.state(true)["knobBrightnessLevel"], 0);
        device
            .control(&json!({"control":"brightness","value":30}), None)
            .unwrap();
        assert_eq!(device.state(true)["brightness"], 80);
        device.control(&json!({"control":"wake"}), None).unwrap();
        assert_eq!(device.state(true)["knobBrightnessLevel"], 40);
        device
            .control(
                &json!({"control":"followDisplayBrightness","value":true}),
                None,
            )
            .unwrap();
        assert_eq!(device.state(true)["knobBrightnessLevel"], 80);
    }
}

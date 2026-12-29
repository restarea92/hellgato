pub mod frame;
pub mod input;
pub mod model;
pub mod native;
mod profile_layout;
pub mod protocol;

use serde::Serialize;
use serde_json::{json, Value};

pub const EXPECTED_FIRMWARE: &str = "V4.N4 Pro E.02.010";
pub const VERIFIED_PRO_FIRMWARE: &[&str] = &[
    EXPECTED_FIRMWARE,
    "V4.N4 Pro_HJDF.02.015",
    "V4.N4 Pro E_HJDF.02.015",
];
pub const MAX_FRAME_BYTES: usize = 1_048_576;
pub const MAX_MESSAGE_BYTES: usize = 1_500_000;

#[derive(Debug, Clone, Serialize)]
pub struct AdapterError {
    pub code: String,
    pub message: String,
}

impl AdapterError {
    pub fn new(code: &str, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
        }
    }
}

impl std::fmt::Display for AdapterError {
    fn fmt(&self, output: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(output, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for AdapterError {}

pub type Result<T> = std::result::Result<T, AdapterError>;

pub use model::descriptor;

pub fn device_descriptor(id: &str, simulation: bool) -> Value {
    let model = model::current();
    let descriptor = descriptor();
    let layout = &descriptor["layout"];
    let capabilities = &descriptor["capabilities"];
    let mut displays: Vec<_> = layout["keys"].as_array().expect("descriptor has keys").iter().map(|key|
        json!({"id":key["id"],"width":key["sourceWidth"],"height":key["sourceHeight"],"format":"jpeg","partial":false})).collect();
    let strip = &layout["strip"];
    if !strip.is_null() {
        displays.push(json!({"id":"touch","width":strip["logicalWidth"],"height":strip["logicalHeight"],"format":"jpeg","partial":true}));
    }
    displays.push(json!({"id":"lcd","width":layout["width"],"height":layout["height"],"format":"jpeg","partial":false}));
    let display_name = match model {
        model::Model::Pro if simulation => "Simulated N4 Pro E",
        model::Model::Pro => "Mirabox N4 Pro E",
        model::Model::N4Cn => "N4 CN",
        model::Model::N4Profile(profile) => &profile.name,
    };
    let mut value = json!({"id":id,"adapterId":model.id(),"modelId":descriptor["modelId"],"displayName":display_name,
        "firmware":if simulation {model.firmware()}else{""},"capabilities":{
            "keys":capabilities["keys"],"dials":capabilities["dials"],"displays":displays,
            "dialPress":"pulse","dialRelease":"unavailable","features":{"brightness":{"status":"native"},
            "sleep":{"status":"native"},"wake":{"status":"native"}}}});
    let feature = if model == model::Model::Pro {
        "knobBrightness"
    } else {
        "keyRelease"
    };
    value["capabilities"]["features"][feature] = json!({"status":"native"});
    if capabilities["touch"] == true {
        value["capabilities"]["touch"] =
            json!({"width":strip["logicalWidth"],"height":strip["logicalHeight"]});
    }
    value
}

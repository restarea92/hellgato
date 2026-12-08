use std::sync::OnceLock;
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Model {
    Pro,
    N4Cn,
    N4Profile(&'static N4Profile),
}
#[derive(Debug, PartialEq, serde::Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct N4Profile {
    pub id: String,
    pub name: String,
    pub vendor_id: u16,
    pub product_id: u16,
    pub layout: Option<crate::profile_layout::ProfileLayout>,
}

pub fn select_profile(encoded: &str) -> Result<(), String> {
    let profile: N4Profile = serde_json::from_str(encoded).map_err(|error| error.to_string())?;
    if profile.id.is_empty()
        || profile.id.len() > 63
        || !profile
            .id
            .starts_with(|c: char| c.is_ascii_lowercase() || c.is_ascii_digit())
        || !profile
            .id
            .bytes()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-')
        || profile.name.trim().is_empty()
        || profile.name.chars().count() > 63
        || profile.name.chars().any(char::is_control)
        || profile.vendor_id == 0
        || profile.product_id == 0
        || profile
            .layout
            .as_ref()
            .is_some_and(|layout| !layout.validate())
    {
        return Err("Invalid N4 profile".into());
    }
    static PROFILE: OnceLock<N4Profile> = OnceLock::new();
    PROFILE
        .set(profile)
        .map_err(|_| "Profile already configured")?;
    MODEL
        .set(Model::N4Profile(PROFILE.get().ok_or("Missing profile")?))
        .map_err(|_| "Model already configured".into())
}
static MODEL: OnceLock<Model> = OnceLock::new();
pub fn current() -> Model {
    *MODEL.get().unwrap_or(&Model::Pro)
}
pub fn select(name: &str) -> Result<(), String> {
    let model = match name {
        "n4-cn" => Model::N4Cn,
        _ => return Err("Unknown compatibility model".into()),
    };
    MODEL
        .set(model)
        .map_err(|_| "Model already configured".into())
}
impl Model {
    pub fn id(self) -> &'static str {
        match self {
            Self::N4Profile(profile) => &profile.id,
            Self::Pro => "mirabox",
            Self::N4Cn => "mirabox-n4-cn",
        }
    }
    pub fn firmware(self) -> &'static str {
        match self {
            Self::N4Profile(_) => "unverified",
            Self::Pro => crate::EXPECTED_FIRMWARE,
            Self::N4Cn => "V3.293N4.01.006",
        }
    }
    pub fn recognizes_firmware(self, firmware: &str) -> bool {
        match self {
            Self::Pro => crate::VERIFIED_PRO_FIRMWARE.contains(&firmware),
            _ => firmware == self.firmware(),
        }
    }
    pub fn usb(self) -> (u16, u16) {
        match self {
            Self::N4Profile(profile) => (profile.vendor_id, profile.product_id),
            Self::Pro => (0x5548, 0x1021),
            Self::N4Cn => (0x6602, 0x1001),
        }
    }
    pub fn supports_vibration(self, firmware: &str) -> bool {
        if self != Self::Pro {
            return false;
        }
        let Some(version) = firmware
            .strip_prefix("V4.N4 Pro E.")
            .or_else(|| firmware.strip_prefix("V4.N4 Pro."))
        else {
            return false;
        };
        let Some((major, revision)) = version.split_once('.') else {
            return false;
        };
        major.len() == 2
            && revision.len() == 3
            && major
                .bytes()
                .chain(revision.bytes())
                .all(|byte| byte.is_ascii_digit())
            && version >= "02.006"
    }
    pub fn profile_layout(self) -> Option<&'static crate::profile_layout::ProfileLayout> {
        if let Self::N4Profile(profile) = self {
            profile.layout.as_ref()
        } else {
            None
        }
    }
    pub fn canvas(self) -> (u32, u32) {
        if let Some(layout) = self.profile_layout() {
            return layout.canvas();
        }
        (800, 480)
    }
}

pub fn descriptor() -> serde_json::Value {
    use serde_json::json;
    let model = current();
    if let Some(layout) = model.profile_layout() {
        return layout.descriptor(model.id());
    }
    let (width, height) = model.canvas();
    let keys: Vec<_> = (0..10)
        .map(|index| {
            json!({
                "id": format!("key:{index}"),
                "rect": [7 + (index % 5) * 169, 5 + (index / 5) * 174, 112, 112],
                "sourceWidth": 120, "sourceHeight": 120
            })
        })
        .collect();
    json!({"adapterId":model.id(),"modelId":"n4","protocolVersion":1,"firmware":model.firmware(),"beta":true,"hardwareVerified":false,
        "layout":{"width":width,"height":height,"rotation":180,"keys":keys,
            "strip":{"x":0,"y":353,"width":800,"height":112,"logicalWidth":800,"logicalHeight":100},
            "dials":[[104,545],[302,545],[500,545],[698,545]]},
        "capabilities":{"keys":10,"dials":4,"touch":true,"fullFrameOnly":true,"hardwareFullFrame":true,"width":width,"height":height,"maxFrameBytes":crate::MAX_FRAME_BYTES,"format":"jpeg"}})
}

use std::sync::OnceLock;

#[derive(serde::Deserialize)]
struct N4Display {
    canvas: Canvas,
    geometry: HostGeometry,
}

#[derive(serde::Deserialize)]
struct Canvas {
    width: u32,
    height: u32,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct HostGeometry {
    rows: u16,
    columns: u16,
    key_width: u16,
    key_height: u16,
    encoder_count: u16,
    touch_width: u16,
    touch_height: u16,
}

fn n4_display() -> &'static N4Display {
    static DISPLAY: OnceLock<N4Display> = OnceLock::new();
    DISPLAY.get_or_init(|| {
        serde_json::from_str(include_str!(
            "../../../packages/hellgato/src/adapters/mirabox-n4-pro/geometry.json"
        ))
        .expect("invalid built-in N4 geometry")
    })
}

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
        let Some((base, revision)) = firmware.rsplit_once('.') else {
            return false;
        };
        let Some((family, major)) = base.rsplit_once('.') else {
            return false;
        };
        let known_family = family == "V4.N4 Pro"
            || crate::VERIFIED_PRO_FIRMWARE
                .iter()
                .any(|verified| verified.rsplitn(3, '.').nth(2) == Some(family));
        known_family
            && major.len() == 2
            && revision.len() == 3
            && major
                .bytes()
                .chain(revision.bytes())
                .all(|byte| byte.is_ascii_digit())
            && (major, revision) >= ("02", "006")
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
        (n4_display().canvas.width, n4_display().canvas.height)
    }
}

pub fn descriptor() -> serde_json::Value {
    use serde_json::json;
    let model = current();
    if let Some(layout) = model.profile_layout() {
        return layout.descriptor(model.id());
    }
    let (width, height) = model.canvas();
    let geometry = &n4_display().geometry;
    let key_count = geometry.rows * geometry.columns;
    let pro = model == Model::Pro;
    let (left, top, row_step, key_width, key_height) = if pro {
        (3, 3, 172, geometry.key_width, geometry.key_height)
    } else {
        (7, 5, 174, 112, 112)
    };
    let keys: Vec<_> = (0..key_count)
        .map(|index| {
            let x = left + (index % geometry.columns) * 169;
            let y = top + (index / geometry.columns) * row_step;
            json!({"id":format!("key:{index}"),"rect":[x,y,key_width,key_height],
                "sourceWidth":geometry.key_width,"sourceHeight":geometry.key_height})
        })
        .collect();
    let strip_rect = [0, 353, width, 112];
    let [x, y, strip_width, strip_height] = strip_rect;
    let mut descriptor = json!({
        "adapterId":model.id(), "modelId":if pro { "n4-pro" } else { "n4" },
        "protocolVersion":1,"firmware":model.firmware(),
        "layout":{"width":width,"height":height,"rotation":180,"keys":keys,
            "strip":{"x":x,"y":y,"width":strip_width,"height":strip_height,
                "logicalWidth":geometry.touch_width,"logicalHeight":geometry.touch_height},
            "dials":[[104,545],[302,545],[500,545],[698,545]]},
        "capabilities":{"keys":key_count,"dials":geometry.encoder_count,"touch":true,
            "fullFrameOnly":true,"width":width,"height":height,"maxFrameBytes":crate::MAX_FRAME_BYTES,"format":"jpeg"}
    });
    if pro {
        descriptor["verifiedFirmware"] = json!(crate::VERIFIED_PRO_FIRMWARE);
        let layout = &mut descriptor["layout"];
        layout["stripRect"] = json!(strip_rect);
        layout["strip"]["contentFit"] = json!("contain");
        layout["logicalTouch"] =
            json!({"width":geometry.touch_width,"height":geometry.touch_height});
        layout["touchCoordinates"] = json!("normalized-local-strip");
        let capabilities = &mut descriptor["capabilities"];
        capabilities["frameRotation"] = json!("caller-supplied-wire-180");
        capabilities["dialPress"] = json!("pulse");
        capabilities["dialRelease"] = json!("unavailable");
        capabilities["verification"] = json!("native-submission-unconfirmed");
    } else {
        descriptor["beta"] = json!(true);
        descriptor["hardwareVerified"] = json!(false);
        descriptor["capabilities"]["hardwareFullFrame"] = json!(true);
    }
    descriptor
}

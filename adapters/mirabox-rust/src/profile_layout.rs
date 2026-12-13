use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashSet;

#[derive(Debug, PartialEq, Deserialize, serde::Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct DisplayKey {
    id: String,
    rect: [u16; 4],
    source_width: u16,
    source_height: u16,
}

#[derive(Debug, PartialEq, Deserialize, serde::Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Strip {
    x: u16,
    y: u16,
    width: u16,
    height: u16,
    logical_width: u16,
    logical_height: u16,
}

#[derive(Debug, PartialEq, Deserialize, serde::Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct DisplayLayout {
    width: u16,
    height: u16,
    keys: Vec<DisplayKey>,
    encoder_count: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    strip: Option<Strip>,
    #[serde(skip_serializing_if = "Option::is_none")]
    dials: Option<Vec<[f64; 2]>>,
}

#[derive(Debug, PartialEq, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ProfileLayout {
    display: DisplayLayout,
    key_inputs: Vec<u8>,
    dial_inputs: Vec<[u8; 3]>,
}

impl ProfileLayout {
    pub fn validate(&self) -> bool {
        let d = &self.display;
        let contains = |[x, y, w, h]: [u16; 4]| {
            w > 0
                && h > 0
                && x.checked_add(w).is_some_and(|end| end <= d.width)
                && y.checked_add(h).is_some_and(|end| end <= d.height)
        };
        let mut inputs = HashSet::new();
        (1..=8192).contains(&d.width)
            && (1..=8192).contains(&d.height)
            && u32::from(d.width) * u32::from(d.height) <= 16_777_216
            && (1..=255).contains(&d.keys.len())
            && self.key_inputs.len() == d.keys.len()
            && d.keys.iter().enumerate().all(|(i, k)| {
                k.id == format!("key:{i}")
                    && (1..=1024).contains(&k.source_width)
                    && (1..=1024).contains(&k.source_height)
                    && contains(k.rect)
            })
            && d.encoder_count == self.dial_inputs.len()
            && d.encoder_count <= 4
            && d.dials.as_ref().is_none_or(|v| {
                v.len() == d.encoder_count && v.iter().flatten().all(|n| n.abs() <= 16384.0)
            })
            && d.strip.as_ref().is_none_or(|s| {
                s.logical_width > 0
                    && s.logical_height > 0
                    && contains([s.x, s.y, s.width, s.height])
            })
            && self
                .key_inputs
                .iter()
                .chain(self.dial_inputs.iter().flatten())
                .all(|&code| code != 0xff && inputs.insert(code))
    }

    pub fn canvas(&self) -> (u32, u32) {
        (self.display.width.into(), self.display.height.into())
    }

    pub fn descriptor(&self, id: &str) -> Value {
        let mut layout = json!(self.display);
        layout["rotation"] = json!(180);
        json!({"adapterId":id,"modelId":id,"protocolVersion":1,"beta":true,"hardwareVerified":false,
            "layout":layout, "capabilities":{"keys":self.key_inputs.len(),"dials":self.dial_inputs.len(),
            "touch":false,"fullFrameOnly":true,"hardwareFullFrame":true,
            "width":self.display.width,"height":self.display.height,"maxFrameBytes":crate::MAX_FRAME_BYTES,"format":"jpeg"}})
    }

    pub fn input(&self, code: u8, state: u8) -> Option<Value> {
        if let Some(index) = self.key_inputs.iter().position(|key| *key == code) {
            return (state <= 1).then(
                || json!({"type":"key","index":index,"state":if state == 1 {"down"} else {"up"}}),
            );
        }
        for (index, &[left, right, press]) in self.dial_inputs.iter().enumerate() {
            if code == left || code == right {
                return Some(
                    json!({"type":"dial","index":index,"kind":"rotate","delta":if code == left {-1} else {1}}),
                );
            }
            if code == press && state == 1 {
                return Some(json!({"type":"dial","index":index,"kind":"pulse"}));
            }
        }
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn profile() -> Value {
        json!({
            "display": {
                "width": 160, "height": 88,
                "keys": [{"id": "key:0", "rect": [0, 0, 40, 40], "sourceWidth": 40, "sourceHeight": 40}],
                "encoderCount": 1, "dials": [[80, 42]]
            },
            "keyInputs": [7], "dialInputs": [[31, 32, 33]]
        })
    }

    #[test]
    fn input_mapping_uses_profile_registration_order_and_release_rules() {
        let layout: ProfileLayout = serde_json::from_value(profile()).unwrap();
        assert!(layout.validate());
        for (code, state, event) in [
            (7, 1, json!({"type":"key","index":0,"state":"down"})),
            (7, 0, json!({"type":"key","index":0,"state":"up"})),
            (
                31,
                0,
                json!({"type":"dial","index":0,"kind":"rotate","delta":-1}),
            ),
            (
                32,
                0,
                json!({"type":"dial","index":0,"kind":"rotate","delta":1}),
            ),
            (33, 1, json!({"type":"dial","index":0,"kind":"pulse"})),
        ] {
            assert_eq!(layout.input(code, state), Some(event));
        }
        for (code, state) in [(7, 2), (33, 0), (99, 1)] {
            assert_eq!(layout.input(code, state), None);
        }
    }

    #[test]
    fn profile_rejects_unrepresentable_layouts_and_ambiguous_input_codes() {
        for (path, invalid) in [
            ("/display/width", json!(0)),
            ("/display/keys/0/rect", json!([150, 0, 40, 40])),
            ("/display/keys/0/sourceWidth", json!(0)),
            ("/display/keys/0/id", json!("key:1")),
            ("/display/encoderCount", json!(2)),
            ("/display/dials", json!([[17000, 42]])),
            ("/keyInputs", json!([])),
            ("/dialInputs/0/0", json!(7)),
            ("/dialInputs/0/0", json!(255)),
        ] {
            let mut layout = profile();
            *layout.pointer_mut(path).unwrap() = invalid;
            assert!(
                !serde_json::from_value::<ProfileLayout>(layout)
                    .unwrap()
                    .validate(),
                "{path}"
            );
        }
    }
}

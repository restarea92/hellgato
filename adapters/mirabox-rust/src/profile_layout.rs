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
            "touch":self.display.strip.is_some(),"fullFrameOnly":true,"hardwareFullFrame":true,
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
    #[test]
    fn custom_codes_select_only_the_mapped_control_and_region() {
        let layout: ProfileLayout = serde_json::from_value(json!({"display":{"width":192,"height":96,"encoderCount":1,"keys":[
            {"id":"key:0","rect":[0,0,96,96],"sourceWidth":96,"sourceHeight":96},
            {"id":"key:1","rect":[96,0,96,96],"sourceWidth":96,"sourceHeight":96}]},"keyInputs":[27,12],
            "dialInputs":[[83,84,85]]}))
        .unwrap();
        assert!(layout.validate());
        assert_eq!(layout.input(12, 1).unwrap()["index"], 1);
        assert_eq!(layout.input(83, 0).unwrap()["delta"], -1);
        assert_eq!(layout.input(84, 0).unwrap()["delta"], 1);
        assert_eq!(layout.input(85, 1).unwrap()["kind"], "pulse");
        assert!(layout.input(85, 0).is_none());
        assert!(layout.input(22, 1).is_none());
        assert_eq!(
            layout.descriptor("grid")["layout"]["keys"][1]["rect"],
            json!([96, 0, 96, 96])
        );
    }
}

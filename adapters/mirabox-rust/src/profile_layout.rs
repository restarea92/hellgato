use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashSet;

#[derive(Debug, PartialEq, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct RegionLayout {
    rows: u8,
    columns: u8,
    key_width: u16,
    key_height: u16,
    key_inputs: Vec<u8>,
    key_regions: Vec<u8>,
    dial_inputs: Vec<[u8; 3]>,
}

impl RegionLayout {
    pub fn validate(&self) -> bool {
        let count = usize::from(self.rows) * usize::from(self.columns);
        let (width, height) = self.canvas();
        let mut inputs = HashSet::new();
        let mut regions = HashSet::new();
        (1..=255).contains(&count)
            && (1..=800).contains(&width)
            && (1..=480).contains(&height)
            && self.key_inputs.len() == count
            && self.key_regions.len() == count
            && self.dial_inputs.len() <= 4
            && self
                .key_inputs
                .iter()
                .chain(self.dial_inputs.iter().flatten())
                .all(|&code| code != 0xff && inputs.insert(code))
            && self
                .key_regions
                .iter()
                .all(|&region| region > 0 && regions.insert(region))
    }

    pub fn canvas(&self) -> (u32, u32) {
        (
            u32::from(self.columns) * u32::from(self.key_width),
            u32::from(self.rows) * u32::from(self.key_height),
        )
    }

    pub fn regions(&self) -> Vec<(u8, [u32; 4], u32, u32)> {
        let width = u32::from(self.key_width);
        let height = u32::from(self.key_height);
        self.key_regions
            .iter()
            .enumerate()
            .map(|(index, &region)| {
                let index = index as u32;
                let columns = u32::from(self.columns);
                (
                    region,
                    [
                        index % columns * width,
                        index / columns * height,
                        width,
                        height,
                    ],
                    width,
                    height,
                )
            })
            .collect()
    }

    pub fn descriptor(&self, id: &str) -> Value {
        let (width, height) = self.canvas();
        let keys: Vec<_> = self.regions().iter().enumerate().map(|(index, (_, rect, w, h))|
            json!({"id":format!("key:{index}"),"rect":rect,"sourceWidth":w,"sourceHeight":h})).collect();
        json!({"adapterId":id,"modelId":id,"protocolVersion":1,"beta":true,"hardwareVerified":false,
            "layout":{"width":width,"height":height,"rotation":0,"keys":keys,"encoderCount":self.dial_inputs.len()},
            "capabilities":{"keys":keys.len(),"dials":self.dial_inputs.len(),"touch":false,"fullFrameOnly":true,
                "hardwareFullFrame":false,"usbOutput":"compatibility-regions","width":width,"height":height,
                "maxFrameBytes":crate::MAX_FRAME_BYTES,"format":"jpeg"}})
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
        let layout: RegionLayout = serde_json::from_value(json!({"rows":1,"columns":2,
            "keyWidth":96,"keyHeight":96,"keyInputs":[27,12],"keyRegions":[9,7],
            "dialInputs":[[83,84,85]]}))
        .unwrap();
        assert!(layout.validate());
        assert_eq!(layout.input(12, 1).unwrap()["index"], 1);
        assert_eq!(layout.input(83, 0).unwrap()["delta"], -1);
        assert_eq!(layout.input(84, 0).unwrap()["delta"], 1);
        assert_eq!(layout.input(85, 1).unwrap()["kind"], "pulse");
        assert!(layout.input(85, 0).is_none());
        assert!(layout.input(22, 1).is_none());
        assert_eq!(layout.regions()[1], (7, [96, 0, 96, 96], 96, 96));
    }
}

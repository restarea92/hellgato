use serde_json::{json, Value};

#[derive(Default)]
pub struct InputDecoder {
    first: Option<(u16, u16)>,
    last: Option<(u16, u16)>,
    started: f64,
    updated: f64,
}

impl InputDecoder {
    pub fn decode(&mut self, data: &[u8], now: f64) -> Vec<Value> {
        self.decode_model(data, now, crate::model::current())
    }
    fn decode_model(&mut self, data: &[u8], now: f64, model: crate::model::Model) -> Vec<Value> {
        if model != crate::model::Model::Pro {
            let data = if data.len() > 1 && data[0] == 0 {
                &data[1..]
            } else {
                data
            };
            if data.len() < 11 || !data.starts_with(b"ACK") || &data[5..7] != b"OK" {
                return vec![];
            }
            let (code, state) = (data[9], data[10]);
            if let Some(layout) = model.profile_layout() {
                return layout.input(code, state).into_iter().collect();
            }
            if (0x40..=0x43).contains(&code) && state == 0 {
                return vec![
                    json!({"type":"touch","gesture":"tap","x":u16::from(code-0x40)*200+100,"y":50,"coordinates":"synthetic-region-center"}),
                ];
            }
            if (1..=10).contains(&code) && state > 1 {
                return vec![];
            }
            return self.decode_n4(data, now);
        }
        self.decode_n4(data, now)
    }
    fn decode_n4(&mut self, data: &[u8], now: f64) -> Vec<Value> {
        if data.len() >= 14 && data.starts_with(b"ACK") && &data[4..7] == b"ARX" {
            let x = u16::from_be_bytes([data[10], data[11]]);
            let raw_y = u16::from_be_bytes([data[12], data[13]]);
            if x >= 800 || raw_y >= 112 {
                return Vec::new();
            }
            let point = (x, raw_y * 100 / 112);
            if self.first.is_none() || now - self.updated > 0.25 {
                self.first = Some(point);
                self.started = now;
            }
            self.last = Some(point);
            self.updated = now;
            return vec![json!({"type":"touchPoint","x":x,"y":point.1,"rawY":raw_y})];
        }
        if data.len() < 11 || !data.starts_with(b"ACK") || &data[5..7] != b"OK" || data[9] == 0xff {
            return Vec::new();
        }
        let code = data[9];
        let state = data[10];
        let mut values = Vec::new();
        if (1..=10).contains(&code) {
            values.push(
                json!({"type":"key","index":code - 1,"state":if state == 1 {"down"} else {"up"}}),
            );
        } else if let Some((index, delta)) = match code {
            0xa0 => Some((0, -1)),
            0xa1 => Some((0, 1)),
            0x50 => Some((1, -1)),
            0x51 => Some((1, 1)),
            0x90 => Some((2, -1)),
            0x91 => Some((2, 1)),
            0x70 => Some((3, -1)),
            0x71 => Some((3, 1)),
            _ => None,
        } {
            values.push(json!({"type":"dial","kind":"rotate","index":index,"delta":delta}));
        } else if state == 1 && [0x37, 0x35, 0x33, 0x36].contains(&code) {
            let index = [0x37, 0x35, 0x33, 0x36]
                .iter()
                .position(|value| *value == code)
                .unwrap();
            values.push(json!({"type":"dial","kind":"pulse","index":index}));
        } else if code == 0x38 || code == 0x39 {
            if let Some(value) = self.finish(now, Some(code)) {
                values.push(value);
            }
        } else if state != 1 && ((11..=14).contains(&code) || (0x40..=0x43).contains(&code)) {
            if let Some(value) = self.finish(now, None) {
                values.push(value);
            }
        }
        for value in &mut values {
            value["raw"] = json!({"code":code,"state":state});
        }
        values
    }

    fn finish(&mut self, now: f64, direction: Option<u8>) -> Option<Value> {
        let fresh = self.first.is_some() && now - self.updated <= 0.25;
        let result = if let Some(direction) = direction {
            let (start, end) =
                if fresh && self.last.unwrap().0.abs_diff(self.first.unwrap().0) >= 20 {
                    (self.first.unwrap(), self.last.unwrap())
                } else if direction == 0x39 {
                    ((700, 50), (100, 50))
                } else {
                    ((100, 50), (700, 50))
                };
            Some(
                json!({"type":"touch","gesture":"swipe","x":start.0,"y":start.1,"endX":end.0,"endY":end.1}),
            )
        } else if fresh {
            let start = self.first.unwrap();
            Some(
                json!({"type":"touch","gesture":if now - self.started >= 0.5 {"hold"} else {"tap"},"x":start.0,"y":start.1}),
            )
        } else {
            None
        };
        self.first = None;
        self.last = None;
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::Model;

    fn button(code: u8, state: u8) -> [u8; 11] {
        [b'A', b'C', b'K', 0, 0, b'O', b'K', 0, 0, code, state]
    }

    fn point(x: u16, y: u16) -> Vec<u8> {
        [
            b"ACK\0ARX\0\0\0".as_slice(),
            &x.to_be_bytes(),
            &y.to_be_bytes(),
        ]
        .concat()
    }

    #[test]
    fn pro_buttons_keep_key_edges_rotation_and_press_pulses_distinct() {
        let mut decoder = InputDecoder::default();
        for (code, state, mut event) in [
            (1, 1, json!({"type":"key","index":0,"state":"down"})),
            (10, 0, json!({"type":"key","index":9,"state":"up"})),
            (
                0xa0,
                0,
                json!({"type":"dial","index":0,"kind":"rotate","delta":-1}),
            ),
            (
                0x91,
                1,
                json!({"type":"dial","index":2,"kind":"rotate","delta":1}),
            ),
            (0x36, 1, json!({"type":"dial","index":3,"kind":"pulse"})),
        ] {
            event["raw"] = json!({"code":code,"state":state});
            assert_eq!(decoder.decode(&button(code, state), 0.0), [event]);
        }
        for packet in [&button(0x36, 0)[..], &button(0xff, 1), b"ACK"] {
            assert!(decoder.decode(packet, 0.0).is_empty());
        }
    }

    #[test]
    fn touch_events_use_local_coordinates_and_fresh_points() {
        let mut decoder = InputDecoder::default();
        for (x, y) in [(800, 0), (0, 112)] {
            assert!(decoder.decode(&point(x, y), 0.0).is_empty());
        }
        for time in [0.0, 0.25, 0.5] {
            let expected = json!({"type":"touchPoint","x":799,"y":99,"rawY":111});
            assert_eq!(decoder.decode(&point(799, 111), time), [expected]);
        }
        let release = button(11, 0);
        let hold =
            json!({"type":"touch","gesture":"hold","x":799,"y":99,"raw":{"code":11,"state":0}});
        assert_eq!(decoder.decode(&release, 0.5), [hold]);
        assert!(decoder.decode(&release, 0.5).is_empty());

        decoder.decode(&point(100, 56), 1.0);
        let tap =
            json!({"type":"touch","gesture":"tap","x":100,"y":50,"raw":{"code":11,"state":0}});
        assert_eq!(decoder.decode(&release, 1.25), [tap]);
        decoder.decode(&point(100, 56), 2.0);
        assert!(decoder.decode(&release, 2.251).is_empty());

        decoder.decode(&point(30, 56), 3.0);
        decoder.decode(&point(50, 84), 3.125);
        let observed = json!({"type":"touch","gesture":"swipe","x":30,"y":50,"endX":50,"endY":75,"raw":{"code":56,"state":0}});
        let fallback = json!({"type":"touch","gesture":"swipe","x":700,"y":50,"endX":100,"endY":50,"raw":{"code":57,"state":0}});
        assert_eq!(decoder.decode(&button(0x38, 0), 3.25), [observed]);
        assert_eq!(decoder.decode(&button(0x39, 0), 3.25), [fallback]);
    }

    #[test]
    fn n4_cn_accepts_report_ids_and_maps_touch_region_releases() {
        let mut decoder = InputDecoder::default();
        let packet = [&[0][..], &button(0x43, 0)].concat();
        let expected = json!({"type":"touch","gesture":"tap","x":700,"y":50,"coordinates":"synthetic-region-center"});
        assert_eq!(decoder.decode_model(&packet, 0.0, Model::N4Cn), [expected]);
        for packet in [button(0x43, 1), button(1, 2)] {
            assert!(decoder.decode_model(&packet, 0.0, Model::N4Cn).is_empty());
        }
    }
}

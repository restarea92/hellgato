use serde_json::Value;
use std::sync::LazyLock;

pub(crate) const MAX_MESSAGE: usize = 1_500_000;
pub(crate) const MAX_FRAME: usize = 1_048_576;
static SCHEMA: LazyLock<Value> = LazyLock::new(|| {
    serde_json::from_str(include_str!(
        "../../../../packages/core/schemas/contracts.schema.json"
    ))
    .expect("SDK contract schema")
});

#[derive(Debug)]
pub(crate) struct Error {
    pub(crate) code: &'static str,
    pub(crate) rpc: i32,
    pub(crate) message: &'static str,
}

impl Error {
    pub(crate) fn new(code: &'static str, message: &'static str) -> Self {
        Self {
            code,
            message,
            rpc: -32602,
        }
    }
    pub(crate) fn protocol(message: &'static str) -> Self {
        Self::new("ERR_IPC_PROTOCOL", message)
    }
    pub(crate) fn contract(message: &'static str) -> Self {
        Self::new("ERR_CONTRACT", message)
    }
    pub(crate) fn unsupported(message: &'static str) -> Self {
        Self {
            code: "ERR_UNSUPPORTED_OPERATION",
            rpc: -32601,
            message,
        }
    }
}

pub(crate) fn bounded_string(value: &Value, max: usize) -> bool {
    value
        .as_str()
        .is_some_and(|text| !text.is_empty() && text.chars().count() <= max)
}

pub(crate) fn envelope(v: &Value) -> Result<(), Error> {
    let valid = if let Some(method) = v.get("method") {
        bounded_string(method, 64)
            && v["params"].is_object()
            && v.get("id").is_none_or(|id| bounded_string(id, 128))
            && v.get("result").is_none()
            && v.get("error").is_none()
    } else {
        v.get("id")
            .is_some_and(|id| id.is_null() || bounded_string(id, 128))
            && (v.get("result").is_some() != v.get("error").is_some())
            && v.get("error").is_none_or(|error| {
                error.is_object()
                    && (error["code"].is_i64() || error["code"].is_u64())
                    && error["message"]
                        .as_str()
                        .is_some_and(|s| s.chars().count() <= 1024)
            })
    };
    if valid && v["jsonrpc"] == "2.0" {
        Ok(())
    } else {
        Err(Error::protocol("Invalid JSON-RPC envelope"))
    }
}

// The fake device consumes only DisplayFrame, Region and ControlCommand.
fn matches_rule(value: &Value, rule: &Value) -> bool {
    let Some(fields) = rule.as_object() else {
        return false;
    };
    fields.iter().all(|(key, expected)| match key.as_str() {
        "$ref" => expected
            .as_str()
            .and_then(|r| r.strip_prefix("#/$defs/"))
            .and_then(|name| SCHEMA["$defs"].get(name))
            .is_some_and(|nested| matches_rule(value, nested)),
        "oneOf" => expected
            .as_array()
            .is_some_and(|rules| rules.iter().filter(|r| matches_rule(value, r)).count() == 1),
        "const" => value == expected,
        "enum" => expected
            .as_array()
            .is_some_and(|items| items.contains(value)),
        "type" => match expected.as_str() {
            Some("object") => value.is_object(),
            Some("array") => value.is_array(),
            Some("string") => value.is_string(),
            Some("boolean") => value.is_boolean(),
            Some("integer") => value.is_i64() || value.is_u64(),
            _ => false,
        },
        "minimum" => value
            .as_u64()
            .zip(expected.as_u64())
            .is_some_and(|(actual, min)| actual >= min),
        "maximum" => value
            .as_u64()
            .zip(expected.as_u64())
            .is_some_and(|(actual, max)| actual <= max),
        "minLength" | "maxLength" => {
            value
                .as_str()
                .zip(expected.as_u64())
                .is_some_and(|(text, n)| {
                    if key == "minLength" {
                        text.chars().count() >= n as usize
                    } else {
                        text.chars().count() <= n as usize
                    }
                })
        }
        "minItems" | "maxItems" => {
            value
                .as_array()
                .zip(expected.as_u64())
                .is_some_and(|(items, n)| {
                    if key == "minItems" {
                        items.len() >= n as usize
                    } else {
                        items.len() <= n as usize
                    }
                })
        }
        "required" => expected.as_array().is_some_and(|keys| {
            keys.iter()
                .all(|k| k.as_str().is_some_and(|k| value.get(k).is_some()))
        }),
        "properties" => expected.as_object().is_some_and(|props| {
            props
                .iter()
                .all(|(k, r)| value.get(k).is_none_or(|item| matches_rule(item, r)))
        }),
        "additionalProperties" => {
            expected == false
                && value
                    .as_object()
                    .is_some_and(|obj| obj.keys().all(|k| rule["properties"].get(k).is_some()))
        }
        "items" => value
            .as_array()
            .is_some_and(|items| items.iter().all(|item| matches_rule(item, expected))),
        "pattern" => {
            expected == "^[A-Za-z0-9+/]*={0,2}$"
                && value.as_str().is_some_and(|s| {
                    let unpadded = s.trim_end_matches('=');
                    s.len() - unpadded.len() <= 2
                        && unpadded
                            .bytes()
                            .all(|b| b.is_ascii_alphanumeric() || b == b'+' || b == b'/')
                })
        }
        _ => false,
    })
}

pub(crate) fn validate_write(frame: bool, p: &Value) -> Result<(), Error> {
    let mut payload = p
        .as_object()
        .ok_or(Error::contract("Expected output object"))?
        .clone();
    payload.remove("deadlineAt");
    let payload = Value::Object(payload);
    let name = if frame {
        "DisplayFrame"
    } else {
        "ControlCommand"
    };
    if !matches_rule(&payload, &SCHEMA["$defs"][name]) {
        return Err(Error::contract("Output differs from the SDK contract"));
    }
    if frame {
        let surface = (p["width"].as_u64().unwrap(), p["height"].as_u64().unwrap());
        let region = p.get("region");
        let width = region.map_or(surface.0, |r| r["width"].as_u64().unwrap());
        let height = region.map_or(surface.1, |r| r["height"].as_u64().unwrap());
        if surface.0 * surface.1 > 16_777_216
            || region.is_some_and(|r| {
                r["x"].as_u64().unwrap() + width > surface.0
                    || r["y"].as_u64().unwrap() + height > surface.1
            })
        {
            return Err(Error::contract("Frame region exceeds surface"));
        }
        if p["format"] == "rgb888" {
            use base64::{engine::general_purpose::STANDARD, Engine};
            let bytes = STANDARD
                .decode(p["data"].as_str().unwrap())
                .map_err(|_| Error::contract("Invalid frame encoding"))?;
            if bytes.len() > MAX_FRAME || bytes.len() as u64 != width * height * 3 {
                return Err(Error::contract("RGB byte size mismatch"));
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn shared_rpc_fixtures() {
        let fixtures: Value =
            serde_json::from_str(include_str!("../../../fixtures/architecture-ipc.json")).unwrap();
        for key in ["valid", "invalid"] {
            for item in fixtures[key].as_array().unwrap() {
                assert_eq!(envelope(item).is_ok(), key == "valid", "{item}");
            }
        }
    }
    #[test]
    fn shared_rgb_and_control_fixtures() {
        let fixtures: Value = serde_json::from_str(include_str!(
            "../../../fixtures/architecture-contracts.json"
        ))
        .unwrap();
        for key in ["valid", "invalid"] {
            for item in fixtures[key].as_array().unwrap() {
                let frame =
                    item["contract"] == "DisplayFrame" && item["value"]["format"] == "rgb888";
                if frame || item["contract"] == "ControlCommand" {
                    assert_eq!(
                        validate_write(frame, &item["value"]).is_ok(),
                        key == "valid",
                        "{item}"
                    );
                }
            }
        }
    }
}

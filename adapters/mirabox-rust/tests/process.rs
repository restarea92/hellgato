use base64::{engine::general_purpose::STANDARD, Engine};
use image::{codecs::jpeg::JpegEncoder, RgbImage};
use serde_json::{json, Value};
use std::{
    io::Write,
    process::{Command, Stdio},
};

#[test]
fn fake_process_accepts_full_frames_and_keeps_stdout_as_jsonl() {
    let mut child = Command::new(env!("CARGO_BIN_EXE_HellgatoMiraboxRustWorker"))
        .arg("--fake")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut jpeg = Vec::new();
    JpegEncoder::new_with_quality(&mut jpeg, 85)
        .encode_image(&RgbImage::new(800, 480))
        .unwrap();
    let requests = [
        json!({"id":1,"method":"discover"}),
        json!({"id":2,"method":"open","params":{"deviceId":"fake-n4-pro","generation":9,"sessionId":"process-test"}}),
        json!({"id":3,"method":"frame","params":{"jpeg":STANDARD.encode(&jpeg),"width":800,"height":480}}),
        json!({"id":4,"method":"close"}),
    ];
    let mut input = child.stdin.take().unwrap();
    for request in requests {
        writeln!(input, "{request}").unwrap();
    }
    drop(input);
    let output = child.wait_with_output().unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let messages: Vec<Value> = String::from_utf8(output.stdout)
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert_eq!(messages.len(), 5);
    assert_eq!(messages[0]["event"], "ready");
    assert_eq!(messages[0]["simulation"], true);
    let keys = messages[0]["layout"]["keys"].as_array().unwrap();
    let displays = &messages[1]["result"]["devices"][0]["capabilities"]["displays"];
    assert_eq!(keys.len(), 10);
    for (index, key) in keys.iter().enumerate() {
        let left = 3 + (index % 5) * 169;
        let top = if index < 5 { 3 } else { 175 };
        assert_eq!(key["rect"], json!([left, top, 120, 120]));
        assert_eq!(key["sourceWidth"], 120);
        assert_eq!(key["sourceHeight"], 120);
        assert_eq!(displays[index]["id"], key["id"]);
        assert_eq!(displays[index]["width"], 120);
        assert_eq!(displays[index]["height"], 120);
    }
    assert_eq!(messages[2]["result"]["generation"], 9);
    assert_eq!(messages[3]["result"]["status"], "applied");
    assert_eq!(messages[3]["result"]["verification"], "simulation");
    assert_eq!(messages[4]["result"]["status"], "closed");
}

#[test]
fn describe_runs_without_a_vendor_runtime() {
    let output = Command::new(env!("CARGO_BIN_EXE_HellgatoMiraboxRustWorker"))
        .arg("--describe")
        .output()
        .unwrap();
    assert!(output.status.success());
    let descriptor: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(descriptor["capabilities"]["fullFrameOnly"], true);
    assert_eq!(descriptor["layout"]["stripRect"], json!([0, 353, 800, 112]));
    assert_eq!(
        descriptor["layout"]["strip"],
        json!({"x":0,"y":353,"width":800,"height":112,"logicalWidth":800,"logicalHeight":100,"contentFit":"contain"})
    );
}

#[test]
fn cn_submits_complete_frames() {
    let (width, height) = (800, 480);
    let mut child = Command::new(env!("CARGO_BIN_EXE_HellgatoMiraboxRustWorker"))
        .args(["--compat-model", "n4-cn", "--fake"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut jpeg = Vec::new();
    JpegEncoder::new_with_quality(&mut jpeg, 85)
        .encode_image(&RgbImage::new(width, height))
        .unwrap();
    let mut input = child.stdin.take().unwrap();
    for request in [
        json!({"id":1,"method":"open","params":{"deviceId":"fake-n4-pro"}}),
        json!({"id":2,"method":"frame","params":{"width":width,"height":height,"jpeg":STANDARD.encode(&jpeg)}}),
        json!({"id":3,"method":"close"}),
    ] {
        writeln!(input, "{request}").unwrap();
    }
    drop(input);
    let output = child.wait_with_output().unwrap();
    assert!(output.status.success());
    let messages: Vec<Value> = String::from_utf8(output.stdout)
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert_eq!(messages[0]["hardwareVerified"], false);
    assert!(messages[0]["layout"]["strip"].get("contentFit").is_none());
    let first_key = &messages[0]["layout"]["keys"][0];
    assert_eq!(first_key["rect"], json!([7, 5, 112, 112]));
    assert_eq!(messages[0]["capabilities"]["hardwareFullFrame"], true);
    assert_eq!(
        messages[1]["result"]["capabilities"]["features"]["vibration"]["status"],
        "unsupported"
    );
    assert_eq!(messages[2]["result"]["status"], "applied");
    assert_eq!(messages[3]["result"]["status"], "closed");
}

#[test]
fn a_declared_grid_uses_its_own_canvas_and_control_count() {
    let keys: Vec<_> = (0..18)
        .map(|index| {
            json!({"id":format!("key:{index}"),
        "sourceWidth":120,"sourceHeight":120,"rect":[index%6*150,index/6*120,120,120]})
        })
        .collect();
    let layout = json!({"display":{"width":900,"height":360,"keys":keys,"encoderCount":3},
        "keyInputs":(1..=18).collect::<Vec<_>>(), "dialInputs":[[160,161,55],[80,81,53],[144,145,51]]});
    let mut profile = json!({"id":"grid-test","name":"Grid Test","vendorId":65535,"productId":65535,"layout":layout});
    let describe = |value: &Value| {
        Command::new(env!("CARGO_BIN_EXE_HellgatoMiraboxRustWorker"))
            .args(["--n4-profile", &value.to_string(), "--describe"])
            .output()
            .unwrap()
    };
    let output = describe(&profile);
    assert!(output.status.success());
    let result: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(result["adapterId"], "grid-test");
    assert_eq!(
        result["layout"]["keys"][17]["rect"],
        json!([750, 240, 120, 120])
    );
    assert_eq!(result["capabilities"]["dials"], 3);
    profile["layout"]["display"]["strip"] =
        json!({"x":0,"y":360,"width":900,"height":120,"logicalWidth":800,"logicalHeight":100});
    profile["layout"]["display"]["height"] = json!(480);
    let mut child = Command::new(env!("CARGO_BIN_EXE_HellgatoMiraboxRustWorker"))
        .args(["--n4-profile", &profile.to_string(), "--fake"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut jpeg = Vec::new();
    JpegEncoder::new_with_quality(&mut jpeg, 85)
        .encode_image(&RgbImage::new(900, 480))
        .unwrap();
    let mut input = child.stdin.take().unwrap();
    writeln!(
        input,
        "{}",
        json!({"id":1,"method":"open","params":{"deviceId":"fake-n4-pro"}})
    )
    .unwrap();
    writeln!(input, "{}", json!({"id":2,"method":"frame","params":{"width":900,"height":480,"jpeg":STANDARD.encode(jpeg)}})).unwrap();
    writeln!(input, "{}", json!({"id":3,"method":"discover"})).unwrap();
    drop(input);
    let output = child.wait_with_output().unwrap();
    assert!(output.status.success());
    let messages: Vec<Value> = String::from_utf8(output.stdout)
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert_eq!(messages[2]["result"]["status"], "applied");
    assert_eq!(messages[0]["capabilities"]["touch"], false);
    let capabilities = &messages[3]["result"]["devices"][0]["capabilities"];
    assert!(capabilities.get("touch").is_none());
    assert!(capabilities["displays"]
        .as_array()
        .unwrap()
        .contains(&json!({"id":"touch","width":800,"height":100,"format":"jpeg","partial":true})));
    profile["layout"]["dialInputs"][0][0] = json!(1);
    assert!(!describe(&profile).status.success());
}

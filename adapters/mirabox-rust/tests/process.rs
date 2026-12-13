use base64::{engine::general_purpose::STANDARD, Engine};
use image::{codecs::jpeg::JpegEncoder, RgbImage};
use serde_json::{json, Value};
use std::{
    io::{self, BufRead, BufReader, Write},
    process::{Child, Command, Stdio},
    sync::mpsc::{self, Receiver, Sender},
    thread,
    time::{Duration, Instant},
};

const TIMEOUT: Duration = Duration::from_secs(10);

struct Worker {
    process: Child,
    input: Option<Sender<String>>,
    output: Receiver<io::Result<String>>,
}

impl Worker {
    fn start(args: &[&str]) -> Self {
        let mut process = Command::new(env!("CARGO_BIN_EXE_HellgatoMiraboxRustWorker"))
            .args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let (input, requests) = mpsc::channel::<String>();
        let (replies, output) = mpsc::channel();
        let (mut stdin, stdout) = (
            process.stdin.take().unwrap(),
            process.stdout.take().unwrap(),
        );
        thread::spawn(move || {
            for line in requests {
                if writeln!(stdin, "{line}").is_err() {
                    break;
                }
            }
        });
        thread::spawn(move || {
            for line in BufReader::new(stdout).lines() {
                if replies.send(line).is_err() {
                    break;
                }
            }
        });
        Self {
            process,
            input: Some(input),
            output,
        }
    }

    fn next(&self) -> Value {
        let line = self
            .output
            .recv_timeout(TIMEOUT)
            .expect("worker reply")
            .unwrap();
        serde_json::from_str(&line).unwrap_or_else(|error| panic!("{error}: {line:?}"))
    }

    fn request(&self, method: &str, params: Value) -> Value {
        self.input
            .as_ref()
            .unwrap()
            .send(json!({"id":method,"method":method,"params":params}).to_string())
            .unwrap();
        let reply = self.next();
        assert_eq!(reply["id"], method);
        reply
    }

    fn exits_successfully(mut self) -> bool {
        drop(self.input.take());
        assert!(
            matches!(
                self.output.recv_timeout(TIMEOUT),
                Err(mpsc::RecvTimeoutError::Disconnected)
            ),
            "expected stdout EOF"
        );
        let deadline = Instant::now() + TIMEOUT;
        loop {
            if let Some(status) = self.process.try_wait().unwrap() {
                return status.success();
            }
            assert!(Instant::now() < deadline, "worker did not exit");
            thread::park_timeout(Duration::from_millis(5));
        }
    }
}

impl Drop for Worker {
    fn drop(&mut self) {
        if self.process.try_wait().ok().flatten().is_none() {
            let _ = self.process.kill();
            let _ = self.process.wait();
        }
    }
}

#[test]
fn physical_worker_can_describe_without_a_vendor_runtime() {
    let worker = Worker::start(&["--describe"]);
    let descriptor = worker.next();
    assert_eq!(
        descriptor["layout"]["strip"],
        json!({
            "x":0,"y":353,"width":800,"height":112,"logicalWidth":800,"logicalHeight":100,"contentFit":"contain"
        })
    );
    assert_eq!(descriptor["layout"]["rotation"], 180);
    assert_eq!(descriptor["capabilities"]["fullFrameOnly"], true);
    assert!(worker.exits_successfully());

    let worker = Worker::start(&["--dll", "nonexistent-test-runtime.dll"]);
    let ready = worker.next();
    assert_eq!(ready["event"], "ready");
    assert_eq!(ready["simulation"], false);
    assert_eq!(worker.request("describe", json!({}))["result"], descriptor);
    let code = if cfg!(windows) {
        "ERR_RUNTIME"
    } else {
        "ERR_PLATFORM"
    };
    assert_eq!(worker.request("discover", json!({}))["error"]["code"], code);
    assert!(worker.exits_successfully());
}

#[test]
fn fake_worker_closes_reopens_and_exits_after_stdin_eof() {
    let worker = Worker::start(&["--fake"]);
    let ready = worker.next();
    assert_eq!(ready["event"], "ready");
    assert_eq!(ready["simulation"], true);
    let device = &worker.request("discover", json!({}))["result"]["devices"][0];
    let keys = ready["layout"]["keys"].as_array().unwrap();
    assert_eq!(keys.len(), 10);
    for (index, key) in keys.iter().enumerate() {
        let top = if index < 5 { 3 } else { 175 };
        assert_eq!(key["rect"], json!([3 + (index % 5) * 169, top, 120, 120]));
        assert_eq!(
            device["capabilities"]["displays"][index],
            json!({
                "id":key["id"],"width":120,"height":120,"format":"jpeg","partial":false
            })
        );
    }
    let open =
        |session| worker.request("open", json!({"deviceId":device["id"],"sessionId":session}));
    assert_eq!(open("prior")["result"]["generation"], 1);
    assert_eq!(open("other")["error"]["code"], "ERR_STATE");
    assert_eq!(
        worker.request("close", json!({}))["result"]["status"],
        "closed"
    );
    let reopened = open("current");
    assert_eq!(reopened["result"]["generation"], 2);
    assert_eq!(reopened["result"]["sessionId"], "current");
    assert!(worker.exits_successfully());
}

#[test]
fn malformed_input_emits_a_terminal_jsonl_error() {
    let worker = Worker::start(&["--fake"]);
    assert_eq!(worker.next()["event"], "ready");
    worker
        .input
        .as_ref()
        .unwrap()
        .send("{ incomplete".into())
        .unwrap();
    let reply = worker.next();
    assert_eq!(reply["id"], Value::Null);
    assert_eq!(reply["error"]["code"], "ERR_PROTOCOL");
    assert!(!worker.exits_successfully());
}

#[test]
fn compatibility_workers_submit_frames_for_the_selected_canvas() {
    let profile = json!({
        "id":"test-layout","name":"Test layout","vendorId":26114,"productId":4097,
        "layout":{"display":{"width":200,"height":120,"encoderCount":1,
            "keys":[{"id":"key:0","rect":[20,10,80,80],"sourceWidth":40,"sourceHeight":40}],
            "strip":{"x":0,"y":100,"width":200,"height":20,"logicalWidth":160,"logicalHeight":30}},
            "keyInputs":[7],"dialInputs":[[31,32,33]]}
    });
    for (args, id, width, height) in [
        (
            ["--compat-model", "n4-cn", "--fake"],
            "mirabox-n4-cn",
            800,
            480,
        ),
        (
            ["--n4-profile", &profile.to_string(), "--fake"],
            "test-layout",
            200,
            120,
        ),
    ] {
        let worker = Worker::start(&args);
        let ready = worker.next();
        assert_eq!(ready["adapterId"], id);
        assert_eq!(ready["hardwareVerified"], false);
        assert_eq!(ready["capabilities"]["hardwareFullFrame"], true);
        assert!(ready["layout"]["strip"].get("contentFit").is_none());
        let device = &worker.request("discover", json!({}))["result"]["devices"][0];
        assert_eq!(device["adapterId"], id);
        let displays = device["capabilities"]["displays"].as_array().unwrap();
        assert_eq!(
            displays.last().unwrap(),
            &json!({
                "id":"lcd","width":width,"height":height,"format":"jpeg","partial":false
            })
        );
        if id == "mirabox-n4-cn" {
            assert_eq!(device["modelId"], "n4");
            assert_eq!(ready["layout"]["keys"][0]["rect"], json!([7, 5, 112, 112]));
        } else {
            assert_eq!(
                ready["layout"]["keys"][0],
                profile["layout"]["display"]["keys"][0]
            );
            assert_eq!(ready["capabilities"]["dials"], 1);
            assert!(device["capabilities"].get("touch").is_none());
            assert_eq!(
                displays[1],
                json!({"id":"touch","width":160,"height":30,"format":"jpeg","partial":true})
            );
        }
        let open = worker.request("open", json!({"deviceId":device["id"]}));
        assert_eq!(
            open["result"]["capabilities"]["features"]["vibration"]["status"],
            "unsupported"
        );

        let mut jpeg = Vec::new();
        JpegEncoder::new(&mut jpeg)
            .encode_image(&RgbImage::new(width, height))
            .unwrap();
        let reply = worker.request(
            "frame",
            json!({"width":width,"height":height,"jpeg":STANDARD.encode(jpeg)}),
        );
        assert_eq!(reply["result"]["status"], "applied");
        assert_eq!(reply["result"]["verification"], "simulation");
        assert!(worker.exits_successfully());
    }
}

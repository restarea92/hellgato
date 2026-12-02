use crate::{Error, Worker, MAX_MESSAGE};
use serde_json::{json, Value};
use std::io::{self, BufRead, Read, Write};
use std::process::ExitCode;
use std::sync::atomic::{AtomicU8, AtomicUsize, Ordering};
use std::sync::{mpsc, Arc};
use std::thread;
use std::time::Duration;

const QUEUE_BYTES: usize = 4_500_000;
const RUNNING: u8 = 0;
const EOF: u8 = 1;
const FAILED: u8 = 2;

struct Packet {
    bytes: Vec<u8>,
    pending: Arc<AtomicUsize>,
}

impl Drop for Packet {
    fn drop(&mut self) {
        self.pending.fetch_sub(self.bytes.len(), Ordering::Relaxed);
    }
}

struct Sender {
    sender: mpsc::SyncSender<Packet>,
    pending: Arc<AtomicUsize>,
}

fn channel(count: usize) -> (Sender, mpsc::Receiver<Packet>) {
    let (sender, receiver) = mpsc::sync_channel(count);
    (
        Sender {
            sender,
            pending: Arc::default(),
        },
        receiver,
    )
}

impl Sender {
    fn send(&self, bytes: Vec<u8>) -> Result<(), Error> {
        let size = bytes.len();
        let used = self.pending.fetch_add(size, Ordering::Relaxed);
        let packet = Packet {
            bytes,
            pending: Arc::clone(&self.pending),
        };
        if used + size > QUEUE_BYTES || self.sender.try_send(packet).is_err() {
            return Err(Error::new("ERR_BACKPRESSURE", "Worker queue is full"));
        }
        Ok(())
    }
}

fn read_requests(input: impl BufRead, queue: &Sender) -> Result<(), ()> {
    let mut input = input;
    loop {
        let mut line = Vec::new();
        let size = input
            .by_ref()
            .take(MAX_MESSAGE as u64 + 1)
            .read_until(b'\n', &mut line)
            .map_err(|_| ())?;
        if size == 0 {
            return Ok(());
        }
        if size > MAX_MESSAGE || !line.ends_with(b"\n") {
            return Err(());
        }
        queue.send(line).map_err(|_| ())?;
    }
}

pub(crate) fn run(mut worker: Worker) -> ExitCode {
    let state = Arc::new(AtomicU8::new(RUNNING));
    let (tx, input) = channel(32);
    let read_state = Arc::clone(&state);
    thread::spawn(move || {
        let status = if read_requests(io::stdin().lock(), &tx).is_ok() {
            EOF
        } else {
            FAILED
        };
        read_state.fetch_max(status, Ordering::SeqCst);
    });
    let (output, rx) = channel(128);
    let (finished, done) = mpsc::channel();
    let write_state = Arc::clone(&state);
    thread::spawn(move || {
        let mut sink = io::stdout().lock();
        for packet in rx {
            if sink
                .write_all(&packet.bytes)
                .and_then(|_| sink.flush())
                .is_err()
            {
                write_state.store(FAILED, Ordering::SeqCst);
                break;
            }
        }
        let _ = finished.send(());
    });
    let stopped = || state.load(Ordering::SeqCst) != RUNNING;
    let mut send = |message: Value, limit: usize| {
        let mut line = serde_json::to_vec(&message).expect("JSON value");
        line.push(b'\n');
        if line.len() > limit {
            state.store(FAILED, Ordering::SeqCst);
            return Err(Error::new(
                "ERR_MESSAGE_TOO_LARGE",
                "Reply exceeds negotiated limit",
            ));
        }
        output.send(line).inspect_err(|_| {
            state.store(FAILED, Ordering::SeqCst);
        })
    };
    while !stopped() {
        let packet = match input.recv_timeout(Duration::from_millis(20)) {
            Ok(packet) => packet,
            Err(mpsc::RecvTimeoutError::Timeout) => continue,
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
        };
        let parsed = serde_json::from_slice::<Value>(&packet.bytes);
        drop(packet);
        let mut id = Value::Null;
        let result = match parsed {
            Ok(request) => {
                if let Some(key) = request["id"]
                    .as_str()
                    .filter(|id| id.chars().count() <= 128)
                {
                    id = key.into();
                }
                worker.dispatch(&request, &stopped, &mut send)
            }
            Err(_) => Err(Error {
                code: "ERR_IPC_PARSE",
                rpc: -32700,
                message: "Malformed protocol message",
            }),
        };
        let response = match result {
            Ok(result) => json!({"jsonrpc":"2.0","id":id,"result":result}),
            Err(err) => {
                json!({"jsonrpc":"2.0","id":id,"error":{"code":err.rpc,"message":err.message,"data":{"code":err.code}}})
            }
        };
        if send(response, worker.limit).is_err() {
            break;
        }
    }
    drop(output);
    if done.recv_timeout(Duration::from_secs(1)).is_err() || state.load(Ordering::SeqCst) == FAILED
    {
        ExitCode::from(2)
    } else {
        ExitCode::SUCCESS
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn input_requires_terminated_lines_and_bounds_message_and_queue_sizes() {
        let (sender, receiver) = channel(1);
        assert!(read_requests(&b"partial"[..], &sender).is_err());
        assert!(read_requests(&vec![b'x'; MAX_MESSAGE + 1][..], &sender).is_err());
        assert!(read_requests(&b"one\ntwo\n"[..], &sender).is_err());
        assert_eq!(&receiver.recv().unwrap().bytes, b"one\n");
        assert!(sender.send(vec![0; QUEUE_BYTES + 1]).is_err());
        assert_eq!(sender.pending.load(Ordering::Relaxed), 0);
    }
}

use super::{
    compatibility::{unique, vtable},
    executable::Executable,
    hex, Guard, Patch,
};
use anyhow::{ensure, Context, Result};
use std::collections::BTreeMap;

const ACTIVE_MS: u32 = 2000;
const POLL_MS: u32 = 16;
const SLOT_COUNT: u32 = 256;
const PROLOGUE: &str = "48895c240848896c24104889742418";
const WAIT_BRANCH: &str = "741c8b4b2003c9413bcf410f4ccf";
const NOTIFY_PROLOGUE: &str = "40534883ec20488b4110488bd9904883f801";

pub struct Feedback {
    pub site: usize,
    pub resume: usize,
    pub idle: usize,
    pub requests: Vec<(usize, Vec<u8>)>,
    pub tick: usize,
    pub wake: usize,
    pub guards: Vec<Guard>,
}

pub fn resolve(exe: &Executable) -> Result<Feedback> {
    let table = vtable(exe, b"CFeedbackComposer")?;
    let worker = u64::from_le_bytes(exe.slice(table + 11 * 8, 8)?.try_into()?)
        .checked_sub(exe.base)
        .context("Invalid feedback worker")? as usize;
    let (start, end) = exe.function(worker)?;
    ensure!(
        start == worker,
        "Feedback worker does not start at an unwind boundary"
    );
    let code = exe.slice(start, end - start)?;
    ensure!(
        code.windows(6)
            .filter(|b| *b == hex("41bf64000000"))
            .count()
            == 1,
        "Feedback minimum wait changed"
    );
    let wait = hex(WAIT_BRANCH);
    let at = unique(
        code.windows(wait.len())
            .enumerate()
            .filter_map(|(i, b)| (b == wait).then_some(start + i)),
        "Feedback wait branch",
    )?;
    ensure!(
        exe.slice(at + 14, 3)? == hex("4863d1"),
        "Feedback deadline argument changed"
    );
    let idle = at + 2 + exe.image[at + 1] as usize;
    ensure!(
        exe.slice(idle, 2)? == b"\x33\xd2",
        "Feedback idle deadline changed"
    );
    let tick = unique(
        exe.imports
            .iter()
            .filter_map(|(&rva, name)| (name == b"GetTickCount64").then_some(rva)),
        "Monotonic clock import",
    )?;
    let wake = unique(
        exe.imports.iter().filter_map(|(&rva, name)| {
            (name == b"?wakeOne@QWaitCondition@@QEAAXXZ").then_some(rva)
        }),
        "Feedback wake import",
    )?;
    let prologue = hex(PROLOGUE);
    let notify_prologue = hex(NOTIFY_PROLOGUE);
    let mut requests = Vec::new();
    let mut notifications = Vec::new();
    for &(a, b) in &exe.functions {
        if !(start.saturating_sub(0x1000)..start).contains(&a) {
            continue;
        }
        let body = exe.slice(a, b - a)?;
        if body.starts_with(&prologue) && body.windows(7).any(|b| b == hex("488b8b80000000")) {
            let mut calls = Vec::new();
            for (i, b) in body.windows(6).enumerate() {
                if b[..2] == [0xff, 0x15] && exe.rel(a + i + 2).ok() == Some(wake) {
                    calls.push(a + i);
                }
            }
            if calls.len() == 1 && calls[0] >= 4 && exe.slice(calls[0] - 4, 4)? == hex("488d4b28") {
                requests.push((a, prologue.clone()));
            }
        }
        if a >= start.saturating_sub(0x400) && body.starts_with(&notify_prologue) {
            let mut jumps = Vec::new();
            for (i, b) in body.windows(6).enumerate() {
                if b[..2] == [0xff, 0x25] && exe.rel(a + i + 2).ok() == Some(wake) {
                    jumps.push(a + i);
                }
            }
            if jumps.len() == 1 && body.windows(4).any(|b| b == hex("488d4b28")) {
                notifications.push(a);
            }
        }
    }
    ensure!(
        requests.len() == 4,
        "Expected four feedback request methods"
    );
    requests.push((
        unique(notifications, "Feedback dirty notification")?,
        notify_prologue,
    ));
    let mut guards = vec![Guard {
        rva: start,
        original: code.to_vec(),
    }];
    for (rva, _) in &requests {
        let (a, b) = exe.function(*rva)?;
        guards.push(Guard {
            rva: a,
            original: exe.slice(a, b - a)?.to_vec(),
        });
    }
    Ok(Feedback {
        site: at,
        resume: at + wait.len(),
        idle,
        requests,
        tick,
        wake,
        guards,
    })
}

#[derive(Default)]
struct Code {
    data: Vec<u8>,
    labels: BTreeMap<&'static str, usize>,
    fixups: Vec<(usize, &'static str)>,
}

impl Code {
    fn emit(&mut self, value: &str) {
        self.data.extend(hex(value));
    }
    fn imm64(&mut self, value: u64) {
        self.data.extend(value.to_le_bytes());
    }
    fn imm32(&mut self, value: u32) {
        self.data.extend(value.to_le_bytes());
    }
    fn label(&mut self, name: &'static str) {
        self.labels.insert(name, self.data.len());
    }
    fn branch(&mut self, opcode: &str, label: &'static str) {
        self.emit(opcode);
        self.fixups.push((self.data.len(), label));
        self.imm32(0);
    }
    fn jump(&mut self, address: u64) {
        self.emit("ff2500000000");
        self.imm64(address);
    }
    fn finish(mut self) -> Result<Vec<u8>> {
        for (at, label) in self.fixups {
            let target = self
                .labels
                .get(label)
                .context("Missing feedback branch label")?;
            let relative = i32::try_from(*target as i64 - at as i64 - 4)?;
            self.data[at..at + 4].copy_from_slice(&relative.to_le_bytes());
        }
        Ok(self.data)
    }
}

fn preserve(code: &mut Code, entry: bool, restore: bool) {
    // Entry hooks need eight extra bytes for x64 call alignment.
    let size = if entry { 0x88 } else { 0x80 };
    if !restore {
        code.emit("9c5051524150415141524153");
        code.emit("4881ec");
        code.imm32(size);
    }
    for register in 0..6 {
        code.data.extend([
            0xf3,
            0x0f,
            if restore { 0x6f } else { 0x7f },
            0x44 | (register << 3),
            0x24,
            32 + register * 16,
        ]);
    }
    if restore {
        code.emit("4881c4");
        code.imm32(size);
        code.emit("415b415a415941585a59589d");
    }
}

fn clock(code: &mut Code, slot: u64) {
    code.emit("48b8");
    code.imm64(slot);
    code.emit("ff10");
}

fn mark_code(slots: u64, stats: u64, tick: u64, wake: u64) -> Result<Vec<u8>> {
    let mut code = Code::default();
    code.emit("53564883ec28488bd9");
    clock(&mut code, tick);
    code.emit("488bf049bb");
    code.imm64(slots);
    code.emit("b9");
    code.imm32(SLOT_COUNT);
    code.label("search");
    code.emit("498b03483bc3");
    code.branch("0f84", "found");
    code.emit("4885c0");
    code.branch("0f85", "next");
    code.emit("f0490fb11b");
    code.branch("0f84", "found");
    code.label("next");
    code.emit("4983c310ffc9");
    code.branch("0f85", "search");
    code.branch("e9", "return");
    code.label("found");
    code.emit("488bd649875308482bf249ba");
    code.imm64(stats);
    code.emit("f049ff024881fe");
    code.imm32(ACTIVE_MS);
    code.branch("0f82", "return");
    code.emit("f049ff4218488d4b2848b8");
    code.imm64(wake);
    code.emit("ff10");
    code.label("return");
    code.emit("4883c4285e5bc3");
    code.finish()
}

fn active_code(slots: u64, stats: u64, tick: u64) -> Result<Vec<u8>> {
    let mut code = Code::default();
    code.emit("534883ec20488bd9");
    clock(&mut code, tick);
    code.emit("488bd049bb");
    code.imm64(slots);
    code.emit("b9");
    code.imm32(SLOT_COUNT);
    code.label("search");
    code.emit("498b03483bc3");
    code.branch("0f84", "found");
    code.emit("4885c0");
    code.branch("0f84", "inactive");
    code.emit("4983c310ffc9");
    code.branch("0f85", "search");
    code.branch("e9", "inactive");
    code.label("found");
    code.emit("492b53084881fa");
    code.imm32(ACTIVE_MS);
    code.branch("0f83", "inactive");
    code.emit("48b8");
    code.imm64(stats + 8);
    code.emit("f048ff00b801000000");
    code.branch("e9", "return");
    code.label("inactive");
    code.emit("48b8");
    code.imm64(stats + 16);
    code.emit("f048ff0033c0");
    code.label("return");
    code.emit("4883c4205bc3");
    code.finish()
}

pub fn build(base: u64, allocation: u64, spec: &Feedback) -> Result<(Vec<u8>, Vec<Patch>)> {
    let slots = allocation + 0x1000;
    let stats = allocation + 0x2000;
    let mut image = mark_code(
        slots,
        stats,
        base + spec.tick as u64,
        base + spec.wake as u64,
    )?;
    let active_address = allocation + image.len() as u64;
    image.extend(active_code(slots, stats, base + spec.tick as u64)?);
    let mut patches = Vec::new();
    for (request, original) in &spec.requests {
        ensure!(
            original.len() >= 14,
            "Feedback prologue is shorter than its jump"
        );
        let trampoline = allocation + image.len() as u64;
        let mut code = Code::default();
        preserve(&mut code, true, false);
        code.emit("48b8");
        code.imm64(allocation);
        code.emit("ffd0");
        preserve(&mut code, true, true);
        code.data.extend(original);
        code.jump(base + *request as u64 + original.len() as u64);
        image.extend(code.finish()?);
        let mut jump = Code::default();
        jump.jump(trampoline);
        let mut desired = jump.finish()?;
        desired.resize(original.len(), 0x90);
        patches.push(Patch {
            rva: *request,
            original: original.clone(),
            desired,
        });
    }
    let trampoline = allocation + image.len() as u64;
    let mut code = Code::default();
    preserve(&mut code, false, false);
    code.emit("488bcb48b8");
    code.imm64(active_address);
    code.emit("ffd085c0");
    code.branch("0f84", "inactive");
    preserve(&mut code, false, true);
    code.emit("b9");
    code.imm32(POLL_MS);
    code.jump(base + spec.resume as u64);
    code.label("inactive");
    preserve(&mut code, false, true);
    code.emit("85ff");
    code.branch("0f85", "rendered");
    code.jump(base + spec.idle as u64);
    code.label("rendered");
    code.data.extend(&hex(WAIT_BRANCH)[2..]);
    code.jump(base + spec.resume as u64);
    image.extend(code.finish()?);
    let mut jump = Code::default();
    jump.jump(trampoline);
    patches.push(Patch {
        rva: spec.site,
        original: hex(WAIT_BRANCH),
        desired: jump.finish()?,
    });
    ensure!(
        image.len() < 0x1000,
        "Feedback code exceeded its executable page"
    );
    Ok((image, patches))
}

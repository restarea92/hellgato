use super::{
    flow::{self, Value},
    independent, unique, Executable,
};
use crate::startup_plan::local_model;
use anyhow::Result;
use iced_x86::{Decoder, DecoderOptions, Instruction, Mnemonic, OpKind};

fn equal_path(branch: &Instruction) -> Option<usize> {
    match branch.mnemonic() {
        Mnemonic::Je => Some(branch.near_branch_target() as usize),
        Mnemonic::Jne => Some(branch.next_ip() as usize),
        _ => None,
    }
}

pub(super) fn prologue(exe: &Executable, start: usize, end: usize) -> bool {
    super::prologue::length(&exe.image[start..end]).is_some()
}

pub(super) fn constructor(exe: &Executable, target: usize, table: usize) -> bool {
    let Ok((start, end)) = exe.function(target) else {
        return false;
    };
    start == target
        && flow::analyze(exe, start, end).is_ok_and(|report| {
            report.writes.iter().any(|write| {
                write.bytes == 8
                    && write.address == Value::Argument(0, 0)
                    && write.value == Value::Address(table)
            })
        })
}

fn string_input(code: &[Instruction], report: &flow::Report) -> bool {
    let first_call = report
        .calls
        .iter()
        .map(|c| c.site)
        .min()
        .unwrap_or(usize::MAX);
    let mut length = false;
    let mut capacity = false;
    for i in code.iter().filter(|i| {
        (i.ip() as usize) < first_call && i.op_count() > 0 && i.mnemonic() != Mnemonic::Lea
    }) {
        if i.memory_index() != iced_x86::Register::None {
            continue;
        }
        let Some(Value::Argument(0, base)) = report
            .registers
            .get(&(i.ip() as usize))
            .and_then(|r| r.get(&i.memory_base().full_register()))
        else {
            continue;
        };
        if i.op1_kind() != OpKind::Memory
            && !(i.op0_kind() == OpKind::Memory
                && matches!(i.mnemonic(), Mnemonic::Cmp | Mnemonic::Test))
        {
            continue;
        }
        let offset = base.wrapping_add(i.memory_displacement64() as i64);
        let size = i.memory_size().size();
        if offset < 0 || offset + size as i64 > 32 {
            return false;
        }
        length |= offset == 16 && size == 8;
        capacity |= offset == 24 && size == 8;
    }
    length && capacity
}

fn literal_edges(code: &[Instruction], report: &flow::Report, id: usize) -> Vec<usize> {
    let mut result = Vec::new();
    for call in report
        .calls
        .iter()
        .filter(|c| c.args[1] == Some(Value::Address(id)))
    {
        let Some(n) = code.iter().position(|i| i.ip() as usize == call.site) else {
            continue;
        };
        let Some(test) = code.get(n + 1) else {
            continue;
        };
        if test.mnemonic() != Mnemonic::Test
            || test.op0_register() != iced_x86::Register::EAX
            || test.op1_register() != iced_x86::Register::EAX
        {
            continue;
        }
        if let Some(path) = code.get(n + 2).and_then(equal_path) {
            result.push(path);
        }
    }
    result
}

fn immediate_edges(code: &[Instruction], report: &flow::Report, name: &[u8]) -> Vec<usize> {
    let mut result = Vec::new();
    for (n, i) in code.iter().enumerate() {
        if i.mnemonic() != Mnemonic::Mov
            || i.op1_kind() != OpKind::Immediate64
            || i.immediate64().to_le_bytes() != name[..8]
        {
            continue;
        }
        let Some(before) = n.checked_sub(3).and_then(|n| code.get(n..n + 3)) else {
            continue;
        };
        if before[0].mnemonic() != Mnemonic::Cmp
            || before[0].op1_kind() != OpKind::Immediate8to64
            || before[0].immediate8to64() != 9
            || before[1].mnemonic() != Mnemonic::Jne
            || before[2].mnemonic() != Mnemonic::Mov
            || before[2].op1_kind() != OpKind::Memory
        {
            continue;
        }
        let Some(tail) = code.get(n + 1..n + 8) else {
            continue;
        };
        let accumulator = tail[0].op0_register();
        if tail[0].mnemonic() != Mnemonic::Sub
            || tail[0].op1_register() != i.op0_register()
            || before[2].op0_register() != accumulator
            || tail[1].mnemonic() != Mnemonic::Jne
            || tail[2].mnemonic() != Mnemonic::Movzx
            || tail[2].op1_kind() != OpKind::Memory
            || tail[2].op0_register().full_register() != accumulator
            || tail[2].memory_displacement64() != 8
            || tail[2].memory_size().size() != 1
            || tail[2].memory_base() != before[2].memory_base()
            || tail[2].memory_index() != iced_x86::Register::None
            || tail[3].mnemonic() != Mnemonic::Movzx
            || tail[3].op1_kind() != OpKind::Register
            || tail[4].mnemonic() != Mnemonic::Sub
            || tail[4].op0_register() != accumulator
            || tail[4].op1_register().full_register() != tail[3].op0_register().full_register()
            || tail[5].mnemonic() != Mnemonic::Test
            || tail[5].op0_register() != accumulator
            || tail[5].op1_register() != accumulator
            || tail[1].near_branch_target() != tail[5].ip()
        {
            continue;
        }
        let source = tail[3].op1_register().full_register();
        if report
            .registers
            .get(&(tail[3].ip() as usize))
            .and_then(|r| r.get(&source))
            != Some(&Value::Constant(u64::from(name[8])))
        {
            continue;
        }
        if let Some(path) = equal_path(&tail[6]) {
            result.push(path);
        }
    }
    result
}

pub(super) fn resolve(exe: &Executable, id: usize, allocate: usize) -> Result<(usize, usize, u32)> {
    let table = crate::startup_plan::compatibility::vtable(exe, b"ESDDeviceSDPlus")?;
    let candidates = independent::identity_functions(exe, id)?;
    let ranked = local_model::rank_functions(exe, &candidates, "view_factory")?;
    let name = exe.slice(id, 9)?;
    let mut matches = Vec::new();
    for (start, end) in ranked {
        if !prologue(exe, start, end) {
            continue;
        }
        let code: Vec<_> = Decoder::with_ip(
            64,
            &exe.image[start..end],
            start as u64,
            DecoderOptions::NONE,
        )
        .into_iter()
        .collect();
        let report = flow::analyze(exe, start, end)?;
        if !string_input(&code, &report) {
            continue;
        }
        let mut paths = literal_edges(&code, &report, id);
        paths.extend(immediate_edges(&code, &report, name));
        for path in paths {
            let Some(n) = code.iter().position(|i| i.ip() as usize == path) else {
                continue;
            };
            let Some(block) = code.get(n..n + 2) else {
                continue;
            };
            if block[0].mnemonic() != Mnemonic::Mov
                || block[0].op0_register() != iced_x86::Register::ECX
                || block[0].op1_kind() != OpKind::Immediate32
                || block[0].immediate32() == 0
            {
                continue;
            }
            let Some(allocation) = report
                .calls
                .iter()
                .find(|c| c.site == block[1].ip() as usize && c.target == allocate)
            else {
                continue;
            };
            for constructor in report.calls.iter().filter(|c| {
                c.site > allocation.site
                    && c.site - allocation.site < 96
                    && c.args[0] == Some(Value::Returned(allocation.site))
            }) {
                let arity = match constructor.args[1..3] {
                    [Some(Value::Argument(1, 0)), Some(Value::Constant(0))] => 2,
                    [Some(Value::Constant(0)), _] => 1,
                    _ => continue,
                };
                if self::constructor(exe, constructor.target, table) {
                    matches.push((start, constructor.target, arity));
                }
            }
        }
    }
    unique(
        matches,
        "Hinted view identity, allocation and context proof",
    )
}

pub(super) fn comparison(
    exe: &Executable,
    id: usize,
    allocate: usize,
) -> Result<(usize, usize, usize, usize)> {
    let table = crate::startup_plan::compatibility::vtable(exe, b"ESDDeviceSDPlus")?;
    let candidates = independent::identity_functions(exe, id)?;
    let ranked = local_model::rank_functions(exe, &candidates, "view_factory")?;
    let mut matches = Vec::new();
    for (start, end) in ranked {
        let code: Vec<_> = Decoder::with_ip(
            64,
            &exe.image[start..end],
            start as u64,
            DecoderOptions::NONE,
        )
        .into_iter()
        .collect();
        let report = flow::analyze(exe, start, end)?;
        for call in report
            .calls
            .iter()
            .filter(|c| c.args[1] == Some(Value::Address(id)))
        {
            let Some(n) = code.iter().position(|i| i.ip() as usize == call.site) else {
                continue;
            };
            if n < 4 || code[n].op0_kind() != OpKind::NearBranch64 || code[n].len() != 5 {
                continue;
            }
            let prior = &code[n.saturating_sub(8)..n];
            let Some(length) = prior.iter().rposition(|i| {
                i.mnemonic() == Mnemonic::Cmp
                    && matches!(i.op0_kind(), OpKind::Register | OpKind::Memory)
                    && i.op1_kind() == OpKind::Immediate8to64
                    && i.immediate8to64() == 9
            }) else {
                continue;
            };
            let Some(reject) = prior.get(length + 1) else {
                continue;
            };
            let length_register = prior[length].op0_register();
            if reject.mnemonic() != Mnemonic::Jne
                || reject.near_branch_target() <= call.site as u64
                || !(call.args[2] == Some(Value::Constant(9))
                    || prior[length + 2..].iter().any(|i| {
                        i.mnemonic() == Mnemonic::Mov
                            && i.op0_register() == iced_x86::Register::R8
                            && i.op1_register() == length_register
                    }))
            {
                continue;
            }
            let Some(test) = code.get(n + 1) else {
                continue;
            };
            if test.mnemonic() != Mnemonic::Test
                || test.op0_register() != iced_x86::Register::EAX
                || test.op1_register() != iced_x86::Register::EAX
            {
                continue;
            }
            let Some(path) = code.get(n + 2).and_then(equal_path) else {
                continue;
            };
            let Some(position) = code.iter().position(|i| i.ip() as usize == path) else {
                continue;
            };
            let Some(block) = code.get(position..position + 2) else {
                continue;
            };
            if block[0].mnemonic() != Mnemonic::Mov
                || block[0].op0_register() != iced_x86::Register::ECX
                || block[0].op1_kind() != OpKind::Immediate32
                || block[0].immediate32() == 0
            {
                continue;
            }
            let Some(allocation) = report
                .calls
                .iter()
                .find(|c| c.site == block[1].ip() as usize && c.target == allocate)
            else {
                continue;
            };
            for constructor in report.calls.iter().filter(|c| {
                c.site > allocation.site
                    && c.site - allocation.site < 96
                    && c.args[0] == Some(Value::Returned(allocation.site))
            }) {
                if self::constructor(exe, constructor.target, table) {
                    matches.push((start, constructor.target, call.site, call.target));
                }
            }
        }
    }
    unique(matches, "Hinted Plus comparison and UI class proof")
}

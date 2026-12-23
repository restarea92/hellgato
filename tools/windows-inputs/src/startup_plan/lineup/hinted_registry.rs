use super::{
    flow::{self, Value},
    hits,
    independent::{self, RegistryProof},
    unique, Executable,
};
use crate::startup_plan::local_model;
use anyhow::Result;
use iced_x86::{Decoder, DecoderOptions, FlowControl, Mnemonic, OpKind, Register};
use std::collections::BTreeSet;

fn single_insert(exe: &Executable, target: usize, stride: usize) -> Option<usize> {
    let (start, end) = exe.function(target).ok()?;
    if start != target {
        return None;
    }
    let allocate =
        independent::allocator(exe, start, end, u32::try_from(stride + 40).ok()?).ok()?;
    let report = flow::analyze(exe, start, end).ok()?;
    let code: Vec<_> = Decoder::with_ip(
        64,
        &exe.image[start..end],
        start as u64,
        DecoderOptions::NONE,
    )
    .into_iter()
    .collect();
    let returns: Vec<_> = code
        .iter()
        .filter(|i| {
            i.mnemonic() == Mnemonic::Ret && report.registers.contains_key(&(i.ip() as usize))
        })
        .collect();
    if returns.is_empty()
        || returns.iter().any(|i| {
            report.registers[&(i.ip() as usize)].get(&Register::RAX) != Some(&Value::Argument(1, 0))
        })
    {
        return None;
    }
    if !report.writes.iter().any(|w| {
        w.address == Value::Argument(1, 8) && w.bytes == 1 && w.value == Value::Constant(1)
    }) {
        return None;
    }
    for offset in [0, 8, 16, 24] {
        if !report.registers.values().any(|registers| {
            registers
                .values()
                .any(|v| matches!(v,Value::LoadedArgument(2,at,_) if *at==offset))
        }) {
            return None;
        }
    }
    Some(allocate)
}

pub(super) fn resolve(exe: &Executable, model: usize, stride: usize) -> Result<RegistryProof> {
    let mut candidates = BTreeSet::new();
    for at in hits(exe, r"[\x48\x4c]\x8d[\x05\x0d\x15\x1d\x25\x2d\x35\x3d]....") {
        let i =
            Decoder::with_ip(64, &exe.image[at..at + 7], at as u64, DecoderOptions::NONE).decode();
        let address = i.ip_rel_memory_address() as usize;
        if i.is_ip_rel_memory_operand()
            && exe.section(address, false, true)
            && address.abs_diff(model) <= 128 * stride
        {
            candidates.extend(exe.function(at).ok());
        }
    }
    let ranked = local_model::rank_functions(
        exe,
        &candidates.into_iter().collect::<Vec<_>>(),
        "model_registry",
    )?;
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
        for (n, call) in code
            .iter()
            .enumerate()
            .filter(|(_, i)| i.mnemonic() == Mnemonic::Call && i.op0_kind() == OpKind::NearBranch64)
        {
            let target = call.near_branch_target() as usize;
            let Some(allocate) = single_insert(exe, target, stride) else {
                continue;
            };
            let Some(facts) = report.calls.iter().find(|c| c.site == call.ip() as usize) else {
                continue;
            };
            let [Some(Value::Address(context)), Some(Value::Stack(out)), _, _] = facts.args else {
                continue;
            };
            let Some(sp) = facts.sp else { continue };
            if !exe.section(context, false, true) || out < sp + 32 || out + 16 > 0 {
                continue;
            }
            let Some(source) = code[n.saturating_sub(6)..n]
                .iter()
                .rev()
                .find(|i| i.op0_register() == Register::R8 && i.mnemonic() == Mnemonic::Mov)
            else {
                continue;
            };
            let iterator = source.op1_register();
            if !matches!(
                iterator,
                Register::RBX
                    | Register::RBP
                    | Register::RSI
                    | Register::RDI
                    | Register::R12
                    | Register::R13
                    | Register::R14
                    | Register::R15
            ) {
                continue;
            }
            let Some(tail) = code.get(n + 1..n + 4) else {
                continue;
            };
            let increment = &tail[0];
            let amount = match increment.op1_kind() {
                OpKind::Immediate8to64 => increment.immediate8to64(),
                OpKind::Immediate32to64 => increment.immediate32to64(),
                _ => continue,
            };
            if increment.op0_register() != iterator
                || !(increment.mnemonic() == Mnemonic::Add && amount == stride as i64
                    || increment.mnemonic() == Mnemonic::Sub && amount == -(stride as i64))
                || tail[1].mnemonic() != Mnemonic::Cmp
                || tail[1].op0_register() != iterator
                || tail[2].mnemonic() != Mnemonic::Jne
            {
                continue;
            }
            let stop = tail[1].op1_register();
            let Some(Value::Address(last)) = report
                .registers
                .get(&(call.ip() as usize))
                .and_then(|r| r.get(&stop))
            else {
                continue;
            };
            for initial in code[..n].iter().filter(|i| {
                i.mnemonic() == Mnemonic::Lea
                    && i.op0_register() == iterator
                    && i.is_ip_rel_memory_operand()
            }) {
                let first = initial.ip_rel_memory_address() as usize;
                if first > model
                    || model >= *last
                    || !((model - first).is_multiple_of(stride)
                        && (*last - first).is_multiple_of(stride))
                    || *last - first > 128 * stride
                    || !exe.section(first, false, true)
                    || !exe.section(*last - 1, false, true)
                    || tail[2].flow_control() != FlowControl::ConditionalBranch
                    || tail[2].near_branch_target() <= initial.ip()
                    || tail[2].near_branch_target() > source.ip()
                {
                    continue;
                }
                matches.push(RegistryProof {
                    gate: call.ip() as usize,
                    insert: target,
                    allocate,
                    kind: 1,
                    begin: first,
                    end: *last,
                });
            }
        }
    }
    unique(matches, "Hinted model iteration and single insertion proof")
}

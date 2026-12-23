use super::{
    flow::{self, Value},
    hits,
    independent::{self, RegistryProof},
    unique, Executable,
};
use crate::startup_plan::retrieval::{Hints, Role};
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

// An optimized insertion can address its own registry directly. Its bucket
// vector must be initialized by this caller before the insertion.
fn shared_context(
    exe: &Executable,
    code: &[iced_x86::Instruction],
    gate: usize,
    insert: usize,
) -> bool {
    let Ok((start, end)) = exe.function(insert) else {
        return false;
    };
    Decoder::with_ip(
        64,
        &exe.image[start..end],
        start as u64,
        DecoderOptions::NONE,
    )
    .into_iter()
    .take_while(|i| i.mnemonic() != Mnemonic::Call)
    .filter(|i| {
        i.mnemonic() == Mnemonic::Lea
            && i.op0_register() == Register::RCX
            && i.is_ip_rel_memory_operand()
    })
    .any(|load| {
        let registry = load.ip_rel_memory_address() as usize;
        exe.section(registry, false, true)
            && [16, 24, 32].into_iter().all(|offset| {
                code.iter().any(|i| {
                    (i.ip() as usize) < gate
                        && i.mnemonic() == Mnemonic::Mov
                        && i.op0_kind() == OpKind::Memory
                        && i.memory_size().size() == 8
                        && i.is_ip_rel_memory_operand()
                        && i.ip_rel_memory_address() as usize == registry + offset
                })
            })
    })
}

pub(super) fn resolve(
    exe: &Executable,
    model: usize,
    stride: usize,
    hints: Option<&Hints>,
) -> Result<RegistryProof> {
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
    let mut candidates: Vec<_> = candidates.into_iter().collect();
    if let Some(hints) = hints {
        hints.extend(exe, Role::Model, &mut candidates)?;
    }
    let mut matches = Vec::new();
    for (start, end) in candidates {
        let code: Vec<_> = Decoder::with_ip(
            64,
            &exe.image[start..end],
            start as u64,
            DecoderOptions::NONE,
        )
        .into_iter()
        .collect();
        let report = flow::analyze(exe, start, end)?;
        for call in &report.calls {
            let [context, Some(Value::Address(begin)), Some(Value::Address(last)), _] = call.args
            else {
                continue;
            };
            if begin > model
                || model >= last
                || last - begin > 128 * stride
                || !(model - begin).is_multiple_of(stride)
                || !(last - begin).is_multiple_of(stride)
                || !exe.section(begin, false, true)
                || !exe.section(last - 1, false, true)
                || !independent::range_insert(exe, call.target)
                || super::call(exe, call.site).ok() != Some(call.target)
                || !(matches!(context,Some(Value::Address(at)) if exe.section(at,false,true))
                    || shared_context(exe, &code, call.site, call.target))
            {
                continue;
            }
            let Some(allocate) = report
                .calls
                .iter()
                .find(|c| {
                    c.site < call.site && c.args[0] == Some(Value::Constant((stride + 40) as u64))
                })
                .map(|c| c.target)
            else {
                continue;
            };
            if independent::allocator(exe, start, call.site, (stride + 40) as u32)? != allocate {
                continue;
            }
            matches.push(RegistryProof {
                gate: call.site,
                insert: call.target,
                allocate,
                kind: 0,
                begin,
                end: last,
            });
        }
        for (n, call) in code
            .iter()
            .enumerate()
            .filter(|(_, i)| i.mnemonic() == Mnemonic::Call && i.op0_kind() == OpKind::NearBranch64)
        {
            let target = call.near_branch_target() as usize;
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
            let Some(allocate) = single_insert(exe, target, stride) else {
                continue;
            };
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
    unique(matches, "Model iteration or verified range insertion")
}

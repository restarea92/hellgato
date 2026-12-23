use super::{
    flow::{self, Value},
    independent, Executable,
};
use crate::startup_plan::retrieval::{Hints, Role};
use anyhow::Result;
use iced_x86::{Decoder, DecoderOptions, FlowControl, Mnemonic, OpKind, Register};

fn body(exe: &Executable, target: usize) -> Option<Vec<iced_x86::Instruction>> {
    let (start, end) = exe.function(target).ok()?;
    (start == target).then(|| {
        Decoder::with_ip(
            64,
            &exe.image[start..end],
            start as u64,
            DecoderOptions::NONE,
        )
        .into_iter()
        .collect()
    })
}

fn string_copy(exe: &Executable, target: usize) -> bool {
    let Some(code) = body(exe, target) else {
        return false;
    };
    // The key has the same inline-storage, length and capacity contract as HostString.
    [16, 24].into_iter().all(|offset| {
        code.iter().any(|i| {
            i.memory_base() == Register::RDX
                && i.memory_index() == Register::None
                && i.memory_displacement64() == offset
        })
    }) && code.iter().any(|i| {
        i.mnemonic() == Mnemonic::Cmp
            && i.memory_base() == Register::RDX
            && i.memory_displacement64() == 24
            && i.op1_kind() == OpKind::Immediate8to64
            && matches!(i.immediate8to64(), 15 | 16)
    }) && [16, 24].into_iter().all(|offset| {
        code.iter().any(|i| {
            i.op0_kind() == OpKind::Memory
                && i.memory_base() == Register::RCX
                && i.memory_displacement64() == offset
        })
    })
}

pub(super) fn advancing_loop(code: &[iced_x86::Instruction], stride: u32, minimum: usize) -> bool {
    code.iter().any(|branch| {
        if branch.flow_control() != FlowControl::ConditionalBranch
            || branch.near_branch_target() >= branch.ip()
        {
            return false;
        }
        let registers: std::collections::BTreeSet<_> = code
            .iter()
            .filter(|i| {
                if !(branch.near_branch_target()..branch.ip()).contains(&i.ip())
                    || i.op0_kind() != OpKind::Register
                {
                    return false;
                }
                if i.mnemonic() == Mnemonic::Lea {
                    return i.memory_base() == i.op0_register()
                        && i.memory_index() == Register::None
                        && i.memory_displacement64() == stride as u64;
                }
                if !matches!(i.mnemonic(), Mnemonic::Add | Mnemonic::Sub) {
                    return false;
                }
                let expected = if i.mnemonic() == Mnemonic::Sub {
                    -(stride as i64)
                } else {
                    stride as i64
                };
                match i.op1_kind() {
                    OpKind::Immediate8to64 => i.immediate8to64() == expected,
                    OpKind::Immediate32to64 => i.immediate32to64() == expected,
                    _ => false,
                }
            })
            .map(|i| i.op0_register())
            .collect();
        registers.len() >= minimum
    })
}

fn controller_copy(exe: &Executable, target: usize) -> bool {
    let Some(code) = body(exe, target) else {
        return false;
    };
    // A nested coordinate vector must be copied, along with the controller's scalar fields.
    [56, 64, 72].into_iter().all(|offset| {
        code.iter().any(|i| {
            i.memory_displacement64() == offset
                && i.memory_base() != Register::RSP
                && i.memory_base() != Register::RBP
        })
    }) && code.iter().any(|i| i.mnemonic() == Mnemonic::Call)
}

pub(super) fn value_copy(exe: &Executable, target: usize) -> Option<usize> {
    let code = body(exe, target)?;
    if advancing_loop(&code, 80, 2)
        && code
            .iter()
            .filter(|i| i.mnemonic() == Mnemonic::Call && i.op0_kind() == OpKind::NearBranch64)
            .map(|i| i.near_branch_target() as usize)
            .any(|target| controller_copy(exe, target))
    {
        return Some(80);
    }
    if advancing_loop(&code, 28, 2)
        && [0, 4, 8, 16].into_iter().all(|offset| {
            code.iter().any(|i| {
                i.op1_kind() == OpKind::Memory
                    && i.memory_displacement64() == offset
                    && i.memory_base() != Register::RSP
                    && i.memory_base() != Register::RBP
            })
        })
        && code
            .iter()
            .any(|i| i.mnemonic() == Mnemonic::Lea && i.memory_displacement64() == 32)
    {
        return Some(28);
    }
    None
}

fn insertion(exe: &Executable, target: usize, allocate: usize) -> Result<Option<usize>> {
    let Some(code) = body(exe, target) else {
        return Ok(None);
    };
    let (_, end) = exe.function(target)?;
    if independent::allocator(exe, target, end, 144).ok() != Some(allocate) {
        return Ok(None);
    }
    if independent::range_insert(exe, target) && advancing_loop(&code, 128, 1) {
        return Ok(Some(target));
    }
    let report = flow::analyze(exe, target, end)?;
    let mut inserts = Vec::new();
    for call in report.calls {
        if call.args[..3]
            != [
                Some(Value::Argument(0, 0)),
                Some(Value::LoadedArgument(1, 0, 8)),
                Some(Value::LoadedArgument(1, 8, 8)),
            ]
        {
            continue;
        }
        let Some(inner) = body(exe, call.target) else {
            continue;
        };
        if independent::range_insert(exe, call.target) && advancing_loop(&inner, 128, 1) {
            inserts.push(call.target);
        }
    }
    if inserts.is_empty() {
        return Ok(None);
    }
    Ok(Some(super::unique(
        inserts,
        "Hinted GUI wrapper insertion",
    )?))
}

pub(super) fn resolve(
    exe: &Executable,
    id: usize,
    allocate: usize,
    hints: Option<&Hints>,
) -> Result<([usize; 5], usize)> {
    let mut functions = independent::identity_functions(exe, id)?;
    if let Some(hints) = hints {
        hints.extend(exe, Role::Gui, &mut functions)?;
    }
    let mut matches = Vec::new();
    for (start, end) in functions {
        let calls = flow::calls(exe, start, end)?;
        for name in calls
            .iter()
            .filter(|c| c.args[1] == Some(Value::Address(id)))
        {
            let Some(Value::Stack(temporary)) = name.args[0] else {
                continue;
            };
            for key in calls
                .iter()
                .filter(|c| c.site > name.site && c.args[1] == Some(Value::Stack(temporary)))
            {
                let Some(Value::Stack(pair)) = key.args[0] else {
                    continue;
                };
                if !string_copy(exe, key.target) {
                    continue;
                }
                for value in calls
                    .iter()
                    .filter(|c| c.site > key.site && c.args[0] == Some(Value::Stack(pair + 32)))
                {
                    if !matches!(value.args[1], Some(Value::Stack(_))) {
                        continue;
                    }
                    let Some(stride) = value_copy(exe, value.target) else {
                        continue;
                    };
                    for gate in calls.iter().filter(|c| c.site > value.site) {
                        let Some(Value::Address(context)) = gate.args[0] else {
                            continue;
                        };
                        let (first, last) = match gate.args[1..3] {
                            [Some(Value::Stack(first)), Some(Value::Stack(last))] => (first, last),
                            [Some(Value::Stack(range)), _] => {
                                let Some((Value::Stack(first), 8)) = gate.stack.get(&range) else {
                                    continue;
                                };
                                let Some((Value::Stack(last), 8)) = gate.stack.get(&(range + 8))
                                else {
                                    continue;
                                };
                                (*first, *last)
                            }
                            _ => continue,
                        };
                        let Some(sp) = gate.sp else { continue };
                        if !exe.section(context, false, true)
                            || first > pair
                            || pair + 128 > last
                            || (pair - first) % 128 != 0
                            || (last - first) % 128 != 0
                            || last - first > 128 * 128
                            || !(0x100..0x8000).contains(&(pair - sp))
                        {
                            continue;
                        }
                        let Some(insert) = insertion(exe, gate.target, allocate)? else {
                            continue;
                        };
                        matches.push((
                            [
                                gate.site,
                                gate.target,
                                insert,
                                value.target,
                                (pair - sp) as usize,
                            ],
                            stride,
                        ));
                    }
                }
            }
        }
    }
    super::unique(matches, "Hinted GUI registration proof")
}

// The full-pair path takes a pointer to the model identifier and copies one
// complete 128-byte pair. Validate the same array at construction and teardown.
pub(super) fn full_pair(
    exe: &Executable,
    id: usize,
    allocate: usize,
    hints: &Hints,
) -> Result<[usize; 5]> {
    let pointers: std::collections::BTreeSet<_> = exe
        .locations(&(exe.base + id as u64).to_le_bytes())
        .filter(|&p| exe.section(p, false, false))
        .collect();
    let mut functions = Vec::new();
    hints.extend(exe, Role::Gui, &mut functions)?;
    let mut matches = prove_pairs(exe, &functions, &pointers, allocate)?;
    if matches.is_empty() {
        return super::unique(matches, "GUI array construction and teardown");
    }
    // Check other references for conflicts before accepting a proposal.
    let mut others = std::collections::BTreeSet::new();
    for at in super::hits(exe, r"[\x48\x4c]\x8d[\x05\x0d\x15\x1d\x25\x2d\x35\x3d]....") {
        if exe.rel(at + 3).is_ok_and(|p| pointers.contains(&p)) {
            others.extend(exe.function(at).ok());
        }
    }
    let remaining: Vec<_> = others
        .into_iter()
        .filter(|range| !functions.contains(range))
        .collect();
    matches.extend(prove_pairs(exe, &remaining, &pointers, allocate)?);
    super::unique(matches, "GUI array construction and teardown")
}

fn prove_pairs(
    exe: &Executable,
    functions: &[(usize, usize)],
    pointers: &std::collections::BTreeSet<usize>,
    allocate: usize,
) -> Result<Vec<[usize; 5]>> {
    let mut matches = Vec::new();
    for &(start, end) in functions {
        let calls = flow::calls(exe, start, end)?;
        for pair in &calls {
            let [Some(Value::Stack(slot)), Some(Value::Address(pointer)), Some(Value::Stack(_)), _] =
                pair.args
            else {
                continue;
            };
            if !pointers.contains(&pointer)
                || super::call(exe, pair.site).ok() != Some(pair.target)
                || !exe
                    .function(pair.target)
                    .is_ok_and(|(s, _)| s == pair.target)
            {
                continue;
            }
            for window in calls.windows(2).filter(|w| w[0].site > pair.site) {
                let gate = &window[0];
                let [context, Some(Value::Stack(range)), _, _] = gate.args else {
                    continue;
                };
                let (Some(&(Value::Stack(first), 8)), Some(&(Value::Stack(last), 8)), Some(sp)) = (
                    gate.stack.get(&range),
                    gate.stack.get(&(range + 8)),
                    gate.sp,
                ) else {
                    continue;
                };
                if first > slot
                    || slot + 128 > last
                    || (slot - first) % 128 != 0
                    || (last - first) % 128 != 0
                    || first < sp + 32
                    || last > 0
                    || last - sp > 0x8000
                    || !(0x100..0x8000).contains(&(slot - sp))
                    || super::call(exe, gate.site).ok() != Some(gate.target)
                    || window[1].args[..3]
                        != [
                            Some(Value::Stack(first)),
                            Some(Value::Constant(128)),
                            Some(Value::Constant(((last - first) / 128) as u64)),
                        ]
                {
                    continue;
                }
                let (ctor, stop) = exe.function(gate.target)?;
                if ctor != gate.target || independent::allocator(exe, ctor, stop, 144)? != allocate
                {
                    continue;
                }
                let report = flow::analyze(exe, ctor, stop)?;
                if !matches!(context,Some(Value::Address(at)) if exe.section(at,false,true))
                    && !static_registry(exe, &report)
                {
                    continue;
                }
                let insert = super::unique(
                    report
                        .calls
                        .into_iter()
                        .filter(|c| independent::range_insert(exe, c.target))
                        .map(|c| c.target),
                    "GUI array insertion",
                )?;
                matches.push([gate.site, ctor, insert, pair.target, (slot - sp) as usize]);
            }
        }
    }
    Ok(matches)
}

// Some constructors initialize a static map instead of taking it as an argument.
fn static_registry(exe: &Executable, report: &flow::Report) -> bool {
    report.writes.iter().any(|write| {
        let Value::Address(base) = write.address else {
            return false;
        };
        write.bytes == 4
            && write.value == Value::Constant(0)
            && exe.section(base, false, true)
            && [8, 16, 24].into_iter().all(|offset| {
                report
                    .writes
                    .iter()
                    .any(|w| w.bytes == 8 && w.address == Value::Address(base + offset))
            })
    })
}

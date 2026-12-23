use super::{
    flow::{self, Value},
    independent, Executable,
};
use crate::startup_plan::local_model;
use anyhow::Result;
use iced_x86::{Decoder, DecoderOptions, FlowControl, Mnemonic, OpKind, Register};
use serde::{Deserialize, Serialize};

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct FunctionHint {
    function_rva: usize,
    need: Need,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Need {
    GuiRegistration,
}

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

pub(super) fn resolve(exe: &Executable, id: usize, allocate: usize) -> Result<([usize; 5], usize)> {
    let functions = independent::identity_functions(exe, id)?;
    let ranked = local_model::rank_functions(exe, &functions, "gui_registry")?;
    let mut matches = Vec::new();
    for (start, end) in ranked {
        let hint = FunctionHint {
            function_rva: start,
            need: Need::GuiRegistration,
        };
        let calls = flow::calls(exe, hint.function_rva, end)?;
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

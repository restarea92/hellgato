use super::{
    flow::{self, Value},
    hinted_gui::advancing_loop,
    independent, unique, Executable,
};
use anyhow::Result;
use iced_x86::{Decoder, DecoderOptions, Mnemonic, OpKind};

fn code(exe: &Executable, target: usize) -> Option<Vec<iced_x86::Instruction>> {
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

fn vector_copy(exe: &Executable, target: usize) -> bool {
    let Some(body) = code(exe, target) else {
        return false;
    };
    let Ok((start, end)) = exe.function(target) else {
        return false;
    };
    let Ok(report) = flow::analyze(exe, start, end) else {
        return false;
    };
    advancing_loop(&body, 64, 2)
        && (0..24).all(|offset| {
            report.writes.iter().any(|w| match (w.address, w.value) {
                (Value::Argument(0, at), Value::Constant(0)) => {
                    at <= offset && at + w.bytes as i64 > offset
                }
                _ => false,
            })
        })
}

fn map_encoding(exe: &Executable, target: usize, allocate: usize) -> Option<usize> {
    let body = code(exe, target)?;
    let children: Vec<_> = body
        .iter()
        .filter(|i| i.mnemonic() == Mnemonic::Call && i.op0_kind() == OpKind::NearBranch64)
        .map(|i| i.near_branch_target() as usize)
        .collect();
    let mut encodings = Vec::new();
    for payload in [40usize, 64, 80] {
        let mut inserts = false;
        let mut initializes = false;
        for &callee in &children {
            let Some(inner) = code(exe, callee) else {
                continue;
            };
            inserts |= advancing_loop(&inner, payload as u32, 1);
            if let Ok((start, end)) = exe.function(callee) {
                initializes |= independent::allocator(exe, start, end, (payload + 16) as u32).ok()
                    == Some(allocate);
            }
        }
        if inserts && initializes {
            encodings.push(payload);
        }
    }
    let [only] = encodings.as_slice() else {
        return None;
    };
    Some(*only)
}

fn range(call: &flow::Call, at: i64) -> Option<(i64, i64)> {
    let (Value::Stack(begin), 8) = call.stack.get(&at)? else {
        return None;
    };
    let (Value::Stack(end), 8) = call.stack.get(&(at + 8))? else {
        return None;
    };
    Some((*begin, *end))
}

pub(super) fn resolve(
    exe: &Executable,
    start: usize,
    end: usize,
    model: usize,
    allocate: usize,
) -> Result<(usize, usize, usize)> {
    let calls = flow::calls(exe, start, end)?;
    let mut matches = Vec::new();
    for vector in calls
        .iter()
        .filter(|c| c.args[0] == Some(Value::Address(model + 24)))
    {
        let Some(Value::Stack(at)) = vector.args[1] else {
            continue;
        };
        let Some((begin, end)) = range(vector, at) else {
            continue;
        };
        if end - begin != 64 || !vector_copy(exe, vector.target) {
            continue;
        }
        for map in calls
            .iter()
            .filter(|c| c.site < vector.site && c.args[0] == Some(Value::Stack(begin)))
        {
            let Some(Value::Stack(at)) = map.args[1] else {
                continue;
            };
            let Some((begin, end)) = range(map, at) else {
                continue;
            };
            if let Some(payload) = map_encoding(exe, map.target, allocate) {
                if matches!(end-begin, n if n == (3*payload) as i64 || n == (4*payload) as i64) {
                    matches.push((vector.target, map.target, payload));
                }
            }
        }
    }
    unique(matches, "Hinted single-vector string map proof")
}

pub(super) fn descriptor(
    exe: &Executable,
    id: usize,
    hints: Option<&crate::startup_plan::retrieval::Hints>,
) -> Result<(usize, usize, usize, usize, usize)> {
    let candidates = independent::identity_functions(exe, id)?;
    let mut matches = Vec::new();
    let mut last_error = None;
    for (start, end) in candidates {
        let report = flow::analyze(exe, start, end)?;
        for write in report
            .writes
            .iter()
            .filter(|w| w.bytes == 8 && w.value == Value::Address(id))
        {
            let Value::Address(model) = write.address else {
                continue;
            };
            if !exe.section(model, false, true) {
                continue;
            }
            let factories: Vec<_> = report
                .writes
                .iter()
                .filter_map(|w| {
                    if w.address != Value::Address(model + 8) || w.bytes != 8 {
                        return None;
                    }
                    match w.value {
                        Value::Address(factory) if exe.section(factory, true, false) => {
                            Some(factory)
                        }
                        _ => None,
                    }
                })
                .collect();
            if factories.is_empty()
                || !report.writes.iter().any(|w| {
                    w.address == Value::Address(model + 16)
                        && w.bytes == 4
                        && w.value == Value::Constant(1)
                })
            {
                continue;
            }
            let allocate = match independent::registry_for(exe, model, 48, hints) {
                Ok((_, _, allocate)) => allocate,
                Err(error)
                    if crate::startup_plan::discovery_issue(&error)
                        != crate::startup_plan::DiscoveryIssue::Missing =>
                {
                    return Err(error)
                }
                Err(error) => {
                    last_error = Some(error.context(format!("Descriptor {model:#x} registry")));
                    continue;
                }
            };
            match resolve(exe, start, end, model, allocate) {
                Ok((vector, strings, payload)) => {
                    let factory = unique(factories, "Hinted model factory")?;
                    matches.push((model, factory, vector, strings, payload))
                }
                Err(error)
                    if crate::startup_plan::discovery_issue(&error)
                        != crate::startup_plan::DiscoveryIssue::Missing =>
                {
                    return Err(error)
                }
                Err(error) => {
                    last_error = Some(error.context(format!("Descriptor {model:#x} container")))
                }
            }
        }
    }
    if matches.is_empty() {
        if let Some(error) = last_error {
            return Err(error);
        }
    }
    unique(matches, "Hinted descriptor, factory and container proof")
}

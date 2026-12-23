mod compatibility;
mod executable;
mod feedback;
mod lineup;
mod local_model;
mod retrieval;

use anyhow::{ensure, Context, Result};
use executable::Executable;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{fs, path::Path};

const IMAGE_SENTINEL: u64 = 0x111100000000;
const ALLOCATION_SENTINEL: u64 = 0x222200000000;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DiscoveryIssue {
    Missing,
    Ambiguous,
    Incompatible,
}

impl std::fmt::Display for DiscoveryIssue {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::Missing => "Insufficient evidence",
            Self::Ambiguous => "Ambiguous matches",
            Self::Incompatible => "Incompatible layout",
        })
    }
}

impl std::error::Error for DiscoveryIssue {}

pub fn discovery_issue(error: &anyhow::Error) -> DiscoveryIssue {
    error
        .downcast_ref::<DiscoveryIssue>()
        .copied()
        .unwrap_or(DiscoveryIssue::Missing)
}

pub fn discover_lineup(data: &[u8], key_only: bool) -> Result<[u32; lineup::FIELD_COUNT]> {
    lineup::resolve(&Executable::parse(data)?, key_only)
}

pub type Registration = [u32; lineup::FIELD_COUNT];

pub fn select_plan(
    data: &[u8],
    legacy: Result<Vec<u8>>,
    key_only: Option<bool>,
) -> Result<(Vec<u8>, Option<Registration>, &'static str)> {
    let rebuilding = legacy.is_err();
    let primary = legacy.and_then(|plan| {
        let fields = key_only
            .map(|keys| discover_lineup(data, keys))
            .transpose()?;
        Ok((plan, fields, "legacy"))
    });
    // Never mix a legacy plan with fields from another discovery path.
    match primary {
        Err(error)
            if key_only == Some(false)
                && (rebuilding || error.is::<DiscoveryIssue>())
                && discovery_issue(&error) == DiscoveryIssue::Missing =>
        {
            independent_plan(data, false)
                .map(|(plan, fields, route)| (plan, Some(fields), route))
                .map_err(|detail| {
                    let message = format!("Device registry: {detail}. Legacy layout: {error}");
                    detail.context(message)
                })
        }
        other => other,
    }
}

pub fn independent_plan(
    data: &[u8],
    key_only: bool,
) -> Result<(Vec<u8>, Registration, &'static str)> {
    ensure!(
        !key_only,
        "Independent registry requires a verified key-only factory for XL"
    );
    let exe = Executable::parse(data)?;
    let (fields, assisted) = resolve_plus(&exe)?;
    let plan = encode_independent_plan(data, &exe, fields)?;
    Ok((
        plan,
        fields,
        if assisted { "assisted" } else { "independent" },
    ))
}

fn resolve_plus(exe: &Executable) -> Result<(Registration, bool)> {
    match lineup::independent::resolve(exe) {
        Ok(fields) => Ok((fields, false)),
        Err(error) if discovery_issue(&error) == DiscoveryIssue::Missing => {
            let hints = retrieval::Hints::infer(exe)?;
            lineup::independent::discover(exe, Some(&hints))
                .map(|(fields, _)| (fields, true))
                .map_err(|detail| {
                    let message = format!("First search: {error}. Role hints: {detail}");
                    detail.context(message)
                })
        }
        Err(error) => Err(error),
    }
}

fn encode_independent_plan(data: &[u8], exe: &Executable, fields: Registration) -> Result<Vec<u8>> {
    let mut output = b"HGSTART1".to_vec();
    for value in [
        3,
        exe.image_size,
        exe.timestamp,
        exe.entrypoint,
        fields[10],
        fields[0],
        fields[1],
    ] {
        output.extend(value.to_le_bytes());
    }
    output.extend(Sha256::digest(data));
    let mut guards = std::collections::BTreeSet::new();
    for index in [0, 1, 2, 3, 4, 5, 6, 7, 10, 11, 12] {
        let at = fields[index] as usize;
        let (start, end) = exe.function(at)?;
        ensure!(
            exe.section(at, true, false) && (index < 2 || start == at),
            "Invalid registry function boundary"
        );
        guards.insert((start, end));
    }
    for index in [24, 27] {
        let at = fields[index] as usize;
        if at == 0 {
            continue;
        }
        if let Ok(range) = exe.function(at) {
            guards.insert(range);
        } else {
            ensure!(
                exe.section(at, true, false) && exe.section(at + 15, true, false),
                "Hint target outside executable code"
            );
            guards.insert((at, at + 16));
        }
    }
    number(&mut output, guards.len())?;
    for (start, end) in guards {
        number(&mut output, start)?;
        number(&mut output, end - start)?;
        output.extend(exe.slice(start, end - start)?);
    }
    ensure!(
        output.len() <= 1024 * 1024,
        "Registry guards exceed native limit"
    );
    for field in fields {
        output.extend(field.to_le_bytes());
    }
    Ok(output)
}

pub fn normalized_function(data: &[u8], rva: usize) -> Result<Value> {
    let exe = Executable::parse(data)?;
    let (start, end) = exe.function(rva)?;
    ensure!(start == rva, "Candidate is not a function entry");
    Ok(json!({"start":start,"end":end,"tokens":local_model::tokens(&exe,start,end)}))
}

pub fn report(data: &[u8]) -> Result<Value> {
    let exe = Executable::parse(data)?;
    let selected = select_plan(data, build(data).map(|(plan, _)| plan), Some(false));
    let physical = lineup::independent::size_evidence(&exe, b"ESDHW20GBD9901Imp").ok();
    let result = match selected {
        Ok((_, fields, route)) => {
            json!({"ready":true,"fields":fields,"route":route})
        }
        Err(error) => {
            json!({"ready":false,"issue":discovery_issue(&error).to_string(),"reason":error.to_string()})
        }
    };
    Ok(
        json!({"result":result,"physical":physical,"sha256":format!("{:x}",Sha256::digest(data)),
        "functionRangesCount":exe.functions.len(),
        "functionRangesHash":format!("{:x}",Sha256::digest(exe.functions.iter().flat_map(|&(a,b)|[a as u32,b as u32]).flat_map(u32::to_le_bytes).collect::<Vec<_>>()))}),
    )
}

struct Guard {
    rva: usize,
    original: Vec<u8>,
}
struct Patch {
    rva: usize,
    original: Vec<u8>,
    desired: Vec<u8>,
}
#[derive(Debug, PartialEq)]
struct Relocation {
    offset: usize,
    kind: u32,
    addend: u64,
}

fn hex(value: &str) -> Vec<u8> {
    value
        .as_bytes()
        .as_chunks::<2>()
        .0
        .iter()
        .map(|b| u8::from_str_radix(std::str::from_utf8(b).unwrap(), 16).unwrap())
        .collect()
}

fn relocations(data: &[u8], image_size: usize) -> Vec<Relocation> {
    let mut result = Vec::new();
    let mut offset = 0;
    while offset + 8 <= data.len() {
        let value = u64::from_le_bytes(data[offset..offset + 8].try_into().unwrap());
        let (kind, origin) =
            if (IMAGE_SENTINEL..IMAGE_SENTINEL + image_size as u64).contains(&value) {
                (1, IMAGE_SENTINEL)
            } else if (ALLOCATION_SENTINEL..ALLOCATION_SENTINEL + 0x3000).contains(&value) {
                (2, ALLOCATION_SENTINEL)
            } else {
                offset += 1;
                continue;
            };
        result.push(Relocation {
            offset,
            kind,
            addend: value - origin,
        });
        offset += 8;
    }
    result
}

fn relocate(data: &[u8], entries: &[Relocation], base: u64, allocation: u64) -> Result<Vec<u8>> {
    let mut result = data.to_vec();
    for entry in entries {
        ensure!(
            (1..=2).contains(&entry.kind),
            "Invalid startup relocation kind"
        );
        let bytes = result
            .get_mut(entry.offset..)
            .and_then(|tail| tail.get_mut(..8))
            .context("Invalid startup relocation offset")?;
        let value = (if entry.kind == 1 { base } else { allocation })
            .checked_add(entry.addend)
            .context("Startup relocation overflow")?;
        bytes.copy_from_slice(&value.to_le_bytes());
    }
    Ok(result)
}

fn number(output: &mut Vec<u8>, value: usize) -> Result<()> {
    output.extend(u32::try_from(value)?.to_le_bytes());
    Ok(())
}

fn encode_relocations(output: &mut Vec<u8>, entries: &[Relocation]) -> Result<()> {
    number(output, entries.len())?;
    for entry in entries {
        number(output, entry.offset)?;
        output.extend(entry.kind.to_le_bytes());
        output.extend(entry.addend.to_le_bytes());
    }
    Ok(())
}

pub fn build(data: &[u8]) -> Result<(Vec<u8>, Value)> {
    let exe = Executable::parse(data)?;
    let layout = compatibility::resolve(&exe)?;
    let feedback = feedback::resolve(&exe)?;
    let gate = layout
        .breakpoint
        .checked_sub(5)
        .context("Invalid publication gate")?;
    ensure!(
        gate >= 7 && exe.slice(gate, 1)? == [0xe8] && exe.slice(gate - 7, 3)? == b"\x48\x8d\x0d",
        "Model publication gate changed"
    );
    let guard = exe.rel(gate - 4)?;
    ensure!(
        exe.section(guard, false, true),
        "Model initialization guard is not writable"
    );
    let (code, mut patches) = feedback::build(IMAGE_SENTINEL, ALLOCATION_SENTINEL, &feedback)?;
    let code_relocations = relocations(&code, exe.image.len());
    let mut patch_relocations: Vec<_> = patches
        .iter()
        .map(|patch| relocations(&patch.desired, exe.image.len()))
        .collect();
    // Rebuilding at independent addresses catches missed absolute operands.
    let (base, allocation) = (0x7ff612340000, 0x23712340000);
    let (rebuilt, rebuilt_patches) = feedback::build(base, allocation, &feedback)?;
    ensure!(
        relocate(&code, &code_relocations, base, allocation)? == rebuilt,
        "Feedback code has an unresolved startup relocation"
    );
    for ((patch, entries), rebuilt) in patches.iter().zip(&patch_relocations).zip(rebuilt_patches) {
        ensure!(
            relocate(&patch.desired, entries, base, allocation)? == rebuilt.desired,
            "Feedback hook has an unresolved startup relocation"
        );
    }
    let constructor = layout.patch.rva;
    patches.insert(0, layout.patch);
    patch_relocations.insert(0, Vec::new());
    let guards: Vec<_> = layout.guards.into_iter().chain(feedback.guards).collect();
    let hash = Sha256::digest(data);
    let mut output = b"HGSTART1".to_vec();
    for value in [
        1,
        exe.image_size as usize,
        exe.timestamp as usize,
        exe.entrypoint as usize,
        constructor,
        gate,
        guard,
    ] {
        number(&mut output, value)?;
    }
    output.extend(hash);
    number(&mut output, guards.len())?;
    for guard in guards {
        number(&mut output, guard.rva)?;
        number(&mut output, guard.original.len())?;
        output.extend(guard.original);
    }
    number(&mut output, code.len())?;
    output.extend(code);
    encode_relocations(&mut output, &code_relocations)?;
    let count = patches.len();
    number(&mut output, count)?;
    for (patch, entries) in patches.into_iter().zip(patch_relocations) {
        ensure!(
            patch.original.len() == patch.desired.len(),
            "Startup patch length changed"
        );
        number(&mut output, patch.rva)?;
        number(&mut output, patch.original.len())?;
        output.extend(patch.original);
        output.extend(patch.desired);
        encode_relocations(&mut output, &entries)?;
    }
    let report = json!({"schema":1,"sha256":format!("{hash:x}"),"modelGateRva":gate,"modelGuardRva":guard,"patchCount":count,"bytes":output.len()});
    Ok((output, report))
}

pub fn generate(
    executable: &Path,
    output: &Path,
    write: impl FnOnce(&Path, &[u8]) -> Result<()>,
) -> Result<()> {
    let (bytes, report) = build(&fs::read(executable)?)?;
    write(output, &bytes)?;
    println!("{}", serde_json::to_string_pretty(&report)?);
    Ok(())
}

#[cfg(windows)]
pub fn fixture(data: &[u8]) -> Result<Vec<u8>> {
    let exe = Executable::parse(data)?;
    let constructor = exe.export(b"FixtureCtor")?;
    let gate = exe.export(b"FixtureGate")? + 4;
    let guard = exe.export(b"FixtureGuard")?;
    let before = hex("ba0400000041b802000000");
    let after = hex("ba0500000041b802000000");
    ensure!(
        exe.slice(constructor, before.len())? == before,
        "Fixture constructor changed"
    );
    let gate_bytes = exe.slice(gate, 5)?;
    ensure!(gate_bytes[0] == 0xe8, "Fixture gate changed");
    let mut output = b"HGSTART1".to_vec();
    for value in [
        1,
        exe.image_size as usize,
        exe.timestamp as usize,
        exe.entrypoint as usize,
        constructor,
        gate,
        guard,
    ] {
        number(&mut output, value)?;
    }
    output.extend(Sha256::digest(data));
    number(&mut output, 2)?;
    for (rva, original) in [(constructor, before.as_slice()), (gate, gate_bytes)] {
        number(&mut output, rva)?;
        number(&mut output, original.len())?;
        output.extend(original);
    }
    number(&mut output, 1)?;
    output.push(0xc3);
    encode_relocations(&mut output, &[])?;
    number(&mut output, 1)?;
    number(&mut output, constructor)?;
    number(&mut output, before.len())?;
    output.extend(before);
    output.extend(after);
    encode_relocations(&mut output, &[])?;
    Ok(output)
}

#[cfg(test)]
mod corpus;
#[cfg(test)]
pub(crate) use corpus::rows as corpus_rows;
#[cfg(test)]
mod tests;

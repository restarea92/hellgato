use super::{call, field, hits, pattern, unique, Executable, FIELD_COUNT};
use crate::startup_plan::{
    compatibility::vtable,
    discovery_issue, hex,
    retrieval::{Hints, Role},
    DiscoveryIssue,
};
use anyhow::{ensure, Context, Result};
use iced_x86::{Decoder, DecoderOptions, Instruction, Mnemonic, OpKind, Register};
use std::collections::BTreeSet;

fn instructions(
    exe: &Executable,
    start: usize,
    end: usize,
) -> impl Iterator<Item = Instruction> + '_ {
    Decoder::with_ip(
        64,
        &exe.image[start..end],
        start as u64,
        DecoderOptions::NONE,
    )
    .into_iter()
}

fn direct(i: &Instruction) -> Option<usize> {
    (i.mnemonic() == Mnemonic::Call && i.op0_kind() == OpKind::NearBranch64)
        .then(|| i.near_branch_target() as usize)
}

pub(super) fn range_insert(exe: &Executable, addr: usize) -> bool {
    exe.function(addr).is_ok_and(|(s, e)| {
        s == addr && e - s > 9 && exe.image[s..e].starts_with(&[0x49, 0x3b, 0xd0, 0x0f, 0x84])
    })
}

pub(super) fn allocator(exe: &Executable, start: usize, end: usize, bytes: u32) -> Result<usize> {
    let mut size = None;
    let mut targets = Vec::new();
    for i in instructions(exe, start, end) {
        if i.op0_register() == Register::ECX || i.op0_register() == Register::RCX {
            size = (i.mnemonic() == Mnemonic::Mov && i.op1_kind() == OpKind::Immediate32)
                .then(|| i.immediate32());
        }
        if i.mnemonic() == Mnemonic::Call && size.take() == Some(bytes) {
            targets.push(entry(exe, i.ip() as usize)?);
        }
    }
    if targets.is_empty() {
        for call in super::flow::calls(exe, start, end)? {
            if call.args[0] == Some(super::flow::Value::Constant(u64::from(bytes))) {
                if let Ok(target) = entry(exe, call.site) {
                    targets.push(target);
                }
            }
        }
    }
    unique(targets, "Registry allocator")
}

#[cfg(test)]
fn registry(exe: &Executable, model: usize) -> Result<(usize, usize, usize)> {
    registry_for(exe, model, 0x58, None)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(super) struct RegistryProof {
    pub gate: usize,
    pub insert: usize,
    pub allocate: usize,
    pub kind: usize,
    pub begin: usize,
    pub end: usize,
}

pub(super) fn registry_for(
    exe: &Executable,
    model: usize,
    stride: usize,
    hints: Option<&Hints>,
) -> Result<(usize, usize, usize)> {
    let proof = super::hinted_registry::resolve(exe, model, stride, hints)?;
    Ok((proof.gate, proof.insert, proof.allocate))
}

mod geometry;

#[cfg(test)]
fn dimensions(code: impl Iterator<Item = Instruction>, table: usize, size: usize) -> Result<()> {
    geometry::observe(code, table, size)?.validate()
}

fn verify_device(
    exe: &Executable,
    factory: usize,
    allocate: usize,
    hints: Option<&Hints>,
) -> Result<(usize, [u64; 4])> {
    let (start, end) = exe.function(factory)?;
    ensure!(start == factory, "Invalid Plus factory");
    let table = vtable(exe, b"ESDHW20GBD9901Imp")?;
    let size = unique(
        exe.imports
            .iter()
            .filter_map(|(&r, n)| (n == b"??0QSize@@QEAA@HH@Z").then_some(r)),
        "QSize import",
    )?;
    let allocated = instructions(exe, start, end)
        .find(|i| direct(i) == Some(allocate))
        .context("Device allocator mismatch")?;
    let ctor = instructions(exe, allocated.next_ip() as usize, end).find_map(|i| direct(&i));
    let mut matches = Vec::new();
    let mut candidates = BTreeSet::from([factory]);
    candidates.extend(ctor);
    if let Some(hints) = hints {
        // Extra callees must receive the exact object allocated by this factory.
        for call in super::flow::calls(exe, start, end)? {
            if hints.contains(Role::Physical, call.target)
                && call.args[0] == Some(super::flow::Value::Returned(allocated.ip() as usize))
            {
                candidates.insert(call.target);
            }
        }
    }
    for candidate in candidates {
        let (s, e) = exe.function(candidate)?;
        if s == candidate {
            if let Ok(observation) = geometry::observe(instructions(exe, s, e), table, size) {
                observation.validate()?;
                matches.push((candidate, observation.offsets));
            }
        }
    }
    unique(
        matches,
        "Plus class and grid, display, key and strip dimensions",
    )
}
fn entry(exe: &Executable, site: usize) -> Result<usize> {
    let target = call(exe, site)?;
    ensure!(exe.function(target)?.0 == target, "Call inside a function");
    Ok(target)
}

fn gui(exe: &Executable, id: usize, allocate: usize) -> Result<[usize; 5]> {
    let pointers: Vec<_> = exe
        .locations(&(exe.base + id as u64).to_le_bytes())
        .filter(|&a| exe.section(a, false, false))
        .collect();
    let mut pairs = Vec::new();
    for a in hits(exe, r"\x48\x8d\x15....\x48\x8d\x8c\x24....\xe8....\x90") {
        if pointers.contains(&exe.rel(a + 3)?) {
            pairs.push((a, field(exe, a + 11)?, entry(exe, a + 15)?));
        }
    }
    let (pair, stack, construct) = unique(pairs, "Plus GUI descriptor")?;
    let (_, end) = exe.function(pair)?;
    let mut gates = Vec::new();

    let range = pattern(concat!(
        r"\x48\x8d\x84\x24....\x48\x89\x44\x24\x20",
        r"\x48\x8d\x84\x24....\x48\x89\x44\x24\x28\x48\x8d\x54\x24\x20"
    ));
    for m in range.find_iter(&exe.image[pair..end]) {
        let a = pair + m.start();
        let first = field(exe, a + 4)?;
        let last = field(exe, a + 17)?;
        if !(first..last).contains(&stack)
            || !(stack - first).is_multiple_of(128)
            || last > 0x8000
            || !(last - first).is_multiple_of(128)
        {
            continue;
        }
        let mut code = instructions(exe, pair + m.end(), end);
        let Some(i) = code.by_ref().take(5).find(|i| {
            i.mnemonic() != Mnemonic::Nop
                && !(i.mnemonic() == Mnemonic::Lea
                    && i.op0_register() == Register::RCX
                    && i.is_ip_rel_memory_operand()
                    && exe.section(i.ip_rel_memory_address() as usize, false, true))
        }) else {
            continue;
        };
        let Some(ctor) = direct(&i) else {
            continue;
        };
        let args: Vec<_> = code
            .take_while(|i| i.mnemonic() != Mnemonic::Call)
            .take(8)
            .filter(|i| i.mnemonic() == Mnemonic::Mov && i.op1_kind() == OpKind::Immediate32)
            .map(|i| (i.op0_register(), i.immediate32() as usize))
            .collect();
        if !args.contains(&(Register::EDX, 128))
            || !args.contains(&(Register::R8D, (last - first) / 128))
        {
            continue;
        }
        let (s, e) = exe.function(ctor)?;
        ensure!(
            s == ctor && allocator(exe, s, e, 144)? == allocate,
            "GUI allocator mismatch"
        );
        let insert = unique(
            instructions(exe, s, e)
                .filter_map(|i| direct(&i))
                .filter(|&t| range_insert(exe, t)),
            "GUI range insertion",
        )?;
        gates.push([i.ip() as usize, ctor, insert, construct, stack]);
    }
    unique(gates, "GUI registry containing Plus")
}

pub(super) fn identity_functions(exe: &Executable, id: usize) -> Result<Vec<(usize, usize)>> {
    let mut candidates = BTreeSet::new();
    for a in hits(exe, r"[\x48\x4c]\x8d[\x05\x0d\x15\x1d\x25\x2d\x35\x3d]....") {
        if exe.rel(a + 3).ok() == Some(id) {
            candidates.extend(exe.function(a).ok());
        }
    }
    let name = exe.slice(id, 9)?;
    for a in exe.locations(&name[..8]) {
        candidates.extend(exe.function(a).ok());
    }
    Ok(candidates.into_iter().collect())
}

fn view(
    exe: &Executable,
    id: usize,
    allocate: usize,
    hints: Option<&Hints>,
) -> Result<(usize, usize, u32, usize, usize)> {
    let mut candidates = identity_functions(exe, id)?;
    if let Some(hints) = hints {
        hints.extend(exe, Role::View, &mut candidates)?;
    }
    let primary = verify_views(exe, &candidates, id, allocate, false)?;
    if !primary.is_empty() {
        return unique(primary, "Plus view dispatch").map(|(f, c)| (f, c, 1, 0, 0));
    }
    let compact = verify_views(exe, &candidates, id, allocate, true)?;
    if !compact.is_empty() {
        return unique(compact, "Plus view dispatch").map(|(f, c)| (f, c, 1, 0, 0));
    }
    match super::hinted_view::resolve(exe, id, allocate, &candidates) {
        Ok((f, c, arity)) => Ok((f, c, arity, 0, 0)),
        Err(e)
            if crate::startup_plan::discovery_issue(&e)
                == crate::startup_plan::DiscoveryIssue::Missing =>
        {
            super::hinted_view::comparison(exe, id, allocate, &candidates)
                .map(|(f, c, site, target)| (f, c, 0, site, target))
        }
        Err(e) => Err(e),
    }
}

fn verify_views(
    exe: &Executable,
    candidates: &[(usize, usize)],
    id: usize,
    allocate: usize,
    compact: bool,
) -> Result<Vec<(usize, usize)>> {
    let name = exe.slice(id, 9)?;
    let table = crate::startup_plan::compatibility::vtable(exe, b"ESDDeviceSDPlus")?;
    let mut views = Vec::new();
    for &(start, end) in candidates {
        let body = &exe.image[start..end];
        if !body.starts_with(&hex("40534883ec40488bd14c8b4910488bc1"))
            && !body.starts_with(&hex("48895c24104889742418574883ec40"))
            && !(compact && body.starts_with(&hex("48895c2410574883ec20488bd9488b7910")))
        {
            continue;
        }
        let code: Vec<_> = instructions(exe, start, end).collect();
        for (idx, i) in code.iter().enumerate() {
            let literal = i.mnemonic() == Mnemonic::Lea
                && i.is_ip_rel_memory_operand()
                && i.ip_rel_memory_address() as usize == id;
            let immediate = i.op1_kind() == OpKind::Immediate64
                && i.immediate64().to_le_bytes() == name[..8]
                && code[idx..].iter().take(12).any(|i| {
                    i.op1_kind() == OpKind::Immediate64
                        && i.immediate64().to_le_bytes() == name[1..]
                });
            if !literal && !immediate {
                continue;
            }
            let next = &code[idx + 1..];
            let Some(branch) = next.iter().take(18).find(|i| i.mnemonic() == Mnemonic::Je) else {
                continue;
            };
            let target = branch.near_branch_target() as usize;
            let Some(pos) = code.iter().position(|i| i.ip() as usize == target) else {
                continue;
            };
            let Some(block) = code.get(pos..pos + 10) else {
                continue;
            };
            if block[0].mnemonic() != Mnemonic::Mov
                || block[0].op0_register() != Register::ECX
                || block[0].op1_kind() != OpKind::Immediate32
                || block[0].immediate32() != 0xb0
                || direct(&block[1]) != Some(allocate)
            {
                continue;
            }
            if let Some(ctor) = block[2..].iter().find_map(direct) {
                if super::hinted_view::constructor(exe, ctor, table) {
                    views.push((start, ctor));
                }
            }
        }
    }
    Ok(views)
}

fn model_flag(code: impl Iterator<Item = Instruction>, store: &Instruction, model: usize) -> bool {
    if store.mnemonic() != Mnemonic::Mov
        || store.op0_kind() != OpKind::Memory
        || !store.is_ip_rel_memory_operand()
        || Some(store.ip_rel_memory_address()) != (model as u64).checked_add(16)
    {
        return false;
    }
    if store.op1_kind() == OpKind::Immediate32 {
        return store.immediate32() == 1;
    }
    if !store.op1_register().is_gpr32() {
        return false;
    }
    // Only nonvolatile registers can preserve the enabled flag across constructor calls.
    let mut ones = BTreeSet::new();
    let mut info = iced_x86::InstructionInfoFactory::new();
    for i in code {
        let dst = i.op0_register().full_register();
        let one = i.mnemonic() == Mnemonic::Mov
            && i.op0_register().is_gpr32()
            && matches!(
                dst,
                Register::RBX
                    | Register::RBP
                    | Register::RSI
                    | Register::RDI
                    | Register::R12
                    | Register::R13
                    | Register::R14
                    | Register::R15
            )
            && match i.op1_kind() {
                OpKind::Immediate32 => i.immediate32() == 1,
                OpKind::Register => ones.contains(&i.op1_register().full_register()),
                _ => false,
            };
        for r in info.info(&i).used_registers() {
            use iced_x86::OpAccess::*;
            if matches!(r.access(), Write | CondWrite | ReadWrite | ReadCondWrite) {
                ones.remove(&r.register().full_register());
            }
        }
        if one {
            ones.insert(dst);
        }
    }
    ones.contains(&store.op1_register().full_register())
}

pub fn resolve(exe: &Executable) -> Result<[u32; FIELD_COUNT]> {
    Ok(discover(exe, None)?.0)
}

pub(in crate::startup_plan) fn discover(
    exe: &Executable,
    hints: Option<&Hints>,
) -> Result<([u32; FIELD_COUNT], usize)> {
    let id = unique(exe.locations(b"20GBD9901\0"), "Plus model identifier")?;
    let mut models = Vec::new();
    for a in hits(
        exe,
        r"\x48\x8d\x05....\x48\x89\x05....\x48\x8d\x05....\x48\x89\x05....",
    ) {
        if exe.rel(a + 3)? != id {
            continue;
        }
        let model = exe.rel(a + 10)?;
        let factory = exe.rel(a + 17)?;
        if exe.rel(a + 24)? != model + 8
            || !exe.section(model, false, true)
            || !exe.section(factory, true, false)
        {
            continue;
        }
        let Ok((begin, end)) = exe.function(a) else {
            continue;
        };
        if a + 28 >= end
            || !instructions(exe, a + 28, end)
                .next()
                .is_some_and(|i| model_flag(instructions(exe, begin, a), &i, model))
        {
            continue;
        }
        let map_init = pattern(concat!(
            r"\x48\x8d\x54\x24.\x48\x8d\x0d....\xe8....\x90",
            r"\x4c\x8d\x0d....\xba\x50\x00{3}\x41\xb8\x04\x00{3}"
        ));
        for m in map_init.find_iter(&exe.image[a..end]) {
            let site = a + m.start() + 12;
            if exe.rel(site - 4)? == model + 24 {
                models.push((model, factory, entry(exe, site)?, 0, 80));
            }
        }
        match registry_for(exe, model, 0x30, hints).and_then(|(_, _, allocate)| {
            super::hinted_model::resolve(exe, begin, end, model, allocate)
        }) {
            Ok((vector, strings, payload)) => {
                models.push((model, factory, vector, strings, payload))
            }
            Err(error) if discovery_issue(&error) == DiscoveryIssue::Missing => {}
            Err(error) => return Err(error),
        }
    }
    let (model, factory, map, strings, payload) = if models.is_empty() {
        super::hinted_model::descriptor(exe, id, hints)?
    } else {
        unique(models, "Plus model descriptor")?
    };
    let registration =
        super::hinted_registry::resolve(exe, model, if strings == 0 { 0x58 } else { 0x30 }, hints)?;
    let (gate, insert, allocate) = (
        registration.gate,
        registration.insert,
        registration.allocate,
    );
    let (physical, offsets) = verify_device(exe, factory, allocate, hints)?;
    let (gui_fields, split, controller_bytes) = match gui(exe, id, allocate) {
        Ok(fields) => (fields, false, 80),
        Err(error)
            if crate::startup_plan::discovery_issue(&error)
                == crate::startup_plan::DiscoveryIssue::Missing =>
        {
            match super::hinted_gui::resolve(exe, id, allocate, hints) {
                Ok((fields, bytes)) => (fields, true, bytes),
                Err(error)
                    if hints.is_some() && discovery_issue(&error) == DiscoveryIssue::Missing =>
                {
                    (
                        super::hinted_gui::full_pair(exe, id, allocate, hints.unwrap())?,
                        false,
                        80,
                    )
                }
                Err(error) => return Err(error),
            }
        }
        Err(error) => return Err(error),
    };
    let [gui_gate, ctor, gui_insert, pair, stack] = gui_fields;
    let (view, view_ctor, arity, compare, comparison) = view(exe, id, allocate, hints)?;
    let mut fields = [0; FIELD_COUNT];
    super::profile(&mut fields);
    fields[18] = u32::from(split);
    fields[19] = u32::try_from(offsets[0])?;
    fields[23] = controller_bytes as u32;
    if strings != 0 {
        fields[20] = 0x30;
        fields[21] = payload as u32;
        fields[22] = 1;
        fields[24] = strings as u32;
    }
    fields[25] = arity;
    fields[26] = compare as u32;
    fields[27] = comparison as u32;
    fields[28] = registration.kind as u32;
    fields[29] = registration.begin as u32;
    fields[30] = registration.end as u32;
    for (out, value) in fields.iter_mut().zip([
        gate, gui_gate, ctor, gui_insert, pair, view, view_ctor, allocate, model, id, factory, map,
        insert, stack,
    ]) {
        *out = u32::try_from(value)?;
    }
    Ok((fields, physical))
}

// A class observation may explain a rejection. It cannot select a factory.
pub(in crate::startup_plan) fn size_evidence(
    exe: &Executable,
    class: &[u8],
) -> Result<Vec<geometry::Geometry>> {
    let table = vtable(exe, class)?;
    let size = unique(
        exe.imports
            .iter()
            .filter_map(|(&r, n)| (n == b"??0QSize@@QEAA@HH@Z").then_some(r)),
        "QSize import",
    )?;
    let mut results = Vec::new();
    for site in hits(exe, r"[\x48\x4c]\x8d[\x05\x0d\x15\x1d\x25\x2d\x35\x3d]....") {
        if exe.rel(site + 3).ok() != Some(table) {
            continue;
        }
        if let Ok((start, end)) = exe.function(site) {
            if let Ok(evidence) = geometry::observe(instructions(exe, start, end), table, size) {
                results.push(evidence);
            }
        }
    }
    Ok(results)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn local_proposals_require_the_original_view_relationships() -> Result<()> {
        let Ok(root) = std::env::var("HELLGATO_CORPUS") else {
            return Ok(());
        };
        for version in ["7.1.0.22321", "7.1.1.22340"] {
            let bytes = std::fs::read(std::path::Path::new(&root).join(format!("{version}.exe")))?;
            let mut exe = Executable::parse(&bytes)?;
            let fields = resolve(&exe)?;
            let (start, end) = exe.function(fields[5] as usize)?;
            let id = fields[9] as usize;
            let allocate = fields[7] as usize;
            let candidates = [(start, end)];
            assert!(verify_views(&exe, &candidates, id, allocate, false)?.is_empty());
            assert_eq!(
                verify_views(&exe, &candidates, id, allocate, true)?,
                [(start, fields[6] as usize)]
            );
            let fixture: serde_json::Value = serde_json::from_str(include_str!(
                "../../../../../tools/compatibility-model/fixture.json"
            ))?;
            if version == "7.1.0.22321" {
                let tokens: Vec<String> = serde_json::from_value(fixture["tokens"].clone())?;
                assert_eq!(
                    &crate::startup_plan::local_model::tokens(&exe, start, end)[..tokens.len()],
                    tokens
                );
            }
            assert!(verify_views(&exe, &candidates, id, allocate + 1, true)?.is_empty());
            assert!(verify_views(&exe, &candidates, id + 1, allocate, true)?.is_empty());
            exe.image[start] = 0x90;
            assert!(verify_views(&exe, &candidates, id, allocate, true)?.is_empty());
        }
        Ok(())
    }

    fn fixture(width: u32, grid_field: u32, split: bool) -> Vec<u8> {
        let mut code = hex("488d05f90f0000");
        if !split {
            code.extend(hex("488906"));
        }
        for (index, (x, y, offset)) in [
            (width, 2u32, grid_field),
            (800, 480, 0xa8),
            (120, 120, 0xc4),
            (100, 100, 0xcc),
        ]
        .into_iter()
        .enumerate()
        {
            code.extend(hex("41b8"));
            code.extend(y.to_le_bytes());
            if index == 0 && split {
                code.extend(hex("9048890690"));
            }
            code.push(0xba);
            code.extend(x.to_le_bytes());
            code.extend(hex("488d4c2440ff15"));
            code.extend((0x2000u32 - code.len() as u32 - 4).to_le_bytes());
            code.extend(hex("488b0848898e"));
            code.extend(offset.to_le_bytes());
        }
        code
    }

    fn verify(code: &[u8]) -> bool {
        dimensions(
            Decoder::new(64, code, DecoderOptions::NONE).into_iter(),
            0x1000,
            0x2000,
        )
        .is_ok()
    }

    #[test]
    fn class_pointer_must_reach_the_same_object_intact() {
        let mut code = fixture(4, 0x94, false);
        code[..10].copy_from_slice(&hex("4c8d15f90f00004c8916"));
        assert!(verify(&code));
        code[9] = 0x0e;
        assert!(!verify(&code));
        code[9] = 0x16;
        code.splice(7..7, hex("4531d2"));
        assert!(geometry::observe(
            Decoder::new(64, &code, DecoderOptions::NONE).into_iter(),
            0x1000,
            0x2003
        )
        .is_err());
    }

    #[test]
    fn mixed_inline_and_called_sizes_preserve_field_identity() {
        for mask in 0..16 {
            for reverse in [false, true] {
                for display in [0xa4u32, 0xa8] {
                    let mut code = hex("488d05f90f0000488906");
                    for (index, (x, y, offset)) in [
                        (4u32, 2u32, 0x94),
                        (800, 480, display),
                        (120, 120, 0xc4),
                        (100, 100, 0xcc),
                    ]
                    .into_iter()
                    .enumerate()
                    {
                        if mask & (1 << index) != 0 {
                            let mut words = [(0x58, x), (0x5c, y)];
                            if reverse {
                                words.reverse();
                            }
                            for (slot, n) in words {
                                code.extend(hex("c74424"));
                                code.push(slot);
                                code.extend(n.to_le_bytes());
                            }
                            code.extend(hex("488b442458488986"));
                        } else {
                            code.push(0xba);
                            code.extend(x.to_le_bytes());
                            if index == 0 {
                                code.extend(hex("448d42fe"));
                            } else {
                                code.extend(hex("41b8"));
                                code.extend(y.to_le_bytes());
                            }
                            code.extend(hex("488d4c2440ff15"));
                            code.extend((0x2000u32 - code.len() as u32 - 4).to_le_bytes());
                            code.extend(hex("488b0848898e"));
                        }
                        code.extend(offset.to_le_bytes());
                    }
                    assert!(
                        verify(&code),
                        "mask={mask} reverse={reverse} display={display}"
                    );
                    if mask == 15 {
                        let mut unrelated = code.clone();
                        unrelated[21] = 0x70;
                        assert!(!verify(&unrelated));
                    }
                    let end = code.len();
                    code[end - 4..].copy_from_slice(&0xc4u32.to_le_bytes());
                    assert!(!verify(&code));
                }
            }
        }
    }

    #[test]
    fn reject_stale_dimension_sources() {
        for change in ["31c0", "b001", "eb00", "4889fe"] {
            let mut code = fixture(4, 0x94, false);
            let read = code
                .windows(3)
                .position(|w| w == [0x48, 0x8b, 0x08])
                .unwrap();
            code.splice(read..read, hex(change));
            assert!(!verify(&code));
        }
    }

    #[test]
    fn enabled_flag_requires_the_right_field_and_an_established_value() {
        let check = |before: &str, store: &str| {
            let bytes = hex(before);
            let write = hex(store);
            let flag = Decoder::new(64, &write, DecoderOptions::NONE).decode();
            model_flag(
                Decoder::new(64, &bytes, DecoderOptions::NONE).into_iter(),
                &flag,
                0x1000,
            )
        };
        assert!(check("", "c7050610000001000000"));
        assert!(check("41bf01000000", "44893d09100000"));
        assert!(check("41bf010000004489fe", "89350a100000"));
        assert!(!check("41bf010000004531ff", "44893d09100000"));
        assert!(!check("41bf01000000", "44893d0a100000"));
        assert!(!check("", "c7050610000000000000"));
    }

    #[test]
    fn reordered_size_arguments_and_interleaved_class_store() {
        for split in [false, true] {
            assert!(verify(&fixture(4, 0x94, split)));
            assert!(!verify(&fixture(5, 0x94, split)));
            assert!(verify(&fixture(4, 0x98, split)));
            assert!(!verify(&fixture(4, 0xa4, split)));
        }
        let mut bytes = fixture(4, 0x94, true);
        assert!(!verify(&bytes[..bytes.len() - 1]));
        bytes[3] ^= 1;
        assert!(!verify(&bytes));
    }

    #[test]
    fn independent_registry_matches_reference_builds_when_supplied() -> Result<()> {
        for (variable, expected) in [
            (
                "HELLGATO_TEST_EXE_760",
                [
                    0x13751a, 0x1d4af5, 0x1d58e0, 0x1d6070, 0x1d56b0, 0x4962a0, 0x490e10, 0xce53d0,
                    0x18aadc0, 0x164ad80, 0x5f0c10, 0x45c250, 0x5f33f0, 0x3bd0,
                ],
            ),
            (
                "HELLGATO_TEST_EXE_800",
                [
                    0x13877c, 0x36a7c9, 0x3646e0, 0x364020, 0x363f20, 0x4ea4d0, 0x504610, 0xf02000,
                    0x1bda090, 0x1755520, 0x6ef560, 0x4b6760, 0x6f0020, 0x4170,
                ],
            ),
        ] {
            let Ok(path) = std::env::var(variable) else {
                continue;
            };
            let data = std::fs::read(path)?;
            let (plan, fields, _) = crate::startup_plan::independent_plan(&data, false)?;
            assert_eq!(fields[..14], expected);
            assert_eq!(fields[14..18], [0; 4]);
            assert_eq!(&plan[..12], b"HGSTART1\x03\0\0\0");
            assert_eq!(
                plan[plan.len() - FIELD_COUNT * 4..],
                fields
                    .into_iter()
                    .flat_map(u32::to_le_bytes)
                    .collect::<Vec<_>>()
            );
            assert!(crate::startup_plan::independent_plan(&data, true).is_err());
            let mut exe = Executable::parse(&data)?;
            exe.image[fields[0] as usize] = 0x90;
            assert!(registry(&exe, fields[8] as usize).is_err());
            exe.image[fields[1] as usize] = 0x90;
            assert!(gui(&exe, fields[9] as usize, fields[7] as usize).is_err());
        }
        Ok(())
    }
}

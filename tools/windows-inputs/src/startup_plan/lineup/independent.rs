use super::{call, field, hits, pattern, unique, Executable, FIELD_COUNT};
use crate::startup_plan::{compatibility::vtable, hex};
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

fn range_insert(exe: &Executable, addr: usize) -> bool {
    exe.function(addr).is_ok_and(|(s, e)| {
        s == addr && e - s > 9 && exe.image[s..e].starts_with(&[0x49, 0x3b, 0xd0, 0x0f, 0x84])
    })
}

fn allocator(exe: &Executable, start: usize, end: usize, bytes: u32) -> Result<usize> {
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
    unique(targets, "Registry allocator")
}

fn registry(exe: &Executable, model: usize) -> Result<(usize, usize, usize)> {
    let mut matches = Vec::new();
    for at in hits(exe, r"\x4c\x8d\x05....\x48\x8d\x15....") {
        let begin = exe.rel(at + 10)?;
        let end = exe.rel(at + 3)?;
        if !(begin..end).contains(&model)
            || !(model - begin).is_multiple_of(0x58)
            || !(end - begin).is_multiple_of(0x58)
            || end - begin > 128 * 0x58
            || !exe.section(begin, false, true)
            || !exe.section(end - 1, false, true)
        {
            continue;
        }
        let (start, stop) = exe.function(at)?;
        if at + 14 > stop {
            continue;
        }
        let mut gate = None;
        for i in instructions(exe, at + 14, stop).take(5) {
            if i.mnemonic() == Mnemonic::Nop {
                continue;
            }
            if i.mnemonic() == Mnemonic::Lea
                && i.op0_register() == Register::RCX
                && i.is_ip_rel_memory_operand()
                && exe.section(i.ip_rel_memory_address() as usize, false, true)
            {
                continue;
            }
            if let Some(t) = direct(&i).filter(|&t| range_insert(exe, t)) {
                gate = Some((i.ip() as usize, t));
            }
            break;
        }
        if let Some((site, insert)) = gate {
            matches.push((site, insert, allocator(exe, start, at, 128)?));
        }
    }
    unique(matches, "Model registry containing Plus")
}

fn dimensions(code: impl Iterator<Item = Instruction>, table: usize, size: usize) -> Result<()> {
    use Register::{EAX, EDX, R8D, RAX, RCX};
    let mut object = None;
    let mut class = false;
    let mut width = None;
    let mut height = None;
    let mut result = None;
    let mut loaded = false;
    let mut fields = BTreeSet::new();
    for i in code {
        if i.is_invalid() {
            break;
        }
        match i.mnemonic() {
            Mnemonic::Lea if i.op0_register() == RAX => {
                class = i.is_ip_rel_memory_operand() && i.ip_rel_memory_address() as usize == table;
            }
            Mnemonic::Mov
                if i.op0_kind() == OpKind::Memory && i.memory_index() == Register::None =>
            {
                let offset = i.memory_displacement64();
                if class
                    && offset == 0
                    && i.op1_register() == RAX
                    && matches!(
                        i.memory_base(),
                        Register::RDI | Register::RBX | Register::RSI
                    )
                {
                    object = Some(i.memory_base());
                    class = false;
                } else if Some(i.memory_base()) == object
                    && matches!(offset, 0x94 | 0xa8 | 0xc4 | 0xcc)
                {
                    ensure!(
                        loaded
                            && i.op1_register() == RCX
                            && fields
                                .insert((offset, result.take().context("Missing QSize result")?)),
                        "Unexpected device field write"
                    );
                    loaded = false;
                    if fields.len() == 4 {
                        break;
                    }
                }
            }
            Mnemonic::Call => {
                ensure!(result.is_none(), "Unconsumed device dimension");
                if i.is_ip_rel_memory_operand() && i.ip_rel_memory_address() as usize == size {
                    ensure!(object.is_some() && result.is_none(), "Unexpected size call");
                    result = Some((
                        width.context("Missing width")?,
                        height.context("Missing height")?,
                    ));
                }
                class = false;
                loaded = false;
                width = None;
                height = None;
            }
            _ => match i.op0_register() {
                EDX | Register::RDX => {
                    width = (i.mnemonic() == Mnemonic::Mov && i.op1_kind() == OpKind::Immediate32)
                        .then(|| i.immediate32())
                }
                R8D | Register::R8 => {
                    height = match (i.mnemonic(), i.op1_kind()) {
                        (Mnemonic::Mov, OpKind::Immediate32) => Some(i.immediate32()),
                        (Mnemonic::Mov, OpKind::Register) if i.op1_register() == EDX => width,
                        _ => None,
                    }
                }
                RCX => {
                    loaded = i.mnemonic() == Mnemonic::Mov
                        && i.op1_kind() == OpKind::Memory
                        && i.memory_base() == RAX
                        && i.memory_displacement64() == 0
                        && i.memory_index() == Register::None
                        && result.is_some()
                }
                EAX | RAX => class = false,
                _ => {}
            },
        }
    }
    ensure!(
        fields
            == BTreeSet::from([
                (0x94, (4, 2)),
                (0xa8, (800, 480)),
                (0xc4, (120, 120)),
                (0xcc, (100, 100))
            ]),
        "Unexpected Plus device dimensions"
    );
    Ok(())
}

fn verify_device(exe: &Executable, factory: usize, allocate: usize) -> Result<()> {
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
    let ctor = instructions(exe, allocated.next_ip() as usize, end)
        .find_map(|i| direct(&i))
        .context("Missing device construction")?;
    let mut matches = Vec::new();
    for candidate in [factory, ctor] {
        let (s, e) = exe.function(candidate)?;
        if s == candidate && dimensions(instructions(exe, s, e), table, size).is_ok() {
            matches.push(candidate);
        }
    }
    unique(
        matches,
        "Plus class and grid, display, key and strip dimensions",
    )?;
    Ok(())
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

fn view(exe: &Executable, id: usize, allocate: usize) -> Result<(usize, usize)> {
    let mut candidates = BTreeSet::new();
    for a in hits(exe, r"\x48\x8d\x15....") {
        if exe.rel(a + 3).ok() == Some(id) {
            candidates.extend(exe.function(a).ok());
        }
    }
    let name = exe.slice(id, 9)?;
    for a in exe.locations(&name[..8]) {
        candidates.extend(exe.function(a).ok());
    }
    let mut views = Vec::new();
    for (start, end) in candidates {
        let body = &exe.image[start..end];
        if !body.starts_with(&hex("40534883ec40488bd14c8b4910488bc1"))
            && !body.starts_with(&hex("48895c24104889742418574883ec40"))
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
                if exe.function(ctor)?.0 == ctor {
                    views.push((start, ctor));
                }
            }
        }
    }
    unique(views, "Plus view dispatch")
}
pub fn resolve(exe: &Executable) -> Result<[u32; FIELD_COUNT]> {
    let id = unique(exe.locations(b"20GBD9901\0"), "Plus model identifier")?;
    let mut models = Vec::new();
    for a in hits(
        exe,
        r"\x48\x8d\x05....\x48\x89\x05....\x48\x8d\x05....\x48\x89\x05....\x89\x35....",
    ) {
        if exe.rel(a + 3)? != id {
            continue;
        }
        let model = exe.rel(a + 10)?;
        let factory = exe.rel(a + 17)?;
        if exe.rel(a + 24)? != model + 8
            || exe.rel(a + 30)? != model + 16
            || !exe.section(model, false, true)
            || !exe.section(factory, true, false)
        {
            continue;
        }
        let end = exe.function(a)?.1.min(a + 1024);
        let map_init = pattern(concat!(
            r"\x48\x8d\x54\x24.\x48\x8d\x0d....\xe8....\x90",
            r"\x4c\x8d\x0d....\xba\x50\x00{3}\x41\xb8\x04\x00{3}"
        ));
        for m in map_init.find_iter(&exe.image[a..end]) {
            let site = a + m.start() + 12;
            if exe.rel(site - 4)? == model + 24 {
                models.push((model, factory, entry(exe, site)?));
            }
        }
    }
    let (model, factory, map) = unique(models, "Plus four-control model map")?;
    let (gate, insert, allocate) = registry(exe, model)?;
    verify_device(exe, factory, allocate)?;
    let [gui_gate, ctor, gui_insert, pair, stack] = gui(exe, id, allocate)?;
    let (view, view_ctor) = view(exe, id, allocate)?;
    let mut fields = [0; FIELD_COUNT];
    for (out, value) in fields.iter_mut().zip([
        gate, gui_gate, ctor, gui_insert, pair, view, view_ctor, allocate, model, id, factory, map,
        insert, stack,
    ]) {
        *out = u32::try_from(value)?;
    }
    Ok(fields)
}

#[cfg(test)]
mod tests {
    use super::*;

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
    fn reordered_size_arguments_and_interleaved_class_store() {
        for split in [false, true] {
            assert!(verify(&fixture(4, 0x94, split)));
            assert!(!verify(&fixture(5, 0x94, split)));
            assert!(!verify(&fixture(4, 0x98, split)));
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
            let (plan, fields) = crate::startup_plan::independent_plan(&data, false)?;
            assert_eq!(fields[..14], expected);
            assert_eq!(fields[14..], [0; 4]);
            assert_eq!(&plan[..12], b"HGSTART1\x02\0\0\0");
            assert_eq!(
                plan[plan.len() - 72..],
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

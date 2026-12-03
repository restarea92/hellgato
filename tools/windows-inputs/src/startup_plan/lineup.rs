use super::{compatibility::unique, executable::Executable, hex};
use anyhow::{ensure, Context, Result};
use regex::bytes::{Regex, RegexBuilder};

pub const FIELD_COUNT: usize = 14;

fn pattern(source: &str) -> Regex {
    RegexBuilder::new(source)
        .unicode(false)
        .dot_matches_new_line(true)
        .build()
        .unwrap()
}

fn hits(exe: &Executable, expression: &str) -> Vec<usize> {
    pattern(expression)
        .find_iter(&exe.image)
        .map(|hit| hit.start())
        .collect()
}

fn call(exe: &Executable, at: usize) -> Result<usize> {
    ensure!(
        exe.slice(at, 1)? == [0xe8],
        "Expected a direct call at {at:#x}"
    );
    let target = exe.rel(at + 1)?;
    ensure!(
        exe.section(target, true, false),
        "Call target is not executable"
    );
    Ok(target)
}

fn field(exe: &Executable, at: usize) -> Result<usize> {
    Ok(u32::from_le_bytes(exe.slice(at, 4)?.try_into()?) as usize)
}

pub fn resolve(exe: &Executable) -> Result<[u32; FIELD_COUNT]> {
    let model_id = unique(exe.locations(b"20GBD9901\0"), "Plus model identifier")?;
    let registration_prefix = hex("48895c2408574883ec20b980000000e8");
    let model_registration = unique(
        exe.locations(&registration_prefix).filter(|&at| {
            exe.function(at)
                .is_ok_and(|(start, end)| start == at && end - start == 0xe6)
        }),
        "Model registration function",
    )?;
    let lineup_gate = model_registration + 0xca;
    let model_insert = call(exe, lineup_gate)?;
    let host_allocate = call(exe, model_registration + 15)?;

    let mut model_initializers = Vec::new();
    for at in hits(
        exe,
        r"\x48\x8d\x05....\x48\x89\x05....\x48\x8d\x05....\x48\x89\x05....\x89\x35....",
    ) {
        if exe.rel(at + 3).ok() == Some(model_id) {
            let plus_model = exe.rel(at + 10)?;
            let factory = exe.rel(at + 17)?;
            if exe.rel(at + 24).ok() == plus_model.checked_add(8)
                && exe.rel(at + 30).ok() == plus_model.checked_add(16)
                && exe.section(plus_model, false, true)
                && exe.section(factory, true, false)
            {
                model_initializers.push((plus_model, factory));
            }
        }
    }
    let (plus_model, plus_factory) = unique(model_initializers, "Plus model initializer")?;

    let pointers: Vec<_> = exe
        .locations(&(exe.base + model_id as u64).to_le_bytes())
        .filter(|&at| exe.section(at, false, false))
        .collect();
    let mut gui_pairs = Vec::new();
    for at in hits(exe, r"\x48\x8d\x15....\x48\x8d\x8c\x24....\xe8....\x90") {
        let (start, end) = match exe.function(at) {
            Ok(range) => range,
            Err(_) => continue,
        };
        if !(0x4000..0x8000).contains(&(end - start)) || !pointers.contains(&exe.rel(at + 3)?) {
            continue;
        }
        let stack = field(exe, at + 11)?;
        if !(0x100..0x8000).contains(&stack) {
            continue;
        }
        gui_pairs.push((start, end, at, call(exe, at + 15)?, stack));
    }
    let (gui_start, gui_end, _, gui_pair_ctor, plus_pair_stack) =
        unique(gui_pairs, "Plus GUI pair")?;
    let mut gui_gates = Vec::new();
    for at in hits(exe, r"\x48\x8d\x54\x24\x20\xe8....\x90\x4c\x8d\x0d") {
        let gate = at + 5;
        if (gui_start..gui_end).contains(&gate) {
            gui_gates.push((gate, call(exe, gate)?));
        }
    }
    let (gui_gate, gui_ctor) = unique(gui_gates, "GUI registration gate")?;
    let mut gui_insert_candidates: Vec<_> = hits(
        exe,
        r"\x49\x3b\xd0\x0f\x84....\x48\x89\x5c\x24\x18\x48\x89\x4c\x24\x08\x55\x56\x57\x41\x54",
    )
    .into_iter()
    .filter(|&at| {
        at > gui_ctor
            && at - gui_ctor < 0x3000
            && exe.function(at).is_ok_and(|(start, _)| start == at)
    })
    .collect();
    gui_insert_candidates.sort_unstable();
    let gui_insert = *gui_insert_candidates
        .first()
        .context("GUI registry insert missing")?;
    ensure!(
        gui_insert - gui_ctor < 0x1000
            && gui_insert_candidates
                .get(1)
                .is_none_or(|&next| next - gui_insert >= 0x200),
        "GUI registry insert is ambiguous"
    );
    let model_map_ctor = unique(
        exe.locations(&hex("48894c2408534883ec300f29742420"))
            .filter(|&at| exe.function(at).is_ok_and(|(start, _)| start == at)),
        "Model map constructor",
    )?;

    let view_prefix = hex("48895c24104889742418574883ec40");
    let mut factories = Vec::new();
    for at in hits(exe, r"\x48\x8d\x15....") {
        if exe.rel(at + 3).ok() != Some(model_id) {
            continue;
        }
        let (start, end) = match exe.function(at) {
            Ok(range) => range,
            Err(_) => continue,
        };
        if !(0x300..0x800).contains(&(end - start))
            || exe.slice(start, view_prefix.len())? != view_prefix
        {
            continue;
        }
        let allocate = call(exe, at + 0x3a)?;
        let construct = call(exe, at + 0x47)?;
        if allocate == host_allocate {
            factories.push((start, construct));
        }
    }
    let (view_factory, plus_view_ctor) = unique(factories, "Plus view factory")?;
    let fields = [
        lineup_gate,
        gui_gate,
        gui_ctor,
        gui_insert,
        gui_pair_ctor,
        view_factory,
        plus_view_ctor,
        host_allocate,
        plus_model,
        model_id,
        plus_factory,
        model_map_ctor,
        model_insert,
        plus_pair_stack,
    ];
    let mut output = [0; FIELD_COUNT];
    for (slot, value) in output.iter_mut().zip(fields) {
        *slot = u32::try_from(value).context("Lineup RVA exceeds u32")?;
    }
    Ok(output)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn installed_builds_resolve_when_supplied() -> Result<()> {
        for (variable, expected) in [
            (
                "HELLGATO_TEST_EXE_760",
                [
                    0x13751a, 0x1d4af5, 0x1d58e0, 0x1d6070, 0x1d56b0, 0x4962a0, 0x490e10, 0xce53d0,
                    0x18aadc0, 0x164ad80, 0x5f0c10, 0x45c250, 0x5f33f0, 0x3bd0,
                ],
            ),
            (
                "HELLGATO_TEST_EXE_761",
                [
                    0x1373da, 0x1d437f, 0x1d5190, 0x1d5920, 0x1d4f60, 0x4942b0, 0x48ee20, 0xcd85a0,
                    0x18a8f00, 0x164b730, 0x5f4030, 0x45a380, 0x5f69b0, 0x3d40,
                ],
            ),
        ] {
            let Ok(path) = std::env::var(variable) else {
                continue;
            };
            let data = std::fs::read(path)?;
            let mut executable = Executable::parse(&data)?;
            assert_eq!(resolve(&executable)?, expected);
            executable.image[expected[9] as usize] ^= 1;
            assert!(
                resolve(&executable).is_err(),
                "changed model identity must not resolve"
            );
        }
        Ok(())
    }
}

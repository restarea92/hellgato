use super::{executable::Executable, hex, Guard, Patch};
use anyhow::{Context, Result};
use regex::bytes::{Regex, RegexBuilder};
use std::collections::BTreeSet;

pub struct Layout {
    pub patch: Patch,
    pub breakpoint: usize,
    pub guards: Vec<Guard>,
}

pub fn unique<T: Ord>(values: impl IntoIterator<Item = T>, description: &str) -> Result<T> {
    let mut values: BTreeSet<_> = values.into_iter().collect();
    if values.len() != 1 {
        let issue = if values.is_empty() {
            super::DiscoveryIssue::Missing
        } else {
            super::DiscoveryIssue::Ambiguous
        };
        return Err(anyhow::Error::new(issue).context(format!(
            "{description}: expected one match, found {}",
            values.len()
        )));
    }
    Ok(values.pop_first().unwrap())
}

fn pattern(value: &str) -> Regex {
    RegexBuilder::new(value)
        .unicode(false)
        .dot_matches_new_line(true)
        .build()
        .unwrap()
}

pub fn vtable(exe: &Executable, name: &[u8]) -> Result<usize> {
    let name = [b".?AV".as_slice(), name, b"@@\0"].concat();
    let descriptor = unique(exe.locations(&name), "RTTI name")?
        .checked_sub(16)
        .context("Invalid RTTI descriptor")?;
    let mut locators = Vec::new();
    for at in exe.locations(&u32::try_from(descriptor)?.to_le_bytes()) {
        let Some(start) = at.checked_sub(12) else {
            continue;
        };
        if start % 4 != 0 || start + 24 > exe.image.len() {
            continue;
        }
        let fields: Vec<_> = exe
            .slice(start, 24)?
            .as_chunks::<4>()
            .0
            .iter()
            .map(|b| u32::from_le_bytes(*b) as usize)
            .collect();
        if (fields[0], fields[1], fields[2], fields[5]) == (1, 0, 0, start)
            && exe.section(fields[4], false, false)
        {
            locators.push(start);
        }
    }
    let locator = unique(locators, "Complete object locator")?;
    let mut tables = Vec::new();
    for at in exe.locations(&(exe.base + locator as u64).to_le_bytes()) {
        if at % 8 != 0 || !exe.section(at, false, false) || at + 40 > exe.image.len() {
            continue;
        }
        if exe.slice(at + 8, 32)?.as_chunks::<8>().0.iter().all(|b| {
            u64::from_le_bytes(*b)
                .checked_sub(exe.base)
                .is_some_and(|rva| exe.section(rva as usize, true, false))
        }) {
            tables.push(at + 8);
        }
    }
    unique(tables, "Plus vtable")
}

pub fn resolve(exe: &Executable) -> Result<Layout> {
    let image = &exe.image;
    let cora = vtable(exe, b"ESDHW20GBD9901CoraImp")?;
    vtable(exe, b"ESDHW20GBD9901Imp")?;
    let qsize = unique(
        exe.imports
            .iter()
            .filter_map(|(&rva, name)| (name == b"??0QSize@@QEAA@HH@Z").then_some(rva)),
        "QSize constructor import",
    )?;
    let original = hex("ba0400000041b802000000");
    let prefix = pattern(concat!(
        r"\A\x48\x89\x5c\x24\x08\x57\x48\x83\xec\x40\x48\x8b\xd9",
        r"\xb9\xe8\x01\x00\x00\xe8....\x48\x8b\xf8\x48\x89\x44\x24\x58",
        r"\x48\x8b\xd3\x48\x8b\xc8\xe8....\x48\x8d\x05....\x48\x89\x07",
        r"\xc7\x87\xb8\x01\x00\x00\x0e\x00\x00\x00",
        r"\x66\xc7\x87\x90\x00\x00\x00\x00\x01\z"
    ));
    let mut constructors = Vec::new();
    for at in exe.locations(&original) {
        if !exe.section(at, true, false) {
            continue;
        }
        let (start, end) = exe.function(at)?;
        if !prefix.is_match(&image[start..at]) || exe.rel(start + 45)? != cora {
            continue;
        }
        let mut cursor = at;
        let mut valid = true;
        for (constants, field) in [
            (original.clone(), 0x94u32),
            (hex("ba2003000041b8e0010000"), 0xa8),
            (hex("ba78000000448bc2"), 0xc4),
            (hex("ba64000000448bc2"), 0xcc),
        ] {
            let body = [constants, hex("488d4c2458ff15")].concat();
            if exe.slice(cursor, body.len())? != body {
                valid = false;
                break;
            }
            let call = cursor + body.len();
            let store = [hex("488b0848898f"), field.to_le_bytes().to_vec()].concat();
            if exe.rel(call)? != qsize || exe.slice(call + 4, store.len())? != store {
                valid = false;
                break;
            }
            cursor = call + 4 + store.len();
        }
        if valid && exe.slice(cursor, 7)? == hex("c687c000000001") {
            constructors.push((at, start, end));
        }
    }
    let (constructor, constructor_start, constructor_end) =
        unique(constructors, "CORA Plus constructor")?;
    let default = unique(exe.locations(b"20GAA9901\0"), "Default model identifier")?;
    let mut candidates = BTreeSet::new();
    for m in pattern(r"[\x48\x4c]\x8d[\x05\x0d\x15\x1d\x25\x2d\x35\x3d]....").find_iter(image) {
        if exe.section(m.start(), true, false) && exe.rel(m.start() + 3).ok() == Some(default) {
            candidates.insert(exe.function(m.start())?);
        }
    }
    let models = [b"20GAA9902\0", b"20GBA9901\0", b"20GAI9901\0"]
        .iter()
        .map(|name| unique(exe.locations(*name), "Model identifier"))
        .collect::<Result<Vec<_>>>()?;
    let refs_pattern = pattern(r"[\x48\x4c][\x8b\x8d][\x05\x0d\x15\x1d\x25\x2d\x35\x3d]....");
    let floats_pattern = pattern(r"\xf2\x0f\x10[\x05\x0d\x15\x1d\x25\x2d\x35\x3d]....");
    let tail_pattern = pattern(r"\x48\x8d\x0d....\xe8....\x90\xe9....\xcc");
    let header_pattern = pattern(r"\A\x48\x8d\x0d....\xe8....\x83\x3d....\xff\x0f\x85....\z");
    let imports_pattern = pattern(r"\xff[\x15\x25]....");
    let mut initializers = Vec::new();
    for (start, end) in candidates {
        let code = &image[start..end];
        let mut refs = BTreeSet::new();
        for m in refs_pattern.find_iter(code) {
            refs.extend(exe.rel(start + m.start() + 3));
        }
        for m in floats_pattern.find_iter(code) {
            refs.extend(exe.rel(start + m.start() + 4));
        }
        if !models.iter().all(|m| refs.contains(m)) {
            continue;
        }
        for tail in tail_pattern.find_iter(code) {
            let at = start + tail.start();
            let guard = exe.rel(at + 3)?;
            let footer = exe.rel(at + 8)?;
            let resume = exe.rel(at + 14)?;
            if !(exe.section(guard, false, true) && start < resume && resume < at && at + 19 == end)
                || resume < 8
            {
                continue;
            }
            if exe.slice(resume - 8, 2)? != b"\x39\x05"
                || image[resume - 2] != 0x7f
                || exe.rel(resume - 6)? != guard
            {
                continue;
            }
            let header = usize::try_from(resume as i64 + i64::from(image[resume - 1] as i8))
                .context("Invalid model header")?;
            if !header_pattern.is_match(exe.slice(header, 25)?) {
                continue;
            }
            if exe.rel(header + 3)? != guard
                || exe.rel(header + 14)? + 1 != guard
                || exe.rel(header + 21)? != resume
            {
                continue;
            }
            let (fa, fb) = exe.function(footer)?;
            let footer_code = &image[fa..fb];
            let mut imports = BTreeSet::new();
            for m in imports_pattern.find_iter(footer_code) {
                if let Some(name) = exe
                    .rel(fa + m.start() + 2)
                    .ok()
                    .and_then(|rva| exe.imports.get(&rva))
                {
                    imports.insert(name.as_slice());
                }
            }
            if fa != footer
                || ![
                    b"AcquireSRWLockExclusive".as_slice(),
                    b"ReleaseSRWLockExclusive",
                    b"WakeAllConditionVariable",
                ]
                .iter()
                .all(|name| imports.contains(name))
            {
                continue;
            }
            if !footer_code.windows(4).any(|b| b == b"\xff\xc0\x89\x05")
                || !footer_code.windows(2).any(|b| b == b"\x89\x03")
            {
                continue;
            }
            initializers.push((at + 12, start, end, fa, fb));
        }
    }
    let (breakpoint, lookup_start, lookup_end, footer_start, footer_end) =
        unique(initializers, "Model initialization boundary")?;
    let guards = [
        (constructor_start, constructor_end),
        (lookup_start, lookup_end),
        (footer_start, footer_end),
    ]
    .into_iter()
    .map(|(a, b)| Guard {
        rva: a,
        original: image[a..b].to_vec(),
    })
    .collect();
    Ok(Layout {
        patch: Patch {
            rva: constructor,
            original,
            desired: hex("ba0500000041b802000000"),
        },
        breakpoint,
        guards,
    })
}

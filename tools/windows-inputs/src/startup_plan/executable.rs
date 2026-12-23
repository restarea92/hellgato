use anyhow::{ensure, Context, Result};
use std::collections::BTreeMap;
use std::ops::Range;

const MAX_IMAGE_SIZE: u32 = 256 * 1024 * 1024;

#[derive(Debug)]
struct Section {
    range: Range<usize>,
    characteristics: u32,
}

#[derive(Debug)]
pub struct Executable {
    pub image: Vec<u8>,
    pub functions: Vec<(usize, usize)>,
    pub imports: BTreeMap<usize, Vec<u8>>,
    pub base: u64,
    pub image_size: u32,
    pub timestamp: u32,
    pub entrypoint: u32,
    sections: Vec<Section>,
    #[cfg(windows)]
    export_table: usize,
}

fn bytes<const N: usize>(data: &[u8], offset: usize) -> Result<[u8; N]> {
    data.get(offset..)
        .and_then(|tail| tail.first_chunk::<N>())
        .copied()
        .context("Truncated PE header")
}

// Only metadata-linked, contiguous regions are combined. Proximity does not establish ownership.
fn chained_functions(
    image: &[u8],
    records: &[(usize, usize, usize)],
) -> Result<Vec<(usize, usize)>> {
    let entries: std::collections::BTreeSet<_> = records.iter().copied().collect();
    let mut groups: BTreeMap<(usize, usize, usize), Vec<(usize, usize)>> = BTreeMap::new();
    for &record in records {
        let mut root = record;
        let mut visited = std::collections::BTreeSet::new();
        loop {
            ensure!(visited.insert(root), "Cyclic chained unwind information");
            if root.2 == 0 {
                break;
            }
            let header = image
                .get(root.2..)
                .context("Unwind information outside image")?;
            let flags = bytes::<4>(header, 0)?[0] >> 3;
            if flags & 4 == 0 {
                break;
            }
            ensure!(flags & 3 == 0, "Chained unwind information has a handler");
            let count = header[2] as usize;
            let offset = 4 + ((count + 1) & !1) * 2;
            let parent = (
                u32::from_le_bytes(bytes(header, offset)?) as usize,
                u32::from_le_bytes(bytes(header, offset + 4)?) as usize,
                u32::from_le_bytes(bytes(header, offset + 8)?) as usize,
            );
            ensure!(entries.contains(&parent), "Missing chained unwind parent");
            root = parent;
        }
        groups.entry(root).or_default().push((record.0, record.1));
    }
    let mut result = Vec::new();
    for (root, mut parts) in groups {
        parts.sort_unstable();
        if parts[0].0 == root.0 && parts.windows(2).all(|p| p[0].1 == p[1].0) {
            result.push((parts[0].0, parts.last().unwrap().1));
        } else {
            result.extend(parts);
        }
    }
    result.sort_unstable();
    Ok(result)
}

impl Executable {
    pub fn parse(data: &[u8]) -> Result<Self> {
        ensure!(data.starts_with(b"MZ"), "Missing DOS signature");
        let location = u32::from_le_bytes(bytes(data, 0x3c)?) as usize;
        ensure!(location >= 64, "PE header overlaps DOS header");
        let pe = data.get(location..).context("PE header outside file")?;
        ensure!(pe.starts_with(b"PE\0\0"), "Missing PE signature");
        let machine = u16::from_le_bytes(bytes(pe, 4)?);
        let count = usize::from(u16::from_le_bytes(bytes(pe, 6)?));
        ensure!(machine == 0x8664, "Expected AMD64");
        ensure!((1..=96).contains(&count), "Invalid PE section count");
        let timestamp = u32::from_le_bytes(bytes(pe, 8)?);
        let optional_size = usize::from(u16::from_le_bytes(bytes(pe, 20)?));
        let optional = pe
            .get(24..24 + optional_size)
            .context("Truncated optional header")?;
        ensure!(
            u16::from_le_bytes(bytes(optional, 0)?) == 0x20b,
            "Expected PE32+"
        );
        let entrypoint = u32::from_le_bytes(bytes(optional, 16)?);
        let base = u64::from_le_bytes(bytes(optional, 24)?);
        let image_size = u32::from_le_bytes(bytes(optional, 56)?);
        let headers_size = u32::from_le_bytes(bytes(optional, 60)?);
        let directories = u32::from_le_bytes(bytes(optional, 108)?) as usize;
        ensure!(
            directories <= (optional_size - 112) / 8,
            "Truncated PE directory table"
        );
        ensure!(
            (1..=MAX_IMAGE_SIZE).contains(&image_size),
            "Unexpected image size"
        );
        ensure!(
            entrypoint < image_size && headers_size <= image_size,
            "Invalid image bounds"
        );

        let table_start = 24 + optional_size;
        let table_end = table_start + count * 40;
        let table = pe
            .get(table_start..table_end)
            .context("Truncated PE section table")?;
        ensure!(
            data.len() >= headers_size as usize && location + table_end <= headers_size as usize,
            "Invalid PE header size"
        );
        let mut image = vec![0; image_size as usize];
        image[..headers_size as usize].copy_from_slice(&data[..headers_size as usize]);
        let mut sections = Vec::with_capacity(count);
        for record in table.as_chunks::<40>().0 {
            let virtual_size = u32::from_le_bytes(bytes(record, 8)?);
            let start = u32::from_le_bytes(bytes(record, 12)?);
            let raw_size = u32::from_le_bytes(bytes(record, 16)?);
            let raw_offset = u32::from_le_bytes(bytes(record, 20)?);
            let characteristics = u32::from_le_bytes(bytes(record, 36)?);
            let end = start
                .checked_add(virtual_size)
                .context("Section exceeds RVA range")?;
            ensure!(end <= image_size, "Section exceeds PE image");
            if raw_size != 0 {
                ensure!(
                    raw_offset >= headers_size
                        && u64::from(raw_offset) + u64::from(raw_size) <= data.len() as u64,
                    "Invalid PE section file range"
                );
                let mapped_end = start
                    .checked_add(raw_size)
                    .context("Section mapping overflow")?;
                ensure!(mapped_end <= image_size, "Raw section exceeds image");
                image[start as usize..mapped_end as usize].copy_from_slice(
                    &data[raw_offset as usize..raw_offset as usize + raw_size as usize],
                );
            }
            sections.push(Section {
                range: start as usize..end as usize,
                characteristics,
            });
        }
        let mut result = Self {
            image,
            functions: Vec::new(),
            imports: BTreeMap::new(),
            base,
            image_size,
            timestamp,
            entrypoint,
            sections,
            #[cfg(windows)]
            export_table: if directories > 0 {
                u32::from_le_bytes(bytes(optional, 112)?) as usize
            } else {
                0
            },
        };
        if directories > 3 {
            let address = u32::from_le_bytes(bytes(optional, 112 + 3 * 8)?) as usize;
            let size = u32::from_le_bytes(bytes(optional, 116 + 3 * 8)?) as usize;
            ensure!(size.is_multiple_of(12), "Invalid unwind directory size");
            let mut functions = Vec::new();
            for record in result.slice(address, size)?.as_chunks::<12>().0 {
                let start = u32::from_le_bytes(bytes(record, 0)?) as usize;
                let end = u32::from_le_bytes(bytes(record, 4)?) as usize;
                ensure!(
                    0 < start && start < end && end <= result.image.len(),
                    "Invalid unwind function range"
                );
                functions.push((start, end, u32::from_le_bytes(bytes(record, 8)?) as usize));
            }
            result.functions = chained_functions(&result.image, &functions)?;
        }
        if directories > 1 {
            let address = u32::from_le_bytes(bytes(optional, 120)?) as usize;
            let size = u32::from_le_bytes(bytes(optional, 124)?) as usize;
            if address != 0 && size != 0 {
                result.read_imports(address, size)?;
            }
        }
        Ok(result)
    }

    pub fn section(&self, rva: usize, executable: bool, writable: bool) -> bool {
        let flag = if executable {
            0x2000_0000
        } else if writable {
            0x8000_0000
        } else {
            0x4000_0000
        };
        self.sections
            .iter()
            .find(|section| section.range.contains(&rva))
            .is_some_and(|section| section.characteristics & flag != 0)
    }

    pub fn slice(&self, at: usize, length: usize) -> Result<&[u8]> {
        self.image
            .get(at..)
            .and_then(|tail| tail.get(..length))
            .context("Image range out of bounds")
    }

    pub fn function(&self, rva: usize) -> Result<(usize, usize)> {
        let index = self.functions.partition_point(|&(start, _)| start <= rva);
        let range = index
            .checked_sub(1)
            .and_then(|i| self.functions.get(i))
            .filter(|&&(start, end)| start <= rva && rva < end)
            .with_context(|| format!("No unwind boundary for {rva:#x}"))?;
        Ok(*range)
    }

    pub fn rel(&self, displacement: usize) -> Result<usize> {
        let relative = i32::from_le_bytes(self.slice(displacement, 4)?.try_into()?);
        usize::try_from(displacement as i64 + 4 + i64::from(relative))
            .context("Negative relative address")
    }

    pub fn locations(&self, needle: &[u8]) -> impl Iterator<Item = usize> + '_ {
        let needle = needle.to_vec();
        self.image
            .windows(needle.len())
            .enumerate()
            .filter_map(move |(at, part)| (part == needle).then_some(at))
    }

    #[cfg(windows)]
    pub fn export(&self, name: &[u8]) -> Result<usize> {
        ensure!(self.export_table != 0, "Missing PE exports");
        let directory = self.slice(self.export_table, 40)?;
        let field = |offset| -> Result<usize> {
            Ok(u32::from_le_bytes(bytes(directory, offset)?) as usize)
        };
        let (function_count, name_count) = (field(20)?, field(24)?);
        let functions = self.slice(field(28)?, function_count * 4)?;
        let names = self.slice(field(32)?, name_count * 4)?;
        let ordinals = self.slice(field(36)?, name_count * 2)?;
        for (index, rva) in names.as_chunks::<4>().0.iter().enumerate() {
            let tail = self
                .image
                .get(u32::from_le_bytes(*rva) as usize..)
                .context("Invalid export name RVA")?;
            if tail
                .strip_prefix(name)
                .is_some_and(|rest| rest.first() == Some(&0))
            {
                let ordinal = u16::from_le_bytes(bytes(ordinals, index * 2)?) as usize;
                return Ok(u32::from_le_bytes(bytes(functions, ordinal * 4)?) as usize);
            }
        }
        anyhow::bail!("Missing export {}", String::from_utf8_lossy(name))
    }

    fn read_imports(&mut self, address: usize, size: usize) -> Result<()> {
        let descriptors = self.slice(address, size)?.to_vec();
        let mut terminated = false;
        for descriptor in descriptors.as_chunks::<20>().0 {
            if descriptor.iter().all(|&b| b == 0) {
                terminated = true;
                break;
            }
            let original = u32::from_le_bytes(bytes(descriptor, 0)?) as usize;
            let first = u32::from_le_bytes(bytes(descriptor, 16)?) as usize;
            let table = if original == 0 { first } else { original };
            for index in 0..self.image.len() / 8 {
                let entry = u64::from_le_bytes(self.slice(table + index * 8, 8)?.try_into()?);
                if entry == 0 {
                    break;
                }
                if entry & (1 << 63) != 0 {
                    continue;
                }
                let name = usize::try_from(entry)?
                    .checked_add(2)
                    .context("Invalid import name")?;
                let tail = self.image.get(name..).context("Invalid import name RVA")?;
                let end = tail
                    .iter()
                    .position(|&b| b == 0)
                    .context("Unterminated import name")?;
                self.slice(first + index * 8, 8)?;
                self.imports.insert(first + index * 8, tail[..end].to_vec());
            }
        }
        ensure!(terminated, "Unterminated import descriptor table");
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(serde::Deserialize)]
    struct LayoutFixture {
        base: u64,
        size: u32,
        sections: Vec<(usize, usize, u32)>,
        functions: Vec<(usize, usize)>,
        imports: Vec<(usize, String)>,
        segments: Vec<(usize, String)>,
        constructor: usize,
        breakpoint: usize,
    }

    #[test]
    fn resolves_the_expected_layout_and_rejects_changed_guards() -> Result<()> {
        use super::super::{compatibility, hex};
        let layout: LayoutFixture = serde_json::from_str(include_str!("layout-fixture.json"))?;
        let mut exe = Executable {
            image: vec![0; layout.size as usize],
            functions: layout.functions,
            imports: layout
                .imports
                .into_iter()
                .map(|(rva, name)| (rva, name.into_bytes()))
                .collect(),
            base: layout.base,
            image_size: layout.size,
            timestamp: 0,
            entrypoint: 0,
            sections: layout
                .sections
                .into_iter()
                .map(|(start, len, characteristics)| Section {
                    range: start..start + len,
                    characteristics,
                })
                .collect(),
            #[cfg(windows)]
            export_table: 0,
        };
        for (rva, data) in layout.segments {
            let bytes = hex(&data);
            exe.image[rva..rva + bytes.len()].copy_from_slice(&bytes);
        }
        let spec = compatibility::resolve(&exe)?;
        assert_eq!(
            (spec.patch.rva, spec.breakpoint),
            (layout.constructor, layout.breakpoint)
        );
        for rva in [
            layout.constructor + 22,
            layout.constructor + 36,
            0x1460 + 14,
            0x1580 + 14,
        ] {
            exe.image[rva] ^= 1;
            assert!(compatibility::resolve(&exe).is_err(), "{rva:#x}");
            exe.image[rva] ^= 1;
        }
        exe.image.extend(b".?AVESDHW20GBD9901CoraImp@@\0");
        assert!(compatibility::resolve(&exe).is_err());
        Ok(())
    }

    fn chained_image(parent: (usize, usize, usize)) -> Vec<u8> {
        let mut image = vec![0; 128];
        image[64] = 1;
        image[80] = 1 | (4 << 3);
        for (index, value) in [parent.0, parent.1, parent.2].into_iter().enumerate() {
            image[84 + index * 4..88 + index * 4].copy_from_slice(&(value as u32).to_le_bytes());
        }
        image
    }

    #[test]
    fn unwind_ownership_merges_only_contiguous_linked_regions() -> Result<()> {
        let parent = (1000, 1020, 64);
        let image = chained_image(parent);
        assert_eq!(
            chained_functions(&image, &[parent, (1020, 1040, 80)])?,
            [(1000, 1040)]
        );
        assert_eq!(
            chained_functions(&image, &[parent, (1030, 1040, 80)])?,
            [(1000, 1020), (1030, 1040)]
        );
        assert_eq!(
            chained_functions(&image, &[parent, (1020, 1040, 0)])?,
            [(1000, 1020), (1020, 1040)]
        );
        Ok(())
    }

    #[test]
    fn malformed_unwind_links_cannot_establish_ownership() {
        let parent = (1000, 1020, 64);
        let child = (1020, 1040, 80);
        assert!(chained_functions(&chained_image(parent), &[child]).is_err());
        assert!(chained_functions(&chained_image(child), &[parent, child]).is_err());
        let mut image = chained_image(parent);
        image[80] |= 1 << 3;
        assert!(chained_functions(&image, &[parent, child]).is_err());
        assert!(chained_functions(&image[..85], &[parent, child]).is_err());
    }

    fn fixture() -> Vec<u8> {
        let mut data = vec![0; 0x400];
        data[..2].copy_from_slice(b"MZ");
        data[0x3c..0x40].copy_from_slice(&0x80u32.to_le_bytes());
        let pe = &mut data[0x80..];
        pe[..4].copy_from_slice(b"PE\0\0");
        pe[4..6].copy_from_slice(&0x8664u16.to_le_bytes());
        pe[6..8].copy_from_slice(&1u16.to_le_bytes());
        pe[8..12].copy_from_slice(&123u32.to_le_bytes());
        pe[20..22].copy_from_slice(&112u16.to_le_bytes());
        let optional = &mut pe[24..136];
        optional[..2].copy_from_slice(&0x20bu16.to_le_bytes());
        optional[16..20].copy_from_slice(&0x1000u32.to_le_bytes());
        optional[24..32].copy_from_slice(&0x140000000u64.to_le_bytes());
        optional[56..60].copy_from_slice(&0x2000u32.to_le_bytes());
        optional[60..64].copy_from_slice(&0x200u32.to_le_bytes());
        let section = &mut pe[136..176];
        section[8..12].copy_from_slice(&0x100u32.to_le_bytes());
        section[12..16].copy_from_slice(&0x1000u32.to_le_bytes());
        section[16..20].copy_from_slice(&0x200u32.to_le_bytes());
        section[20..24].copy_from_slice(&0x200u32.to_le_bytes());
        section[36..40].copy_from_slice(&0x60000020u32.to_le_bytes());
        data
    }

    #[test]
    fn reads_metadata_and_section_bounds() {
        let exe = Executable::parse(&fixture()).unwrap();
        assert_eq!(
            (exe.base, exe.image_size, exe.timestamp, exe.entrypoint),
            (0x140000000, 0x2000, 123, 0x1000)
        );
        assert!(exe.section(0x1000, false, false));
        assert!(exe.section(0x10ff, true, false));
        assert!(!exe.section(0x1000, false, true));
        assert!(!exe.section(0x1100, true, false));
    }

    #[test]
    fn rejects_truncation_and_out_of_bounds_fields() {
        let original = fixture();
        for length in 0..original.len() {
            assert!(Executable::parse(&original[..length]).is_err(), "{length}");
        }
        for offset in [
            0x3c,
            0x80 + 24 + 56,
            0x80 + 24 + 108,
            0x80 + 136 + 12,
            0x80 + 136 + 20,
        ] {
            let mut data = original.clone();
            data[offset..offset + 4].copy_from_slice(&u32::MAX.to_le_bytes());
            assert!(Executable::parse(&data).is_err(), "{offset}");
        }
    }
}

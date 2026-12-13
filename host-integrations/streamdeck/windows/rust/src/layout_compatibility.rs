use crate::{HostError, Result};
use serde::Serialize;
use std::ops::Range;

#[derive(Debug, PartialEq, Eq, Serialize)]
pub struct LayoutCompatibility {
    pub matched: usize,
    pub total: usize,
}

fn word(data: &[u8], offset: usize) -> Option<usize> {
    Some(u16::from_le_bytes(*data.get(offset..)?.first_chunk()?) as usize)
}

fn dword(data: &[u8], offset: usize) -> Option<usize> {
    Some(u32::from_le_bytes(*data.get(offset..)?.first_chunk()?) as usize)
}

fn overlaps(a: &Range<usize>, b: &Range<usize>) -> bool {
    !a.is_empty() && !b.is_empty() && a.start < b.end && b.start < a.end
}

struct Section<'a> {
    mapped: Range<usize>,
    raw: Range<usize>,
    bytes: &'a [u8],
}

struct Image<'a> {
    headers: &'a [u8],
    sections: Vec<Section<'a>>,
}

impl<'a> Image<'a> {
    fn parse(data: &'a [u8]) -> Option<Self> {
        let pe_offset = dword(data, 0x3c)?;
        let pe = data.get(pe_offset..)?;
        let count = word(pe, 6)?;
        if !data.starts_with(b"MZ")
            || pe_offset < 64
            || !pe.starts_with(b"PE\0\0")
            || word(pe, 4)? != 0x8664
            || !(1..=96).contains(&count)
        {
            return None;
        }
        let optional_end = 24 + word(pe, 20)?;
        let optional = pe.get(24..optional_end)?;
        if word(optional, 0)? != 0x20b || dword(optional, 108)? > (optional.len() - 112) / 8 {
            return None;
        }
        let image_size = dword(optional, 56)?;
        let header_size = dword(optional, 60)?;
        let headers = data.get(..header_size)?;
        let table_end = optional_end + count * 40;
        let table = pe.get(optional_end..table_end)?;
        if header_size > image_size || pe_offset.checked_add(table_end)? > header_size {
            return None;
        }
        let mut sections: Vec<Section<'a>> = Vec::with_capacity(count);
        for row in table.chunks_exact(40) {
            let virtual_size = dword(row, 8)?;
            let rva = dword(row, 12)?;
            let raw_size = dword(row, 16)?;
            let raw_start = dword(row, 20)?;
            let mapped = rva..rva.checked_add(virtual_size.max(raw_size))?;
            let raw = raw_start..raw_start.checked_add(raw_size)?;
            if rva < header_size
                || mapped.end > image_size
                || (raw_size > 0 && raw_start < header_size)
                || sections
                    .iter()
                    .any(|s| overlaps(&s.mapped, &mapped) || overlaps(&s.raw, &raw))
            {
                return None;
            }
            let bytes = if raw_size == 0 {
                &[]
            } else {
                data.get(raw.clone())?
            };
            let backed_size = if virtual_size == 0 {
                raw_size
            } else {
                virtual_size.min(raw_size)
            };
            sections.push(Section {
                mapped,
                raw,
                bytes: &bytes[..backed_size],
            });
        }
        Some(Self { headers, sections })
    }

    fn bytes(&self, rva: usize, length: usize) -> Option<&[u8]> {
        if rva < self.headers.len() {
            return self.headers.get(rva..rva.checked_add(length)?);
        }
        let section = self.sections.iter().find(|s| s.mapped.contains(&rva))?;
        let offset = rva - section.mapped.start;
        section.bytes.get(offset..offset.checked_add(length)?)
    }
}

struct Plan<'a>(&'a [u8]);

impl<'a> Plan<'a> {
    fn take(&mut self, size: usize) -> Option<&'a [u8]> {
        let (value, rest) = self.0.split_at_checked(size)?;
        self.0 = rest;
        Some(value)
    }

    fn number(&mut self) -> Option<usize> {
        dword(self.take(4)?, 0)
    }

    fn count(&mut self, max: usize) -> Option<usize> {
        let n = self.number()?;
        (1..=max).contains(&n).then_some(n)
    }

    fn skip_relocations(&mut self, size: usize) -> Option<()> {
        let n = self.number()?;
        if n > 256 {
            return None;
        }
        for entry in self.take(n * 16)?.chunks_exact(16) {
            if dword(entry, 0)?.checked_add(8)? > size || !(1..=2).contains(&dword(entry, 4)?) {
                return None;
            }
        }
        Some(())
    }

    fn compare(&mut self, image: &Image) -> Option<LayoutCompatibility> {
        if self.0.len() > 2 * 1024 * 1024 || self.take(8)? != b"HGSTART1" || self.number()? != 1 {
            return None;
        }
        let reference_size = self.number()?;
        self.take(52)?;
        let mut result = LayoutCompatibility {
            matched: 0,
            total: 0,
        };
        let mut compare_original = |rva: usize, expected: &[u8]| {
            if rva.checked_add(expected.len())? > reference_size {
                return None;
            }
            result.total += 1;
            result.matched += usize::from(image.bytes(rva, expected.len()) == Some(expected));
            Some(())
        };
        let mut guard_budget = 1024 * 1024;
        for _ in 0..self.count(64)? {
            let rva = self.number()?;
            let length = self.count(guard_budget)?;
            guard_budget -= length;
            compare_original(rva, self.take(length)?)?;
        }
        let size = self.count(4096)?;
        self.take(size)?;
        self.skip_relocations(size)?;
        for _ in 0..self.count(32)? {
            let rva = self.number()?;
            let length = self.count(256)?;
            compare_original(rva, self.take(length)?)?;
            self.take(length)?;
            self.skip_relocations(length)?;
        }
        self.0.is_empty().then_some(result)
    }
}

pub fn check(image: &[u8], plan: &[u8]) -> Result<LayoutCompatibility> {
    let image = Image::parse(image)
        .ok_or_else(|| HostError::new("HOST_FILE", "Invalid on-disk x64 executable layout"))?;
    Plan(plan)
        .compare(&image)
        .ok_or_else(|| HostError::new("HOST_PLAN", "Invalid startup plan format"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        prepare::prepare_bundled_layout,
        directory::Directory, test_files::files,
    };
    use serde_json::json;
    use std::fs;

    const SECTION_TABLE: usize = 64 + 24 + 112;
    const SECTION_ADDRESS: u32 = 0x1000;
    const FILE_OFFSET: usize = 256;

    fn field(bytes: &mut [u8], offset: usize, value: u32) {
        bytes[offset..offset + 4].copy_from_slice(&value.to_le_bytes());
    }

    fn editor_image() -> Vec<u8> {
        let mut image = vec![0; FILE_OFFSET + 8];
        image[..2].copy_from_slice(b"MZ");
        field(&mut image, 60, 64);
        let header = &mut image[64..];
        header[..4].copy_from_slice(b"PE\0\0");
        header[4..6].copy_from_slice(&0x8664u16.to_le_bytes());
        header[6] = 1;
        header[20] = 112;
        header[24..26].copy_from_slice(&0x20bu16.to_le_bytes());
        field(header, 24 + 56, 0x2000);
        field(header, 24 + 60, FILE_OFFSET as u32);
        field(&mut image, SECTION_TABLE + 8, 16);
        field(&mut image, SECTION_TABLE + 12, SECTION_ADDRESS);
        field(&mut image, SECTION_TABLE + 16, 8);
        field(&mut image, SECTION_TABLE + 20, FILE_OFFSET as u32);
        image[FILE_OFFSET..].copy_from_slice(b"abcdefgh");
        image
    }

    fn comparison_plan(address: u32, original: &[u8]) -> Vec<u8> {
        let mut bytes = vec![0; 68];
        bytes[..8].copy_from_slice(b"HGSTART1");
        field(&mut bytes, 8, 1);
        field(&mut bytes, 12, 0x2000);
        for value in [1u32, 0, 2] {
            bytes.extend(value.to_le_bytes());
        }
        bytes.extend(b"MZ");
        bytes.extend(1u32.to_le_bytes());
        bytes.push(0);
        for value in [0, 1, address, original.len() as u32] {
            bytes.extend(value.to_le_bytes());
        }
        bytes.extend(original);
        bytes.resize(bytes.len() + original.len() + 4, 0);
        bytes
    }

    #[test]
    fn compatibility_counts_only_bytes_backed_by_the_original_file_at_the_requested_location() {
        let mut image = editor_image();
        image.extend(b"overlay");
        for (address, original, matched) in [
            (SECTION_ADDRESS, b"abc".as_slice(), 2),
            (SECTION_ADDRESS + 1, b"abc", 1),
            (SECTION_ADDRESS + 7, b"hov", 1),
            (SECTION_ADDRESS + 8, &[0], 1),
            (SECTION_ADDRESS + 8, b"overlay", 1),
        ] {
            assert_eq!(
                check(&image, &comparison_plan(address, original)).unwrap(),
                LayoutCompatibility { matched, total: 2 }
            );
        }
        field(&mut image, SECTION_TABLE + 8, 2);
        assert_eq!(
            check(&image, &comparison_plan(SECTION_ADDRESS, b"abc"))
                .unwrap()
                .matched,
            1
        );
    }

    #[test]
    fn the_report_distinguishes_incomplete_images_from_incomplete_or_invalid_plans() {
        let image = editor_image();
        let plan = comparison_plan(SECTION_ADDRESS, b"a");
        for length in 0..image.len() {
            assert_eq!(
                check(&image[..length], &plan).unwrap_err().code,
                "HOST_FILE"
            );
        }
        for length in 0..plan.len() {
            assert_eq!(
                check(&image, &plan[..length]).unwrap_err().code,
                "HOST_PLAN"
            );
        }
        let mut extra = plan.clone();
        extra.push(0);
        assert_eq!(check(&image, &extra).unwrap_err().code, "HOST_PLAN");
        for (offset, invalid) in [(8, 2), (12, 0), (68, 0), (76, u32::MAX)] {
            let mut corrupt = plan.clone();
            field(&mut corrupt, offset, invalid);
            assert_eq!(check(&image, &corrupt).unwrap_err().code, "HOST_PLAN");
        }
    }

    #[test]
    fn compatibility_is_reported_without_installing_files_for_an_unrecognized_editor() {
        let temp = Directory::new();
        let host = temp.0.join("editor");
        fs::create_dir(&host).unwrap();
        let executable = host.join("StreamDeck.exe");
        let source = temp.0.join("reference.plan");
        let plan = comparison_plan(SECTION_ADDRESS, b"abc");
        fs::write(&source, &plan).unwrap();
        fs::write(host.join("profile.json"), b"user settings").unwrap();
        let mut image = editor_image();
        for matched in [2, 1] {
            if matched == 1 {
                image[FILE_OFFSET] = b'x';
            }
            fs::write(&executable, &image).unwrap();
            let expected = files(&host);
            let result = prepare_bundled_layout(
                &executable,
                &"0".repeat(64),
                &temp.0.join("absent-proxy"),
                &source,
                None,
            )
            .unwrap();
            assert_eq!(result["prepared"], false);
            assert_eq!(result["changed"], false);
            assert_eq!(
                result["layoutCompatibility"],
                json!({"matched":matched,"total":2})
            );
            assert!(result["discoveryError"]
                .as_str()
                .is_some_and(|error| !error.is_empty()));
            assert_eq!(files(&host), expected);
            assert_eq!(fs::read(&source).unwrap(), plan);
        }
    }
}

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

    const PE: usize = 0x80;
    const OPTIONAL: usize = PE + 24;
    const SECTION: usize = OPTIONAL + 112;
    const RAW: usize = 0x200;
    const RVA: u32 = 0x1000;

    fn write32(data: &mut [u8], offset: usize, value: u32) {
        data[offset..offset + 4].copy_from_slice(&value.to_le_bytes());
    }

    fn image() -> Vec<u8> {
        let mut data = vec![0; RAW + 64];
        data[..2].copy_from_slice(b"MZ");
        write32(&mut data, 0x3c, PE as u32);
        data[PE..PE + 4].copy_from_slice(b"PE\0\0");
        data[PE + 4..PE + 6].copy_from_slice(&0x8664u16.to_le_bytes());
        data[PE + 6] = 1;
        data[PE + 20] = 112;
        data[OPTIONAL..OPTIONAL + 2].copy_from_slice(&0x20bu16.to_le_bytes());
        write32(&mut data, OPTIONAL + 56, 0x2000);
        write32(&mut data, OPTIONAL + 60, RAW as u32);
        write32(&mut data, SECTION + 8, 0x100);
        write32(&mut data, SECTION + 12, RVA);
        write32(&mut data, SECTION + 16, 64);
        write32(&mut data, SECTION + 20, RAW as u32);
        data[RAW..RAW + 3].copy_from_slice(b"abc");
        data[RAW + 16..RAW + 19].copy_from_slice(b"xyz");
        data
    }

    fn plan(guard: u32, original: u32) -> Vec<u8> {
        let mut data = b"HGSTART1".to_vec();
        data.extend(1u32.to_le_bytes());
        data.extend(0x2000u32.to_le_bytes());
        data.resize(68, 0);
        for n in [1u32, guard, 3] {
            data.extend(n.to_le_bytes());
        }
        data.extend(b"abc");
        data.extend(1u32.to_le_bytes());
        data.push(0);
        for n in [0, 1, original, 3] {
            data.extend(n.to_le_bytes());
        }
        data.extend(b"xyz");
        data.extend(b"XYZ");
        data.extend(0u32.to_le_bytes());
        data
    }

    #[test]
    fn counts_only_original_bytes_at_their_file_backed_positions() {
        let mut data = image();
        let plan = plan(RVA, RVA + 16);
        assert_eq!(
            check(&data, &plan).unwrap(),
            LayoutCompatibility {
                matched: 2,
                total: 2
            }
        );
        data[RAW + 16..RAW + 19].copy_from_slice(b"XYZ");
        data[RAW + 32..RAW + 35].copy_from_slice(b"xyz");
        assert_eq!(
            check(&data, &plan).unwrap(),
            LayoutCompatibility {
                matched: 1,
                total: 2
            }
        );
        data[RAW] ^= 1;
        assert_eq!(check(&data, &plan).unwrap().matched, 0);
    }

    #[test]
    fn virtual_zero_fill_padding_and_overlay_cannot_match() {
        let mut data = image();
        data.resize(RAW + 256, 0);
        let mut plan = plan(RVA + 63, RVA + 64);
        plan[80..83].fill(0);
        let original = plan.len() - 10;
        plan[original..original + 3].fill(0);
        assert_eq!(check(&data, &plan).unwrap().matched, 0);
        write32(&mut data, SECTION + 8, 32);
        write32(&mut data, SECTION + 16, 256);
        assert_eq!(check(&data, &plan).unwrap().matched, 0);
    }

    #[test]
    fn rejects_truncated_files_and_invalid_plan_sizes() {
        let data = image();
        let p = plan(RVA, RVA + 16);
        for len in 0..data.len() {
            assert!(check(&data[..len], &p).is_err());
        }
        for len in 0..p.len() {
            assert!(check(&data, &p[..len]).is_err());
        }
        let mut extra = p.clone();
        extra.push(0);
        assert!(check(&data, &extra).is_err());
        for (index, value) in [(8, 2), (12, 1), (68, u32::MAX), (76, 0), (76, u32::MAX)] {
            let mut changed = p.clone();
            write32(&mut changed, index, value);
            assert!(check(&data, &changed).is_err());
        }
        let mut data = data;
        write32(&mut data, SECTION + 20, u32::MAX);
        assert!(check(&data, &p).is_err());
    }

    #[test]
    fn bundled_preparation_requires_the_candidate_digest_even_when_all_originals_match() {
        use crate::prepare::prepare_bundled_layout;
        use serde_json::json;
        use sha2::{Digest, Sha256};
        use std::{
            fs,
            time::{SystemTime, UNIX_EPOCH},
        };

        let temp = std::env::temp_dir().canonicalize().unwrap();
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = temp.join(format!(
            "hellgato-compatibility-{}-{nonce}",
            std::process::id()
        ));
        fs::create_dir(&root).unwrap();
        let host_dir = root.join("host");
        fs::create_dir(&host_dir).unwrap();
        let executable = host_dir.join("StreamDeck.exe");
        let proxy = root.join("fixture-proxy");
        let bundle_plan = root.join("fixture-plan");
        fs::write(&proxy, b"MZ\0HellgatoStartupIdentity").unwrap();

        let mut candidate = image();
        let reference = Sha256::digest(&candidate);
        let expected = format!("{reference:x}");
        let mut bundled = plan(RVA, RVA + 16);
        bundled[36..68].copy_from_slice(&reference);
        fs::write(&bundle_plan, &bundled).unwrap();
        candidate[RAW + 50] ^= 1;
        let prepare =
            || prepare_bundled_layout(&executable, &expected, &proxy, &bundle_plan, None).unwrap();
        for matched in [2, 1] {
            if matched == 1 {
                candidate[RAW + 16] ^= 1;
            }
            fs::write(&executable, &candidate).unwrap();
            let result = prepare();
            assert_eq!(result["prepared"], false);
            assert_eq!(result["changed"], false);
            assert_eq!(
                result["layoutCompatibility"],
                json!({"matched":matched,"total":2})
            );
            assert!(result["discoveryError"]
                .as_str()
                .is_some_and(|message| !message.is_empty()));
            assert_eq!(fs::read_dir(&host_dir).unwrap().count(), 1);
            assert_eq!(fs::read(&executable).unwrap(), candidate);
            assert_eq!(fs::read(&bundle_plan).unwrap(), bundled);
        }

        candidate[RAW + 16] ^= 1;
        fs::write(&executable, &candidate).unwrap();
        bundled[36..68].copy_from_slice(&Sha256::digest(&candidate));
        fs::write(&bundle_plan, &bundled).unwrap();
        assert_eq!(prepare(), json!({"prepared":true,"changed":true}));
        assert_eq!(fs::read(&executable).unwrap(), candidate);
        assert_eq!(
            fs::read(host_dir.join("HellgatoStartup.plan")).unwrap(),
            bundled
        );
        assert_eq!(prepare(), json!({"prepared":true,"changed":false}));

        assert_eq!(root.canonicalize().unwrap().parent(), Some(temp.as_path()));
        fs::remove_dir_all(root).unwrap();
    }
}

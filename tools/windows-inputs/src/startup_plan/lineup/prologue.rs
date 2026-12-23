use iced_x86::{Decoder, DecoderOptions, FlowControl};

pub(super) fn length(bytes: &[u8]) -> Option<usize> {
    let mut end = 0;
    while end < 14 {
        let instruction = Decoder::new(64, bytes.get(end..)?, DecoderOptions::NONE).decode();
        if instruction.is_invalid()
            || instruction.is_ip_rel_memory_operand()
            || instruction.flow_control() != FlowControl::Next
        {
            return None;
        }
        let size = encoded_length(bytes.get(end..)?)?;
        if size != instruction.len() {
            return None;
        }
        end += size;
        if end > 32 {
            return None;
        }
    }
    Some(end)
}

fn encoded_length(bytes: &[u8]) -> Option<usize> {
    if bytes.starts_with(&[0xf3, 0x0f, 0x1e, 0xfa]) {
        return Some(4);
    }
    let mut n = 0;
    let mut operand16 = false;
    if matches!(bytes.get(n), Some(0x66 | 0xf2 | 0xf3)) {
        operand16 = bytes[n] == 0x66;
        n += 1;
    }
    let mut wide = false;
    if matches!(bytes.get(n), Some(0x40..=0x4f)) {
        wide = bytes[n] & 8 != 0;
        n += 1;
    }
    let opcode = *bytes.get(n)?;
    n += 1;
    if matches!(opcode, 0x50..=0x57 | 0x90) {
        return Some(n);
    }
    if (0xb8..=0xbf).contains(&opcode) {
        n += if wide {
            8
        } else if operand16 {
            2
        } else {
            4
        };
        return (n <= bytes.len()).then_some(n);
    }
    let immediate = match opcode {
        0x89 | 0x8b | 0x8d | 0x31 | 0x33 | 0x85 => 0,
        0x83 | 0xc6 => 1,
        0x81 | 0xc7 => {
            if operand16 && !wide {
                2
            } else {
                4
            }
        }
        0x0f => {
            let second = *bytes.get(n)?;
            n += 1;
            if !matches!(second, 0x10 | 0x11 | 0x28 | 0x29 | 0x6f | 0x7f | 0x1f) {
                return None;
            }
            0
        }
        _ => return None,
    };
    let modrm = *bytes.get(n)?;
    n += 1;
    if matches!(opcode, 0xc6 | 0xc7) && modrm & 0x38 != 0 {
        return None;
    }
    let mode = modrm >> 6;
    let base = modrm & 7;
    if mode != 3 {
        if mode == 0 && base == 5 {
            return None;
        }
        if base == 4 {
            let sib = *bytes.get(n)?;
            n += 1;
            if mode == 0 && sib & 7 == 5 {
                n += 4;
            }
        }
        n += match mode {
            1 => 1,
            2 => 4,
            _ => 0,
        };
    }
    n += immediate;
    (n <= bytes.len()).then_some(n)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::startup_plan::hex;
    #[test]
    fn observed_prologues_and_register_variations_are_relocatable() {
        for (code, expected) in [
            ("48895c24104889742418574883ec40", 15),
            ("40534883ec40488bd14c8b4910488bc1", 16),
            ("48895c2410574883ec20488bd9488b7910", 17),
            ("48895c24104889742418574883ec20", 15),
            ("4883ec284c8b4110488bc14c8b4918", 15),
            ("f30f1efa4157415641554154539090", 14),
        ] {
            assert_eq!(length(&hex(code)), Some(expected), "{code}");
        }
    }
    #[test]
    fn relative_operands_calls_partial_instructions_and_branches_are_rejected() {
        for code in [
            "488d05000000009090909090909090",
            "e80000000090909090909090909090",
            "eb0090909090909090909090909090",
            "48895c",
        ] {
            assert_eq!(length(&hex(code)), None, "{code}");
        }
    }
}

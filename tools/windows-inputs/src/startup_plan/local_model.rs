use super::executable::Executable;
use iced_x86::{Decoder, DecoderOptions, OpKind, Register};
#[cfg(test)]
use serde::Deserialize;

#[cfg(test)]
#[derive(Deserialize)]
struct Model {
    schema: u32,
    features: String,
    roles: Vec<String>,
    weights: Vec<Vec<f64>>,
}

#[cfg(test)]
fn hash(text: &str) -> usize {
    text.bytes().fold(2166136261u32, |h, b| {
        (h ^ u32::from(b)).wrapping_mul(16777619)
    }) as usize
        % 2048
}

pub(super) fn tokens(exe: &Executable, start: usize, end: usize) -> Vec<String> {
    Decoder::with_ip(
        64,
        &exe.image[start..end],
        start as u64,
        DecoderOptions::NONE,
    )
    .into_iter()
    .take(32768)
    .map(|i| {
        let operands: Vec<_> = (0..i.op_count())
            .map(|n| match i.op_kind(n) {
                OpKind::Register => format!("r{}", i.op_register(n).size() * 8),
                OpKind::MemorySegSI
                | OpKind::MemorySegESI
                | OpKind::MemorySegRSI
                | OpKind::MemorySegDI
                | OpKind::MemorySegEDI
                | OpKind::MemorySegRDI
                | OpKind::MemoryESDI
                | OpKind::MemoryESEDI
                | OpKind::MemoryESRDI => format!("m{}_other", i.memory_size().size() * 8),
                OpKind::Memory => {
                    let base = match i.memory_base() {
                        Register::RSP | Register::RBP => "stack",
                        Register::RIP | Register::EIP => "rip",
                        _ => "other",
                    };
                    format!(
                        "m{}_{base}",
                        if i.mnemonic() == iced_x86::Mnemonic::Lea {
                            i.op0_register().size() * 8
                        } else {
                            i.memory_size().size() * 8
                        }
                    )
                }
                _ => "imm".to_owned(),
            })
            .collect();
        format!("{:?}|{}", i.mnemonic(), operands.join(",")).to_ascii_lowercase()
    })
    .collect()
}

#[cfg(test)]
fn score(weights: &[Vec<f64>], role: usize, tokens: &[String]) -> f64 {
    let mut counts = [0u32; 2048];
    let mut total = 0u32;
    for width in 1..=3 {
        for sequence in tokens.windows(width) {
            counts[hash(&sequence.join(" "))] += 1;
            total += 1;
        }
    }
    if total == 0 {
        return f64::NEG_INFINITY;
    }
    let scores: Vec<f64> = weights
        .iter()
        .map(|row| {
            row.iter()
                .zip(counts)
                .map(|(w, c)| w * f64::from(c) / f64::from(total))
                .sum()
        })
        .collect();
    scores[role]
        - scores
            .iter()
            .enumerate()
            .filter(|(i, _)| *i != role)
            .map(|(_, s)| *s)
            .fold(f64::NEG_INFINITY, f64::max)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn trained_scores_match_the_portable_scorer() {
        let fixture: serde_json::Value = serde_json::from_str(include_str!(
            "../../../../tools/compatibility-model/fixture.json"
        ))
        .unwrap();
        let tokens: Vec<String> = serde_json::from_value(fixture["tokens"].clone()).unwrap();
        let model: Model = serde_json::from_str(include_str!(
            "../../../../tools/compatibility-model/model.json"
        ))
        .unwrap();
        assert_eq!(model.schema, 1);
        assert_eq!(model.features, "instruction-shapes-fnv1a-2048-v1");
        assert_eq!(model.roles.len(), model.weights.len());
        assert_eq!(hash("call|imm"), fixture["hash"].as_u64().unwrap() as usize);
        let own = fixture["scores"][3]["score"].as_f64().unwrap();
        let other = fixture["scores"]
            .as_array()
            .unwrap()
            .iter()
            .enumerate()
            .filter(|(i, _)| *i != 3)
            .map(|(_, value)| value["score"].as_f64().unwrap())
            .fold(f64::NEG_INFINITY, f64::max);
        assert!((score(&model.weights, 3, &tokens) - (own - other)).abs() < 1e-9);
    }
    #[test]
    fn role_scores_are_relative_and_empty_input_has_no_rank() {
        let tokens = vec!["ret|".to_owned()];
        let mut weights = vec![vec![0.; 2048]; 5];
        weights[3][hash("ret|")] = 99.;
        assert_eq!(score(&weights, 3, &tokens), 99.);
        assert_eq!(score(&weights, 0, &tokens), -99.);
        assert!(score(&weights, 0, &[]).is_infinite());
    }
}

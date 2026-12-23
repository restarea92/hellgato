use super::Executable;
use anyhow::{ensure, Result};
use iced_x86::{Decoder, DecoderOptions, FlowControl};
use serde::Deserialize;

#[derive(Clone, Copy)]
pub(super) enum Role {
    Physical,
    Model,
    Gui,
    View,
}

#[derive(Default)]
pub(super) struct Hints {
    pub(super) owners: [Vec<usize>; 4],
}
impl Hints {
    pub(super) fn contains(&self, role: Role, owner: usize) -> bool {
        self.owners[role as usize].contains(&owner)
    }
    pub(super) fn extend(
        &self,
        exe: &Executable,
        role: Role,
        candidates: &mut Vec<(usize, usize)>,
    ) -> Result<()> {
        for &owner in &self.owners[role as usize] {
            let range = exe.function(owner)?;
            ensure!(
                range.0 == owner && exe.section(owner, true, false),
                "Invalid role candidate"
            );
            if !candidates.contains(&range) {
                candidates.push(range);
            }
        }
        Ok(())
    }
}

const DIM: usize = 2048;
const LIMIT: usize = 8;

#[derive(Deserialize)]
struct Model {
    schema: u32,
    features: String,
    roles: Vec<String>,
    prototypes: Vec<Prototype>,
}

#[derive(Deserialize)]
struct Prototype {
    role: usize,
    counts: Vec<(usize, u32)>,
}

// Keep small constants such as record sizes. Exclude addresses and offsets.
fn mask(image: &[u8], start: usize, bytes: &mut [u8]) -> bool {
    let input = &image[start..start + bytes.len()];
    let mut identity = input.windows(8).any(|word| word == b"20GBD990");
    let mut decoder = Decoder::with_ip(64, input, start as u64, DecoderOptions::NONE);
    while decoder.can_decode() {
        let tail = &mut bytes[decoder.position()..];
        let i = decoder.decode();
        let encoded = decoder.get_constant_offsets(&i);
        if i.is_invalid() {
            break;
        }
        if i.mnemonic() == iced_x86::Mnemonic::Lea && i.is_ip_rel_memory_operand() {
            let target = i.ip_rel_memory_address() as usize;
            identity |= image
                .get(target..)
                .is_some_and(|s| s.starts_with(b"20GBD9901\0"));
        }
        let disp = encoded.displacement_offset();
        tail[disp..disp + encoded.displacement_size()].fill(0);
        let imm = encoded.immediate_offset();
        let value = &mut tail[imm..imm + encoded.immediate_size()];
        let large = match value.len() {
            8 => true,
            4 => i32::from_le_bytes(value[..].try_into().unwrap()).unsigned_abs() > 8192,
            2 => i16::from_le_bytes(value[..].try_into().unwrap()).unsigned_abs() > 8192,
            _ => false,
        };
        if large
            || matches!(
                i.flow_control(),
                FlowControl::Call
                    | FlowControl::ConditionalBranch
                    | FlowControl::UnconditionalBranch
            )
        {
            value.fill(0);
        }
    }
    identity
}

// These dimensions survive both inline and out-of-line size construction.
// Their presence affects priority only. The verifier proves storage and order.
fn display_constants(code: &[u8]) -> bool {
    [800u32, 480, 120, 100].iter().all(|value| {
        let word = value.to_le_bytes();
        code.windows(4).any(|bytes| bytes == word)
    })
}

fn features(code: &[u8], counts: &mut [u32; DIM], touched: &mut Vec<usize>) {
    let step = |h: u32, b: u8| (h ^ u32::from(b)).wrapping_mul(16777619);
    let mut add = |hash: u32| {
        let index = hash as usize & (DIM - 1);
        if counts[index] == 0 {
            touched.push(index);
        }
        counts[index] += 1;
    };
    for (at, pair) in code.windows(2).enumerate() {
        let hash = step(step(2166136261, pair[0]), pair[1]);
        add(hash);
        if let Some(&next) = code.get(at + 2) {
            add(step(hash, next));
        }
    }
}

impl Hints {
    pub(super) fn infer(exe: &Executable) -> Result<Self> {
        let model: Model =
            serde_json::from_str(include_str!("../../../compatibility-model/retrieval.json"))?;
        ensure!(
            model.schema == 1
                && model.features == "masked-byte-ngrams-fnv1a-2048-v1"
                && model.roles
                    == [
                        "physical_constructor",
                        "model_registry",
                        "gui_registry",
                        "view_factory"
                    ],
            "Unexpected role model"
        );
        let mut weights = vec![Vec::new(); DIM];
        for (index, prototype) in model.prototypes.iter().enumerate() {
            let total = prototype
                .counts
                .iter()
                .map(|&(_, count)| u64::from(count))
                .sum::<u64>();
            ensure!(total > 0 && prototype.role < 4, "Invalid prototype");
            for &(bucket, count) in &prototype.counts {
                ensure!(bucket < DIM && count > 0, "Invalid prototype feature");
                weights[bucket].push((index, (count as f32 / total as f32).sqrt()));
            }
        }
        let mut scores = vec![0f32; model.prototypes.len()];
        let mut ranked: [Vec<(f32, usize)>; 4] = Default::default();
        let mut code = Vec::new();
        let mut counts = [0; DIM];
        let mut touched = Vec::new();
        for &(start, end) in &exe.functions {
            if end <= start + 1 || !exe.section(start, true, false) {
                continue;
            }
            code.clear();
            code.extend_from_slice(&exe.image[start..end]);
            let identity = mask(&exe.image, start, &mut code);
            features(&code, &mut counts, &mut touched);
            let total = (2 * code.len() - 3) as f32;
            scores.fill(0.);
            for bucket in touched.drain(..) {
                let weight = (std::mem::take(&mut counts[bucket]) as f32 / total).sqrt();
                for &(index, other) in &weights[bucket] {
                    scores[index] += weight * other;
                }
            }
            let mut best = [0f32; 4];
            for (prototype, &score) in model.prototypes.iter().zip(&scores) {
                best[prototype.role] = best[prototype.role].max(score);
            }
            if display_constants(&exe.image[start..end]) {
                best[Role::Physical as usize] += 1.;
            }
            // Identity is evidence for ranking only. The view verifier still
            // requires the complete comparison, allocation and Plus constructor.
            if identity {
                best[Role::View as usize] += 1.;
            }
            for (list, score) in ranked.iter_mut().zip(best) {
                let rank = list.partition_point(|&(other, _)| other >= score);
                if rank < LIMIT && score > 0. {
                    list.insert(rank, (score, start));
                    list.truncate(LIMIT);
                }
            }
        }
        Ok(Self {
            owners: ranked.map(|list| list.into_iter().map(|(_, owner)| owner).collect()),
        })
    }
}

#[test]
fn extracted_features_match_training() -> Result<()> {
    let fixture: serde_json::Value = serde_json::from_str(include_str!(
        "../../../compatibility-model/retrieval-fixture.json"
    ))?;
    let bytes = super::hex(fixture["bytes"].as_str().unwrap());
    let mut normalized = bytes.clone();
    assert!(!mask(&bytes, 0, &mut normalized));
    assert_eq!(normalized, super::hex(fixture["masked"].as_str().unwrap()));
    let mut counts = [0; DIM];
    let mut touched = Vec::new();
    features(&normalized, &mut counts, &mut touched);
    touched.sort_unstable();
    let sparse: Vec<_> = touched.into_iter().map(|i| (i, counts[i])).collect();
    assert_eq!(serde_json::to_value(sparse)?, fixture["counts"]);
    assert_eq!(counts.iter().sum::<u32>(), fixture["total"]);
    Ok(())
}

#[test]
fn identity_evidence_respects_the_rip_target_and_complete_literal() {
    let mut image = b"\x90\x48\x8d\x15\x01\0\0\0\x9020GBD9901\0".to_vec();
    let mut code = image[1..8].to_vec();
    assert!(mask(&image, 1, &mut code));
    image[17] = b'2';
    assert!(!mask(&image, 1, &mut image[1..8].to_vec()));
    assert!(mask(b"20GBD990", 0, &mut b"20GBD990".to_vec()));
}

#[test]
fn display_bonus_requires_all_four_constants_in_any_order() {
    for words in [[800u32, 480, 120, 100], [120, 100, 480, 800]] {
        let code: Vec<_> = words.into_iter().flat_map(u32::to_le_bytes).collect();
        assert!(display_constants(&code));
        for i in 0..4 {
            let mut changed = code.clone();
            changed[i * 4] ^= 1;
            assert!(!display_constants(&changed));
        }
    }
}

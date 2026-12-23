use anyhow::{bail, ensure, Context, Result};
use iced_x86::{FlowControl, Instruction, Mnemonic, OpKind, Register};
use std::collections::BTreeMap;

type Pair = (u32, u32);
const VALUES: [Pair; 4] = [(4, 2), (800, 480), (120, 120), (100, 100)];

#[derive(Debug, PartialEq, Eq, serde::Serialize)]
pub(in crate::startup_plan) struct Geometry {
    pub offsets: [u64; 4],
    pub inline: usize,
    pub derived: bool,
    pub interleaved: bool,
}

impl Geometry {
    pub fn validate(&self) -> Result<()> {
        let valid = self
            .offsets
            .iter()
            .all(|&n| n >= 8 && n <= u32::MAX as u64 - 8 && n % 4 == 0)
            && self.offsets.iter().enumerate().all(|(n, &offset)| {
                self.offsets[n + 1..]
                    .iter()
                    .all(|&other| offset + 8 <= other || other + 8 <= offset)
            });
        if !valid {
            return Err(
                anyhow::Error::new(crate::startup_plan::DiscoveryIssue::Incompatible)
                    .context("Invalid or overlapping device dimension fields"),
            );
        }
        Ok(())
    }
}

fn stack_word(i: &Instruction) -> Option<(u64, u32)> {
    (i.mnemonic() == Mnemonic::Mov
        && i.op0_kind() == OpKind::Memory
        && i.memory_base() == Register::RSP
        && i.memory_index() == Register::None
        && i.op1_kind() == OpKind::Immediate32)
        .then(|| (i.memory_displacement64(), i.immediate32()))
}

fn inline_pair(last: &[Option<(u64, u32)>; 2], i: &Instruction) -> Option<Pair> {
    let [(a, x), (b, y)] = [last[0]?, last[1]?];
    let base = i.memory_displacement64();
    let next = base.checked_add(4)?;
    if (a, b) == (base, next) {
        Some((x, y))
    } else if (b, a) == (base, next) {
        Some((y, x))
    } else {
        None
    }
}

pub(super) fn observe(
    code: impl Iterator<Item = Instruction>,
    table: usize,
    size: usize,
) -> Result<Geometry> {
    use Register::{EDX, R8D, RAX, RCX};
    let mut object = None;
    let mut class = None;
    let mut width: Option<u32> = None;
    let mut height = None;
    let mut result = None;
    let mut loaded = None;
    let mut stack = [None; 2];
    let mut fields = BTreeMap::new();
    let mut inline = 0;
    let mut derived = false;
    let mut interleaved = false;
    for i in code {
        if i.is_invalid() {
            break;
        }
        let previous = stack;
        stack = [stack[1], stack_word(&i)];
        let plain = i.memory_index() == Register::None;
        let base = i.memory_base();
        let offset = i.memory_displacement64();
        if object.is_some() || class.is_some() {
            ensure!(
                matches!(
                    i.flow_control(),
                    FlowControl::Next | FlowControl::Call | FlowControl::IndirectCall
                ),
                "Control flow interrupts Plus dimension evidence"
            );
            if i.op0_kind() == OpKind::Register {
                let dest = i.op0_register().full_register();
                ensure!(
                    Some(dest) != object,
                    "Plus object overwritten before dimensions completed"
                );
                if dest == RAX && result.is_some() && loaded != Some(RCX) {
                    bail!("Plus size source overwritten");
                }
                if loaded == Some(dest) {
                    bail!("Plus size value overwritten");
                }
                if class == Some(dest) {
                    class = None;
                }
                if dest == Register::RDX {
                    width = None;
                }
                if dest == Register::R8 {
                    height = None;
                }
            }
        }
        match i.mnemonic() {
            Mnemonic::Lea
                if i.op0_register().is_gpr64()
                    && i.op0_register() != Register::RSP
                    && i.is_ip_rel_memory_operand()
                    && i.ip_rel_memory_address() as usize == table =>
            {
                class = Some(i.op0_register());
            }
            Mnemonic::Mov if i.op0_kind() == OpKind::Memory && plain => {
                if class == Some(i.op1_register())
                    && i.op1_kind() == OpKind::Register
                    && i.op1_register() != base
                    && offset == 0
                    && matches!(
                        base,
                        Register::RDI
                            | Register::RBX
                            | Register::RSI
                            | Register::R12
                            | Register::R13
                            | Register::R14
                            | Register::R15
                    )
                {
                    ensure!(object.is_none(), "Repeated Plus object initialization");
                    object = Some(base);
                    class = None;
                } else if Some(base) == object
                    && result.is_some()
                    && loaded == Some(i.op1_register())
                {
                    ensure!(
                        loaded == Some(i.op1_register()),
                        "Unproven Plus field source"
                    );
                    let pair = result.take().context("Missing Plus size result")?;
                    ensure!(
                        fields.insert(offset, pair).is_none(),
                        "Duplicate Plus dimension"
                    );
                    loaded = None;
                    if fields.len() == 4 {
                        break;
                    }
                }
            }
            Mnemonic::Call => {
                ensure!(result.is_none(), "Unconsumed device dimension");
                if object.is_some()
                    && i.is_ip_rel_memory_operand()
                    && i.ip_rel_memory_address() as usize == size
                {
                    result = Some((
                        width.context("Missing width")?,
                        height.context("Missing height")?,
                    ));
                }
                class = None;
                loaded = None;
                width = None;
                height = None;
            }
            _ => match i.op0_register() {
                EDX | Register::RDX => {
                    width = (i.mnemonic() == Mnemonic::Mov && i.op1_kind() == OpKind::Immediate32)
                        .then(|| i.immediate32());
                    interleaved |= result.is_some() && width.is_some();
                }
                R8D | Register::R8 => {
                    height = match (i.mnemonic(), i.op1_kind()) {
                        (Mnemonic::Mov, OpKind::Immediate32) => Some(i.immediate32()),
                        (Mnemonic::Mov, OpKind::Register) if i.op1_register() == EDX => width,
                        (Mnemonic::Lea, OpKind::Memory) if base == Register::RDX && plain => {
                            derived = true;
                            width.map(|x| x.wrapping_add(offset as u32))
                        }
                        _ => None,
                    };
                    interleaved |= result.is_some() && height.is_some();
                }
                RCX | Register::ECX => {
                    if i.op0_register() == RCX
                        && i.mnemonic() == Mnemonic::Mov
                        && i.op1_kind() == OpKind::Memory
                        && base == RAX
                        && offset == 0
                        && plain
                        && result.is_some()
                        && loaded.is_none()
                    {
                        loaded = Some(RCX);
                    }
                }
                RAX if object.is_some()
                    && i.mnemonic() == Mnemonic::Mov
                    && i.op1_kind() == OpKind::Memory
                    && base == Register::RSP
                    && plain =>
                {
                    if let Some(pair) = inline_pair(&previous, &i) {
                        ensure!(result.is_none(), "Overlapping Plus size results");
                        result = Some(pair);
                        loaded = Some(RAX);
                        inline += 1;
                    }
                }
                _ => {}
            },
        }
    }

    ensure!(fields.len() == 4, "Incomplete Plus dimensions");
    let mut offsets = [0; 4];
    for (slot, pair) in offsets.iter_mut().zip(VALUES) {
        let found: Vec<_> = fields
            .iter()
            .filter_map(|(&offset, &value)| (value == pair).then_some(offset))
            .collect();
        let [only] = found.as_slice() else {
            bail!("Unexpected or duplicate Plus dimensions");
        };
        *slot = *only;
    }
    Ok(Geometry {
        offsets,
        inline,
        derived,
        interleaved,
    })
}

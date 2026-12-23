use super::Executable;
use anyhow::{ensure, Result};
use iced_x86::{
    Decoder, DecoderOptions, FlowControl, Instruction, Mnemonic, OpAccess, OpKind, Register,
};
use std::collections::BTreeMap;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Value {
    Constant(u64),
    Address(usize),
    Stack(i64),
    StackRange(i64, i64),
    Returned(usize),
    Argument(u8, i64),
    LoadedArgument(u8, i64, usize),
}

#[derive(Debug)]
pub(super) struct Call {
    pub site: usize,
    pub target: usize,
    pub args: [Option<Value>; 4],
    pub stack: BTreeMap<i64, (Value, usize)>,
    pub sp: Option<i64>,
}

#[derive(Clone, Default)]
struct State {
    home_escaped: bool,
    registers: BTreeMap<Register, Value>,
    stack: BTreeMap<i64, (Value, usize)>,
}

impl State {
    fn memory(&self, i: &Instruction) -> Option<Value> {
        if i.memory_index() != Register::None {
            return None;
        }
        if i.is_ip_rel_memory_operand() {
            return Some(Value::Address(i.ip_rel_memory_address() as usize));
        }
        let displacement = i.memory_displacement64() as i64;
        match self.registers.get(&i.memory_base().full_register())? {
            Value::Stack(at) => at.checked_add(displacement).map(Value::Stack),
            Value::Argument(n, at) => at
                .checked_add(displacement)
                .map(|at| Value::Argument(*n, at)),
            Value::Address(at) => at
                .checked_add_signed(displacement as isize)
                .map(Value::Address),
            Value::Constant(at) => Some(Value::Constant(at.wrapping_add(displacement as u64))),
            _ => None,
        }
    }

    fn source(&self, i: &Instruction, operand: u32) -> Option<Value> {
        match i.op_kind(operand) {
            OpKind::Register => {
                let register = i.op_register(operand);
                let value = *self.registers.get(&register.full_register())?;
                if register.is_gpr8() || register.is_gpr16() || register.is_gpr32() {
                    let shift = if matches!(
                        register,
                        Register::AH | Register::BH | Register::CH | Register::DH
                    ) {
                        8
                    } else {
                        0
                    };
                    match value {
                        Value::Constant(n) => Some(Value::Constant(
                            (n >> shift) & ((1u64 << (register.size() * 8)) - 1),
                        )),
                        Value::LoadedArgument(n, at, width) if width >= register.size() => {
                            Some(Value::LoadedArgument(n, at + shift / 8, register.size()))
                        }
                        _ => None,
                    }
                } else {
                    Some(value)
                }
            }
            OpKind::Memory => match self.memory(i)? {
                Value::Stack(at) => {
                    if i.memory_size().size() == 16 {
                        match (self.stack.get(&at), self.stack.get(&(at + 8))) {
                            (Some((Value::Stack(a), 8)), Some((Value::Stack(b), 8))) => {
                                Some(Value::StackRange(*a, *b))
                            }
                            (
                                Some((Value::LoadedArgument(n, a, 8), 8)),
                                Some((Value::LoadedArgument(m, b, 8), 8)),
                            ) if n == m && *b == *a + 8 => Some(Value::LoadedArgument(*n, *a, 16)),
                            _ => None,
                        }
                    } else {
                        self.stack
                            .get(&at)
                            .filter(|(_, width)| *width == i.memory_size().size())
                            .map(|(v, _)| *v)
                    }
                }
                Value::Argument(n, offset) => {
                    Some(Value::LoadedArgument(n, offset, i.memory_size().size()))
                }
                _ => None,
            },
            OpKind::Immediate8
            | OpKind::Immediate16
            | OpKind::Immediate32
            | OpKind::Immediate64
            | OpKind::Immediate8to16
            | OpKind::Immediate8to32
            | OpKind::Immediate8to64
            | OpKind::Immediate32to64 => Some(Value::Constant(i.immediate(operand))),
            _ => None,
        }
    }

    fn merge(&mut self, other: &Self) -> bool {
        let before = (self.registers.len(), self.stack.len(), self.home_escaped);
        self.home_escaped |= other.home_escaped;
        self.registers
            .retain(|k, v| other.registers.get(k) == Some(v));
        self.stack.retain(|k, v| other.stack.get(k) == Some(v));
        before != (self.registers.len(), self.stack.len(), self.home_escaped)
    }
}

// Join only equal facts from every predecessor. Unknown control flow cannot establish an argument.
pub(super) fn calls(exe: &Executable, start: usize, end: usize) -> Result<Vec<Call>> {
    ensure!(
        start < end && end <= exe.image.len(),
        "Invalid hinted function range"
    );
    Ok(analyze(exe, start, end)?.calls)
}

pub(super) struct Write {
    pub address: Value,
    pub value: Value,
    pub bytes: usize,
}

pub(super) struct Report {
    pub calls: Vec<Call>,
    pub writes: Vec<Write>,
    pub registers: BTreeMap<usize, BTreeMap<Register, Value>>,
}

pub(super) fn analyze(exe: &Executable, start: usize, end: usize) -> Result<Report> {
    anyhow::ensure!(
        start < end && end <= exe.image.len(),
        "Invalid function extent"
    );
    trace_with(&exe.image[start..end], start, |target| {
        preserves_rax(exe, target)
    })
}

#[cfg(test)]
fn trace(bytes: &[u8], start: usize) -> Result<Vec<Call>> {
    Ok(trace_with(bytes, start, |_| false)?.calls)
}

fn preserves_rax(exe: &Executable, target: usize) -> bool {
    let Ok((start, end)) = exe.function(target) else {
        return false;
    };
    if start != target || end - start > 256 {
        return false;
    }
    let mut info = iced_x86::InstructionInfoFactory::new();
    let mut returns = false;
    for i in Decoder::with_ip(
        64,
        &exe.image[start..end],
        start as u64,
        DecoderOptions::NONE,
    ) {
        if i.is_invalid()
            || matches!(
                i.flow_control(),
                FlowControl::Call | FlowControl::IndirectCall | FlowControl::IndirectBranch
            )
        {
            return false;
        }
        if matches!(
            i.flow_control(),
            FlowControl::ConditionalBranch | FlowControl::UnconditionalBranch
        ) && !(start..end).contains(&(i.near_branch_target() as usize))
        {
            return false;
        }
        if i.flow_control() == FlowControl::Return {
            if i.mnemonic() != Mnemonic::Ret || i.op_count() != 0 {
                return false;
            }
            returns = true;
        }
        if info.info(&i).used_registers().iter().any(|r| {
            r.register().full_register() == Register::RAX
                && matches!(
                    r.access(),
                    OpAccess::Write
                        | OpAccess::CondWrite
                        | OpAccess::ReadWrite
                        | OpAccess::ReadCondWrite
                )
        }) {
            return false;
        }
    }
    returns
}

fn trace_with(bytes: &[u8], start: usize, preserved: impl Fn(usize) -> bool) -> Result<Report> {
    let code: Vec<_> = Decoder::with_ip(64, bytes, start as u64, DecoderOptions::NONE)
        .into_iter()
        .collect();
    ensure!(!code.is_empty(), "Empty hinted function");
    ensure!(
        code.len() <= 32768,
        "Hinted function exceeds analysis budget"
    );
    let positions: BTreeMap<_, _> = code
        .iter()
        .enumerate()
        .map(|(n, i)| (i.ip() as usize, n))
        .collect();
    let mut states = BTreeMap::new();
    let mut initial = State::default();
    initial.registers.insert(Register::RSP, Value::Stack(0));
    for (n, r) in [Register::RCX, Register::RDX, Register::R8, Register::R9]
        .into_iter()
        .enumerate()
    {
        initial.registers.insert(r, Value::Argument(n as u8, 0));
    }
    states.insert(0usize, initial);
    let mut pending = std::collections::BTreeSet::from([0usize]);
    let mut results = BTreeMap::new();
    let mut writes = BTreeMap::new();
    let mut preserved_targets = BTreeMap::new();
    let mut info = iced_x86::InstructionInfoFactory::new();
    let mut steps = 0;
    while let Some(index) = pending.pop_first() {
        steps += 1;
        ensure!(
            steps <= code.len().saturating_mul(128),
            "Hinted data flow did not converge"
        );
        let i = &code[index];
        ensure!(
            !i.is_invalid(),
            "Invalid reachable instruction in hinted function"
        );
        let mut state = states[&index].clone();
        let destination = i.op0_register().full_register();
        let value = match i.mnemonic() {
            Mnemonic::Lea => state.memory(i),
            Mnemonic::Mov
            | Mnemonic::Movq
            | Mnemonic::Movups
            | Mnemonic::Movaps
            | Mnemonic::Movdqa
            | Mnemonic::Movdqu => state.source(i, 1),
            Mnemonic::Xor | Mnemonic::Xorps | Mnemonic::Xorpd | Mnemonic::Pxor
                if i.op0_kind() == OpKind::Register && i.op0_register() == i.op1_register() =>
            {
                Some(Value::Constant(0))
            }
            Mnemonic::Psrldq if i.op1_kind() == OpKind::Immediate8 && i.immediate8() == 8 => {
                match state.registers.get(&destination) {
                    Some(Value::StackRange(_, end)) => Some(Value::Stack(*end)),
                    Some(Value::LoadedArgument(n, offset, 16)) => {
                        Some(Value::LoadedArgument(*n, offset + 8, 8))
                    }
                    _ => None,
                }
            }
            Mnemonic::Add | Mnemonic::Sub => {
                match (state.registers.get(&destination), state.source(i, 1)) {
                    (Some(Value::Stack(a)), Some(Value::Constant(b))) => {
                        let offset = if i.mnemonic() == Mnemonic::Sub {
                            (b as i64).checked_neg()
                        } else {
                            Some(b as i64)
                        };
                        offset.and_then(|b| a.checked_add(b)).map(Value::Stack)
                    }
                    _ => None,
                }
            }
            _ => None,
        };
        let memory = state.memory(i);
        let source = if matches!(
            i.mnemonic(),
            Mnemonic::Mov
                | Mnemonic::Movq
                | Mnemonic::Movups
                | Mnemonic::Movaps
                | Mnemonic::Movdqa
                | Mnemonic::Movdqu
        ) {
            state.source(i, 1)
        } else {
            None
        };
        if matches!(source,Some(Value::Stack(at)) if at>=0)
            && !matches!(memory, Some(Value::Stack(_)))
        {
            state.home_escaped = true;
        }
        writes.remove(&index);
        if i.op0_kind() == OpKind::Memory && i.memory_size().size() > 0 {
            if let (Some(address), Some(value)) = (memory, source) {
                writes.insert(
                    index,
                    Write {
                        address,
                        value,
                        bytes: i.memory_size().size(),
                    },
                );
            }
        }
        if matches!(
            i.flow_control(),
            FlowControl::Call | FlowControl::IndirectCall
        ) {
            let target = if i.op0_kind() == OpKind::NearBranch64 {
                Some(i.near_branch_target() as usize)
            } else if i.is_ip_rel_memory_operand() {
                Some(i.ip_rel_memory_address() as usize)
            } else {
                None
            };
            let old_rax = state.registers.get(&Register::RAX).copied();
            let preserves =
                target.is_some_and(|t| *preserved_targets.entry(t).or_insert_with(|| preserved(t)));
            if let Some(target) = target {
                results.insert(
                    index,
                    Call {
                        site: i.ip() as usize,
                        target,
                        args: [Register::RCX, Register::RDX, Register::R8, Register::R9]
                            .map(|r| state.registers.get(&r).copied()),
                        stack: state.stack.clone(),
                        sp: match state.registers.get(&Register::RSP) {
                            Some(Value::Stack(at)) => Some(*at),
                            _ => None,
                        },
                    },
                );
            } else {
                results.remove(&index);
            }
            for register in [
                Register::RAX,
                Register::RCX,
                Register::RDX,
                Register::R8,
                Register::R9,
                Register::R10,
                Register::R11,
            ] {
                state.registers.remove(&register);
            }
            // Nested calls own their outgoing home area. Incoming home slots survive unless their address escapes.
            state.home_escaped |= [Register::RCX, Register::RDX, Register::R8, Register::R9]
                .into_iter()
                .any(
                    |r| matches!(states[&index].registers.get(&r),Some(Value::Stack(at)) if *at>=0),
                );
            let escaped = state.home_escaped;
            state
                .stack
                .retain(|&at, (_, width)| !escaped && at >= 8 && at + *width as i64 <= 40);
            if let Some(value) = old_rax.filter(|_| preserves) {
                state.registers.insert(Register::RAX, value);
            } else {
                state
                    .registers
                    .insert(Register::RAX, Value::Returned(i.ip() as usize));
            }
        } else {
            for register in info.info(i).used_registers() {
                if matches!(
                    register.access(),
                    OpAccess::Write
                        | OpAccess::CondWrite
                        | OpAccess::ReadWrite
                        | OpAccess::ReadCondWrite
                ) {
                    state.registers.remove(&register.register().full_register());
                }
            }
            if i.mnemonic() == Mnemonic::Push {
                if let Some(Value::Stack(at)) = states[&index].registers.get(&Register::RSP) {
                    state.registers.insert(Register::RSP, Value::Stack(at - 8));
                }
            } else if i.mnemonic() == Mnemonic::Pop {
                if let Some(Value::Stack(at)) = states[&index].registers.get(&Register::RSP) {
                    state.registers.insert(Register::RSP, Value::Stack(at + 8));
                }
            } else if i.op0_kind() == OpKind::Register {
                if let Some(value) = value {
                    if i.op0_register().is_gpr8() || i.op0_register().is_gpr16() {
                        if let (Some(Value::Constant(old)), Value::Constant(new)) =
                            (states[&index].registers.get(&destination), value)
                        {
                            let shift = if matches!(
                                i.op0_register(),
                                Register::AH | Register::BH | Register::CH | Register::DH
                            ) {
                                8
                            } else {
                                0
                            };
                            let mask = ((1u64 << (i.op0_register().size() * 8)) - 1) << shift;
                            state.registers.insert(
                                destination,
                                Value::Constant((old & !mask) | ((new << shift) & mask)),
                            );
                        }
                    } else if i.op0_register().size() >= 8
                        || matches!(value, Value::Constant(_))
                        || matches!(value, Value::LoadedArgument(_,_,width) if width<=i.op0_register().size())
                    {
                        let value = match value {
                            Value::Constant(n) if i.op0_register().is_gpr32() => {
                                Value::Constant(n as u32 as u64)
                            }
                            Value::StackRange(begin, _) if i.op0_register().size() == 8 => {
                                Value::Stack(begin)
                            }
                            Value::LoadedArgument(n, at, width) => {
                                Value::LoadedArgument(n, at, width.min(i.op0_register().size()))
                            }
                            other => other,
                        };
                        state.registers.insert(destination, value);
                    }
                }
            }
            if i.op0_kind() == OpKind::Memory
                && i.mnemonic() != Mnemonic::Cmp
                && i.mnemonic() != Mnemonic::Test
            {
                if let Some(Value::Stack(at)) = memory {
                    let width = i.memory_size().size();
                    if width == 0 {
                        state.stack.clear();
                    } else {
                        state.stack.retain(|&old, (_, length)| {
                            old.saturating_add(*length as i64) <= at
                                || at.saturating_add(width as i64) <= old
                        });
                        if let Some(value) = source {
                            if width == 16 {
                                match value {
                                    Value::StackRange(begin, end) => {
                                        state.stack.insert(at, (Value::Stack(begin), 8));
                                        state.stack.insert(at + 8, (Value::Stack(end), 8));
                                    }
                                    Value::LoadedArgument(n, offset, 16) => {
                                        state
                                            .stack
                                            .insert(at, (Value::LoadedArgument(n, offset, 8), 8));
                                        state.stack.insert(
                                            at + 8,
                                            (Value::LoadedArgument(n, offset + 8, 8), 8),
                                        );
                                    }
                                    _ => {}
                                }
                            } else if matches!(width, 4 | 8) {
                                state.stack.insert(at, (value, width));
                            }
                        }
                    }
                }
            }
        }
        let mut successors = Vec::new();
        if matches!(
            i.flow_control(),
            FlowControl::Next
                | FlowControl::Call
                | FlowControl::IndirectCall
                | FlowControl::ConditionalBranch
        ) && index + 1 < code.len()
        {
            successors.push(index + 1);
        }
        if matches!(
            i.flow_control(),
            FlowControl::ConditionalBranch | FlowControl::UnconditionalBranch
        ) {
            if let Some(&next) = positions.get(&(i.near_branch_target() as usize)) {
                successors.push(next);
            }
        }
        for next in successors {
            if let Some(old) = states.get_mut(&next) {
                if old.merge(&state) {
                    pending.insert(next);
                }
            } else {
                states.insert(next, state.clone());
                pending.insert(next);
            }
        }
    }
    Ok(Report {
        calls: results.into_values().collect(),
        writes: writes.into_values().collect(),
        registers: states
            .into_iter()
            .map(|(n, state)| (code[n].ip() as usize, state.registers))
            .collect(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::startup_plan::hex;
    #[test]
    fn joins_discard_conflicting_arguments() -> Result<()> {
        for (last, expected) in [(1, Some(Value::Constant(1))), (2, None)] {
            let mut code = hex("85c07407ba01000000eb05ba01000000e800000000c3");
            code[12] = last;
            let calls = trace(&code, 0)?;
            assert_eq!(calls.len(), 1);
            assert_eq!(calls[0].args[1], expected);
        }
        Ok(())
    }
    #[test]
    fn partial_stack_overwrite_cannot_establish_a_pointer() -> Result<()> {
        let code = hex("488d4424404889442420c644242101488b542420e800000000c3");
        assert_eq!(trace(&code, 0)?[0].args[1], None);
        Ok(())
    }
    #[test]
    fn callee_mutation_invalidates_stack_and_volatile_arguments() -> Result<()> {
        let code = hex("4883ec40488d4424404889442420ba01000000e800000000488b542420e800000000c3");
        let calls = trace(&code, 0)?;
        assert_eq!(calls[0].args[1], Some(Value::Constant(1)));
        assert_eq!(calls[1].args[1], None);
        Ok(())
    }
    #[test]
    fn partial_register_writes_preserve_only_proven_bits() -> Result<()> {
        let unknown = trace(&hex("b001488bc8e800000000c3"), 0)?;
        assert_eq!(unknown[0].args[0], None);
        let known = trace(&hex("b834120000b001488bc8e800000000c3"), 0)?;
        assert_eq!(known[0].args[0], Some(Value::Constant(0x1201)));
        let high = trace(&hex("b834120000b401488bc8e800000000c3"), 0)?;
        assert_eq!(high[0].args[0], Some(Value::Constant(0x0134)));
        assert_eq!(trace(&hex("8d4c2420e800000000c3"), 0)?[0].args[0], None);
        Ok(())
    }

    #[test]
    fn invalid_reachable_instructions_cannot_establish_a_hint() {
        assert!(trace(&hex("ba010000000f04e800000000c3"), 0).is_err());
    }

    #[test]
    fn packed_range_moves_preserve_both_stack_addresses() -> Result<()> {
        let code=hex("4881ec80000000488d4424404889442420488d44246048894424280f28442420660f7f442420488d4c2420e800000000c3");
        let calls = trace(&code, 0)?;
        let Some(Value::Stack(at)) = calls[0].args[0] else {
            panic!("range argument missing")
        };
        assert_eq!(calls[0].stack.get(&at), Some(&(Value::Stack(-64), 8)));
        assert_eq!(calls[0].stack.get(&(at + 8)), Some(&(Value::Stack(-32), 8)));
        Ok(())
    }

    #[test]
    fn incoming_home_spills_survive_nested_calls_until_the_address_escapes() -> Result<()> {
        let calls = trace(
            &hex("48895424104883ec40e800000000488b542450e800000000c3"),
            0,
        )?;
        assert_eq!(calls[1].args[1], Some(Value::Argument(1, 0)));
        let escaped = trace(
            &hex("48895424104883ec40488d4c2450e800000000488b542450e800000000c3"),
            0,
        )?;
        assert_eq!(escaped[1].args[1], None);
        Ok(())
    }
}

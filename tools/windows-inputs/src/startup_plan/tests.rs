use super::*;

#[test]
fn relocation_round_trips_unaligned_operands() -> Result<()> {
    let mut data = vec![0x90];
    data.extend((IMAGE_SENTINEL + 0x123).to_le_bytes());
    data.extend([0x90, 0x90]);
    data.extend((ALLOCATION_SENTINEL + 0x2ff8).to_le_bytes());
    data.extend((IMAGE_SENTINEL + 0x1000).to_le_bytes());
    data.extend((ALLOCATION_SENTINEL + 0x3000).to_le_bytes());
    let entries = relocations(&data, 0x1000);
    assert_eq!(
        entries,
        [
            Relocation {
                offset: 1,
                kind: 1,
                addend: 0x123
            },
            Relocation {
                offset: 11,
                kind: 2,
                addend: 0x2ff8
            },
        ]
    );
    let relocated = relocate(&data, &entries, 0x100000, 0x300000)?;
    assert_eq!(relocated[1..9], 0x100123u64.to_le_bytes());
    assert_eq!(relocated[11..19], 0x302ff8u64.to_le_bytes());
    assert_eq!(relocated[19..], data[19..]);
    assert!(relocate(
        &data,
        &[Relocation {
            offset: 0,
            kind: 3,
            addend: 0
        }],
        0,
        0
    )
    .is_err());
    assert!(relocate(
        &data,
        &[Relocation {
            offset: data.len(),
            kind: 1,
            addend: 0
        }],
        0,
        0
    )
    .is_err());
    Ok(())
}

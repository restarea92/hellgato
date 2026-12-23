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

#[test]
#[ignore = "requires local Windows release files"]
fn plus_corpus() -> Result<()> {
    let root = std::env::var("HELLGATO_CORPUS")?;
    for row in corpus_rows()? {
        let version = row.version;
        let digest = row.sha256;
        let expected = row.route;
        let data = fs::read(Path::new(&root).join(format!("{version}.exe")))
            .with_context(|| format!("Missing {version}"))?;
        ensure!(
            format!("{:x}", Sha256::digest(&data)) == digest,
            "Unexpected binary for {version}"
        );
        let image = Executable::parse(&data)?;
        let legacy = build(&data);
        let legacy_error = legacy.as_ref().err().map(ToString::to_string);
        let selected = select_plan(&data, legacy.map(|(bytes, _)| bytes), Some(false));
        let status = match &selected {
            Ok((plan, Some(_))) if plan.get(8) == Some(&1) => "legacy",
            Ok((plan, Some(_))) if plan.get(8) == Some(&3) => "independent",
            Ok(_) => anyhow::bail!("Incomplete plan for {version}"),
            Err(e) => match discovery_issue(e) {
                DiscoveryIssue::Missing => "insufficient",
                DiscoveryIssue::Incompatible => "conflict",
                DiscoveryIssue::Ambiguous => "ambiguous",
            },
        };
        let physical = lineup::independent::size_evidence(&image, b"ESDHW20GBD9901Imp")?;
        let cora = lineup::independent::size_evidence(&image, b"ESDHW20GBD9901CoraImp").ok();
        println!(
            "CORPUS {}",
            json!({
                "version":version,"status":status,"physical":physical,"cora":cora,
                "functionRangesCount":image.functions.len(),
                "functionRangesHash":format!("{:x}",Sha256::digest(image.functions.iter().flat_map(|&(a,b)|[a as u32,b as u32]).flat_map(u32::to_le_bytes).collect::<Vec<_>>())),
                "fields":selected.as_ref().ok().and_then(|(_,f)|f.as_ref()),
                "legacy":legacy_error,"issue":selected.as_ref().err().map(ToString::to_string),
                "feedback":feedback::resolve(&image).err().map(|e|e.to_string())
            })
        );
        assert_eq!(status, expected, "{version}");
        assert_eq!(physical.len(), 1, "{version}");
        if let Ok((_, Some(fields))) = &selected {
            corpus::verify_contract(version, fields, serde_json::to_value(&physical)?, status)?;
        }
        let observed = &physical[0];
        let layout = match observed.offsets {
            [156, 172, 204, 212] => "shifted-grid",
            [148, 164, 196, 204] => "early-display",
            [148, 168, 196, 204] => "current-display",
            _ => anyhow::bail!("Unknown layout in {version}"),
        };
        let form = match (observed.inline, observed.derived, observed.interleaved) {
            (4, false, false) => "inline",
            (0, true, false) => "derived",
            (0, false, true) => "interleaved",
            (0, false, false) => "sequential",
            _ => anyhow::bail!("Unknown size form in {version}"),
        };
        assert_eq!(row.layout, layout, "{version}");
        assert_eq!(row.form, form, "{version}");
        if let Some(other) = cora {
            assert_eq!(other.len(), 1, "{version}");
            assert_eq!(other[0].offsets, observed.offsets, "{version}");
        }
        if let Ok((plan, Some(fields))) = selected {
            assert_eq!(&plan[36..68], &Sha256::digest(&data)[..], "{version}");
            if status == "legacy" {
                assert_eq!(fields, independent_plan(&data, false)?.1, "{version}");
            }
        }
    }
    Ok(())
}

#[test]
#[ignore = "requires local Windows release files"]
fn plus_corpus_rejects_changed_registration_gates() -> Result<()> {
    let root = std::env::var("HELLGATO_CORPUS")?;
    for row in corpus_rows()? {
        let data = fs::read(Path::new(&root).join(format!("{}.exe", row.version)))?;
        ensure!(
            format!("{:x}", Sha256::digest(&data)) == row.sha256,
            "Unexpected corpus binary"
        );
        let mut image = Executable::parse(&data)?;
        let fields = lineup::independent::resolve(&image)?;
        for index in [0, 1] {
            let at = fields[index] as usize;
            let original = image.image[at];
            assert_eq!(original, 0xe8, "{} gate {index}", row.version);
            image.image[at] = 0xcc;
            assert!(
                lineup::independent::resolve(&image).is_err(),
                "{} changed gate {index}",
                row.version
            );
            image.image[at] = original;
        }
        let at = fields[6] as usize;
        image.image[at] = 0xc3;
        assert!(
            lineup::independent::resolve(&image).is_err(),
            "{} missing Plus UI constructor",
            row.version
        );
    }
    Ok(())
}

#[test]
fn missing_ambiguous_and_conflicting_evidence_stay_distinct() {
    let missing = compatibility::unique(Vec::<u8>::new(), "fixture").unwrap_err();
    assert_eq!(discovery_issue(&missing), DiscoveryIssue::Missing);
    let multiple = compatibility::unique([1, 2], "fixture").unwrap_err();
    for error in [multiple, anyhow::Error::new(DiscoveryIssue::Incompatible)] {
        let issue = discovery_issue(&error);
        let result = select_plan(&[], Err(error), Some(false)).unwrap_err();
        assert_eq!(discovery_issue(&result), issue);
    }
    assert_eq!(compatibility::unique([1, 1], "fixture").unwrap(), 1);
}

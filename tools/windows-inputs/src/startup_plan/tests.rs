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
            Ok((plan, Some(_), "legacy")) if plan.get(8) == Some(&1) => "legacy",
            Ok((plan, Some(_), "independent")) if plan.get(8) == Some(&3) => "independent",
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
                "fields":selected.as_ref().ok().and_then(|(_,f,_)|f.as_ref()),
                "legacy":legacy_error,"issue":selected.as_ref().err().map(ToString::to_string),
                "feedback":feedback::resolve(&image).err().map(|e|e.to_string())
            })
        );
        assert_eq!(status, expected, "{version}");
        assert_eq!(physical.len(), 1, "{version}");
        if let Ok((_, Some(fields), _)) = &selected {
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
        if let Ok((plan, Some(fields), _)) = selected {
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

#[test]
#[ignore = "requires local Windows release files"]
fn plus_corpus_layers() -> Result<()> {
    let root = std::env::var("HELLGATO_CORPUS")?;
    for row in corpus_rows()? {
        let version = row.version;
        let data = fs::read(Path::new(&root).join(format!("{version}.exe")))?;
        ensure!(
            format!("{:x}", Sha256::digest(&data)) == row.sha256,
            "Unexpected binary for {version}"
        );
        let exe = Executable::parse(&data)?;
        let started = std::time::Instant::now();
        let hints = retrieval::Hints::infer(&exe)?;
        let elapsed = started.elapsed().as_millis();
        let (fields, physical) = lineup::independent::discover(&exe, None)?;
        let owners = [
            physical,
            exe.function(fields[0] as usize)?.0,
            exe.function(fields[1] as usize)?.0,
            fields[5] as usize,
        ];
        let labels = include_str!("../../../../tools/compatibility-model/retrieval-labels.tsv")
            .lines()
            .find(|line| {
                line.split_once('\t')
                    .is_some_and(|(build, _)| build == version)
            })
            .context("Missing pinned role labels")?;
        let mut columns = labels.split('\t').skip(1);
        assert_eq!(columns.next(), Some(row.sha256));
        let pinned: Vec<_> = columns
            .map(|rva| usize::from_str_radix(rva, 16))
            .collect::<Result<_, _>>()?;
        assert_eq!(owners.as_slice(), pinned, "{version}");
        let ranks: Vec<_> = hints
            .owners
            .iter()
            .zip(owners)
            .map(|(list, owner)| list.iter().position(|&x| x == owner).map(|i| i + 1))
            .collect();
        println!(
            "LAYERS {}",
            json!({"version":version,"ranks":ranks,"inferenceMs":elapsed,"functions":exe.functions.len()})
        );
        let assisted = lineup::independent::discover(&exe, Some(&hints))
            .with_context(|| format!("Hint verification for {version}"))?;
        assert_eq!(assisted, (fields, physical), "{version}");
        assert!(ranks.iter().all(Option::is_some), "{version} {ranks:?}");
    }
    Ok(())
}

// Reorder independent argument loads while retaining the same RIP targets.
// All modifications stay in memory. The changed images are never executed.
#[test]
#[ignore = "requires local Windows release files"]
fn plus_corpus_rescheduled_arguments() -> Result<()> {
    let root = std::env::var("HELLGATO_CORPUS")?;
    let mut model_count = 0;
    let mut gui_count = 0;
    for row in corpus::representatives()? {
        let version = row.version;
        let mut data = fs::read(Path::new(&root).join(format!("{version}.exe")))?;
        ensure!(
            format!("{:x}", Sha256::digest(&data)) == row.sha256,
            "Unexpected binary for {version}"
        );
        let mut exe = Executable::parse(&data)?;
        let (fields, _) = lineup::independent::discover(&exe, None)?;
        if fields[28] != 0 {
            continue;
        }
        let gate = fields[0] as usize;
        let at = if exe.slice(gate - 14, 3)? == [0x4c, 0x8d, 5] {
            gate - 14
        } else {
            gate - 21
        };
        if exe.slice(at, 3)? != [0x4c, 0x8d, 5] || exe.slice(at + 7, 3)? != [0x48, 0x8d, 0x15] {
            continue;
        }
        let end = exe.rel(at + 3)?;
        let begin = exe.rel(at + 10)?;
        let mut change = |exe: &mut Executable, site: usize, new: &[u8]| -> Result<()> {
            let old = exe.slice(site, new.len())?;
            let locations: Vec<_> = data
                .windows(old.len())
                .enumerate()
                .filter_map(|(i, w)| (w == old).then_some(i))
                .collect();
            ensure!(locations.len() == 1, "Nonunique test location {version}");
            let offset = locations[0];
            data[offset..offset + new.len()].copy_from_slice(new);
            exe.image[site..site + new.len()].copy_from_slice(new);
            Ok(())
        };
        let mut swapped = exe.slice(at, gate - at + 5)?.to_vec();
        swapped[..14].rotate_left(7);
        swapped[3..7].copy_from_slice(&(begin as i32 - at as i32 - 7).to_le_bytes());
        swapped[10..14].copy_from_slice(&(end as i32 - at as i32 - 14).to_le_bytes());
        change(&mut exe, at, &swapped)?;
        assert_eq!(
            lineup::independent::resolve(&exe)?,
            fields,
            "Model order {version}"
        );
        model_count += 1;
        if fields[18] != 0 {
            continue;
        }
        let (start, stop) = exe.function(fields[1] as usize)?;
        let site = (start..stop - 20)
            .find(|&s| {
                exe.image[s..s + 3] == [0x48, 0x8d, 0x15]
                    && exe.image[s + 7..s + 11] == [0x48, 0x8d, 0x8c, 0x24]
                    && exe.image[s + 15] == 0xe8
                    && exe.rel(s + 16).ok() == Some(fields[4] as usize)
                    && exe
                        .rel(s + 3)
                        .and_then(|p| exe.slice(p, 8))
                        .is_ok_and(|b| b == (exe.base + fields[9] as u64).to_le_bytes())
            })
            .context("No pair for rescheduling")?;
        let pointer = exe.rel(site + 3)?;
        let mut pair = exe.slice(site, 20)?.to_vec();
        pair[..15].rotate_left(7);
        pair[11..15].copy_from_slice(&(pointer as i32 - site as i32 - 15).to_le_bytes());
        change(&mut exe, site, &pair)?;
        let missing = lineup::independent::resolve(&exe).unwrap_err();
        assert_eq!(
            discovery_issue(&missing),
            DiscoveryIssue::Missing,
            "{version}"
        );
        assert!(lineup::independent::discover(&exe, Some(&retrieval::Hints::default())).is_err());
        let (plan, verified, route) =
            select_plan(&data, build(&data).map(|(bytes, _)| bytes), Some(false))
                .with_context(|| format!("Combined recovery {version}"))?;
        assert_eq!(route, "assisted", "{version}");
        assert_eq!(verified, Some(fields), "{version}");
        assert_eq!(&plan[36..68], &Sha256::digest(&data)[..]);
        exe.image[site + 11] ^= 1;
        assert!(
            resolve_plus(&exe).is_err(),
            "Invalid GUI identity {version}"
        );
        exe.image[site + 11] ^= 1;
        exe.image[at + 10] ^= 1;
        assert!(resolve_plus(&exe).is_err(), "Invalid model range {version}");
        println!("RECOVERY {version} verified");
        gui_count += 1;
    }
    println!("RESCHEDULED model={model_count} combined={gui_count}");
    assert_eq!(
        (model_count, gui_count),
        (11, 5),
        "Changed rescheduling coverage"
    );
    Ok(())
}

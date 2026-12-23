use anyhow::{ensure, Context, Result};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};

const BUILDS: &str = include_str!("../../../../test/windows/plus-builds.tsv");
const CASES: &str = include_str!("../../../../test/windows/plus-cases.json");

pub(super) fn verify_contract(
    version: &str,
    fields: &super::Registration,
    physical: Value,
    route: &str,
) -> Result<()> {
    let manifest: Value = serde_json::from_str(CASES)?;
    let expected = manifest["cases"]
        .as_array()
        .context("Missing cases")?
        .iter()
        .find(|case| {
            case["members"]
                .as_array()
                .is_some_and(|members| members.iter().any(|member| member["version"] == version))
        })
        .context("Build has no compatibility case")?;
    let mut physical = physical
        .as_array()
        .context("Missing physical observations")?
        .clone();
    physical.sort_by_key(Value::to_string);
    let mut actual = serde_json::json!({"route":route,"physical":physical,"guiWrapper":fields[2]!=fields[3],
        "innerMapConstructor":fields[24]!=0,"viewMode":if fields[26]!=0 {"comparison"} else {"factory"},
        "staticRange":fields[29]!=0});
    for (name, index) in [
        ("splitGui", 18),
        ("gridOffset", 19),
        ("modelBytes", 20),
        ("pairBytes", 21),
        ("vectorModel", 22),
        ("controllerBytes", 23),
        ("viewArity", 25),
        ("insertionKind", 28),
    ] {
        actual[name] = Value::from(fields[index]);
    }
    ensure!(
        expected["state"] == "ready" && expected["contract"] == actual,
        "Compatibility contract changed for {version}: {actual}"
    );
    Ok(())
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Row<'a> {
    pub version: &'a str,
    pub sha256: &'a str,
    pub route: &'a str,
    pub layout: &'a str,
    pub form: &'a str,
}

fn checked_member<'a>(value: &'a Value, pins: &BTreeMap<&str, &str>) -> Result<&'a str> {
    let version = value["version"]
        .as_str()
        .context("Missing member version")?;
    let hash = value["sha256"].as_str().context("Missing member hash")?;
    let expected = pins.get(version).context("Unpinned case member")?;
    ensure!(
        hash.eq_ignore_ascii_case(expected),
        "Case member hash differs for {version}"
    );
    Ok(version)
}

fn select<'a>(builds: &'a str, cases: &str, representative_only: bool) -> Result<Vec<Row<'a>>> {
    let mut lines = builds.lines();
    ensure!(
        lines.next() == Some("version\texe_sha256\troute\tlayout\tform"),
        "Invalid corpus header"
    );
    let mut rows = Vec::new();
    let mut pins = BTreeMap::new();
    let mut positions = BTreeMap::new();
    for line in lines {
        let columns: Vec<_> = line.split('\t').collect();
        ensure!(columns.len() == 5, "Invalid corpus row");
        let row = Row {
            version: columns[0],
            sha256: columns[1],
            route: columns[2],
            layout: columns[3],
            form: columns[4],
        };
        ensure!(
            !row.version.is_empty()
                && row.sha256.len() == 64
                && row.sha256.bytes().all(|b| b.is_ascii_hexdigit()),
            "Invalid corpus pin"
        );
        ensure!(
            pins.insert(row.version, row.sha256).is_none(),
            "Duplicate corpus version"
        );
        positions.insert(row.version, rows.len());
        rows.push(row);
    }
    ensure!(!rows.is_empty(), "Empty corpus");
    let manifest: Value = serde_json::from_str(cases)?;
    ensure!(manifest["schema"] == 1, "Unsupported case manifest schema");
    let cases = manifest["cases"].as_array().context("Missing case list")?;
    let mut seen = BTreeSet::new();
    let mut representatives = BTreeSet::new();
    let mut ids = BTreeSet::new();
    for case in cases {
        let id = case["id"].as_str().context("Missing case identifier")?;
        ensure!(
            !id.is_empty() && ids.insert(id),
            "Duplicate case identifier"
        );
        let members = case["members"].as_array().context("Missing case members")?;
        ensure!(!members.is_empty(), "Empty case");
        let state = case["state"].as_str().context("Missing case state")?;
        ensure!(
            matches!(state, "ready" | "pending" | "unproven" | "unreported"),
            "Unknown case state"
        );
        ensure!(
            state == "ready" || members.len() == 1,
            "Unproven case members cannot be merged"
        );
        ensure!(
            state != "ready" || case["contract"].is_object(),
            "Missing proven case contract"
        );
        let representative = checked_member(&case["representative"], &pins)?;
        let mut first = None;
        for member in members {
            let version = checked_member(member, &pins)?;
            ensure!(
                seen.insert(version.to_owned()),
                "Case coverage repeats {version}"
            );
            let position = positions[version];
            if first.is_none_or(|(previous, _)| position < previous) {
                first = Some((position, version));
            }
        }
        ensure!(
            first.is_some_and(|(_, version)| version == representative),
            "Representative must be the first pinned case member"
        );
        ensure!(
            representatives.insert(representative.to_owned()),
            "Repeated representative"
        );
    }
    ensure!(
        seen.len() == pins.len(),
        "Case manifest does not cover every pinned build"
    );
    Ok(rows
        .into_iter()
        .filter(|row| !representative_only || representatives.contains(row.version))
        .collect())
}

pub(super) fn representatives() -> Result<Vec<Row<'static>>> {
    select(BUILDS, CASES, true)
}

pub(crate) fn rows() -> Result<Vec<Row<'static>>> {
    let rows = select(
        BUILDS,
        CASES,
        std::env::var("HELLGATO_REPRESENTATIVE_CASES").as_deref() == Ok("1"),
    )?;
    ensure!(
        BUILDS.lines().skip(1).count() == 42,
        "Expected all 42 pinned Windows builds"
    );
    Ok(rows)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn fixture() -> (String, Value) {
        let a = "a".repeat(64);
        let b = "b".repeat(64);
        let builds = format!("version\texe_sha256\troute\tlayout\tform\n7.0.0\t{a}\tindependent\tearly-display\tinline\n7.0.1\t{b}\tindependent\tearly-display\tinline\n");
        let first = json!({"version":"7.0.0","sha256":a});
        let second = json!({"version":"7.0.1","sha256":b});
        let cases = json!({"schema":1,"cases":[{"id":"same-contract","state":"ready","contract":{},"representative":first,"members":[first,second]}]});
        (builds, cases)
    }

    #[test]
    fn default_coverage_and_representative_selection_share_verified_pins() -> Result<()> {
        let (builds, cases) = fixture();
        let cases = cases.to_string();
        assert_eq!(select(&builds, &cases, false)?.len(), 2);
        let selected = select(&builds, &cases, true)?;
        assert_eq!(selected.len(), 1);
        assert_eq!(selected[0].version, "7.0.0");
        let all = select(BUILDS, CASES, false)?;
        let representatives = select(BUILDS, CASES, true)?;
        assert_eq!(all.len(), 42);
        assert_eq!(
            representatives.len(),
            serde_json::from_str::<Value>(CASES)?["cases"]
                .as_array()
                .unwrap()
                .len()
        );
        assert!(representatives.len() < all.len());
        Ok(())
    }

    #[test]
    fn both_modes_reject_missing_duplicate_or_unpinned_members() {
        let (builds, initial) = fixture();
        let mut variants = Vec::new();
        let mut missing = initial.clone();
        missing["cases"][0]["members"].as_array_mut().unwrap().pop();
        variants.push(missing);
        let mut duplicate = initial.clone();
        duplicate["cases"][0]["members"]
            .as_array_mut()
            .unwrap()
            .push(initial["cases"][0]["members"][0].clone());
        variants.push(duplicate);
        let mut unpinned = initial.clone();
        unpinned["cases"][0]["members"][1]["version"] = json!("99.0");
        variants.push(unpinned);
        let mut incorrect_hash = initial.clone();
        incorrect_hash["cases"][0]["members"][1]["sha256"] = json!("c".repeat(64));
        variants.push(incorrect_hash);
        for cases in variants {
            for representative_only in [false, true] {
                assert!(select(&builds, &cases.to_string(), representative_only).is_err());
            }
        }
    }

    #[test]
    fn representative_must_be_a_member_and_preserve_manifest_order() {
        let (builds, mut cases) = fixture();
        cases["cases"][0]["representative"] = cases["cases"][0]["members"][1].clone();
        assert!(select(&builds, &cases.to_string(), true).is_err());
        cases["cases"][0]["representative"]["version"] = json!("not-pinned");
        assert!(select(&builds, &cases.to_string(), false).is_err());
    }

    #[test]
    fn unresolved_builds_remain_separate_cases() -> Result<()> {
        let (builds, mut cases) = fixture();
        cases["cases"][0]["state"] = json!("pending");
        assert!(select(&builds, &cases.to_string(), true).is_err());
        let second = cases["cases"][0]["members"]
            .as_array_mut()
            .unwrap()
            .pop()
            .unwrap();
        let mut other = cases["cases"][0].clone();
        other["id"] = json!("second-pending");
        other["representative"] = second.clone();
        other["members"] = json!([second]);
        cases["cases"].as_array_mut().unwrap().push(other);
        assert_eq!(select(&builds, &cases.to_string(), true)?.len(), 2);
        Ok(())
    }
}

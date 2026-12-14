use std::{collections::BTreeMap, fs, io, path::Path};

type Messages = BTreeMap<String, String>;

pub fn read(directory: &Path, include: fn(&str) -> bool) -> io::Result<BTreeMap<String, Messages>> {
    let mut catalogs = BTreeMap::new();
    for entry in fs::read_dir(directory)? {
        let path = entry?.path();
        if path.extension().is_none_or(|ext| ext != "json") {
            continue;
        }
        let code = path
            .file_stem()
            .and_then(|name| name.to_str())
            .unwrap_or_default();
        if !code
            .split('-')
            .all(|part| !part.is_empty() && part.bytes().all(|c| c.is_ascii_alphanumeric()))
        {
            return Err(io::Error::other(format!(
                "Invalid language tag in {}",
                path.display()
            )));
        }
        let mut messages: Messages = serde_json::from_slice(&fs::read(&path)?)
            .map_err(|error| io::Error::other(format!("{}: {error}", path.display())))?;
        for (key, value) in &messages {
            if key.is_empty()
                || !key
                    .bytes()
                    .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'_')
                || value.trim().is_empty()
                || value.contains('\0')
            {
                return Err(io::Error::other(format!(
                    "Invalid message {key} in {code}.json"
                )));
            }
        }
        messages.retain(|key, _| include(key));
        if !messages.is_empty() {
            catalogs.insert(code.to_owned(), messages);
        }
    }
    let english = catalogs
        .get("en")
        .ok_or_else(|| io::Error::other("Missing reference messages in en.json"))?;
    for (code, messages) in &catalogs {
        for key in messages.keys() {
            if !english.contains_key(key) {
                return Err(io::Error::other(format!(
                    "Unknown message {key} in {code}.json"
                )));
            }
        }
    }
    Ok(catalogs)
}

use std::{
    env,
    fmt::Write,
    fs,
    path::{Path, PathBuf},
};

#[path = "../locales/catalog.rs"]
mod catalog;

fn main() {
    println!("cargo:rerun-if-changed=../locales");
    let catalogs = catalog::read(Path::new("../locales"), |key| {
        !key.starts_with("editor_") && !key.starts_with("setup_")
    })
    .unwrap();

    let english = &catalogs["en"];
    let mut output = String::from("pub const LANGUAGES: &[Language] = &[\n");
    for (index, (code, messages)) in catalogs.iter().enumerate() {
        for (key, source) in english {
            let text = messages
                .get(key)
                .unwrap_or_else(|| panic!("Missing {key} in {code}.json"));
            assert_eq!(
                placeholders(source),
                placeholders(text),
                "Invalid placeholders for {key} in {code}.json"
            );
        }
        let name = &messages["language_name"];
        writeln!(
            output,
            "Language {{ index: {index}, code: {code:?}, name: {name:?} }},"
        )
        .unwrap();
    }
    let korean = catalogs.keys().position(|code| code == "ko").unwrap();
    writeln!(output, "];\nconst DEFAULT: usize = {korean};").unwrap();

    // Literal format strings let Rust check every translation and its arguments at compile time.
    output.push_str("macro_rules! tr {\n");
    for (key, message) in english {
        if key == "language_name" {
            continue;
        }
        if message.contains('{') {
            writeln!(
                output,
                "({key}, $($args:tt)+) => {{ match $crate::i18n::current().index {{"
            )
            .unwrap();
            for (index, messages) in catalogs.values().enumerate() {
                writeln!(
                    output,
                    "{index} => format!({:?}, $($args)+),",
                    messages[key]
                )
                .unwrap();
            }
            output.push_str("_ => unreachable!() } };\n");
        } else {
            let labels: Vec<_> = catalogs.values().map(|messages| &messages[key]).collect();
            writeln!(
                output,
                "({key}) => {{ {labels:?}[$crate::i18n::current().index] }};"
            )
            .unwrap();
        }
    }
    output.push_str("}\n");
    let generated = PathBuf::from(env::var_os("OUT_DIR").unwrap()).join("messages.rs");
    fs::write(generated, output).unwrap();
}

fn placeholders(text: &str) -> Vec<&str> {
    let mut tokens: Vec<_> = text
        .split('{')
        .skip(1)
        .map(|s| s.split_once('}').expect("Unclosed message placeholder").0)
        .collect();
    tokens.sort_unstable();
    tokens
}

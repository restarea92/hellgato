use std::{
    fs, io,
    path::Path,
    sync::atomic::{AtomicUsize, Ordering},
};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Language {
    pub(crate) index: usize,
    pub code: &'static str,
    pub name: &'static str,
}

include!(concat!(env!("OUT_DIR"), "/messages.rs"));

// The tray and the desktop run on separate threads in the same process.
static ACTIVE: AtomicUsize = AtomicUsize::new(DEFAULT);

pub fn current() -> Language {
    LANGUAGES[ACTIVE.load(Ordering::Relaxed)]
}

fn read(state: &Path) -> Language {
    let saved = fs::read_to_string(state.join("language")).unwrap_or_default();
    LANGUAGES
        .iter()
        .copied()
        .find(|lang| lang.code == saved.trim())
        .unwrap_or(LANGUAGES[DEFAULT])
}

pub fn initialize(state: &Path) {
    ACTIVE.store(read(state).index, Ordering::Relaxed);
}

pub(crate) fn select(state: &Path, language: Language) -> io::Result<()> {
    fs::create_dir_all(state)?;
    let pending = state.join("language.tmp");
    let result = fs::write(&pending, language.code)
        .and_then(|()| fs::rename(&pending, state.join("language")));
    if let Err(error) = result {
        let _ = fs::remove_file(&pending);
        return Err(error);
    }
    ACTIVE.store(language.index, Ordering::Relaxed);
    Ok(())
}

pub fn bundle_error() -> &'static str {
    tr!(bundle_failed)
}

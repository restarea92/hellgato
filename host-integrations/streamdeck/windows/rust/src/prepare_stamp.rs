// These fields use the same units as Node's bigint fs.stat on Windows.
#[cfg(windows)]
pub fn stamp(file: &std::fs::File) -> Option<serde_json::Value> {
    use std::mem::{size_of, zeroed};
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        FileBasicInfo, GetFileInformationByHandle, GetFileInformationByHandleEx,
        BY_HANDLE_FILE_INFORMATION, FILE_BASIC_INFO,
    };

    let handle = file.as_raw_handle();
    let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { zeroed() };
    let mut basic: FILE_BASIC_INFO = unsafe { zeroed() };
    if unsafe { GetFileInformationByHandle(handle, &mut info) } == 0
        || unsafe {
            GetFileInformationByHandleEx(
                handle,
                FileBasicInfo,
                (&mut basic as *mut FILE_BASIC_INFO).cast(),
                size_of::<FILE_BASIC_INFO>() as u32,
            )
        } == 0
    {
        return None;
    }

    let combine = |high: u32, low: u32| ((high as u64) << 32) | u64::from(low);
    let unix_ns = |ticks: i64| ((i128::from(ticks) - 116444736000000000) * 100).to_string();
    Some(serde_json::json!([
        info.dwVolumeSerialNumber.to_string(),
        combine(info.nFileIndexHigh, info.nFileIndexLow).to_string(),
        combine(info.nFileSizeHigh, info.nFileSizeLow).to_string(),
        unix_ns(basic.LastWriteTime),
        unix_ns(basic.ChangeTime),
        unix_ns(basic.CreationTime)
    ]))
}

#[cfg(not(windows))]
pub fn stamp(_: &std::fs::File) -> Option<serde_json::Value> {
    None
}

#[cfg(all(test, windows))]
mod tests {
    use crate::directory::Directory;
    use std::{fs, process::Command};

    #[test]
    fn edits_invalidate_the_verified_stamp_used_by_the_node_core() {
        let root = Directory::new();
        let path = root.0.join("fixture");
        let mut previous = None;
        for contents in ["first", "updated content"] {
            fs::write(&path, contents).unwrap();
            let node = Command::new("node")
                .args([
                    "-e",
                    r#"
                const info = require('node:fs').statSync(process.argv[1], { bigint: true });
                const fields = ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs', 'birthtimeNs'];
                console.log(JSON.stringify(fields.map(name => String(info[name]))));
            "#,
                ])
                .arg(&path)
                .output()
                .unwrap();
            assert!(
                node.status.success(),
                "{}",
                String::from_utf8_lossy(&node.stderr)
            );
            let expected: serde_json::Value = serde_json::from_slice(&node.stdout).unwrap();
            let current = super::stamp(&fs::File::open(&path).unwrap());
            assert_eq!(current.as_ref(), Some(&expected));
            assert_ne!(current, previous);
            previous = current;
        }
    }
}

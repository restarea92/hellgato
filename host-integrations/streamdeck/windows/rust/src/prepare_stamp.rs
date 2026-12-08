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
    #[test]
    fn stamps_match_node_bigint_stat() {
        let path = std::env::current_exe().unwrap();
        let file = std::fs::File::open(&path).unwrap();
        let output = std::process::Command::new("node")
            .args(["-e", "const s=require('node:fs').statSync(process.argv[1],{bigint:true});console.log(JSON.stringify([s.dev,s.ino,s.size,s.mtimeNs,s.ctimeNs,s.birthtimeNs].map(String)))"])
            .arg(path)
            .output()
            .unwrap();
        assert!(output.status.success());
        let expected: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
        assert_eq!(super::stamp(&file), Some(expected));
    }
}

use serde_json::Value;
use std::time::Duration;

use crate::Result;

#[cfg(any(windows, test))]
fn device_identity(
    path: &[u8],
    serial: &[u16],
    usb: (u16, u16),
    by_serial: bool,
) -> Result<String> {
    use sha2::{Digest, Sha256};
    if !by_serial {
        return Ok(format!("n4-{:x}", Sha256::digest(path)));
    }
    let missing = || {
        crate::AdapterError::new(
            "ERR_USB_SERIAL_REQUIRED",
            "A physical USB serial number is required for persistent device registration",
        )
    };
    let units = serial.strip_suffix(&[0]).unwrap_or(serial);
    let serial = String::from_utf16(units).map_err(|_| missing())?;
    if serial.trim().is_empty()
        || serial.chars().any(char::is_control)
        || serial.trim().bytes().all(|b| b == b'0')
    {
        return Err(missing());
    }
    let digest = Sha256::new()
        .chain_update(usb.0.to_le_bytes())
        .chain_update(usb.1.to_le_bytes())
        .chain_update(serial.as_bytes())
        .finalize();
    Ok(format!("n4-serial-{digest:x}"))
}

#[cfg(any(windows, test))]
fn unique_devices<T>(
    candidates: Vec<Result<(String, T)>>,
    by_serial: bool,
) -> Result<std::collections::HashMap<String, T>> {
    use std::collections::{HashMap, HashSet};
    let mut devices = HashMap::new();
    let mut ambiguous = HashSet::new();
    let mut first_error = None;
    for candidate in candidates {
        let error = match candidate {
            Ok((id, device)) => {
                if ambiguous.contains(&id) {
                    continue;
                }
                if devices.remove(&id).is_none() {
                    devices.insert(id, device);
                    continue;
                }
                if !by_serial {
                    return Err(crate::AdapterError::new(
                        "ERR_DISCOVERY",
                        "Ambiguous vendor interface identity",
                    ));
                }
                ambiguous.insert(id);
                crate::AdapterError::new("ERR_AMBIGUOUS_USB_SERIAL", "Multiple physical interfaces reported the same USB serial; a unique serial is required for registration")
            }
            Err(error) if by_serial => error,
            Err(error) => return Err(error),
        };
        first_error.get_or_insert(error);
    }
    if let Some(error) = first_error {
        if devices.is_empty() {
            return Err(error);
        }
        eprintln!(
            "Skipped unregistrable USB interfaces: {} ({})",
            error.message, error.code
        );
    }
    Ok(devices)
}

#[cfg(windows)]
mod hid_input;

const READ_FAILED: u32 = 0x0400_0202;
const READ_TIMEOUT: u32 = 0x0500_0302;
const LEGACY_INPUT_WAIT: Duration = Duration::from_millis(5);

#[derive(Debug, PartialEq, Eq)]
enum ReadDisposition {
    Data,
    Empty,
    CheckWritable,
    Disconnected,
    Fatal,
}

fn classify_read(result: u32, writable: Option<bool>) -> ReadDisposition {
    match result {
        0 => ReadDisposition::Data,
        READ_TIMEOUT => ReadDisposition::Empty,
        READ_FAILED => match writable {
            Some(true) => ReadDisposition::Empty,
            Some(false) => ReadDisposition::Disconnected,
            None => ReadDisposition::CheckWritable,
        },
        _ => ReadDisposition::Fatal,
    }
}

#[cfg(any(windows, test))]
fn matches_sdk_interface(
    expected_usb: (u16, u16),
    enumerated_usb: (u16, u16),
    usage_page: u16,
    usage: u16,
) -> bool {
    // The Python SDK enumerates by USB IDs and usage, independently of bcdDevice.
    expected_usb == enumerated_usb && usage_page > 1025 && usage == 1
}

pub trait Backend {
    fn firmware(&self) -> &str {
        crate::model::current().firmware()
    }
    fn simulated(&self) -> bool {
        false
    }
    fn discover(&mut self) -> Result<Vec<Value>>;
    fn open(&mut self, device_id: &str, brightness: u8) -> Result<()>;
    fn frame(&mut self, jpeg: &[u8]) -> Result<()>;
    fn control(&mut self, name: &str, value: Option<u8>) -> Result<()>;
    fn vibration_supported(&self) -> bool {
        false
    }
    fn set_vibration(&mut self, _enabled: bool) -> Result<()> {
        Err(crate::AdapterError::new(
            "ERR_UNSUPPORTED",
            "Vibration control is unavailable",
        ))
    }
    fn poll_timeout(&self) -> Duration {
        LEGACY_INPUT_WAIT
    }
    #[cfg(windows)]
    fn input_ready_event(&self) -> Option<*mut std::ffi::c_void> {
        None
    }
    fn poll(&mut self) -> Result<Vec<Vec<u8>>>;
    fn maintain(&mut self) -> Result<()>;
    fn close(&mut self) -> Result<()>;
}

#[derive(Clone, Copy, Default)]
struct LightState {
    display: u8,
    knob: Option<u8>,
    sleeping: bool,
}

impl LightState {
    fn led_level(self) -> u8 {
        if self.sleeping {
            0
        } else {
            self.knob.unwrap_or(self.display)
        }
    }
}

#[cfg(windows)]
mod windows_backend {
    use super::{hid_input::HidInput, Backend, LightState, LEGACY_INPUT_WAIT};
    use crate::{
        model::{self, Model},
        AdapterError, Result,
    };
    use serde_json::Value;
    use std::{
        collections::HashMap,
        ffi::{c_char, c_int, c_void, CStr, CString},
        os::windows::ffi::OsStrExt,
        path::{Path, PathBuf},
        ptr,
        time::{Duration, Instant},
    };

    const INPUT_REPORT_BYTES: u16 = 513;
    const MAX_INPUT_REPORTS_PER_POLL: usize = 16;

    #[link(name = "kernel32")]
    extern "system" {
        fn LoadLibraryExW(path: *const u16, file: *mut c_void, flags: u32) -> *mut c_void;
        fn GetProcAddress(module: *mut c_void, name: *const c_char) -> *mut c_void;
        fn FreeLibrary(module: *mut c_void) -> i32;
        fn CreateMutexW(attributes: *mut c_void, owner: i32, name: *const u16) -> *mut c_void;
        fn CloseHandle(handle: *mut c_void) -> i32;
        fn GetLastError() -> u32;
        fn SetLastError(error: u32);
    }

    #[repr(C)]
    struct HidDeviceInfo {
        path: *const c_char,
        vendor_id: u16,
        product_id: u16,
        serial_number: *const u16,
        release_number: u16,
        manufacturer_string: *const u16,
        product_string: *const u16,
        usage_page: u16,
        usage: u16,
        interface_number: c_int,
        next: *mut HidDeviceInfo,
    }

    type Simple = unsafe extern "C" fn(*mut c_void) -> u32;
    type Enumerate = unsafe extern "C" fn(u16, u16) -> *mut HidDeviceInfo;
    type FreeEnumeration = unsafe extern "C" fn(*mut HidDeviceInfo);
    type Create = unsafe extern "C" fn(*const HidDeviceInfo, *mut *mut c_void) -> u32;
    type ReportSize = unsafe extern "C" fn(*mut c_void, u16, u16, u16) -> u32;
    type Firmware = unsafe extern "C" fn(*mut c_void, *mut c_char, usize) -> u32;
    type Brightness = unsafe extern "C" fn(*mut c_void, u8) -> u32;
    type Frame =
        unsafe extern "C" fn(*mut c_void, *const c_char, usize, u16, u16, u16, u16, u8) -> u32;
    type Read = unsafe extern "C" fn(*mut c_void, *mut u8, *mut usize, i32) -> u32;
    type CanWrite = unsafe extern "C" fn(*mut c_void, *mut c_int) -> u32;
    type DeviceConfig = unsafe extern "C" fn(*mut c_void, *mut u8, usize) -> u32;

    struct Library {
        module: *mut c_void,
        enumerate: Enumerate,
        free_enumeration: FreeEnumeration,
        create: Create,
        destroy: Simple,
        report_size: ReportSize,
        firmware: Firmware,
        wake: Simple,
        brightness: Brightness,
        knob_brightness: Option<Brightness>,
        device_config: Option<DeviceConfig>,
        clear: Simple,
        frame: Frame,
        refresh: Simple,
        sleep: Simple,
        disconnected: Simple,
        heartbeat: Simple,
        read: Read,
        can_write: CanWrite,
    }

    impl Library {
        fn load(path: &Path) -> Result<Self> {
            if !path.is_absolute() || !path.is_file() {
                return Err(AdapterError::new(
                    "ERR_RUNTIME",
                    "An explicit absolute vendor DLL file is required",
                ));
            }
            let wide: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
            let module = unsafe { LoadLibraryExW(wide.as_ptr(), ptr::null_mut(), 0x100 | 0x1000) };
            if module.is_null() {
                return Err(AdapterError::new(
                    "ERR_RUNTIME",
                    format!("Cannot load vendor runtime ({})", unsafe { GetLastError() }),
                ));
            }
            macro_rules! symbol {
                ($name:literal, $kind:ty) => {{
                    let address =
                        unsafe { GetProcAddress(module, concat!($name, "\0").as_ptr().cast()) };
                    if address.is_null() {
                        unsafe {
                            FreeLibrary(module);
                        }
                        return Err(AdapterError::new(
                            "ERR_RUNTIME",
                            concat!("Missing vendor symbol: ", $name),
                        ));
                    }
                    unsafe { std::mem::transmute::<*mut c_void, $kind>(address) }
                }};
            }
            Ok(Self {
                module,
                enumerate: symbol!("transport_hid_enumerate", Enumerate),
                free_enumeration: symbol!("transport_hid_free_enumeration", FreeEnumeration),
                create: symbol!("transport_create", Create),
                destroy: symbol!("transport_destroy", Simple),
                report_size: symbol!("transport_set_reportSize", ReportSize),
                firmware: symbol!("transport_get_firmware_version", Firmware),
                wake: symbol!("transport_wakeup_screen", Simple),
                brightness: symbol!("transport_set_key_brightness", Brightness),
                knob_brightness: {
                    let address =
                        unsafe { GetProcAddress(module, c"transport_set_led_brightness".as_ptr()) };
                    if address.is_null() {
                        None
                    } else {
                        Some(unsafe { std::mem::transmute::<*mut c_void, Brightness>(address) })
                    }
                },
                device_config: {
                    let address =
                        unsafe { GetProcAddress(module, c"transport_set_device_config".as_ptr()) };
                    if address.is_null() {
                        None
                    } else {
                        Some(unsafe { std::mem::transmute::<*mut c_void, DeviceConfig>(address) })
                    }
                },
                clear: symbol!("transport_clear_all_keys", Simple),
                frame: symbol!("transport_set_background_frame_stream", Frame),
                refresh: symbol!("transport_refresh", Simple),
                sleep: symbol!("transport_sleep", Simple),
                disconnected: symbol!("transport_disconnected", Simple),
                heartbeat: symbol!("transport_heartbeat", Simple),
                read: symbol!("transport_read", Read),
                can_write: symbol!("transport_can_write", CanWrite),
            })
        }
    }
    impl Drop for Library {
        fn drop(&mut self) {
            unsafe {
                FreeLibrary(self.module);
            }
        }
    }

    struct Ownership {
        handle: *mut c_void,
    }
    impl Ownership {
        fn acquire(path: &CStr) -> Result<Self> {
            use sha2::{Digest, Sha256};
            let digest = Sha256::digest(path.to_bytes().to_ascii_lowercase());
            let name: Vec<u16> = format!("Local\\Hellgato.Mirabox.{digest:x}\0")
                .encode_utf16()
                .collect();
            unsafe {
                SetLastError(0);
                let handle = CreateMutexW(ptr::null_mut(), 0, name.as_ptr());
                let error = GetLastError();
                if handle.is_null() || error == 183 {
                    if !handle.is_null() {
                        CloseHandle(handle);
                    }
                    return Err(AdapterError::new(
                        "ERR_DEVICE_BUSY",
                        "Another session owns this device",
                    ));
                }
                Ok(Self { handle })
            }
        }
    }
    impl Drop for Ownership {
        fn drop(&mut self) {
            unsafe {
                CloseHandle(self.handle);
            }
        }
    }

    struct Device {
        path: CString,
        serial: Vec<u16>,
        manufacturer: Vec<u16>,
        product: Vec<u16>,
        release: u16,
        usage_page: u16,
        usage: u16,
        interface: c_int,
    }
    unsafe fn copy_wide(pointer: *const u16) -> Result<Vec<u16>> {
        if pointer.is_null() {
            return Ok(vec![0]);
        }
        let mut value = Vec::new();
        for index in 0..1024 {
            let unit = *pointer.add(index);
            value.push(unit);
            if unit == 0 {
                return Ok(value);
            }
        }
        Err(AdapterError::new(
            "ERR_DISCOVERY",
            "Vendor string exceeds its bound",
        ))
    }

    pub struct NativeBackend {
        path: PathBuf,
        usb_serial_identity: bool,
        library: Option<Library>,
        ownership: Option<Ownership>,
        devices: HashMap<String, Device>,
        handle: *mut c_void,
        hid_input: Option<HidInput>,
        admitted: bool,
        close_failed: bool,
        read_compat_reported: bool,
        heartbeat_at: Instant,
        lights: LightState,
        firmware: String,
    }

    impl NativeBackend {
        pub fn new(path: PathBuf, usb_serial_identity: bool) -> Self {
            Self {
                path,
                usb_serial_identity,
                library: None,
                ownership: None,
                devices: HashMap::new(),
                handle: ptr::null_mut(),
                hid_input: None,
                admitted: false,
                close_failed: false,
                read_compat_reported: false,
                heartbeat_at: Instant::now(),
                lights: LightState::default(),
                firmware: String::new(),
            }
        }
        fn load(&mut self) -> Result<()> {
            if self.library.is_none() {
                let library = Library::load(&self.path)?;
                self.library = Some(library);
            }
            Ok(())
        }
        fn checked(result: u32, operation: &str) -> Result<()> {
            if result == 0 {
                Ok(())
            } else {
                Err(AdapterError::new(
                    "ERR_NATIVE",
                    format!("{operation} returned 0x{result:08X}"),
                ))
            }
        }
        fn require_open(&self) -> Result<&Library> {
            if self.handle.is_null() || !self.admitted || self.close_failed {
                return Err(AdapterError::new("ERR_DEVICE_CLOSED", "Device is not open"));
            }
            self.library
                .as_ref()
                .ok_or_else(|| AdapterError::new("ERR_RUNTIME", "Runtime is unavailable"))
        }
        fn write_led(&self, lights: LightState) -> Result<()> {
            if model::current() == Model::Pro {
                if let Some(writer) = self.require_open()?.knob_brightness {
                    Self::checked(
                        unsafe { writer(self.handle, lights.led_level()) },
                        "knob-brightness",
                    )?;
                }
            }
            Ok(())
        }
    }

    impl Backend for NativeBackend {
        fn firmware(&self) -> &str {
            &self.firmware
        }
        fn discover(&mut self) -> Result<Vec<Value>> {
            if !self.handle.is_null() {
                return Err(AdapterError::new(
                    "ERR_STATE",
                    "Close the device before discovery",
                ));
            }
            self.load()?;
            if self.usb_serial_identity {
                self.devices.clear();
            }
            let library = self.library.as_ref().unwrap();
            let (vid, pid) = model::current().usb();
            let head = unsafe { (library.enumerate)(vid, pid) };
            let result = (|| {
                let mut candidates = Vec::new();
                let mut current = head;
                let mut count = 0;
                while !current.is_null() {
                    count += 1;
                    if count > 64 {
                        return Err(AdapterError::new(
                            "ERR_DISCOVERY",
                            "Too many vendor interfaces",
                        ));
                    }
                    let info = unsafe { &*current };
                    current = info.next;
                    if super::matches_sdk_interface(
                        (vid, pid),
                        (info.vendor_id, info.product_id),
                        info.usage_page,
                        info.usage,
                    ) && !info.path.is_null()
                    {
                        let path = unsafe { CStr::from_ptr(info.path) }.to_owned();
                        if path.as_bytes().len() > 4096 {
                            return Err(AdapterError::new(
                                "ERR_DISCOVERY",
                                "Vendor device path exceeds its bound",
                            ));
                        }
                        let identity =
                            unsafe { copy_wide(info.serial_number) }.and_then(|serial| {
                                let id = super::device_identity(
                                    path.as_bytes(),
                                    &serial,
                                    (vid, pid),
                                    self.usb_serial_identity,
                                )?;
                                Ok((id, serial))
                            });
                        let (id, serial) = match identity {
                            Ok(identity) => identity,
                            Err(error) => {
                                candidates.push(Err(error));
                                continue;
                            }
                        };
                        let device = Device {
                            path,
                            serial,
                            manufacturer: unsafe { copy_wide(info.manufacturer_string)? },
                            product: unsafe { copy_wide(info.product_string)? },
                            release: info.release_number,
                            usage_page: info.usage_page,
                            usage: info.usage,
                            interface: info.interface_number,
                        };
                        candidates.push(Ok((id, device)));
                    }
                }
                super::unique_devices(candidates, self.usb_serial_identity)
            })();
            if !head.is_null() {
                unsafe {
                    (library.free_enumeration)(head);
                }
            }
            self.devices = result?;
            let mut result: Vec<Value> = self
                .devices
                .keys()
                .map(|id| {
                    let mut device = crate::device_descriptor(id, false);
                    if model::current() == Model::Pro && library.knob_brightness.is_none() {
                        device["capabilities"]["features"]["knobBrightness"]["status"] =
                            serde_json::json!("unsupported");
                    }
                    device
                })
                .collect();
            result.sort_by(|a, b| a["id"].as_str().cmp(&b["id"].as_str()));
            Ok(result)
        }
        fn open(&mut self, device_id: &str, brightness: u8) -> Result<()> {
            if !self.handle.is_null() {
                return Err(AdapterError::new("ERR_STATE", "Device is already open"));
            }
            self.load()?;
            if self.usb_serial_identity {
                self.discover()?;
            }
            let device = self.devices.get(device_id).ok_or_else(|| {
                AdapterError::new(
                    "ERR_DEVICE_NOT_FOUND",
                    "Discover and explicitly select a device first",
                )
            })?;
            let info = HidDeviceInfo {
                path: device.path.as_ptr(),
                vendor_id: model::current().usb().0,
                product_id: model::current().usb().1,
                serial_number: device.serial.as_ptr(),
                release_number: device.release,
                manufacturer_string: device.manufacturer.as_ptr(),
                product_string: device.product.as_ptr(),
                usage_page: device.usage_page,
                usage: device.usage,
                interface_number: device.interface,
                next: ptr::null_mut(),
            };
            let library = self.library.as_ref().unwrap();
            self.ownership = Some(Ownership::acquire(&device.path)?);
            let created = unsafe { (library.create)(&info, &mut self.handle) };
            if created != 0 || self.handle.is_null() {
                let _ = self.close();
                return Err(AdapterError::new(
                    "ERR_DEVICE_OPEN",
                    format!("Native open failed (0x{created:08X})"),
                ));
            }
            let initialized = (|| {
                Self::checked(
                    unsafe { (library.report_size)(self.handle, INPUT_REPORT_BYTES, 1025, 0) },
                    "report-size",
                )?;
                let mut firmware = [0_u8; 64];
                Self::checked(
                    unsafe {
                        (library.firmware)(
                            self.handle,
                            firmware.as_mut_ptr().cast(),
                            firmware.len(),
                        )
                    },
                    "firmware-read",
                )?;
                let firmware = firmware
                    .split(|byte| *byte == 0)
                    .find(|part| !part.is_empty())
                    .unwrap_or_default();
                self.firmware = std::str::from_utf8(firmware)
                    .ok()
                    .filter(|value| !value.is_empty() && value.is_ascii())
                    .ok_or_else(|| {
                        AdapterError::new("ERR_FIRMWARE", "Device returned invalid firmware data")
                    })?
                    .to_owned();
                self.admitted = true;
                Self::checked(unsafe { (library.wake)(self.handle) }, "wake")?;
                Self::checked(
                    unsafe { (library.brightness)(self.handle, brightness) },
                    "brightness",
                )?;
                if model::current() == Model::Pro {
                    if let Some(writer) = library.knob_brightness {
                        Self::checked(
                            unsafe { writer(self.handle, brightness) },
                            "knob-brightness",
                        )?;
                    }
                }
                Self::checked(
                    unsafe { (library.clear)(self.handle) },
                    "clear-key-overlays",
                )?;
                Self::checked(unsafe { (library.heartbeat)(self.handle) }, "heartbeat")?;
                Ok(())
            })();
            if let Err(error) = initialized {
                let _ = self.close();
                return Err(error);
            }
            if model::current() == Model::Pro && device.usage_page == 0xffa0 {
                match HidInput::open(&device.path, usize::from(INPUT_REPORT_BYTES)) {
                    Ok(input) => {
                        self.hid_input = Some(input);
                        eprintln!(
                            r#"{{"event":"native-diagnostic","code":"HID_ASYNC_INPUT_ENABLED"}}"#
                        );
                    }
                    Err(error) => eprintln!(
                        "{}",
                        serde_json::json!({"event":"native-diagnostic","code":"HID_ASYNC_INPUT_UNAVAILABLE","error":error})
                    ),
                }
            }
            self.heartbeat_at = Instant::now() + Duration::from_secs(8);
            self.read_compat_reported = false;
            self.lights = LightState {
                display: brightness,
                ..LightState::default()
            };
            Ok(())
        }
        fn frame(&mut self, jpeg: &[u8]) -> Result<()> {
            let (width, height) = model::current().canvas();
            let library = self.require_open()?;
            let mut can_write = 0;
            Self::checked(
                unsafe { (library.can_write)(self.handle, &mut can_write) },
                "writable-status",
            )?;
            if can_write == 0 {
                return Err(AdapterError::new(
                    "ERR_DEVICE_CLOSED",
                    "Native device is not writable",
                ));
            }
            Self::checked(
                unsafe {
                    (library.frame)(
                        self.handle,
                        jpeg.as_ptr().cast(),
                        jpeg.len(),
                        u16::try_from(width)
                            .map_err(|_| AdapterError::new("ERR_FRAME", "Invalid frame width"))?,
                        u16::try_from(height)
                            .map_err(|_| AdapterError::new("ERR_FRAME", "Invalid frame height"))?,
                        0,
                        0,
                        0,
                    )
                },
                "frame-submit",
            )?;
            Self::checked(unsafe { (library.refresh)(self.handle) }, "refresh")
        }
        fn control(&mut self, name: &str, value: Option<u8>) -> Result<()> {
            let library = self.require_open()?;
            match name {
                "brightness" => {
                    let level = value.unwrap();
                    Self::checked(
                        unsafe { (library.brightness)(self.handle, level) },
                        "brightness",
                    )?;
                    self.lights.display = level;
                }
                "knobBrightness" => {
                    if model::current() != Model::Pro || library.knob_brightness.is_none() {
                        return Err(AdapterError::new(
                            "ERR_UNSUPPORTED",
                            "Checked knob brightness is unavailable",
                        ));
                    }
                    self.write_led(LightState {
                        knob: value,
                        ..self.lights
                    })?;
                    self.lights.knob = value;
                    return Ok(());
                }
                "sleep" => {
                    Self::checked(unsafe { (library.sleep)(self.handle) }, "sleep")?;
                    self.lights.sleeping = true;
                }
                "wake" => {
                    Self::checked(unsafe { (library.wake)(self.handle) }, "wake")?;
                    self.lights.sleeping = false;
                }
                _ => {
                    return Err(AdapterError::new(
                        "ERR_UNSUPPORTED",
                        "Unsupported volatile control",
                    ))
                }
            }
            self.write_led(self.lights)
        }
        fn vibration_supported(&self) -> bool {
            model::current().supports_vibration(&self.firmware)
                && self
                    .require_open()
                    .is_ok_and(|library| library.device_config.is_some())
        }
        fn set_vibration(&mut self, enabled: bool) -> Result<()> {
            let writer = self
                .require_open()?
                .device_config
                .filter(|_| model::current().supports_vibration(&self.firmware))
                .ok_or_else(|| {
                    AdapterError::new("ERR_UNSUPPORTED", "Vibration control is unavailable")
                })?;
            let mut config = [0x11; 6];
            config[3] = if enabled { 0x11 } else { 0xff };
            Self::checked(
                unsafe { writer(self.handle, config.as_mut_ptr(), config.len()) },
                "vibration",
            )
        }
        fn poll_timeout(&self) -> Duration {
            if self.hid_input.is_some() {
                self.heartbeat_at.saturating_duration_since(Instant::now())
            } else {
                LEGACY_INPUT_WAIT
            }
        }
        fn input_ready_event(&self) -> Option<*mut c_void> {
            self.hid_input.as_ref().map(HidInput::event_handle)
        }
        fn poll(&mut self) -> Result<Vec<Vec<u8>>> {
            if self.handle.is_null() || !self.admitted || self.close_failed {
                return Ok(Vec::new());
            }
            let mut packets = Vec::new();
            if let Some(input) = &mut self.hid_input {
                for _ in 0..MAX_INPUT_REPORTS_PER_POLL {
                    let Some(mut report) = input.try_read()? else {
                        break;
                    };
                    if report.first() == Some(&0) {
                        report.remove(0);
                    }
                    packets.push(report);
                }
                return Ok(packets);
            }
            let (read, can_write) = {
                let library = self.require_open()?;
                (library.read, library.can_write)
            };
            for _ in 0..MAX_INPUT_REPORTS_PER_POLL {
                let mut bytes = [0_u8; 1024];
                let mut length = bytes.len();
                let result = unsafe { read(self.handle, bytes.as_mut_ptr(), &mut length, 0) };
                let mut disposition = super::classify_read(result, None);
                if disposition == super::ReadDisposition::CheckWritable {
                    let mut writable = 0;
                    Self::checked(
                        unsafe { can_write(self.handle, &mut writable) },
                        "read-writable-status",
                    )?;
                    disposition = super::classify_read(result, Some(writable != 0));
                    // The vendor polling loop tolerates nonzero reads.
                    if disposition == super::ReadDisposition::Empty && !self.read_compat_reported {
                        eprintln!("{{\"event\":\"native-diagnostic\",\"code\":\"NONBLOCKING_READ_FAILED_WRITABLE\",\"nativeCode\":\"0x04000202\"}}");
                        self.read_compat_reported = true;
                    }
                }
                match disposition {
                    super::ReadDisposition::Data => {}
                    super::ReadDisposition::Empty => break,
                    super::ReadDisposition::Disconnected => {
                        return Err(AdapterError::new(
                            "ERR_DEVICE_CLOSED",
                            "Native device became non-writable during input polling",
                        ))
                    }
                    _ => {
                        return Err(AdapterError::new(
                            "ERR_NATIVE",
                            format!("input-read returned 0x{result:08X}"),
                        ))
                    }
                }
                if length == 0 {
                    break;
                }
                if length > bytes.len() {
                    return Err(AdapterError::new(
                        "ERR_NATIVE",
                        "Native input exceeded its buffer",
                    ));
                }
                packets.push(bytes[..length].to_vec());
            }
            Ok(packets)
        }
        fn maintain(&mut self) -> Result<()> {
            if self.handle.is_null()
                || !self.admitted
                || self.close_failed
                || Instant::now() < self.heartbeat_at
            {
                return Ok(());
            }
            let library = self.require_open()?;
            Self::checked(unsafe { (library.heartbeat)(self.handle) }, "heartbeat")?;
            self.heartbeat_at = Instant::now() + Duration::from_secs(8);
            Ok(())
        }
        fn close(&mut self) -> Result<()> {
            self.hid_input = None;
            if self.handle.is_null() {
                self.ownership = None;
                return Ok(());
            }
            if self.close_failed {
                return Err(AdapterError::new(
                    "ERR_NATIVE_CLOSE",
                    "Native close is unconfirmed; terminate this worker before another session",
                ));
            }
            let library = self.library.as_ref().unwrap();
            let mut can_write = 0;
            let writable =
                unsafe { (library.can_write)(self.handle, &mut can_write) } == 0 && can_write != 0;
            let disconnect = if self.admitted && writable {
                unsafe { (library.disconnected)(self.handle) }
            } else {
                0
            };
            let destroyed = unsafe { (library.destroy)(self.handle) };
            if destroyed != 0 {
                self.close_failed = true;
                return Err(AdapterError::new("ERR_NATIVE_CLOSE", format!("Native close returned 0x{destroyed:08X}; ownership retained until process exit")));
            }
            self.handle = ptr::null_mut();
            self.admitted = false;
            self.ownership = None;
            Self::checked(disconnect, "disconnect")
        }
    }
    impl Drop for NativeBackend {
        fn drop(&mut self) {
            if !self.close_failed {
                let _ = self.close();
            }
            if !self.handle.is_null() {
                // A live native handle must retain its DLL and ownership until process exit.
                if let Some(library) = self.library.take() {
                    std::mem::forget(library);
                }
                if let Some(ownership) = self.ownership.take() {
                    std::mem::forget(ownership);
                }
            }
        }
    }
}

#[cfg(windows)]
pub use windows_backend::NativeBackend;

#[cfg(not(windows))]
pub struct NativeBackend;
#[cfg(not(windows))]
impl NativeBackend {
    pub fn new(_path: std::path::PathBuf, _usb_serial_identity: bool) -> Self {
        Self
    }
}
#[cfg(not(windows))]
impl Backend for NativeBackend {
    fn discover(&mut self) -> Result<Vec<Value>> {
        Err(crate::AdapterError::new(
            "ERR_PLATFORM",
            "Physical adapter requires Windows x64",
        ))
    }
    fn open(&mut self, _: &str, _: u8) -> Result<()> {
        self.discover().map(|_| ())
    }
    fn frame(&mut self, _: &[u8]) -> Result<()> {
        self.discover().map(|_| ())
    }
    fn control(&mut self, _: &str, _: Option<u8>) -> Result<()> {
        self.discover().map(|_| ())
    }
    fn poll(&mut self) -> Result<Vec<Vec<u8>>> {
        Ok(Vec::new())
    }
    fn maintain(&mut self) -> Result<()> {
        Ok(())
    }
    fn close(&mut self) -> Result<()> {
        Ok(())
    }
}

#[cfg(test)]
mod read_tests {
    use super::*;

    #[test]
    fn sdk_discovery_matches_the_profile_and_supported_usage() {
        let usb = (0x5548, 0x1021);
        for page in [1026, 0xff00, 0xffa0] {
            assert!(matches_sdk_interface(usb, usb, page, 1));
        }
        for (actual, page, usage) in [
            (usb, 1, 1),
            (usb, 1025, 1),
            (usb, 0xffa0, 2),
            ((0x5548, 0x1008), 0xffa0, 1),
            ((0x6602, 0x1021), 0xffa0, 1),
        ] {
            assert!(!matches_sdk_interface(usb, actual, page, usage));
        }
    }

    #[test]
    fn usb_serial_identity_survives_port_moves_and_preserves_legacy_path_ids() {
        use sha2::{Digest, Sha256};
        let usb = (0x5548, 0x1021);
        let serial: Vec<u16> = "N4-1234\0".encode_utf16().collect();
        let other: Vec<u16> = "N4-1235\0".encode_utf16().collect();
        let id = device_identity(b"port1", &serial, usb, true).unwrap();
        assert_eq!(id, device_identity(b"port2", &serial, usb, true).unwrap());
        assert_ne!(id, device_identity(b"port1", &other, usb, true).unwrap());
        assert_ne!(
            id,
            device_identity(b"port1", &serial, (0x400, 0x3001), true).unwrap()
        );
        assert_eq!(
            device_identity(b"port1", &[0], usb, false).unwrap(),
            format!("n4-{:x}", Sha256::digest(b"port1"))
        );
        for invalid in [vec![0], vec![32, 0], vec![0xd800, 0], vec![48, 48, 0]] {
            assert_eq!(
                device_identity(b"port1", &invalid, usb, true)
                    .unwrap_err()
                    .code,
                "ERR_USB_SERIAL_REQUIRED"
            );
        }
    }

    #[test]
    fn discovery_only_admits_unique_identities_from_the_current_scan() {
        let identify = |path: &'static str, serial: &str| {
            let units: Vec<_> = serial.encode_utf16().collect();
            device_identity(path.as_bytes(), &units, (0x5548, 0x1021), true).map(|id| (id, path))
        };
        let healthy = identify("old-port", "healthy").unwrap().0;
        let duplicate = identify("first", "duplicate").unwrap().0;
        let scan = || {
            vec![
                identify("first", "duplicate"),
                identify("blank", ""),
                identify("new-port", "healthy"),
                identify("second", "duplicate"),
                identify("third", "duplicate"),
            ]
        };
        for candidates in [scan(), scan().into_iter().rev().collect()] {
            let devices = unique_devices(candidates, true).unwrap();
            assert_eq!(devices.len(), 1);
            assert_eq!(devices[&healthy], "new-port");
            assert!(!devices.contains_key(&duplicate));
        }
        assert_eq!(
            unique_devices(vec![identify("blank", "")], true)
                .unwrap_err()
                .code,
            "ERR_USB_SERIAL_REQUIRED"
        );
        let duplicates = || {
            vec![
                identify("first", "duplicate"),
                identify("second", "duplicate"),
            ]
        };
        assert_eq!(
            unique_devices(duplicates(), true).unwrap_err().code,
            "ERR_AMBIGUOUS_USB_SERIAL"
        );
        assert_eq!(
            unique_devices(duplicates(), false).unwrap_err().code,
            "ERR_DISCOVERY"
        );
    }

    #[test]
    fn knob_level_follows_display_until_overridden_and_restores_after_sleep() {
        let mut lights = LightState {
            display: 52,
            ..LightState::default()
        };
        assert_eq!(lights.led_level(), 52);
        lights.knob = Some(70);
        lights.display = 20;
        assert_eq!(lights.led_level(), 70);
        lights.sleeping = true;
        assert_eq!(lights.led_level(), 0);
        lights.knob = Some(35);
        assert_eq!(lights.led_level(), 0);
        lights.sleeping = false;
        assert_eq!(lights.led_level(), 35);
        lights.knob = Some(0);
        assert_eq!(lights.led_level(), 0);
    }

    #[test]
    fn read_failed_requires_positive_writable_status_and_is_not_a_timeout() {
        assert_eq!(
            classify_read(READ_FAILED, None),
            ReadDisposition::CheckWritable
        );
        assert_eq!(
            classify_read(READ_FAILED, Some(true)),
            ReadDisposition::Empty
        );
        assert_eq!(
            classify_read(READ_FAILED, Some(false)),
            ReadDisposition::Disconnected
        );
        assert_eq!(classify_read(READ_TIMEOUT, None), ReadDisposition::Empty);
        assert_eq!(classify_read(0, None), ReadDisposition::Data);
    }

    #[test]
    fn unrelated_errors_remain_fatal_even_if_writable() {
        for code in [0x0200_0204, 0x0400_0201, 0x0500_0303, 0xffff_ffff] {
            assert_eq!(classify_read(code, Some(true)), ReadDisposition::Fatal);
        }
    }
}

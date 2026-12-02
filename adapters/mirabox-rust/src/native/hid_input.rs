use crate::{AdapterError, Result};
use std::{
    ffi::{c_void, CStr},
    io,
    os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
    ptr::{self, NonNull},
};

const GENERIC_READ: u32 = 0x8000_0000;
const FILE_SHARE_READ: u32 = 1;
const FILE_SHARE_WRITE: u32 = 2;
const OPEN_EXISTING: u32 = 3;
const FILE_FLAG_OVERLAPPED: u32 = 0x4000_0000;
const ERROR_IO_INCOMPLETE: i32 = 996;
const ERROR_IO_PENDING: i32 = 997;

#[repr(C)]
struct Overlapped {
    internal: usize,
    internal_high: usize,
    offset: u32,
    offset_high: u32,
    event: *mut c_void,
}

impl Overlapped {
    fn new(event: *mut c_void) -> Self {
        Self {
            internal: 0,
            internal_high: 0,
            offset: 0,
            offset_high: 0,
            event,
        }
    }
}

#[link(name = "kernel32")]
extern "system" {
    fn CreateFileW(
        name: *const u16,
        access: u32,
        share: u32,
        attributes: *mut c_void,
        disposition: u32,
        flags: u32,
        template: *mut c_void,
    ) -> *mut c_void;
    fn CreateEventW(
        attributes: *mut c_void,
        manual_reset: i32,
        initial_state: i32,
        name: *const u16,
    ) -> *mut c_void;
    fn ResetEvent(event: *mut c_void) -> i32;
    fn SetEvent(event: *mut c_void) -> i32;
    fn ReadFile(
        file: *mut c_void,
        buffer: *mut c_void,
        size: u32,
        transferred: *mut u32,
        operation: *mut Overlapped,
    ) -> i32;
    fn GetOverlappedResult(
        file: *mut c_void,
        operation: *mut Overlapped,
        transferred: *mut u32,
        wait: i32,
    ) -> i32;
    fn CancelIoEx(file: *mut c_void, operation: *mut Overlapped) -> i32;
}

pub(super) struct HidInput {
    device: OwnedHandle,
    event: OwnedHandle,
    operation: NonNull<Overlapped>,
    report: Vec<u8>,
    pending: bool,
}

impl HidInput {
    pub(super) fn open(path: &CStr, report_len: usize) -> Result<Self> {
        if report_len == 0 || report_len > usize::from(u16::MAX) {
            return Err(AdapterError::new(
                "ERR_DEVICE_OPEN",
                "Invalid HID input report length",
            ));
        }
        let path = path
            .to_str()
            .map_err(|_| AdapterError::new("ERR_DEVICE_OPEN", "Invalid HID device path"))?;
        let path: Vec<u16> = path.encode_utf16().chain(std::iter::once(0)).collect();
        let device = unsafe {
            CreateFileW(
                path.as_ptr(),
                GENERIC_READ,
                FILE_SHARE_READ | FILE_SHARE_WRITE,
                ptr::null_mut(),
                OPEN_EXISTING,
                FILE_FLAG_OVERLAPPED,
                ptr::null_mut(),
            )
        };
        if device == -1isize as *mut c_void {
            return Err(open_error("open the HID input interface"));
        }
        let device = unsafe { OwnedHandle::from_raw_handle(device) };
        let event = unsafe { CreateEventW(ptr::null_mut(), 1, 0, ptr::null()) };
        if event.is_null() {
            return Err(open_error("create the HID input event"));
        }
        let event = unsafe { OwnedHandle::from_raw_handle(event) };
        let report = vec![0; report_len];
        let operation = NonNull::from(Box::leak(Box::new(Overlapped::new(event.as_raw_handle()))));
        let mut input = Self {
            device,
            event,
            operation,
            report,
            pending: false,
        };
        input.arm()?;
        Ok(input)
    }

    pub(super) fn event_handle(&self) -> *mut c_void {
        self.event.as_raw_handle()
    }

    pub(super) fn try_read(&mut self) -> Result<Option<Vec<u8>>> {
        if !self.pending {
            return Err(AdapterError::new(
                "ERR_DEVICE_CLOSED",
                "HID input is closed",
            ));
        }
        let mut length = 0;
        let ready = unsafe {
            GetOverlappedResult(
                self.device.as_raw_handle(),
                self.operation.as_ptr(),
                &mut length,
                0,
            )
        };
        if ready == 0 {
            let error = io::Error::last_os_error();
            if error.raw_os_error() == Some(ERROR_IO_INCOMPLETE) {
                return Ok(None);
            }
            self.pending = false;
            return Err(read_error(error));
        }
        self.pending = false;
        if length == 0 || length as usize > self.report.len() {
            return Err(AdapterError::new(
                "ERR_DEVICE_CLOSED",
                "HID input returned an invalid report length",
            ));
        }
        let report = self.report[..length as usize].to_vec();
        self.arm()?;
        Ok(Some(report))
    }

    fn arm(&mut self) -> Result<()> {
        let event = self.event_handle();
        if unsafe { ResetEvent(event) } == 0 {
            return Err(read_error(io::Error::last_os_error()));
        }
        // Both allocations remain at fixed addresses until the operating system finishes the read.
        let operation = self.operation.as_ptr();
        let started = unsafe {
            *operation = Overlapped::new(event);
            ReadFile(
                self.device.as_raw_handle(),
                self.report.as_mut_ptr().cast(),
                self.report.len() as u32,
                ptr::null_mut(),
                operation,
            )
        };
        if started == 0 {
            let error = io::Error::last_os_error();
            if error.raw_os_error() != Some(ERROR_IO_PENDING) {
                return Err(read_error(error));
            }
            self.pending = true;
        } else {
            self.pending = true;
            if unsafe { SetEvent(event) } == 0 {
                return Err(read_error(io::Error::last_os_error()));
            }
        }
        Ok(())
    }
}

impl Drop for HidInput {
    fn drop(&mut self) {
        let operation = self.operation.as_ptr();
        if self.pending {
            let file = self.device.as_raw_handle();
            let mut length = 0;
            unsafe {
                CancelIoEx(file, operation);
                // Cancellation is asynchronous. Keep the report and OVERLAPPED alive until completion.
                GetOverlappedResult(file, operation, &mut length, 1);
            }
        }
        unsafe { drop(Box::from_raw(operation)) };
    }
}

fn open_error(operation: &str) -> AdapterError {
    AdapterError::new(
        "ERR_DEVICE_OPEN",
        format!("Could not {operation}: {}", io::Error::last_os_error()),
    )
}

fn read_error(error: io::Error) -> AdapterError {
    AdapterError::new("ERR_DEVICE_CLOSED", format!("HID input ended: {error}"))
}

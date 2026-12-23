use std::sync::atomic::{AtomicBool, Ordering};
use windows_sys::Win32::Devices::{
    DeviceAndDriverInstallation::*, HumanInterfaceDevice::GUID_DEVINTERFACE_HID,
};

// One desktop backend owns the subscription. Never block a PnP callback on runtime I/O.
static PENDING: AtomicBool = AtomicBool::new(false);

unsafe extern "system" fn notify(
    _: HCMNOTIFICATION,
    _: *const std::ffi::c_void,
    action: CM_NOTIFY_ACTION,
    _: *const CM_NOTIFY_EVENT_DATA,
    _: u32,
) -> u32 {
    if action == CM_NOTIFY_ACTION_DEVICEINTERFACEARRIVAL {
        PENDING.store(true, Ordering::Release);
    }
    0
}

pub struct Subscription(HCMNOTIFICATION);

impl Subscription {
    pub fn register() -> Result<Self, u32> {
        let mut filter = CM_NOTIFY_FILTER {
            cbSize: size_of::<CM_NOTIFY_FILTER>() as u32,
            FilterType: CM_NOTIFY_FILTER_TYPE_DEVICEINTERFACE,
            ..Default::default()
        };
        filter.u.DeviceInterface = CM_NOTIFY_FILTER_0_0 {
            ClassGuid: GUID_DEVINTERFACE_HID,
        };
        let mut handle = std::ptr::null_mut();
        let result = unsafe {
            CM_Register_Notification(&filter, std::ptr::null(), Some(notify), &mut handle)
        };
        if result == CR_SUCCESS {
            Ok(Self(handle))
        } else {
            Err(result)
        }
    }

    pub fn take(&self) -> bool {
        PENDING.swap(false, Ordering::AcqRel)
    }
}

impl Drop for Subscription {
    fn drop(&mut self) {
        unsafe { CM_Unregister_Notification(self.0) };
    }
}

#[cfg(test)]
#[test]
fn registers_with_windows_and_coalesces_only_arrivals() {
    let subscription = Subscription::register().unwrap();
    subscription.take();
    let signal = |action| unsafe {
        notify(
            std::ptr::null_mut(),
            std::ptr::null(),
            action,
            std::ptr::null(),
            0,
        )
    };
    signal(CM_NOTIFY_ACTION_DEVICEINTERFACEREMOVAL);
    assert!(!subscription.take());
    signal(CM_NOTIFY_ACTION_DEVICEINTERFACEARRIVAL);
    signal(CM_NOTIFY_ACTION_DEVICEINTERFACEARRIVAL);
    assert!(subscription.take());
    assert!(!subscription.take());
}

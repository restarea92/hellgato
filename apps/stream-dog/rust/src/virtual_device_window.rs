#[cfg(windows)]
use windows_sys::Win32::{
    Foundation::{HWND, POINT, RECT},
    Graphics::Gdi::{CreateRoundRectRgn, DeleteObject, ScreenToClient, SetWindowRgn},
    System::Threading::GetCurrentProcessId,
    UI::{
        Input::KeyboardAndMouse::{GetCapture, ReleaseCapture, SetCapture},
        WindowsAndMessaging::{
            FindWindowW, GetCursorPos, GetWindowLongPtrW, GetWindowRect, GetWindowThreadProcessId,
            SetLayeredWindowAttributes, SetWindowLongPtrW, SetWindowPos, GWL_EXSTYLE, LWA_ALPHA,
            SWP_NOACTIVATE, SWP_NOSIZE, SWP_NOZORDER, WS_EX_LAYERED, WS_EX_NOACTIVATE,
            WS_EX_TOOLWINDOW,
        },
    },
};

#[cfg(windows)]
fn owned_window(title: &str) -> Option<HWND> {
    let title: Vec<u16> = title.encode_utf16().chain(Some(0)).collect();
    unsafe {
        let window = FindWindowW(std::ptr::null(), title.as_ptr());
        let mut process = 0;
        if window.is_null() {
            return None;
        }
        GetWindowThreadProcessId(window, &mut process);
        (process == GetCurrentProcessId()).then_some(window)
    }
}

pub fn configure(title: &str, radius: f32) -> bool {
    #[cfg(windows)]
    unsafe {
        let Some(window) = owned_window(title) else {
            return false;
        };
        let style = GetWindowLongPtrW(window, GWL_EXSTYLE);
        SetWindowLongPtrW(
            window,
            GWL_EXSTYLE,
            style | WS_EX_NOACTIVATE as isize | WS_EX_TOOLWINDOW as isize | WS_EX_LAYERED as isize,
        );
        let mut rect = RECT::default();
        if GetWindowRect(window, &mut rect) == 0 {
            return false;
        }
        let diameter = (radius * 2.0).round() as i32;
        let region = CreateRoundRectRgn(
            0,
            0,
            rect.right - rect.left + 1,
            rect.bottom - rect.top + 1,
            diameter,
            diameter,
        );
        if region.is_null() {
            return false;
        }
        if SetWindowRgn(window, region, 1) == 0 {
            DeleteObject(region);
            return false;
        }
        SetLayeredWindowAttributes(window, 0, 255, LWA_ALPHA) != 0
    }
    #[cfg(not(windows))]
    {
        let _ = (title, radius);
        true
    }
}

pub fn opacity(title: &str, alpha: u8) -> bool {
    #[cfg(windows)]
    unsafe {
        owned_window(title)
            .is_some_and(|window| SetLayeredWindowAttributes(window, 0, alpha, LWA_ALPHA) != 0)
    }
    #[cfg(not(windows))]
    {
        let _ = (title, alpha);
        true
    }
}

pub fn capture(title: &str) {
    #[cfg(windows)]
    unsafe {
        if let Some(window) = owned_window(title) {
            SetCapture(window);
        }
    }
    #[cfg(not(windows))]
    let _ = title;
}
pub fn release(title: &str) {
    #[cfg(windows)]
    unsafe {
        if let Some(window) = owned_window(title) {
            if GetCapture() == window {
                ReleaseCapture();
            }
        }
    }
    #[cfg(not(windows))]
    let _ = title;
}

pub fn pointer(title: &str, pixels_per_point: f32) -> Option<[f32; 2]> {
    #[cfg(windows)]
    unsafe {
        let window = owned_window(title)?;
        let mut point = POINT::default();
        if GetCursorPos(&mut point) == 0 || ScreenToClient(window, &mut point) == 0 {
            return None;
        }
        Some([
            point.x as f32 / pixels_per_point,
            point.y as f32 / pixels_per_point,
        ])
    }
    #[cfg(not(windows))]
    {
        let _ = (title, pixels_per_point);
        None
    }
}

pub struct Drag {
    window: usize,
    pointer: [i32; 2],
    origin: [i32; 2],
}

impl Drag {
    pub fn begin(title: &str) -> Option<Self> {
        #[cfg(windows)]
        unsafe {
            let window = owned_window(title)?;
            let mut pointer = POINT::default();
            let mut rect = RECT::default();
            if GetCursorPos(&mut pointer) == 0 || GetWindowRect(window, &mut rect) == 0 {
                return None;
            }
            SetCapture(window);
            Some(Self {
                window: window as usize,
                pointer: [pointer.x, pointer.y],
                origin: [rect.left, rect.top],
            })
        }
        #[cfg(not(windows))]
        {
            let _ = title;
            None
        }
    }

    pub fn update(&self) {
        #[cfg(windows)]
        unsafe {
            let mut pointer = POINT::default();
            if GetCursorPos(&mut pointer) != 0 {
                self.move_to([pointer.x, pointer.y]);
            }
        }
    }

    #[cfg(windows)]
    fn move_to(&self, pointer: [i32; 2]) {
        // egui's StartDrag requires focus; this preserves the action target's focus.
        unsafe {
            SetWindowPos(
                self.window as HWND,
                std::ptr::null_mut(),
                self.origin[0] + pointer[0] - self.pointer[0],
                self.origin[1] + pointer[1] - self.pointer[1],
                0,
                0,
                SWP_NOACTIVATE | SWP_NOSIZE | SWP_NOZORDER,
            );
        }
    }
}

impl Drop for Drag {
    fn drop(&mut self) {
        #[cfg(windows)]
        unsafe {
            if GetCapture() as usize == self.window {
                ReleaseCapture();
            }
        }
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::{
        System::LibraryLoader::GetModuleHandleW,
        UI::WindowsAndMessaging::{
            CreateWindowExW, DestroyWindow, GetForegroundWindow, GetLayeredWindowAttributes, WS_POPUP,
        },
    };

    struct TestWindow(HWND);

    impl Drop for TestWindow {
        fn drop(&mut self) {
            unsafe {
                DestroyWindow(self.0);
            }
        }
    }

    #[test]
    fn the_native_controller_can_fade_capture_and_drag_without_taking_focus() {
        unsafe {
            let title = format!("Controller drag test {}", GetCurrentProcessId());
            let wide = |text: &str| text.encode_utf16().chain(Some(0)).collect::<Vec<_>>();
            let window = TestWindow(CreateWindowExW(
                0,
                wide("STATIC").as_ptr(),
                wide(&title).as_ptr(),
                WS_POPUP,
                -3000,
                -3000,
                100,
                80,
                null_mut(),
                null_mut(),
                GetModuleHandleW(null()),
                null(),
            ));
            assert!(!window.0.is_null());
            assert!(configure(&title, 12.0));
            let styles = WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW | WS_EX_LAYERED;
            assert_eq!(GetWindowLongPtrW(window.0, GWL_EXSTYLE) as u32 & styles, styles);
            assert!(opacity(&title, 209));
            let (mut alpha, mut flags, mut color) = (0, 0, 0);
            assert_ne!(GetLayeredWindowAttributes(window.0, &mut color, &mut alpha, &mut flags), 0);
            assert_eq!((alpha, flags), (209, LWA_ALPHA));

            capture(&title);
            assert_eq!(GetCapture(), window.0);
            release(&title);
            assert_ne!(GetCapture(), window.0);
            let position = || {
                let mut rect = RECT::default();
                assert_ne!(GetWindowRect(window.0, &mut rect), 0);
                [rect.left, rect.top]
            };
            let [x, y] = position();
            let drag = Drag::begin(&title).unwrap();
            assert_eq!(GetCapture(), window.0);
            drag.move_to([drag.pointer[0] + 24, drag.pointer[1] - 17]);
            assert_eq!(position(), [x + 24, y - 17]);
            assert_ne!(GetForegroundWindow(), window.0);
            drop(drag);
            assert_ne!(GetCapture(), window.0);
        }
    }
}

//! A start that cannot go on says why. Without this the app only disappears: a failed setup ends the process before
//! there is a window to say anything in.

use std::path::Path;

pub(crate) fn message(reason: &str, folder: Option<&Path>) -> String {
    let kept = match folder {
        Some(folder) => format!("Your chats and settings are in this folder, and nothing in it was removed:\n{}", folder.display()),
        None => "Nothing was removed.".into(),
    };
    format!("{reason}\n\n{kept}\n\nCheck that the disk is not full and that you can open the folder, then start Ante Desktop again.")
}

/// Shows it and ends the process.
pub(crate) fn exit(reason: &str, folder: Option<&Path>) -> ! {
    let text = message(reason, folder);
    crate::app_log::warn("app.start_failed", serde_json::json!({ "reason": reason }));
    eprintln!("Ante Desktop could not start. {text}");
    #[cfg(target_os = "macos")]
    alert("Ante Desktop could not start", &text);
    std::process::exit(1)
}

/// Needs no window and no running event loop: the system shows it.
#[cfg(target_os = "macos")]
fn alert(title: &str, text: &str) {
    use std::ffi::c_void;
    use std::ptr::null;
    const UTF8: u32 = 0x0800_0100;
    const STOP: usize = 0;
    #[link(name = "CoreFoundation", kind = "framework")]
    unsafe extern "C" {
        fn CFStringCreateWithBytes(alloc: *const c_void, bytes: *const u8, len: isize, encoding: u32, external: u8) -> *const c_void;
        fn CFUserNotificationDisplayAlert(
            timeout: f64,
            flags: usize,
            icon: *const c_void,
            sound: *const c_void,
            localization: *const c_void,
            header: *const c_void,
            message: *const c_void,
            default_button: *const c_void,
            alternate_button: *const c_void,
            other_button: *const c_void,
            response: *mut usize,
        ) -> i32;
    }
    // SAFETY: the bytes outlive the call that copies them. The strings are not released: the process ends.
    unsafe {
        let string = |text: &str| CFStringCreateWithBytes(null(), text.as_ptr(), text.len() as isize, UTF8, 0);
        let mut response = 0usize;
        CFUserNotificationDisplayAlert(
            0.0, STOP, null(), null(), null(), string(title), string(text), string("Quit"), null(), null(), &mut response,
        );
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn the_message_has_the_reason_and_the_folder() {
        let text = super::message("The chats could not be opened: disk I/O error", Some(std::path::Path::new("/data/ante")));
        assert!(text.starts_with("The chats could not be opened: disk I/O error") && text.contains("\n/data/ante\n"));
    }
}

//! Routes AppKit's own termination (Dock > Quit, an AppleScript `quit`,
//! logout, restart, shutdown) through the app's one quit coordinator.
//!
//! tao's delegate only has `applicationWillTerminate:`, so AppKit used to end
//! the process without asking anything. `applicationShouldTerminate:` answers
//! "later" and the coordinator replies when it has decided. Event handling
//! keeps running meanwhile: tao registers its sources in the common run loop
//! modes, and AppKit offers this answer for exactly this case.

use std::sync::OnceLock;

use objc2::runtime::{AnyClass, AnyObject, Imp, Sel};
use objc2::{msg_send, sel, MainThreadMarker};
use objc2_app_kit::NSApplication;
use tauri::AppHandle;

use crate::window::Terminate;

static APP: OnceLock<AppHandle> = OnceLock::new();

const TERMINATE_NOW: usize = 1;
const TERMINATE_LATER: usize = 2;
/// `kAEQuitReason`: set when the system is ending the session.
const QUIT_REASON: u32 = u32::from_be_bytes(*b"why?");

extern "C" fn should_terminate(_: &AnyObject, _: Sel, _: &AnyObject) -> usize {
    let Some(app) = APP.get() else {
        return TERMINATE_NOW;
    };
    match crate::window::request_terminate(app, session_is_ending()) {
        Terminate::Now => TERMINATE_NOW,
        Terminate::Later => TERMINATE_LATER,
    }
}

/// Logout, restart and shutdown send a quit event that carries a reason;
/// the Dock and scripts do not.
fn session_is_ending() -> bool {
    let Some(class) = AnyClass::get(c"NSAppleEventManager") else {
        return false;
    };
    unsafe {
        let manager: *mut AnyObject = msg_send![class, sharedAppleEventManager];
        if manager.is_null() {
            return false;
        }
        let event: *mut AnyObject = msg_send![manager, currentAppleEvent];
        if event.is_null() {
            return false;
        }
        let reason: *mut AnyObject = msg_send![event, attributeDescriptorForKeyword: QUIT_REASON];
        !reason.is_null()
    }
}

/// Call on the main thread once AppKit has its delegate (`RunEvent::Ready`).
pub(crate) fn install(app: &AppHandle) {
    let Some(mtm) = MainThreadMarker::new() else {
        return;
    };
    if APP.set(app.clone()).is_err() {
        return;
    }
    let ns_app = NSApplication::sharedApplication(mtm);
    unsafe {
        let delegate: *mut AnyObject = msg_send![&*ns_app, delegate];
        if delegate.is_null() || !add_method((*delegate).class()) {
            crate::app_log::error("quit.delegate_unavailable", serde_json::json!({}));
            return;
        }
        // NSApplication caches which methods its delegate has when it is set.
        let none: *mut AnyObject = std::ptr::null_mut();
        let _: () = msg_send![&*ns_app, setDelegate: none];
        let _: () = msg_send![&*ns_app, setDelegate: delegate];
    }
}

/// False when the class already answers the question itself.
fn add_method(class: &AnyClass) -> bool {
    unsafe {
        let method: Imp = std::mem::transmute::<
            extern "C" fn(&AnyObject, Sel, &AnyObject) -> usize,
            Imp,
        >(should_terminate);
        objc2::ffi::class_addMethod(
            class as *const AnyClass as *mut AnyClass,
            sel!(applicationShouldTerminate:),
            method,
            c"Q@:@".as_ptr(),
        )
        .as_bool()
    }
}

/// The coordinator's decision. A refusal leaves the app running and, during a
/// logout, cancels it.
pub(crate) fn reply(terminate: bool) {
    dispatch2::DispatchQueue::main().exec_async(move || {
        if let Some(mtm) = MainThreadMarker::new() {
            NSApplication::sharedApplication(mtm).replyToApplicationShouldTerminate(terminate);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use objc2::runtime::{ClassBuilder, NSObject};
    use objc2::ClassType;

    #[test]
    fn the_delegate_gains_the_question_once_and_allows_quit_before_setup() {
        let class = ClassBuilder::new(c"AnteQuitDelegateTest", NSObject::class())
            .unwrap()
            .register();
        assert!(add_method(class));
        assert!(!add_method(class), "an existing answer is not replaced");
        let delegate: objc2::rc::Retained<AnyObject> = unsafe { msg_send![class, new] };
        let answer: usize =
            unsafe { msg_send![&*delegate, applicationShouldTerminate: &*delegate] };
        assert_eq!(answer, TERMINATE_NOW);
        assert!(!session_is_ending());
    }
}

//! macOS ends a child at `fork` when another thread is just then using libnotify for the first time: "os_once_t is
//! corrupt" in `_notify_fork_child`, before the program starts. A Git that dies like this has no answer, and a turn then
//! has no Undo. So it is used once here, before `main` and before there is another thread: in the app, in its `control`
//! and `mcp` modes, and in the tests.

use std::ffi::{c_char, c_int};
use std::sync::atomic::{AtomicBool, Ordering};

static USED: AtomicBool = AtomicBool::new(false);

unsafe extern "C" {
    fn notify_register_check(name: *const c_char, token: *mut c_int) -> u32;
    fn notify_cancel(token: c_int) -> u32;
}

extern "C" fn first_use() {
    let mut token = -1;
    // SAFETY: the name ends with a zero byte, and `token` lives through the call.
    unsafe {
        if notify_register_check(c"xyz.roguelitelabs.ante.first-use".as_ptr(), &mut token) == 0 {
            notify_cancel(token);
        }
    }
    USED.store(true, Ordering::Relaxed);
}

#[used]
#[unsafe(link_section = "__DATA,__mod_init_func")]
static FIRST_USE: extern "C" fn() = first_use;

#[test]
fn it_was_used_before_the_first_test() {
    assert!(USED.load(Ordering::Relaxed));
}

//! What a file has besides its bytes and its mode, for writers that put a new file in the place of a person's file.
//! Everything is taken over, also `com.apple.quarantine`: writing into the old file would have left it all too.
//! A failure is only logged. A file without its tags is better than a text that is not saved.

use std::fs::File;

/// Finder tags and other extended attributes. Before the mode is set, since a read-only file takes none.
pub(crate) fn attributes(from: Option<&File>, to: &File) {
    #[cfg(target_os = "macos")]
    copy(from, to, libc::COPYFILE_XATTR);
    #[cfg(not(target_os = "macos"))]
    let _ = (from, to);
}

/// After the rename: an access list that forbids deleting would also stop that.
pub(crate) fn access_list(from: Option<&File>, to: &File) {
    #[cfg(target_os = "macos")]
    copy(from, to, libc::COPYFILE_ACL);
    #[cfg(not(target_os = "macos"))]
    let _ = (from, to);
}

#[cfg(target_os = "macos")]
fn copy(from: Option<&File>, to: &File, flags: libc::copyfile_flags_t) {
    use std::os::fd::AsRawFd;
    let Some(from) = from else { return };
    // SAFETY: both descriptors are open for the call, and no state is passed.
    if unsafe { libc::fcopyfile(from.as_raw_fd(), to.as_raw_fd(), std::ptr::null_mut(), flags) } != 0 {
        let error = std::io::Error::last_os_error().to_string();
        crate::app_log::warn("file.metadata_not_kept", serde_json::json!({ "access_list": flags == libc::COPYFILE_ACL, "error": error }));
    }
}

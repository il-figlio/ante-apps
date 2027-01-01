//! The Trash of macOS, for folders that go without a question and that may hold something that a person made.

use std::path::Path;

#[cfg(target_os = "macos")]
fn system(path: &Path) -> Result<std::path::PathBuf, String> {
    use objc2::{class, msg_send, rc::Retained, runtime::AnyObject};
    use objc2_foundation::{NSError, NSString};
    let text = NSString::from_str(path.to_str().ok_or("its name is not valid text")?);
    objc2::rc::autoreleasepool(|_| unsafe {
        let url: Retained<AnyObject> = msg_send![class!(NSURL), fileURLWithPath: &*text];
        let manager: Retained<AnyObject> = msg_send![class!(NSFileManager), defaultManager];
        let (mut there, mut error): (*mut AnyObject, *mut NSError) = (std::ptr::null_mut(), std::ptr::null_mut());
        let done: bool = msg_send![&*manager, trashItemAtURL: &*url, resultingItemURL: &mut there, error: &mut error];
        if !done {
            return Err(error.as_ref().map_or("macOS did not say why".into(), |error| error.localizedDescription().to_string()));
        }
        let name: Option<Retained<NSString>> = if there.is_null() { None } else { msg_send![there, path] };
        Ok(name.map(|name| name.to_string().into()).unwrap_or_default())
    })
}

/// Moves `path` to the Trash. It is still in its place after an error.
#[cfg(all(target_os = "macos", not(test)))]
pub(crate) fn put(path: &Path) -> Result<(), String> {
    system(path).map(|_| ())
}

#[cfg(all(not(target_os = "macos"), not(test)))]
pub(crate) fn put(_: &Path) -> Result<(), String> {
    Err("there is no Trash here".into())
}

/// Tests never touch the Trash of the person who runs them: a folder `trash` some levels up stands for it.
#[cfg(test)]
pub(crate) fn put(path: &Path) -> Result<(), String> {
    let trash = path.ancestors().map(|dir| dir.join("trash")).find(|dir| dir.is_dir()).ok_or("no Trash")?;
    std::fs::rename(path, trash.join(path.file_name().unwrap())).map_err(|error| error.to_string())
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    /// Uses the real Trash, and takes its own folder out of it again.
    #[test]
    #[ignore]
    fn a_folder_goes_to_the_trash_whole() {
        let dir = tempfile::tempdir().unwrap();
        let folder = dir.path().join(format!("ante-trash-test-{}", std::process::id()));
        std::fs::create_dir(&folder).unwrap();
        std::fs::write(folder.join("mine"), "mine").unwrap();
        let there = super::system(&folder).unwrap();
        assert!(!folder.exists());
        assert!(there.to_string_lossy().contains("ante-trash-test-"), "{there:?}");
        assert_eq!(std::fs::read_to_string(there.join("mine")).unwrap(), "mine");
        std::fs::remove_dir_all(&there).unwrap();
        assert!(super::system(&folder).is_err());
        // One file, as when a note is deleted.
        let file = dir.path().join(format!("ante-trash-test-{}.md", std::process::id()));
        std::fs::write(&file, "mine").unwrap();
        let there = super::system(&file).unwrap();
        assert!(!file.exists() && there.to_string_lossy().contains("ante-trash-test-"), "{there:?}");
        assert_eq!(std::fs::read_to_string(&there).unwrap(), "mine");
        std::fs::remove_file(&there).unwrap();
        // A link goes, not what it leads to; also one that leads nowhere.
        for target in [dir.path().to_path_buf(), dir.path().join("nowhere")] {
            let link = dir.path().join(format!("ante-trash-test-link-{}", std::process::id()));
            std::os::unix::fs::symlink(&target, &link).unwrap();
            let there = super::system(&link).unwrap();
            assert!(link.symlink_metadata().is_err() && dir.path().is_dir());
            assert!(there.to_string_lossy().contains("ante-trash-test-link-") && there.is_symlink(), "{there:?}");
            std::fs::remove_file(&there).unwrap();
        }
    }
}

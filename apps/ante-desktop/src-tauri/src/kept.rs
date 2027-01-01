//! Settings and state files start from their defaults when they cannot be read. The next save would then replace the
//! only record of what the person had chosen, so each save looks at the file first and keeps it under another name.

use std::path::Path;

/// Call before `path` is replaced. `readable`: whether the app can use what the file holds.
/// An error means that the old file could not be kept, and that it must not be replaced.
pub(crate) fn before_replacing(path: &Path, readable: impl FnOnce(&[u8]) -> bool) -> Result<(), String> {
    match std::fs::read(path) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Ok(bytes) if readable(&bytes) => return Ok(()),
        _ => {}
    }
    keep(path)
}

/// Gives the file a second name beside it, `name.damaged.json`. Saves make a new file, so the second name stays with
/// the old one. It needs no right to read. A copy is for disks without such names.
pub(crate) fn keep(path: &Path) -> Result<(), String> {
    let stem = path.file_stem().unwrap_or_default().to_string_lossy();
    let kind = path.extension().map(|kind| format!(".{}", kind.to_string_lossy())).unwrap_or_default();
    let mut kept = path.with_file_name(format!("{stem}.damaged{kind}"));
    if std::fs::symlink_metadata(&kept).is_ok() {
        if same_file(path, &kept) {
            return Ok(());
        }
        // An earlier one stays as well.
        kept = path.with_file_name(format!("{stem}.damaged-{}{kind}", uuid::Uuid::new_v4().simple()));
    }
    let part = kept.with_extension("tmp");
    let copy = || std::fs::copy(path, &part).and_then(|_| std::fs::rename(&part, &kept));
    if let Err(error) = std::fs::hard_link(path, &kept).or_else(|_| copy()) {
        let _ = std::fs::remove_file(&part);
        return Err(format!("{} could not be read, and not be kept under another name ({error}), so nothing was saved over it. Move that file away, then try again.", path.display()));
    }
    crate::app_log::warn("settings.damaged_file_kept", serde_json::json!({ "file": path.file_name().map(|name| name.to_string_lossy()) }));
    Ok(())
}

fn same_file(a: &Path, b: &Path) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let id = |path: &Path| std::fs::metadata(path).map(|meta| (meta.dev(), meta.ino())).ok();
        if id(a).is_some() && id(a) == id(b) {
            return true;
        }
    }
    matches!((std::fs::read(a), std::fs::read(b)), (Ok(a), Ok(b)) if a == b)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_file_that_cannot_be_used_is_kept_before_it_is_replaced() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("menubar.json");
        let replace = |text: &str| {
            before_replacing(&file, |bytes| serde_json::from_slice::<serde_json::Value>(bytes).is_ok()).unwrap();
            let new = dir.path().join("new");
            std::fs::write(&new, text).unwrap();
            std::fs::rename(new, &file).unwrap();
        };
        let names = || std::fs::read_dir(dir.path()).unwrap().count();
        replace("{}");
        replace("{\"half\":");
        assert_eq!(names(), 1);
        replace("{");
        assert_eq!(std::fs::read_to_string(dir.path().join("menubar.damaged.json")).unwrap(), "{\"half\":");
        // Another one gets its own name, and a second look at the same one adds none.
        replace("{}");
        assert_eq!(names(), 3);
        std::fs::write(&file, "[").unwrap();
        before_replacing(&file, |_| false).unwrap();
        let count = names();
        assert_eq!(count, 4);
        std::fs::remove_file(dir.path().join("menubar.damaged.json")).unwrap();
        keep(&file).unwrap();
        keep(&file).unwrap();
        assert_eq!(names(), count);
    }

    #[test]
    fn every_store_that_starts_from_its_defaults_keeps_the_file_it_replaces() {
        type Save = fn(&Path) -> Result<(), String>;
        let stores: [(&str, Save); 5] = [
            ("menubar.json", |file| crate::menubar::save(file, &crate::menubar::load(file))),
            ("onboarding.json", |file| crate::onboarding::resave(file.parent().unwrap())),
            ("extensions.json", |file| crate::plugins::extensions::ExtState::load(file).save(file)),
            ("browse.json", crate::ui_browse::resave),
            ("state.json", |file| crate::plugins::PluginState::load(file).save(file)),
        ];
        for (name, save) in stores {
            let dir = tempfile::tempdir().unwrap();
            let file = dir.path().join(name);
            std::fs::write(&file, "{\"mine\":").unwrap();
            save(&file).unwrap();
            let kept = dir.path().join(name.replace(".json", ".damaged.json"));
            assert_eq!(std::fs::read_to_string(kept).unwrap(), "{\"mine\":", "{name}");
            // Its own file is fine from now on.
            let count = || std::fs::read_dir(dir.path()).unwrap().count();
            let before = count();
            save(&file).unwrap();
            assert_eq!(count(), before, "{name}");
        }
    }
}

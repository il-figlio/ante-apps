//! Whether git has all that a file holds. A clean filter can drop something before git sees it, as nbstripout does with
//! the results in a notebook. Git then calls the file unchanged although only the folder has them.

use crate::fs::git_output;
use std::path::Path;

/// More is not read to compare it.
const MOST: u64 = 64 * 1024 * 1024;

/// Whether the file is exactly what git writes for this blob. What cannot be compared is not.
pub(crate) fn has_all(root: &Path, relative: &str, oid: &str) -> bool {
    let same_id = |args: &[&str]| git_output(root, args).is_some_and(|id| String::from_utf8_lossy(&id).trim() == oid);
    if same_id(&["hash-object", "--no-filters", "--", relative]) {
        return true;
    }
    let size = git_output(root, &["cat-file", "-s", oid]).and_then(|size| String::from_utf8_lossy(&size).trim().parse::<u64>().ok());
    if size.is_some_and(|size| size <= 1024) {
        let Some(blob) = git_output(root, &["cat-file", "blob", oid]) else { return false };
        // The pointer names the hash of the bytes, so nothing is downloaded to compare them.
        if blob.starts_with(b"version https://git-lfs.github.com/spec/") {
            return is_lfs_object(&root.join(relative), &blob);
        }
    }
    let path = root.join(relative);
    if size.is_none_or(|size| size > MOST) || std::fs::symlink_metadata(&path).map_or(true, |meta| meta.len() > MOST) {
        return false;
    }
    // `--path` counts from the top of the repository.
    let Some(prefix) = git_output(root, &["rev-parse", "--show-prefix"]) else { return false };
    let from_top = format!("--path={}{relative}", String::from_utf8_lossy(&prefix).trim_end_matches(['\r', '\n']));
    let written = git_output(root, &["cat-file", "--filters", &from_top, oid]);
    written.is_some() && written == std::fs::read(&path).ok()
}

fn is_lfs_object(path: &Path, pointer: &[u8]) -> bool {
    use sha2::{Digest, Sha256};
    let pointer = String::from_utf8_lossy(pointer);
    let Some(named) = pointer.lines().find_map(|line| line.strip_prefix("oid sha256:")) else { return false };
    let mut hash = Sha256::new();
    crate::nofollow::open(path).and_then(|mut file| std::io::copy(&mut file, &mut hash)).is_ok()
        && format!("{:x}", hash.finalize()) == named.trim()
}

/// Filters that give back every byte. All others may drop something.
fn lossless(command: &str) -> bool {
    let command = command.replace('"', "");
    command.starts_with("git-lfs ") || command.starts_with("git-crypt ")
}

/// Files that someone told git to take for unchanged (`--assume-unchanged`, `--skip-worktree`), and that are changed.
/// A sparse checkout marks all that it leaves out in the same way: those are not there.
fn marked_and_changed(root: &Path) -> Result<Vec<String>, String> {
    let listed = git_output(root, &["ls-files", "-v", "--stage", "-z"]).ok_or("Git could not say which files it takes for unchanged")?;
    let listed = std::str::from_utf8(&listed).map_err(|_| "Git returned a non-UTF-8 path")?;
    let marked = listed.split('\0').filter_map(|entry| {
        let (tag, entry) = entry.split_once(' ')?;
        let (entry, name) = entry.split_once('\t')?;
        let mut parts = entry.split(' ');
        let (mode, oid) = (parts.next()?, parts.next()?);
        (tag == "S" || tag.starts_with(|c: char| c.is_ascii_lowercase())).then_some((mode, oid, name))
    });
    Ok(marked
        .filter(|(mode, oid, name)| match std::fs::symlink_metadata(root.join(name)) {
            Err(_) => false,
            Ok(meta) if mode.starts_with("100") && meta.is_file() => !has_all(root, name, oid),
            Ok(meta) if *mode == "120000" && meta.is_symlink() => {
                let there = std::fs::read_link(root.join(name)).ok();
                let blob = git_output(root, &["cat-file", "blob", oid]);
                there.is_none() || there.as_ref().and_then(|to| to.to_str()).map(str::as_bytes) != blob.as_deref()
            }
            // A submodule is looked at by itself.
            Ok(_) => *mode != "160000",
        })
        .map(|(_, _, name)| name.to_string())
        .collect())
}

/// Tracked files that git calls unchanged although it does not have all of them. `root` is the top of a worktree.
pub(crate) fn unseen_changes(root: &Path) -> Result<Vec<String>, String> {
    let ask = |args: &[&str]| git_output(root, args).ok_or("Git could not say which files go through a filter");
    let settings = ask(&["config", "-z", "--list"])?;
    let mut filters = std::collections::BTreeSet::new();
    for setting in String::from_utf8_lossy(&settings).split('\0') {
        let Some((key, command)) = setting.split_once('\n') else { continue };
        let name = key.strip_prefix("filter.").and_then(|key| key.strip_suffix(".clean").or_else(|| key.strip_suffix(".process")));
        if let Some(name) = name.filter(|_| !command.trim().is_empty() && !lossless(command)) {
            filters.insert(name.to_string());
        }
    }
    let mut found = marked_and_changed(root)?;
    if filters.is_empty() {
        return Ok(found);
    }
    // Those with any filter. A pathspec cannot name one with a dot.
    let listed = ask(&["ls-files", "--stage", "-z", "--", ".", ":(exclude,attr:!filter)"])?;
    let mut files: Vec<(&str, &str)> = std::str::from_utf8(&listed)
        .map_err(|_| "Git returned a non-UTF-8 path")?
        .split('\0')
        .filter_map(|entry| entry.strip_prefix("100")?.split_once('\t'))
        .filter_map(|(entry, name)| Some((entry.split(' ').nth(1)?, name)))
        .filter(|(_, name)| std::fs::symlink_metadata(root.join(name)).is_ok_and(|meta| meta.is_file()))
        .collect();
    let mut hiding = std::collections::HashSet::new();
    for some in files.chunks(200) {
        let mut args = vec!["check-attr", "-z", "filter", "--"];
        args.extend(some.iter().map(|(_, name)| *name));
        let answer = ask(&args)?;
        let answer = String::from_utf8_lossy(&answer);
        let fields: Vec<&str> = answer.split('\0').collect();
        hiding.extend(fields.chunks_exact(3).filter(|one| filters.contains(one[2])).map(|one| one[0].to_string()));
    }
    files.retain(|(_, name)| hiding.contains(*name));
    files.retain(|(_, name)| !found.iter().any(|one| one == name));
    for some in files.chunks(200) {
        let mut args = vec!["hash-object", "--no-filters", "--"];
        args.extend(some.iter().map(|(_, name)| *name));
        let ids = ask(&args)?;
        let ids = String::from_utf8_lossy(&ids);
        for ((oid, name), id) in some.iter().zip(ids.lines()) {
            // Git not saying is no sign that it has everything.
            let unchanged = || git_output(root, &["hash-object", &format!("--path={name}"), "--", name])
                .is_none_or(|id| String::from_utf8_lossy(&id).trim() == *oid);
            if id != *oid && !has_all(root, name, oid) && unchanged() {
                found.push(name.to_string());
            }
        }
    }
    Ok(found)
}

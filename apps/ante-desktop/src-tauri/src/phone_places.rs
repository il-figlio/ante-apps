//! The folders that a phone turn may have written, and how a path is followed through them. Such a turn cannot remove
//! or replace the folder itself (the sandbox pins it) or its `.git`, but everything else in it: a worktree or a
//! repository further down can be moved away, with a link or another folder in its place. So a link that lies in one of
//! these folders never leads to the root of a git command, a read or an agent.

use crate::git_harden::Ctx;
use crate::phone_sandbox::{damaged_list, known_pins, mark_file, pins_file, read_touched, touched_file, Pin};
use std::path::{Component, Path, PathBuf};

#[derive(Default)]
pub(crate) struct Places {
    dirs: Vec<PathBuf>,
    pins: Vec<Pin>,
    /// A list that is there and cannot be read. Any folder can be on it, so every folder counts as one that a phone turn may
    /// have written.
    damaged: Option<PathBuf>,
}

/// The folders on the way to `real`, itself included, that the mark in a repository names as used by a phone turn, each with the
/// file that says so. The mark goes along with the project, so it also says so where the list has another path. A worktree has
/// one of its own: the ways in the shared folder start at the main checkout.
fn marked_above(real: &Path) -> Vec<(PathBuf, PathBuf)> {
    let tops = real.ancestors().filter_map(|top| Some((top, crate::git_harden::git_dirs_of(top)?.0)));
    tops.flat_map(|(top, git)| crate::phone_sandbox::marked_places(&git).into_iter().map(move |way| (named_by(top, &way), mark_file(&git))))
        .filter(|(dir, _)| real.starts_with(dir))
        // Without the slash that joining nothing leaves.
        .map(|(dir, file)| (dir.components().collect(), file))
        .collect()
}

fn named_by(top: &Path, way: &Path) -> PathBuf {
    // The turn ran in a folder around the repository. Which one it is by now does not matter: only what lies in `top` asks.
    if way == Path::new("..") {
        return top.parent().unwrap_or(top).to_path_buf();
    }
    let dir = top.join(way);
    // Else it was renamed or moved in the repository, and can be anywhere there.
    if std::fs::symlink_metadata(&dir).is_ok_and(|meta| meta.is_dir()) { dir } else { top.to_path_buf() }
}

/// Whether the mark says that a phone turn can have written in the repository at `top`: one that ran in it, or in a folder that
/// holds it.
pub(crate) fn marked(top: &Path) -> bool {
    let own = crate::git_harden::git_dirs_of(top).is_some_and(|(git, common)| [git, common].iter().any(|dir| crate::phone_sandbox::is_marked(dir)));
    own || !marked_above(top).is_empty()
}

impl Places {
    /// None before the app has set where its data is.
    pub(crate) fn now() -> Self {
        crate::git_harden::context().map(|ctx| Self::of(&ctx)).unwrap_or_default()
    }

    /// As `phone_exposed`: where a phone turn ran, and with pairing on every project that was opened here.
    pub(crate) fn of(ctx: &Ctx) -> Self {
        let (touched, opened) = (touched_file(&ctx.app_data), pins_file(&ctx.app_data));
        let (used, pins) = (read_touched(&touched), known_pins(&opened));
        let damaged = if used.is_none() { Some(touched) } else { (ctx.pairing && pins.is_none()).then_some(opened) };
        let pins: Vec<Pin> = pins.unwrap_or_default().into_values().collect();
        let mut dirs: Vec<PathBuf> = used.unwrap_or_default().into_iter().map(PathBuf::from).collect();
        if ctx.pairing {
            dirs.extend(pins.iter().map(|pin| pin.canonical.clone()));
        }
        Self { dirs, pins, damaged }
    }

    /// Those of the folders that hold `real`, or are it, from the inside out. Every question below asks this one, so that no
    /// caller has to think of the mark.
    fn holding<'a>(&self, real: &'a Path) -> Vec<&'a Path> {
        if self.damaged.is_some() {
            // Nobody but the system writes in `/` itself.
            return real.ancestors().filter(|dir| dir.parent().is_some()).collect();
        }
        let marked = marked_above(real);
        real.ancestors().filter(|dir| self.dirs.iter().chain(marked.iter().map(|(dir, _)| dir)).any(|one| one == dir)).collect()
    }

    /// Why Ante takes a folder for one that a phone turn may have written, where the lists do not show it: a sentence for the
    /// person, else nothing. A mark can also be older than the place where the repository is now.
    pub(crate) fn because(&self, real: &Path) -> Option<String> {
        if let Some(file) = &self.damaged {
            return Some(format!("The reason: {}.", damaged_list(file)));
        }
        if real.ancestors().any(|dir| self.dirs.iter().any(|one| one == dir)) {
            return None;
        }
        let (_, file) = marked_above(real).into_iter().next()?;
        Some(format!("The reason is the mark in {}, from an earlier phone session. If none has worked in or around this folder, remove that file.", file.display()))
    }

    /// The real path of a folder or file. None when it is not there, and an error when a link on the way lies in one of
    /// these folders, unless the project was added through that link and still leads to the same place.
    pub(crate) fn real(&self, path: &Path) -> Result<Option<PathBuf>, String> {
        let Ok(path) = std::path::absolute(path) else { return Ok(None) };
        let (mut given, mut real) = (PathBuf::new(), PathBuf::new());
        for part in path.components() {
            given.push(part);
            if part == Component::ParentDir {
                real.pop();
                continue;
            }
            let next = real.join(part);
            let Ok(meta) = std::fs::symlink_metadata(&next) else { return Ok(None) };
            let Ok(target) = std::fs::canonicalize(&next) else { return Ok(None) };
            if meta.is_symlink() && self.within(&real) && !self.known_link(&given, &target) {
                let why = self.because(&real).map(|why| format!(" {why}")).unwrap_or_default();
                return Err(format!(
                    "{} is a link in a folder that a phone session may have changed, so Ante does not follow it. Open the folder that it leads to instead.{why}",
                    given.display()
                ));
            }
            real = target;
        }
        Ok(Some(real))
    }

    fn known_link(&self, given: &Path, target: &Path) -> bool {
        self.pins.iter().any(|pin| pin.links.iter().any(|link| link == given) && pin.canonical.starts_with(target))
    }

    /// The outermost of these folders that holds `real`, else `real` itself: from there on every part has to be opened
    /// without following a link.
    pub(crate) fn anchor<'a>(&self, real: &'a Path) -> &'a Path {
        self.holding(real).pop().unwrap_or(real)
    }

    /// Below one of these folders, so that a phone turn can have put the whole of it there.
    pub(crate) fn below(&self, real: &Path) -> bool {
        self.holding(real).iter().any(|dir| *dir != real)
    }

    /// One of these folders, or below one.
    pub(crate) fn within(&self, real: &Path) -> bool {
        !self.holding(real).is_empty()
    }

    /// Whether a phone turn can have written the settings in this git folder: not in the `.git` of the folder itself.
    pub(crate) fn may_have_written(&self, git_dir: &Path) -> bool {
        self.holding(git_dir).iter().any(|dir| !git_dir.starts_with(dir.join(".git")))
    }
}

/// For every program that is started in a folder, and every reader that starts at one.
pub(crate) fn real_folder(path: &Path) -> Result<PathBuf, String> {
    Places::now().real(path)?.ok_or_else(|| format!("{} is not available", path.display()))
}

#[cfg(all(test, unix))]
mod tests;

//! Settings of a repository that make Git run programs: filters, hooks, diff commands and the like.
//!
//! They stand in the repository's own `.git`, which a clone does not bring along, but an archive or a copied folder does.
//! Whoever made that folder chose them, and Git runs them for as little as a look at what changed. So the app asks first,
//! with the question it has for a project's agent settings (`project_files`):
//!
//! - What only reads (`reads_only`) never asks. Until the person allowed the settings it runs without them: filters are
//!   blank, hooks off, and diffs made without a program of the repository (`Open::blank`).
//! - Everything else is refused with the question. The window shows it and runs the action once more after a Yes.
//!
//! Asked about is whatever is not known to be harmless (`git_keys`): settings with their value, hooks with their text, links
//! in the repository's folder with where they lead. Allowed is what was shown. What a named program or a script beside it does
//! is not covered. The person's own settings, in `~/.gitconfig` and for the whole Mac, are neither
//! asked about nor changed.

use crate::git_harden::{self, config_entries, folder_in, names_back, stock_hook};
use crate::git_keys::{self, Class};
use crate::project_files::{self, Finding};
use std::collections::{BTreeSet, HashMap};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, LazyLock, Mutex};

/// How deep a file of settings may name another one. Git itself stops at ten.
const MAX_INCLUDES: usize = 10;
/// A hook up to this size is shown as it is, a larger one by its digest.
const MAX_HOOK: u64 = 1024 * 1024;

/// A repository that Git may take for the one around a folder.
#[derive(Clone, PartialEq, Eq, Hash, Debug)]
pub(crate) struct Repo {
    top: PathBuf,
    git: PathBuf,
    /// The folder that all its worktrees share.
    common: PathBuf,
}

impl Repo {
    /// The one that Git is told to use, whatever lies in `top` by then.
    pub(crate) fn named(top: &Path, dir: &Path) -> Self {
        // One that no phone turn may write.
        let common = git_harden::folder_in(&dir.join("commondir"), "", dir).ok().flatten().and_then(|dir| real(&dir)).unwrap_or_else(|| dir.to_path_buf());
        Self { top: top.to_path_buf(), git: dir.to_path_buf(), common }
    }
}

#[derive(Debug, Default)]
pub(crate) struct Settings {
    /// The one place of the whole repository, also when a worktree is asked about.
    config: PathBuf,
    /// All that is asked about, as it is shown and allowed.
    text: String,
    /// What starts a program, and the rest.
    guide: Vec<String>,
    unusual: Vec<String>,
    /// Names of the filters and hooks that the settings define.
    filters: BTreeSet<String>,
    hooks: BTreeSet<String>,
    /// Something other than hooks, which reading leaves off anyway.
    more_than_hooks: bool,
    /// Its files are said to be in another folder, or its settings in another file: not even a look goes on unasked.
    elsewhere: bool,
    /// Addresses that are a folder of this Mac. They count only where Git goes to an address.
    addresses: Vec<(String, String)>,
    /// What Git writes into the repository goes to another folder.
    leads_out: bool,
    /// Why it cannot be shown whole, and so not be allowed.
    problem: Option<String>,
    /// Every setting, for the addresses of a partial clone.
    entries: Vec<(String, String)>,
    /// Those that Git goes by now. Only these make something safe: `entries` also has what could count later.
    used: Vec<(String, String)>,
}

fn real(path: &Path) -> Option<PathBuf> {
    std::fs::canonicalize(path).ok()
}

/// The repository that the `.git` in `top` stands for. Follows links, as Git does. `None` where Git gives up: the folder that
/// is named does not exist. An error for what Git may read in another way than it is read here.
fn repo_at(top: &Path) -> Result<Option<Repo>, String> {
    let dot_git = top.join(".git");
    // Git and the app would wait for ever at a pipe.
    let odd = |path: &Path| std::fs::metadata(path).is_ok_and(|meta| !meta.is_file() && !meta.is_dir());
    if odd(&dot_git) {
        return Err(format!("{} is neither a file nor a folder.", dot_git.display()));
    }
    let git = if dot_git.is_dir() { Some(dot_git) } else { folder_in(&dot_git, "gitdir: ", top)? };
    let Some(git) = git.and_then(|git| real(&git)) else { return Ok(None) };
    if let Some(odd) = ["HEAD", "config", "config.worktree", "commondir", "gitdir"].map(|name| git.join(name)).iter().find(|path| odd(path)) {
        return Err(format!("{} is neither a file nor a folder.", odd.display()));
    }
    let common = match folder_in(&git.join("commondir"), "", &git)? {
        Some(common) => real(&common),
        None => Some(git.clone()),
    };
    let Some(common) = common else { return Ok(None) };
    // What Git opens when it only looks. The rest is among `git_harden::links_in`.
    let own = ["index", "info/sparse-checkout", "MERGE_HEAD", "FETCH_HEAD", "ORIG_HEAD", "logs/HEAD"].map(|name| git.join(name));
    let shared = ["packed-refs", "shallow", "info/exclude", "info/attributes", "info/grafts", "objects/info/alternates", "logs/refs/stash", "refs/stash"]
        .map(|name| common.join(name));
    if let Some(odd) = own.iter().chain(&shared).find(|path| odd(path)) {
        return Err(format!("{} is neither a file nor a folder.", odd.display()));
    }
    Ok(Some(Repo { top: top.to_path_buf(), git, common }))
}

fn looks_like_git_dir(git: &Path, common: &Path) -> bool {
    let entered = |dir: PathBuf| {
        #[cfg(unix)]
        {
            use std::os::unix::ffi::OsStrExt;
            std::ffi::CString::new(dir.as_os_str().as_bytes())
                // SAFETY: a valid C string that outlives the call.
                .is_ok_and(|path| dir.is_dir() && unsafe { libc::access(path.as_ptr(), libc::X_OK) } == 0)
        }
        #[cfg(not(unix))]
        dir.is_dir()
    };
    let head = std::fs::read_to_string(git.join("HEAD")).unwrap_or_default();
    let head = head.trim_end();
    let named = head.starts_with("ref: refs/") || (matches!(head.len(), 40 | 64) && head.bytes().all(|b| b.is_ascii_hexdigit()));
    named && entered(common.join("objects")) && entered(common.join("refs"))
}

/// Git passes over a `.git` folder that is damaged and takes the next one above. So all of them count, up to the first that is
/// surely whole. The second is where the search ended because of a `.git` that Git may read in another way, and why.
fn search(root: &Path) -> (Vec<Repo>, Option<(PathBuf, String)>) {
    let Some(root) = real(root) else { return Default::default() };
    let mut out = Vec::new();
    for top in root.ancestors() {
        if std::fs::symlink_metadata(top.join(".git")).is_err() {
            continue;
        }
        match repo_at(top) {
            Ok(Some(repo)) => {
                let whole = looks_like_git_dir(&repo.git, &repo.common);
                out.push(repo);
                if whole {
                    return (out, None);
                }
            }
            // `agreed` sees it if Git goes on after all.
            Ok(None) => return (out, None),
            Err(why) => return (out, Some((top.join(".git"), why))),
        }
    }
    // `git_harden::name_own_bare` lets Git use such a one.
    if out.is_empty() && looks_like_git_dir(&root, &root) {
        out.push(Repo { top: root.clone(), git: root.clone(), common: root });
    }
    (out, None)
}

/// Whether Git takes the last of `repos` as well. Where it finds none, it runs nothing either.
fn agreed(root: &Path, repos: &[Repo]) -> Result<(), (PathBuf, String)> {
    let Ok(git) = git_harden::dirs_of_git(root) else { return Ok(()) };
    let ours = repos.last();
    if git.is_some() && git == ours.map(|repo| (repo.git.clone(), repo.common.clone())) {
        return Ok(());
    }
    let place = ours.map_or_else(|| root.join(".git"), |repo| repo.top.join(".git"));
    let why = format!("Git takes another folder than the one that {} names for the repository.", place.display());
    Err((place, why))
}

/// The settings of all repositories that count for `root`. What cannot be told for sure is one with a `problem`, so that
/// nothing is started and nothing can be allowed.
fn all_settings(root: &Path, fresh: bool) -> Vec<Arc<Settings>> {
    let (repos, mut odd) = search(root);
    // Git is asked whenever something is read that was not looked at before.
    let mut ask = fresh || repos.is_empty();
    let mut out: Vec<_> = repos
        .iter()
        .map(|repo| {
            let kept = if fresh { None } else { kept(repo) };
            ask |= kept.is_none();
            kept.unwrap_or_else(|| read_and_keep(repo))
        })
        .collect();
    // With a problem nothing runs anyway, and Git could wait for ever at what it is.
    if odd.is_none() && ask && out.iter().all(|found| found.problem.is_none()) {
        odd = agreed(root, &repos).err();
        if odd.is_some() {
            // Not kept, or the next look would go by it without asking Git again.
            KEPT.lock().unwrap_or_else(|e| e.into_inner()).retain(|repo, _| !repos.contains(repo));
        }
    }
    if let Some((place, why)) = odd {
        out.push(Arc::new(Settings { config: place, problem: Some(why), ..Settings::default() }));
    }
    out
}

type Stamp = Option<Vec<i128>>;
type Stamps = Vec<(PathBuf, Stamp)>;

/// Tells a file from what it was without reading it. The time of the last change of its entry cannot be set back.
fn stamp(path: &Path) -> Stamp {
    let of = |meta: std::fs::Metadata| {
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            [meta.dev() as i128, meta.ino() as i128, meta.size() as i128, meta.mtime() as i128, meta.mtime_nsec() as i128, meta.ctime() as i128, meta.ctime_nsec() as i128]
        }
        #[cfg(not(unix))]
        [meta.len() as i128, meta.modified().ok().and_then(|at| at.duration_since(std::time::UNIX_EPOCH).ok()).map_or(0, |at| at.as_nanos() as i128)]
    };
    let own = std::fs::symlink_metadata(path).ok()?;
    let mut out = of(own).to_vec();
    if let Ok(meta) = std::fs::metadata(path) {
        out.extend(of(meta));
    }
    Some(out)
}

/// The file that an `include.path` in `from` names.
fn included(from: &Path, value: &str) -> Option<PathBuf> {
    match value.strip_prefix("~/") {
        Some(rest) => Some(PathBuf::from(crate::dirs_home()?).join(rest)),
        // Git puts another person's home or its own folder there.
        None if value.starts_with('~') || value.starts_with("%(") => None,
        None => Some(from.parent()?.join(value)),
    }
}

/// What Git itself says it reads for this repository, with every include that counts now: the repository's own settings, and
/// the names of the filters in the person's. `None`: Git does not take it for a repository.
struct Answer {
    own: Vec<(String, String)>,
    filters: BTreeSet<String>,
}

fn answer(repo: &Repo) -> Result<Answer, String> {
    // git-contain: exempt (config --list only reads settings)
    let mut cmd = Command::new("git");
    crate::hide_window_console(&mut cmd);
    git_harden::harden(&mut cmd, false);
    cmd.current_dir("/").arg("--git-dir").arg(&repo.git).args(["config", "--null", "--show-origin", "--show-scope", "--list"]);
    crate::disclaim::apply(&mut cmd);
    let output = cmd.output().map_err(|error| error.to_string())?;
    if !output.status.success() {
        return Err(String::from_utf8_lossy(&output.stderr).trim().to_string());
    }
    let text = String::from_utf8_lossy(&output.stdout);
    let mut fields = text.split_terminator('\0');
    let mut out = Answer { own: Vec::new(), filters: BTreeSet::new() };
    while let (Some(scope), Some(_origin), Some(entry)) = (fields.next(), fields.next(), fields.next()) {
        let (key, value) = entry.split_once('\n').unwrap_or((entry, ""));
        match scope {
            "local" | "worktree" => out.own.push((key.to_string(), value.to_string())),
            _ => out.filters.extend(key.strip_prefix("filter.").and_then(|rest| rest.rsplit_once('.')).map(|(name, _)| name.to_string())),
        }
    }
    Ok(out)
}

/// Reads the settings of `repo`, and says by which files they can be told from others.
fn read(repo: &Repo) -> (Settings, Stamps) {
    let config = repo.common.join("config");
    let mut found = Settings { config: config.clone(), ..Settings::default() };
    // Taken before each is read, so that a change meanwhile is seen the next time.
    // The first three say which folder this is, and whether it is whole. That one was stamped does not mean that it was read.
    let mut seen: Stamps = [repo.top.join(".git"), repo.git.join("commondir"), repo.git.join("HEAD")].map(|path| (path.clone(), stamp(&path))).into();
    // The person's own settings, for the names of their filters.
    for file in crate::dirs_home().into_iter().flat_map(|home| [".gitconfig", ".config/git/config"].map(|name| PathBuf::from(&home).join(name))) {
        seen.push((file.clone(), stamp(&file)));
    }
    let mut visited = BTreeSet::new();
    let mut files = Vec::new();
    // Whatever the conditions of an include say: they can come true later.
    let mut left = vec![(repo.git.join("config.worktree"), 0), (config, 0)];
    while let Some((file, depth)) = left.pop() {
        if !visited.insert(file.clone()) {
            continue;
        }
        seen.push((file.clone(), stamp(&file)));
        let entries = match config_entries(&file) {
            Ok(entries) => entries,
            Err(why) => {
                found.problem = Some(format!("The repository {why}."));
                continue;
            }
        };
        for (key, value) in &entries {
            let lower = key.to_ascii_lowercase();
            if (lower == "include.path" || (lower.starts_with("includeif.") && lower.ends_with(".path"))) && !value.is_empty() {
                match included(&file, value) {
                    Some(next) if depth < MAX_INCLUDES => left.push((next, depth + 1)),
                    _ => found.problem = Some(format!("The settings name {value:?}, which could not be looked at.")),
                }
            }
        }
        found.entries.extend(entries.iter().cloned());
        files.push((file, entries));
    }
    let answer = found.compare(repo);
    // An address makes a remote safer, so only one that Git goes by now counts. Without its answer, what is in `config` itself.
    found.used = answer.as_ref().map(|answer| &answer.own).or_else(|| files.iter().find(|(file, _)| *file == found.config).map(|(_, entries)| entries)).cloned().unwrap_or_default();
    let persons = answer.map(|answer| answer.filters).unwrap_or_default();
    let has = |test: &dyn Fn(&str) -> bool| found.entries.iter().any(|(key, value)| {
        let lower = key.to_ascii_lowercase();
        test(&lower) && git_keys::class(&lower, value) != Class::Harmless
    });
    let lfs = has(&|key| key.starts_with("lfs.") || key.ends_with(".lfsurl"));
    let strangers = found.entries.iter().any(|(key, value)| git_keys::class(&key.to_ascii_lowercase(), value) == Class::Unknown);
    let (remotes, without) = remotes_of(&found.entries, &found.used);
    for (file, entries) in files {
        let mut said = String::new();
        for (key, value) in entries {
            let lower = key.to_ascii_lowercase();
            let class = match git_keys::class(&lower, &value) {
                // Its address is among the settings too, and is judged there.
                _ if git_keys::takes_a_remote(&lower) && remotes.contains(&value) => Class::Harmless,
                // The filter of Git LFS does what the other settings of LFS say.
                Class::Harmless if lfs && lower.starts_with("filter.lfs.") => Class::Program,
                class => class,
            };
            if class != Class::Harmless {
                found.note(repo, &key, &lower, &value, class, &mut said);
            }
        }
        if !said.is_empty() {
            let name = file.strip_prefix(&repo.common).map_or_else(|_| file.display().to_string(), |name| name.display().to_string());
            found.text.push_str(&format!("# {name}\n{said}"));
        }
    }
    let mut said = String::new();
    for name in without {
        match git_keys::class("remote.x.url", &name) {
            Class::Harmless => {}
            class => found.note(repo, &no_address(&name), "remote.x.url", &name, class, &mut said),
        }
    }
    if !said.is_empty() {
        found.text.push_str(&format!("# remotes\n{said}"));
    }
    // A program of the person's that goes by the repository's settings counts as the repository's.
    if lfs {
        found.filters.insert("lfs".into());
    }
    if strangers {
        found.filters.extend(persons);
    }
    found.places(repo);
    let hooks = repo.common.join("hooks");
    seen.push((hooks.clone(), stamp(&hooks)));
    // Git runs a hook by its name, also from a folder that does not show its list.
    let mut names = match std::fs::read_dir(&hooks).and_then(|list| list.map(|entry| Ok(entry?.path())).collect::<std::io::Result<Vec<_>>>()) {
        Ok(names) => names,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound && std::fs::symlink_metadata(&hooks).is_err() => Vec::new(),
        Err(error) => {
            found.problem = Some(format!("The folder {} could not be listed ({error}).", hooks.display()));
            Vec::new()
        }
    };
    names.sort();
    for path in names {
        let name = path.file_name().unwrap_or_default().to_string_lossy().into_owned();
        // Git takes only whole names, such as `pre-commit`.
        if name.ends_with(".sample") || path.is_dir() {
            continue;
        }
        seen.push((path.clone(), stamp(&path)));
        let said = match std::fs::metadata(&path) {
            // A link that leads nowhere, or a pipe: nothing is opened.
            Err(_) => "(leads to nothing now)".to_string(),
            Ok(meta) if !meta.is_file() => "(is no file)".to_string(),
            Ok(meta) if meta.len() > MAX_HOOK => match project_files::file_digest(&path) {
                Ok(digest) => format!("({} bytes, sha256 {digest})", meta.len()),
                Err(error) => {
                    found.problem = Some(format!("The hook {name} could not be read ({error})."));
                    continue;
                }
            },
            Ok(_) => match std::fs::read(&path) {
                Ok(bytes) if std::str::from_utf8(&bytes).is_ok_and(|text| stock_hook(&name, text)) => continue,
                Ok(bytes) => project_files::legible(&bytes),
                Err(error) => {
                    found.problem = Some(format!("The hook {name} could not be read ({error})."));
                    continue;
                }
            },
        };
        found.guide.push(format!("Git runs the hook “{name}” by itself. Scripts that it starts are not shown here."));
        found.text.push_str(&format!("# hooks/{name}\n{}\n", said.trim_end_matches('\n')));
    }
    (found, seen)
}

/// The remotes that have an address, and those that are named without one: Git takes the name for the address then. An empty
/// address removes the ones before it. `entries` is all that was read, also what does not count now; `used` is what Git goes by.
fn remotes_of(entries: &[(String, String)], used: &[(String, String)]) -> (BTreeSet<String>, BTreeSet<String>) {
    let mut named = BTreeSet::new();
    let mut with = BTreeSet::new();
    let mut emptied = BTreeSet::new();
    for (key, value) in entries {
        if key.eq_ignore_ascii_case("extensions.partialclone") {
            named.insert(value.clone());
        }
        let Some((name, last)) = key.strip_prefix("remote.").and_then(|rest| rest.rsplit_once('.')) else { continue };
        named.insert(name.to_string());
        if last.eq_ignore_ascii_case("url") {
            if value.is_empty() {
                emptied.insert(name.to_string());
            } else if used.contains(&(key.clone(), value.clone())) {
                with.insert(name.to_string());
            }
        }
    }
    let with: BTreeSet<_> = with.difference(&emptied).cloned().collect();
    let without = named.difference(&with).cloned().collect();
    (with, without)
}

impl Settings {
    /// What Git reads has to be among what was read here.
    fn compare(&mut self, repo: &Repo) -> Option<Answer> {
        // Such an old Git cannot say it.
        // And Git would wait for ever at a pipe, which is a problem already.
        if self.problem.is_some() || version(None).is_some_and(|version| version < [2, 26, 0]) {
            return None;
        }
        match answer(repo) {
            Ok(answer) => {
                if let Some((key, _)) = answer.own.iter().find(|entry| !self.entries.contains(entry)) {
                    self.problem = Some(format!("Git reads the setting {key:?} from a place that could not be looked at."));
                }
                Some(answer)
            }
            // Git takes a damaged one for no repository, and runs nothing for it.
            Err(_) if !looks_like_git_dir(&repo.git, &repo.common) => None,
            Err(why) => {
                self.problem.get_or_insert(format!("Git could not say which settings it reads ({why})."));
                None
            }
        }
    }

    /// Where the repository is, when it is not simply here, and links in it: Git writes to where they lead.
    fn places(&mut self, repo: &Repo) {
        let mut said = String::new();
        let dot_git = repo.top.join(".git");
        let own = repo.top == repo.git || (repo.git == repo.common && real(&repo.top).is_some_and(|top| top.join(".git") == repo.git));
        if !own && !names_back(&repo.top, &repo.git, &repo.common) {
            said.push_str(&format!("{} -> {}\n", dot_git.display(), repo.common.display()));
            self.unusual.push(format!("This folder uses the repository in {}. What is committed here goes there.", repo.common.display()));
        }
        match git_harden::links_in(&repo.git, &repo.common) {
            Ok(links) => {
                for (link, to) in links {
                    said.push_str(&format!("{link} -> {to}\n"));
                    self.unusual.push(format!("“{link}” in the repository’s folder is a link. Git writes to {to}."));
                }
            }
            Err(why) => self.problem = Some(why),
        }
        if !said.is_empty() {
            self.leads_out = true;
            self.text.push_str(&format!("# links\n{said}"));
        }
        // Before `config` held them, addresses were in files of these folders. Git still reads them for a remote without a URL.
        for folder in ["remotes", "branches"] {
            let dir = repo.common.join(folder);
            let mut names = match std::fs::read_dir(&dir).and_then(|list| list.map(|entry| Ok(entry?.path())).collect::<std::io::Result<Vec<_>>>()) {
                Ok(names) => names,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
                Err(error) => {
                    self.problem = Some(format!("The folder {} could not be listed ({error}).", dir.display()));
                    continue;
                }
            };
            names.sort();
            for path in names {
                let name = format!("{folder}/{}", path.file_name().unwrap_or_default().to_string_lossy());
                let bytes = match std::fs::metadata(&path) {
                    Ok(meta) if meta.is_file() && meta.len() <= MAX_HOOK => std::fs::read(&path).map_err(|error| error.to_string()),
                    Ok(_) => Err("it is no small file".into()),
                    Err(error) => Err(error.to_string()),
                };
                match bytes {
                    Ok(bytes) => {
                        self.more_than_hooks = true;
                        self.guide.push(format!("Git takes addresses from the old file “{name}”. An address can start a program."));
                        self.text.push_str(&format!("# {name}\n{}\n", project_files::legible(&bytes).trim_end_matches('\n')));
                    }
                    Err(why) => self.problem = Some(format!("The file {name} could not be read ({why}).")),
                }
            }
        }
    }

    fn note(&mut self, repo: &Repo, key: &str, lower: &str, value: &str, class: Class, said: &mut String) {
        if class == Class::Local {
            return self.addresses.push((key.to_string(), value.to_string()));
        }
        // Git writes this for a submodule or a worktree. It counts only when it leads out of the folder.
        if lower == "core.worktree" {
            let own = if repo.git == repo.common { real(&repo.git.join(value)).is_some_and(|dir| dir == repo.top) } else { names_back(&repo.top, &repo.git, &repo.common) };
            if own {
                return;
            }
            self.elsewhere = true;
        }
        let middle = |prefix: &str| Some(key.get(prefix.len()..key.rfind('.')?)?.to_string());
        self.more_than_hooks |= lower != "core.hookspath";
        if lower.starts_with("filter.") {
            self.filters.extend(middle("filter."));
        } else if lower.starts_with("hook.") {
            self.hooks.extend(middle("hook."));
        }
        // Bytes that are no text were replaced, so Git could not be given this name to switch it off.
        if key.contains('\u{fffd}') {
            self.problem = Some("The name of a setting is not valid text.".into());
        }
        said.push_str(&format!("{key} = {value}\n"));
        let unusual = match class {
            _ if lower == "core.worktree" => Some(format!("The files of this repository are in another folder: {value}")),
            Class::Include => {
                self.elsewhere = true;
                Some(format!("More settings are in another file, which Git reads each time: {value}"))
            }
            Class::Lfs => Some(format!("A setting for Git LFS: {key} = {value}")),
            _ if lower.ends_with(".proxy") => Some(format!("Git sends what it fetches and pushes through another server: {key} = {value}")),
            Class::Other => Some(format!("An unusual setting: {key} = {value}")),
            Class::Unknown => Some(format!("Ante does not know this setting: {key} = {value}")),
            _ => None,
        };
        if let Some(line) = unusual {
            return self.unusual.push(line);
        }
        self.guide.push(match lower {
            "core.hookspath" => format!("Git runs the programs in the folder “{value}” by itself. They are not shown here."),
            _ if lower.starts_with("filter.") => format!("Git runs this for files it compares, stages or checks out: {value}"),
            _ => format!("Starts a program: {key} = {value}"),
        });
    }

    fn finding(&self) -> Option<Finding> {
        if self.text.is_empty() && self.problem.is_none() {
            return None;
        }
        // One that is not shown whole is never the one that was allowed.
        let kind = if self.guide.is_empty() { NO_PROGRAM } else { DIGEST };
        let digest = format!("{kind}{}", project_files::sha(self.text.as_bytes()));
        let path = self.config.display().to_string();
        Some(match &self.problem {
            Some(why) => Finding { path, digest: format!("{digest}?"), allows: vec![why.clone()], text: None, parts: 0, added: None },
            None => project_files::shown(path, digest, self.guide.iter().chain(&self.unusual).cloned().collect(), &self.text),
        })
    }
}

impl Settings {
    /// The question before Git goes to one of them, on its own: it would come too often to be read at a commit.
    fn address_finding(&self) -> Option<Finding> {
        if self.addresses.is_empty() {
            return None;
        }
        let text: String = self.addresses.iter().map(|(key, value)| format!("{key} = {value}\n")).collect();
        let says = self.addresses.iter().map(|(key, value)| format!("{key} is a folder on this Mac. Git runs the hooks of the repository in it: {value}"));
        let path = format!("{} (addresses)", self.config.display());
        Some(project_files::shown(path, format!("{ADDRESSES}{}", project_files::sha(text.as_bytes())), says.collect(), &text))
    }
}

/// Starts the digest of these findings: they stand for a list, not for the bytes of the file they name.
pub(crate) const DIGEST: &str = "git:";
/// The same, when nothing in it is known to start a program. The window words its question by it.
const NO_PROGRAM: &str = "git:unusual:";
/// Asked about only before a fetch, a pull, a push or a sync.
pub(crate) const ADDRESSES: &str = "git:address:";

/// The same, for where Git itself says that it would go (`goes_elsewhere`).
pub(crate) const GOES: &str = "git:address:goes:";

type Kept = HashMap<Repo, (Stamps, Arc<Settings>)>;
static KEPT: LazyLock<Mutex<Kept>> = LazyLock::new(Default::default);

/// What was read before, if all files that count are the same, there or not. Only for reading: what may run them reads anew.
fn kept(repo: &Repo) -> Option<Arc<Settings>> {
    let kept = KEPT.lock().unwrap_or_else(|e| e.into_inner());
    let (stamps, settings) = kept.get(repo)?;
    stamps.iter().all(|(path, seen)| stamp(path) == *seen).then(|| settings.clone())
}

fn read_and_keep(repo: &Repo) -> Arc<Settings> {
    let (settings, stamps) = read(repo);
    let settings = Arc::new(settings);
    let mut kept = KEPT.lock().unwrap_or_else(|e| e.into_inner());
    if kept.len() > 200 {
        kept.clear();
    }
    kept.insert(repo.clone(), (stamps, settings.clone()));
    settings
}

/// All that can be asked about in a project's repository.
pub(crate) fn findings(workdir: &Path) -> Vec<Finding> {
    all_settings(workdir, true).iter().flat_map(|settings| [settings.finding(), settings.address_finding()]).flatten().collect()
}

/// What Git says to a question about its settings. `None` when it has no answer.
fn ask_git(repo: &Repo, args: &[&str]) -> Result<Option<String>, String> {
    // git-contain: exempt (names the addresses, and starts and connects to nothing)
    let mut cmd = Command::new("git");
    crate::hide_window_console(&mut cmd);
    git_harden::harden(&mut cmd, false);
    cmd.current_dir("/").arg("--git-dir").arg(&repo.git).args(args);
    crate::disclaim::apply(&mut cmd);
    let output = cmd.output().map_err(|error| error.to_string())?;
    Ok(output.status.success().then(|| String::from_utf8_lossy(&output.stdout).into_owned()))
}

/// Asks Git where it would go from `root`: every remote with its addresses, after all rewriting (`url.*.insteadOf`), and what
/// this branch names. It connects to nothing. This does not depend on how the settings were read here.
fn goes_to(repo: &Repo) -> Result<Goes, String> {
    let ask = |args: &[&str]| ask_git(repo, args);
    let listed = ask(&["remote", "-v"])?.ok_or("Git could not say where it would go, so nothing was sent or fetched.")?;
    let mut out: Vec<(String, String)> = Vec::new();
    for line in listed.lines() {
        let Some((name, rest)) = line.split_once('\t') else { continue };
        // `address (fetch) [blob:none]`. Nothing there: the name is the address.
        let address = [" (fetch)", " (push)"].iter().find_map(|kind| rest.rfind(kind)).map_or(rest, |at| &rest[..at]);
        out.push((name.into(), if address.is_empty() { name } else { address }.into()));
    }
    let remotes: BTreeSet<String> = out.iter().map(|(name, _)| name.clone()).collect();
    let mut more = Vec::new();
    // Not with `--short`: beside a tag of the same name that answers `heads/name`.
    if let Some(branch) = ask(&["symbolic-ref", "-q", "HEAD"])?.as_deref().and_then(|name| name.trim_end().strip_prefix("refs/heads/")) {
        more.extend([PUSH_REMOTE, REMOTE].map(|last| (last, format!("branch.{branch}.{last}"))));
    }
    more.push((PUSH_DEFAULT, "remote.pushDefault".into()));
    let mut named = Vec::new();
    for (kind, key) in more {
        let Some(name) = ask(&["config", "--get", &key])? else { continue };
        let name = name.trim_end_matches('\n');
        if !name.is_empty() {
            named.push((kind, name.to_string()));
        }
        if name.is_empty() || out.iter().any(|(known, _)| known == name) {
            continue;
        }
        let address = ask(&["ls-remote", "--get-url", "--", name])?.unwrap_or_else(|| name.into());
        out.push((name.into(), address.trim_end_matches('\n').into()));
    }
    out.sort();
    out.dedup();
    Ok(Goes { places: out, remotes, named })
}

struct Goes {
    /// Every name with its addresses.
    places: Vec<(String, String)>,
    /// The names that are remotes of this repository.
    remotes: BTreeSet<String>,
    /// Which setting names a remote, and the name. It need not be one of this repository: a global setting is for all.
    named: Vec<(&'static str, String)>,
}

const PUSH_REMOTE: &str = "pushRemote";
const PUSH_DEFAULT: &str = "pushDefault";
const REMOTE: &str = "remote";

/// The name among the settings that a command goes to when it is given none, in Git's own order.
fn name_from_settings<'a>(args: &[&str], named: &'a [(&'static str, String)]) -> Option<&'a str> {
    let order: &[&str] = if after(args).0 == "push" { &[PUSH_REMOTE, PUSH_DEFAULT, REMOTE] } else { &[REMOTE] };
    order.iter().find_map(|kind| named.iter().find(|(is, _)| is == kind)).map(|(_, name)| name.as_str())
}

/// How a remote without an address is listed among the addresses. Git takes its name for one.
fn no_address(name: &str) -> String {
    format!("remote {name:?} without an address")
}

/// The question about addresses that Git would go to and that are neither on another computer nor among the settings, which
/// were asked about on their own.
fn goes_elsewhere(repo: &Repo, places: &[(String, String)]) -> Option<(Finding, String)> {
    let settings = kept(repo).unwrap_or_else(|| read_and_keep(repo));
    #[cfg(test)]
    let settings = if NOTHING_READ.get() { Arc::new(Settings { config: settings.config.clone(), ..Settings::default() }) } else { settings };
    // Only what was asked about for this remote itself. That a branch names it, or that another remote has the address, says nothing.
    let known = |name: &str, address: &str| {
        address == "." || git_keys::is_remote_url(address) || settings.addresses.iter().any(|(key, value)| {
            let own = key.rsplit_once('.').is_some_and(|(remote, last)| {
                remote.split_once('.').is_some_and(|(kind, of)| kind.eq_ignore_ascii_case("remote") && of == name) && ["url", "pushurl"].iter().any(|one| last.eq_ignore_ascii_case(one))
            });
            value == address && (own || *key == no_address(name))
        })
    };
    let odd: Vec<_> = places.iter().filter(|(name, address)| !known(name, address)).collect();
    if odd.is_empty() {
        return None;
    }
    let text: String = odd.iter().map(|(name, address)| format!("{name} -> {address}\n")).collect();
    let says = odd.iter().map(|(name, address)| format!("For the remote “{name}” Git goes to {address}. That can start a program."));
    let path = format!("{} (where Git goes)", settings.config.display());
    Some((project_files::shown(path, format!("{GOES}{}", project_files::sha(text.as_bytes())), says.collect(), &text), text))
}

/// The second line before a fetch, a pull or a push: Git is asked where it would go.
pub(crate) fn check_where_it_goes(root: &Path, args: &[&str], app_data: Option<&Path>) -> Result<(), String> {
    // Not a repository: Git says so itself.
    let Some(repo) = search(root).0.pop() else { return Ok(()) };
    let Goes { places, remotes, named } = goes_to(&repo)?;
    let target = named_remote(args).or_else(|| name_from_settings(args, &named));
    // A name that only a setting has, and that this command does not go to, is no reason to ask.
    let reached: Vec<_> = places.iter().filter(|(name, _)| remotes.contains(name) || target == Some(name.as_str())).cloned().collect();
    // All of them are in the question: the answer is looked up without the command.
    if let Some((finding, _)) = goes_elsewhere(&repo, &reached).and_then(|_| goes_elsewhere(&repo, &places)) {
        let store = app_data.map(|data| project_files::load(&project_files::store_file(data))).unwrap_or_default();
        let open = project_files::unallowed(&store, vec![finding]);
        if !open.is_empty() {
            return Err(project_files::refusal(&real(root).unwrap_or_else(|| root.to_path_buf()), open));
        }
    }
    // Without a remote to go to Git takes the word itself, such as `origin`, for a folder.
    let known = |name: &str| name == "." || git_keys::is_remote_url(name) || remotes.contains(name) || reached.iter().any(|(asked, _)| asked == name);
    match named_remote(args) {
        Some(name) if !known(name) => Err(format!("There is no remote called “{name}” here.")),
        Some(_) => Ok(()),
        None if reached.is_empty() => Err("This repository has no remote.".into()),
        // Named by a setting, or the one that Git takes when nothing is named. Newer versions also take the only one there is.
        None if target.is_some() || remotes.contains("origin") || after(args).1.contains(&"--all") || only_one(&repo, &places, &remotes) => Ok(()),
        None => Err("This branch does not say which remote it belongs to, and there is none called “origin”. Choose one with `git branch --set-upstream-to` in a terminal.".into()),
    }
}

/// A phone turn can write every branch of its project, and move or remove them. So a push from there sends one, which is named,
/// and none where the person's own settings would send or delete others.
pub(crate) fn sends_one_branch(repo: &Repo, args: &[&str]) -> Result<(), String> {
    let (_, rest) = after(args);
    let one = |spec: &str| spec.split_once(':').is_some_and(|(from, to)| [from, to].iter().all(|name| name.starts_with("refs/heads/") && !name.contains(['*', '^', '~', ':'])));
    let [remote, spec] = rest else { return Err("In a project that a phone session has used, Ante pushes one branch, by its full name.".into()) };
    if remote.starts_with('-') || !one(spec) {
        return Err("In a project that a phone session has used, Ante pushes one branch, by its full name.".into());
    }
    let set = |key: &str| ask_git(repo, &["config", "--get-all", key]);
    for last in ["mirror", "push"] {
        let key = format!("remote.{remote}.{last}");
        if set(&key)?.is_some_and(|value| last == "push" || value.lines().last().is_some_and(|value| !matches!(value.to_ascii_lowercase().as_str(), "false" | "no" | "off" | "0" | ""))) {
            return Err(format!("Your Git settings say that a push to “{remote}” also sends other branches, or deletes them there ({key}). A phone session has used this project and can have changed those, so nothing was pushed. Run `git push` in a terminal."));
        }
    }
    Ok(())
}

/// The folders of this Mac that a fetch or a push goes to. An error when a phone turn may write in one, or could have put a
/// link on the way to it: a push would write where the link leads, and start the hooks that lie there. Such a folder can
/// change at any time, so it is not looked at, but refused.
pub(crate) fn folders_gone_to(repo: &Repo, args: &[&str], phone: &crate::phone_places::Places) -> Result<Vec<PathBuf>, String> {
    let root = &repo.top;
    let Goes { places, named, .. } = goes_to(repo)?;
    let given = named_remote(args);
    // Without a name Git takes `origin`. Only when there is none, all of them count: it may be the only one.
    let target = given.or_else(|| name_from_settings(args, &named)).or(Some("origin"));
    let (sub, rest) = after(args);
    let every = sub == "fetch" && given.is_none() && ask_git(repo, &["config", "--type=bool", "--get", "fetch.all"])?.is_some_and(|value| value.trim() == "true");
    let to_all = every || rest.contains(&"--all") || !places.iter().any(|(name, _)| Some(name.as_str()) == target);
    let mut folders = Vec::new();
    for (name, address) in places.iter().filter(|(name, address)| (to_all || Some(name.as_str()) == target) && address != "." && !git_keys::is_remote_url(address)) {
        let mut found = None;
        for folder in meant_by(root, address) {
            // An error for a link that a phone turn could have made.
            let real = phone.real(&folder).ok();
            // Where the folder would be: it may be put there at any time.
            let place = folder.parent().and_then(|dir| std::fs::canonicalize(dir).ok()).zip(folder.file_name()).map(|(dir, last)| dir.join(last)).unwrap_or(folder);
            if real.as_ref().is_none_or(|real| real.as_deref().is_some_and(|real| phone.within(real))) || phone.within(&place) {
                return Err(format!("The remote “{name}” is {address}, a folder that a phone session may have changed. Git would start programs that lie there, so nothing was sent or fetched. Use Git in a terminal, or move the folder out of the project."));
            }
            found = found.or(real.flatten().filter(|dir| dir.join("HEAD").is_file() || std::fs::symlink_metadata(dir.join(".git")).is_ok()));
        }
        folders.extend(found);
    }
    Ok(folders)
}

/// The folders that an address can mean, in the order in which Git tries them (`enter_repo`, `url_decode`).
fn meant_by(root: &Path, address: &str) -> Vec<PathBuf> {
    let path = match address.strip_prefix("file://") {
        // A name of a computer there is a folder to Git.
        Some(rest) => {
            let mut bytes = if rest.starts_with('/') { rest.to_string() } else { format!("//{rest}") }.into_bytes();
            let mut at = 0;
            while at + 2 < bytes.len() {
                let code = (bytes[at] == b'%').then(|| std::str::from_utf8(&bytes[at + 1..at + 3]).ok()).flatten().filter(|two| two.bytes().all(|b| b.is_ascii_hexdigit()));
                if let Some(byte) = code.and_then(|two| u8::from_str_radix(two, 16).ok()).filter(|byte| *byte != 0) {
                    bytes.splice(at..at + 3, [byte]);
                }
                at += 1;
            }
            PathBuf::from(String::from_utf8_lossy(&bytes).into_owned())
        }
        None => match address.strip_prefix("~/") {
            Some(rest) => PathBuf::from(crate::dirs_home().unwrap_or_default()).join(rest),
            None => root.join(address),
        },
    };
    let mut longer = path.clone().into_os_string();
    if longer.as_encoded_bytes().ends_with(b"/") {
        return vec![path];
    }
    longer.push(".git");
    vec![path, longer.into()]
}

/// The settings whose value starts a program for a fetch, a push or `gh`.
fn starts_a_program(key: &str) -> bool {
    matches!(key, "core.sshcommand" | "core.askpass" | "core.gitproxy" | "core.alternaterefscommand" | "gpg.program" | "gpg.ssh.defaultkeycommand")
        || [("credential.", "helper"), ("remote.", ".uploadpack"), ("remote.", ".receivepack"), ("gpg.", ".program"), ("lfs.customtransfer.", ".path"), ("lfs.extension.", ".clean")]
            .iter()
            .any(|(start, end)| key.starts_with(start) && key.ends_with(end))
}

/// Before a command that has the network and reads everything: no settings file and no program that a phone turn may write has a
/// say in it. The question about settings goes by their content, and that could change between the look and the command.
pub(crate) fn no_phone_steers(repo: &Repo, phone: &crate::phone_places::Places) -> Result<(), String> {
    let listed = ask_git(repo, &["config", "--list", "--includes", "--show-scope", "--show-origin", "-z"])?.ok_or("The settings of Git could not be read, so nothing was sent or fetched.")?;
    none_of_a_phone(repo, &listed, phone)
}

/// The files that a line for the shell can mean, and whether each is one for sure: a whole path, or the program itself. Another
/// word can be a path or just a word, so it counts when there is such a file.
fn files_in(line: &str, home: &Path, top: &Path) -> Vec<(PathBuf, bool)> {
    let mut out = Vec::new();
    // Lines in the line: what the shell runs for its output, and a script that is given as one word.
    let mut inner = Vec::new();
    let mut add = |word: &str, program: bool| {
        let word = ["$HOME/", "${HOME}/", "~/"].iter().find_map(|start| word.strip_prefix(start)).map_or_else(|| word.to_string(), |rest| home.join(rest).to_string_lossy().into_owned());
        // An address, or a name that the shell looks up in PATH.
        if word.is_empty() || word.contains("://") || (program && !word.contains('/')) {
            return;
        }
        out.push((top.join(&word), program || word.starts_with('/')));
    };
    let shell = line.strip_prefix('!');
    let line = shell.unwrap_or(line);
    // All of it can be one path with a space in it.
    if line.starts_with(['/', '~']) || line.contains(' ') {
        add(line, false);
    }
    let (mut word, mut quote, mut program, mut begun) = (String::new(), None, true, false);
    let mut chars = line.chars().chain([' ']);
    while let Some(c) = chars.next() {
        match (quote, c) {
            (None | Some('"'), '\\') => word.extend(chars.next()),
            (Some(open), c) if c == open => quote = None,
            (None, '\'' | '"') => (quote, begun) = (Some(c), true),
            (None, c) if c.is_whitespace() || ";|&()<>`".contains(c) => {
                if begun || !word.is_empty() {
                    let runs = word.split("$(").skip(1).map(|line| line.trim_end_matches(')')).chain(word.split('`').skip(1));
                    inner.extend(runs.map(|line| (line.to_string(), true)));
                    if word.contains(char::is_whitespace) {
                        inner.push((word.clone(), false));
                    }
                    let set = word.split_once('=').filter(|(name, _)| !name.is_empty() && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_'));
                    if let Some((_, value)) = set {
                        add(value, false);
                    } else if word.starts_with('-') {
                        // `-F/dev/null`, `--file=x`, `-oIdentityFile=x`
                        add(word.get(2..).unwrap_or_default(), false);
                        add(word.split_once('=').map_or("", |(_, value)| value), false);
                    } else {
                        add(&word, program);
                    }
                    // What sets a variable, or only opens a block, stands before the program.
                    program = program && (set.is_some() || matches!(word.as_str(), "{" | "!" | "exec" | "then" | "do" | "else"));
                }
                program |= !c.is_whitespace() && !"<>".contains(c);
                (word, begun) = (String::new(), false);
            }
            (_, c) => word.push(c),
        }
    }
    for (line, sure) in inner {
        out.extend(files_in(&line, home, top).into_iter().map(|(file, program)| (file, program && sure)));
    }
    out
}

/// `listed`: what `git config --list --show-scope --show-origin -z` says.
fn none_of_a_phone(repo: &Repo, listed: &str, phone: &crate::phone_places::Places) -> Result<(), String> {
    let home = PathBuf::from(crate::dirs_home().unwrap_or_default());
    // It need not be there yet.
    let real = |path: &Path| path.ancestors().find_map(|dir| {
        let rest = path.strip_prefix(dir).ok()?;
        let found = std::fs::canonicalize(dir).ok()?;
        (!rest.components().any(|part| part == std::path::Component::ParentDir)).then(|| found.join(rest))
    });
    let phones = |path: &Path| phone.real(path).is_err() || real(path).is_none_or(|real| phone.within(&real));
    let own: Vec<_> = [&repo.git, &repo.common].iter().flat_map(|dir| ["config", "config.worktree"].map(|name| real(&dir.join(name)))).flatten().collect();
    let refused = |what: String| Err(format!("{what}, which a phone session may have changed, so nothing was sent or fetched. Move it out of the project and change the setting, or use Git in a terminal here."));
    for entry in listed.split('\0').collect::<Vec<_>>().chunks_exact(3) {
        let (key, value) = entry[2].split_once('\n').unwrap_or((entry[2], ""));
        let Some(from) = entry[1].strip_prefix("file:") else { continue };
        let from = if Path::new(from).is_absolute() { PathBuf::from(from) } else { repo.git.join(from) };
        // The person's own settings can be a link to one, as with a folder of dotfiles.
        if !real(&from).is_some_and(|file| own.contains(&file)) && phones(&from) {
            return refused(format!("Git takes settings from {}", from.display()));
        }
        let at = |base: &Path, path: &str| match path.strip_prefix("~/") {
            Some(rest) => home.join(rest),
            None => base.join(path),
        };
        if key == "include.path" || (key.starts_with("includeif.") && key.ends_with(".path")) {
            if phones(&at(from.parent().unwrap_or(Path::new("/")), value)) {
                return refused(format!("The settings of Git include {value}"));
            }
        } else if starts_a_program(key) {
            for (file, sure) in files_in(value, &home, &repo.top) {
                if (sure || file.exists()) && phones(&file) {
                    return refused(format!("The setting {key} names {}", file.display()));
                }
            }
        }
    }
    Ok(())
}

/// The same for a listing that a test made: the settings of the person who runs it stay out of this.
#[cfg(test)]
pub(crate) fn steers_for_test(root: &Path, listed: &str) -> Result<(), String> {
    none_of_a_phone(&search(root).0.pop().unwrap(), listed, &crate::phone_places::Places::now())
}

/// Whether Git itself says that it takes the only remote there is.
fn only_one(repo: &Repo, places: &[(String, String)], remotes: &BTreeSet<String>) -> bool {
    remotes.len() == 1 && ask_git(repo, &["ls-remote", "--get-url"]).ok().flatten().is_some_and(|url| {
        places.iter().any(|(name, address)| remotes.contains(name) && address == url.trim_end_matches('\n'))
    })
}

/// The remote that a fetch, a pull or a push is given.
fn named_remote<'a>(args: &'a [&'a str]) -> Option<&'a str> {
    let mut rest = after(args).1.iter();
    while let Some(arg) = rest.next() {
        match *arg {
            "--" => return rest.next().copied(),
            "--depth" | "--deepen" => drop(rest.next()),
            arg if arg.starts_with('-') => {}
            arg => return Some(arg),
        }
    }
    None
}

/// For `project_files::allow`, and for the text of a long one.
pub(crate) fn going_finding(workdir: &Path) -> Option<(Finding, String)> {
    let repo = search(workdir).0.pop()?;
    goes_elsewhere(&repo, &goes_to(&repo).ok()?.places)
}

/// The text behind a finding of this kind, when it is too long to be shown at once.
pub(crate) fn text_of(workdir: &Path, digest: &str) -> Option<String> {
    if digest.starts_with(GOES) {
        return going_finding(workdir).filter(|(one, _)| one.digest == digest).map(|(_, text)| text);
    }
    all_settings(workdir, true).into_iter().find_map(|found| {
        if found.finding().is_some_and(|one| one.digest == digest) {
            return Some(found.text.clone());
        }
        found.address_finding().filter(|one| one.digest == digest)?;
        Some(found.addresses.iter().map(|(key, value)| format!("{key} = {value}\n")).collect())
    })
}

// ---- What reads and what asks.

/// Nothing but a look, or a change of a branch or reference that touches no file. None of these can be the first to hand
/// a file of the project to a program, once the settings are blank.
const READING: [&str; 27] = [
    "status", "diff", "diff-files", "diff-index", "diff-tree", "log", "show", "blame", "grep", "rev-parse", "rev-list",
    "merge-base", "for-each-ref", "show-ref", "ls-files", "ls-tree", "check-ignore", "check-attr", "check-ref-format",
    "cat-file", "hash-object", "config", "remote", "symbolic-ref", "update-ref", "branch", "version",
];
/// With an index of its own (`GIT_INDEX_FILE`) these leave the person's alone.
const PRIVATE_INDEX: [&str; 4] = ["read-tree", "add", "write-tree", "commit-tree"];

/// The words after the subcommand.
fn after<'a>(args: &'a [&'a str]) -> (&'a str, &'a [&'a str]) {
    let Some(sub) = git_harden::subcommand(args) else { return ("version", &[]) };
    let mut at = 0;
    while at < args.len() && args[at].starts_with('-') {
        at += if matches!(args[at], "-c" | "-C") { 2 } else { 1 };
    }
    (sub, args.get(at + 1..).unwrap_or(&[]))
}

/// `private`: it works on an index of its own.
pub(crate) fn reads_only(args: &[&str], private: bool) -> bool {
    let (sub, rest) = after(args);
    let first = rest.first().copied().unwrap_or_default();
    let has = |flag: &str| rest.iter().any(|arg| *arg == flag || arg.strip_prefix(flag).is_some_and(|more| more.starts_with('=')));
    match sub {
        "worktree" | "stash" => first == "list",
        "cat-file" => !has("--filters") && !has("--textconv"),
        // With a path the file goes through its filter.
        "hash-object" => has("--no-filters"),
        "config" => ["--get", "--get-all", "--get-regexp", "--list", "-l"].iter().any(|flag| has(flag)) || matches!(rest, [kind, name] if matches!(*kind, "--bool" | "--type=bool") && !name.starts_with('-')),
        "remote" => matches!(first, "" | "-v" | "get-url"),
        _ => READING.contains(&sub) || (private && PRIVATE_INDEX.contains(&sub)),
    }
}

/// What the person has not allowed as it is now.
#[derive(Default)]
pub(crate) struct Open {
    root: PathBuf,
    settings: Vec<Arc<Settings>>,
    findings: Vec<Finding>,
    /// The addresses that are a folder of this Mac were not allowed.
    addresses: Vec<Finding>,
}

impl Open {
    /// `root`: where Git is about to run.
    pub(crate) fn at(root: &Path, app_data: Option<&Path>, fresh: bool) -> Self {
        let mut open = Self { root: real(root).unwrap_or_else(|| root.to_path_buf()), ..Self::default() };
        let mut store = None;
        for settings in all_settings(root, fresh) {
            let (finding, addresses) = (settings.finding(), settings.address_finding());
            if finding.is_none() && addresses.is_none() {
                continue;
            }
            // Without a place for the record nothing was allowed.
            let store = store.get_or_insert_with(|| app_data.map(|data| project_files::load(&project_files::store_file(data))).unwrap_or_default());
            open.addresses.extend(project_files::unallowed(store, addresses.into_iter().collect()));
            let Some(finding) = finding else { continue };
            if let Some(finding) = project_files::unallowed(store, vec![finding]).pop() {
                open.findings.push(finding);
                open.settings.push(settings);
            }
        }
        open
    }

    /// For what goes to an address: these are part of the question.
    fn with_addresses(mut self) -> Self {
        self.findings.extend(self.addresses.iter().cloned());
        self
    }

    pub(crate) fn is_empty(&self) -> bool {
        self.findings.is_empty()
    }

    /// Something is off that would change what a file is for Git.
    pub(crate) fn filters(&self) -> bool {
        self.settings.iter().any(|found| !found.filters.is_empty() || found.problem.is_some())
    }

    fn leads_out(&self) -> bool {
        self.settings.iter().any(|found| found.leads_out)
    }

    fn more_than_hooks(&self) -> bool {
        self.settings.iter().any(|found| found.more_than_hooks || found.problem.is_some())
    }

    /// The question, as the error that the window knows.
    pub(crate) fn refusal(&self) -> String {
        project_files::refusal(&self.root, self.findings.clone())
    }

    /// What reading is given so that none of them runs. An error where Git could not be kept from it.
    pub(crate) fn blank(&self, path: Option<&std::ffi::OsStr>) -> Result<Vec<(String, String)>, String> {
        if self.settings.iter().any(|found| found.elsewhere || found.problem.is_some()) {
            return Err(self.refusal());
        }
        let mut out = Vec::new();
        for found in &self.settings {
            for name in &found.filters {
                out.extend(["clean", "smudge", "process"].map(|what| (format!("filter.{name}.{what}"), String::new())));
                out.push((format!("filter.{name}.required"), "false".into()));
            }
            if found.entries.iter().any(|(key, _)| key.eq_ignore_ascii_case("core.sshcommand")) {
                out.push(("core.sshCommand".into(), "ssh".into()));
            }
            // `core.hooksPath` does not switch these off.
            out.extend(found.hooks.iter().map(|name| (format!("hook.{name}.enabled"), "false".to_string())));
        }
        if !out.is_empty() && !version(path).is_some_and(takes_settings) {
            return Err(self.refusal());
        }
        Ok(out)
    }
}

/// What keeps a diff from starting a program of the repository, and at which place among `args` it goes.
pub(crate) fn without_programs(args: &[&str]) -> (usize, &'static [&'static str]) {
    let at = args.len() - after(args).1.len();
    let more: &[&str] = match after(args).0 {
        "diff" | "diff-files" | "diff-index" | "diff-tree" | "show" | "log" => &["--no-ext-diff", "--no-textconv"],
        "blame" | "grep" => &["--no-textconv"],
        _ => &[],
    };
    (at, more)
}

/// Before a command of Git goes on: what it has to be given, or the question.
pub(crate) fn gate(args: &[&str], open: &Open, private_index: bool, path: Option<&std::ffi::OsStr>) -> Result<Vec<(String, String)>, String> {
    if !open.addresses.is_empty() && !stays_here(args) && !reads_only(args, private_index) {
        let all = open.findings.iter().chain(&open.addresses).cloned().collect();
        return Err(project_files::refusal(&open.root, all));
    }
    if open.is_empty() {
        return Ok(Vec::new());
    }
    // With a filter off, a file would be recorded as it lies there: without its LFS pointer, or not encrypted.
    // Which name a file would have goes through its filter, and through nothing else.
    let hashes = git_harden::subcommand(args) == Some("hash-object") && !open.filters();
    if !hashes && !reads_only(args, private_index && !open.filters()) {
        return Err(open.refusal());
    }
    // These note something in the repository, which would land where a link leads.
    if open.leads_out() && (WRITES.contains(&git_harden::subcommand(args).unwrap_or_default()) || (hashes && args.contains(&"-w"))) {
        return Err(open.refusal());
    }
    open.blank(path)
}

/// Whether the settings are read anew for it. A link that was put there since would not be among what was read before.
pub(crate) fn needs_a_fresh_look(args: &[&str], private_index: bool) -> bool {
    !reads_only(args, private_index) || WRITES.contains(&git_harden::subcommand(args).unwrap_or_default())
}

/// Among what counts as reading.
const WRITES: [&str; 7] = ["update-ref", "symbolic-ref", "branch", "read-tree", "add", "write-tree", "commit-tree"];

/// `git diff` notes in the index what it saw, whatever `GIT_OPTIONAL_LOCKS` says (Git 2.54). Without the filters that would
/// be wrong, and `diff.autoRefreshIndex=false` would list every file that only has other times. So it gets a copy.
pub(crate) fn index_for_a_look(root: &Path) -> Option<PathBuf> {
    let index = search(root).0.pop()?.git.join("index");
    let dir = std::env::temp_dir().join("ante-look-index");
    let mut create = std::fs::DirBuilder::new();
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut create, 0o700);
    let _ = create.create(&dir);
    if !std::fs::symlink_metadata(&dir).ok()?.is_dir() {
        return None;
    }
    // Nobody waits for the end of a look to remove its copy: the next ones do. Git reads it whole at the start.
    let old = |path: &Path| std::fs::metadata(path).and_then(|meta| meta.modified()).is_ok_and(|at| at.elapsed().is_ok_and(|age| age.as_secs() > 20));
    for entry in std::fs::read_dir(&dir).ok()?.flatten().filter(|entry| old(&entry.path())) {
        let _ = std::fs::remove_file(entry.path());
    }
    let copy = dir.join(uuid::Uuid::new_v4().to_string());
    std::fs::write(&copy, std::fs::read(index).ok()?).ok()?;
    Some(copy)
}

/// For the start of what the person asked for, before any of it is done. Later calls would refuse as well, but by then
/// something may have been decided from what Git said without the settings.
pub(crate) fn ask_first(root: &Path) -> Result<(), String> {
    let open = Open::at(root, git_harden::context().map(|ctx| ctx.app_data).as_deref(), true);
    if open.is_empty() { Ok(()) } else { Err(open.refusal()) }
}

/// The same for what goes to another repository: fetch, pull, push and sync.
pub(crate) fn ask_first_to_connect(root: &Path) -> Result<(), String> {
    git_harden::within_reach(root, git_harden::Reach::Network)?;
    let open = Open::at(root, git_harden::context().map(|ctx| ctx.app_data).as_deref(), true).with_addresses();
    if open.is_empty() { Ok(()) } else { Err(open.refusal()) }
}

/// Changes something, but goes to no address: Git may not fetch what is missing for these (`may_fetch_missing`). What is not
/// named here counts as going to one.
fn stays_here(args: &[&str]) -> bool {
    const HERE: [&str; 24] = [
        "add", "apply", "update-index", "reset", "restore", "rm", "mv", "commit", "merge", "rebase", "cherry-pick", "revert", "checkout", "checkout-index",
        "switch", "stash", "worktree", "clean", "tag", "hash-object", "cat-file", "config", "init", "commit-tree",
    ];
    HERE.contains(&git_harden::subcommand(args).unwrap_or_default())
}

/// Without the question in it, where nobody can answer: in a log, or as the reason why something was left out.
pub(crate) fn in_words(error: String) -> String {
    if error.contains(project_files::REFUSAL_PREFIX) {
        "This project has Git settings that nobody has allowed yet.".into()
    } else {
        error
    }
}

/// Settings that say where Git connects, how, and with whose login. With one of them an ordinary address is not where the
/// person's token goes, and the question could not say so.
fn steers_a_connection(lower: &str) -> bool {
    ["http.", "https.", "credential.", "url.", "ssh.", "protocol."].iter().any(|start| lower.starts_with(start))
        || matches!(lower, "core.sshcommand" | "core.gitproxy" | "core.askpass")
        || (lower.starts_with("remote.") && [".proxy", ".proxyauthmethod", ".vcs", ".uploadpack"].iter().any(|end| lower.ends_with(end)))
}

/// Whether what is missing may be fetched: only with nothing left to allow but hooks, which are off for a look, only from
/// ordinary addresses, and never, whatever was allowed, where the repository steers the connection. What the person asked
/// for (`look` is false) may also take it from a folder of this Mac: they allowed that address by then.
/// None: no partial clone.
pub(crate) fn may_fetch_missing(root: &Path, open: &Open, look: bool) -> Option<bool> {
    // Git passes over a damaged one, and could take any of these.
    let each: Vec<bool> = search(root).0.iter().filter_map(|repo| may_fetch_for(repo, open, look)).collect();
    (!each.is_empty()).then(|| each.iter().all(|may| *may))
}

fn may_fetch_for(repo: &Repo, open: &Open, look: bool) -> Option<bool> {
    let settings = kept(repo).unwrap_or_else(|| read_and_keep(repo));
    let mut remotes = BTreeSet::new();
    let mut steered = false;
    for (key, value) in &settings.entries {
        let lower = key.to_ascii_lowercase();
        if lower == "extensions.partialclone" {
            remotes.insert(value.as_str());
        } else if let Some(end) = [".promisor", ".partialclonefilter"].iter().find(|end| lower.starts_with("remote.") && lower.ends_with(**end)) {
            // Git takes a remote with a filter for one that it can ask, too.
            remotes.insert(key.get("remote.".len()..key.len() - end.len()).unwrap_or_default());
        }
        steered |= steers_a_connection(&lower);
    }
    if remotes.is_empty() {
        return None;
    }
    let fine = |url: &str| git_harden::is_ordinary_url(url) || (!look && open.addresses.is_empty() && git_keys::class("remote.x.url", url) == Class::Local);
    // Without a URL git takes the name of the remote for one.
    let ordinary = remotes.iter().all(|name| {
        let key = format!("remote.{name}.url");
        let mut urls = settings.entries.iter().filter(|(at, _)| *at == key).map(|(_, url)| fine(url)).peekable();
        urls.peek().is_some() && settings.used.iter().any(|(at, _)| *at == key) && urls.all(|ordinary| ordinary)
    });
    Some(ordinary && !steered && !open.more_than_hooks())
}

// ---- Older versions of Git. The numbers are in SECURITY.md, with where they are from.

type Version = [u32; 3];

/// `GIT_CONFIG_COUNT`.
fn takes_settings(version: Version) -> bool {
    version >= [2, 31, 0]
}

/// `safe.bareRepository`.
fn asks_for_bare(version: Version) -> bool {
    version >= [2, 38, 0]
}

/// `GIT_NO_LAZY_FETCH`.
fn can_stop_fetching(version: Version) -> bool {
    let [major, minor, patch] = version;
    version >= [2, 45, 0] || (major == 2 && [(39, 4), (40, 2), (41, 1), (42, 2), (43, 4), (44, 1)].iter().any(|(at, from)| minor == *at && patch >= *from))
}

fn parse_version(text: &str) -> Option<Version> {
    let mut numbers = text.strip_prefix("git version ")?.split_whitespace().next()?.split('.').map(|part| part.parse().ok());
    Some([numbers.next()??, numbers.next()??, numbers.next().flatten().unwrap_or(0)])
}

/// The installed Git on this search path, asked once. None: it did not say.
fn version(path: Option<&std::ffi::OsStr>) -> Option<Version> {
    #[cfg(test)]
    if let Some(version) = TEST_VERSION.get() {
        return Some(version);
    }
    static KNOWN: Mutex<Vec<(Option<std::ffi::OsString>, Version)>> = Mutex::new(Vec::new());
    let mut known = KNOWN.lock().unwrap_or_else(|e| e.into_inner());
    if let Some((_, version)) = known.iter().find(|(at, _)| at.as_deref() == path) {
        return Some(*version);
    }
    // git-contain: exempt (version only)
    let mut cmd = Command::new("git");
    crate::hide_window_console(&mut cmd);
    git_harden::harden(&mut cmd, false);
    if let Some(path) = path {
        cmd.env("PATH", path);
    }
    cmd.current_dir("/").arg("version");
    crate::disclaim::apply(&mut cmd);
    let version = parse_version(&String::from_utf8_lossy(&cmd.output().ok()?.stdout))?;
    known.push((path.map(Into::into), version));
    Some(version)
}

#[cfg(test)]
thread_local! {
    pub(crate) static TEST_VERSION: std::cell::Cell<Option<Version>> = const { std::cell::Cell::new(None) };
}

/// What an older Git would do although it is told not to: fetch what is missing with programs that the repository names, or
/// take a folder for a repository because it looks like one.
pub(crate) fn refuse_old_git(root: &Path, fetches: Option<bool>, open: &Open, path: Option<&std::ffi::OsStr>) -> Result<(), String> {
    const UPDATE: &str = "Update Git (for Apple’s, the Command Line Tools in System Settings > General > Software Update), then try again.";
    if fetches == Some(false) && !version(path).is_some_and(can_stop_fetching) {
        return Err(if open.is_empty() { format!("This Git is too old to be kept from fetching for this partial clone by itself. {UPDATE}") } else { open.refusal() });
    }
    let Some(root) = real(root) else { return Ok(()) };
    let bare = root.ancestors().take_while(|dir| std::fs::symlink_metadata(dir.join(".git")).is_err()).find(|dir| looks_like_git_dir(dir, dir));
    match bare {
        Some(dir) if !version(path).is_some_and(asks_for_bare) => {
            Err(format!("{} looks like a repository without files of its own, and this Git is too old to ask about it. {UPDATE}", dir.display()))
        }
        _ => Ok(()),
    }
}

/// What the person has not allowed yet in these settings, for the line above the list of changes.
#[tauri::command(async)]
pub fn git_settings_pending(window: tauri::WebviewWindow, cwd: String) -> Result<Option<String>, String> {
    if !crate::window::is_workspace_window(window.label()) {
        return Err("Only workspace windows can check project files".into());
    }
    let open = Open::at(&crate::fs::expand_home(&cwd), git_harden::context().map(|ctx| ctx.app_data).as_deref(), false);
    Ok((!open.is_empty()).then(|| open.refusal()))
}

/// The filters that a look in `root` leaves out.
#[cfg(test)]
pub(crate) fn switched_off_for_test(root: &Path) -> Vec<String> {
    Open::at(root, None, true).blank(None).unwrap_or_default().into_iter().filter_map(|(key, _)| Some(key.strip_prefix("filter.")?.strip_suffix(".clean")?.to_string())).collect()
}

/// Allows what stands in `root` now, as the window does, and keeps the record for this thread. Gives its folder.
#[cfg(test)]
pub(crate) fn allow_for_test(root: &Path) -> PathBuf {
    let data = git_harden::TEST_CONTEXT.with_borrow_mut(|ctx| {
        ctx.get_or_insert_with(|| {
            let data = std::env::temp_dir().join(format!("ante-git-settings-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(&data).unwrap();
            git_harden::Ctx { app_data: real(&data).unwrap(), pairing: false }
        })
        .app_data
        .clone()
    });
    let text = Open::at(root, Some(&data), true).with_addresses();
    if !text.is_empty() {
        project_files::allow_refused(&project_files::store_file(&data), &text.refusal(), &data).unwrap();
    }
    data
}

#[cfg(test)]
thread_local! {
    static NOTHING_READ: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// As if the reading of the settings had overlooked everything.
#[cfg(test)]
pub(crate) fn without_what_was_read<T>(run: impl FnOnce() -> T) -> T {
    NOTHING_READ.set(true);
    let out = run();
    NOTHING_READ.set(false);
    out
}

#[cfg(test)]
pub(crate) fn agrees_for_test(root: &Path) -> Result<(), String> {
    assert!(dirs_unknown(root) || agreed(root, &[]).is_err(), "what was not found here is noticed");
    agreed(root, &search(root).0).map_err(|(_, why)| why)
}

/// The problem that is noticed when this key was overlooked.
#[cfg(test)]
pub(crate) fn problem_after_missing(root: &Path, key: &str) -> Option<String> {
    let repo = search(root).0.pop()?;
    let mut found = read(&repo).0;
    found.entries.retain(|(name, _)| !name.eq_ignore_ascii_case(key));
    found.compare(&repo);
    found.problem
}

#[cfg(test)]
fn dirs_unknown(root: &Path) -> bool {
    git_harden::dirs_of_git(root).is_err()
}

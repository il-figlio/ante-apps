//! What a setting of a repository can bring about. Not known to be harmless means that the person is asked: a list of what
//! is dangerous was found to have gaps in every review. The full list with its reasons is in docs/ante/log.md.

use crate::git_harden::dangerous_key;

/// Every setting that Git 2.54 documents (`git help -c`), one a line, with `*` for a part that is chosen freely.
const DOCUMENTED: &str = include_str!("git_keys.txt");

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) enum Class {
    /// Git and ordinary tools write it, and with this value it starts nothing and leads nowhere else.
    Harmless,
    /// Names another file with settings.
    Include,
    /// Starts a program, or hands Git's work to one.
    Program,
    /// The address of a folder on this Mac: a push there runs the hooks of the repository in it.
    Local,
    /// Git LFS reads it, and some of these name programs.
    Lfs,
    /// Git documents it, and it starts nothing by itself.
    Other,
    /// Git does not document it. A program that Git starts may read it.
    Unknown,
}

/// `key` in lower case, as `config_entries` gives it but for the name in the middle.
pub(crate) fn class(key: &str, value: &str) -> Class {
    if key == "include.path" || key.starts_with("include.") || key.starts_with("includeif.") {
        return Class::Include;
    }
    if harmless(key, value) {
        return Class::Harmless;
    }
    if dangerous_key(key, value) || names_a_helper(key, value) {
        return Class::Program;
    }
    if is_address(key) {
        return Class::Local;
    }
    if key.starts_with("lfs.") || (key.starts_with("remote.") && key.ends_with(".lfsurl")) {
        return Class::Lfs;
    }
    if documented(key) { Class::Other } else { Class::Unknown }
}

/// First part, the name in the middle if any, last part.
fn parts(key: &str) -> Option<(&str, Option<&str>, &str)> {
    let (first, rest) = key.split_once('.')?;
    Some(match rest.rsplit_once('.') {
        Some((middle, last)) => (first, Some(middle), last),
        None => (first, None, rest),
    })
}

fn documented(key: &str) -> bool {
    let Some((first, middle, last)) = parts(key) else { return false };
    let fits = |pattern: &str, text: &str| pattern == "*" || pattern == text;
    DOCUMENTED.lines().filter_map(parts).any(|(f, m, l)| {
        f == first
            && fits(l, last)
            && match (m, middle) {
                (Some(m), Some(middle)) => fits(m, middle),
                (None, None) => true,
                _ => false,
            }
    })
}

fn is_bool(value: &str) -> bool {
    matches!(value.to_ascii_lowercase().as_str(), "" | "true" | "false" | "yes" | "no" | "on" | "off" | "1" | "0")
}

fn is_number(value: &str) -> bool {
    !value.is_empty() && value.len() < 10 && value.bytes().all(|b| b.is_ascii_digit())
}

/// One word of letters, for a choice that Git or a tool has a fixed list for.
fn is_word(value: &str) -> bool {
    !value.is_empty() && value.bytes().all(|b| b.is_ascii_alphabetic())
}

/// A name that is no option and has nothing in it that could not be shown.
fn is_plain(value: &str) -> bool {
    !value.is_empty() && !value.starts_with('-') && !value.contains('\u{fffd}') && !value.chars().any(char::is_control)
}

/// An address on another computer, by what Git brings along itself. Any other `name://` starts a program `git-remote-name`,
/// and so does `name::`.
pub(crate) fn is_remote_url(url: &str) -> bool {
    if !is_plain(url) || url.contains(char::is_whitespace) {
        return false;
    }
    if let Some((scheme, rest)) = url.split_once("://") {
        return matches!(scheme, "https" | "http" | "ssh" | "git" | "git+ssh" | "ssh+git") && !rest.starts_with(['-', '/']) && !rest.is_empty();
    }
    // `host:path`. A single letter is a drive in Windows.
    url.split_once(':').is_some_and(|(host, path)| {
        host.len() > 1 && !host.contains('/') && !host.contains("@-") && !path.starts_with(':') && !path.is_empty()
    })
}

/// The settings that hold an address.
pub(crate) fn is_address(key: &str) -> bool {
    matches!(parts(key), Some(("remote", Some(_), "url" | "pushurl")) | Some(("submodule", Some(_), "url")))
        // Git takes what is not the name of a remote for an address.
        || takes_a_remote(key)
}

/// The settings that hold the name of a remote, or an address.
pub(crate) fn takes_a_remote(key: &str) -> bool {
    matches!(parts(key), Some(("branch", Some(_), "remote" | "pushremote")) | Some(("remote", None, "pushdefault")))
}

fn names_a_helper(key: &str, value: &str) -> bool {
    let odd = |url: &str| {
        let scheme = url.split_once("://").map(|(scheme, _)| scheme);
        url.starts_with('-')
            || url.split_once("::").is_some_and(|(name, _)| !name.contains(['/', '[']))
            || scheme.is_some_and(|scheme| !matches!(scheme, "https" | "http" | "ssh" | "git" | "git+ssh" | "ssh+git" | "file") && !scheme.contains('/'))
    };
    (is_address(key) && odd(value)) || key.strip_prefix("url.").is_some_and(odd)
}

/// `+refs/heads/*:refs/remotes/origin/*`: what is fetched stays among what is known of others.
fn is_fetch(value: &str) -> bool {
    let value = value.strip_prefix('+').unwrap_or(value);
    is_plain(value) && value.split_once(':').is_some_and(|(from, to)| !from.starts_with('-') && (to.starts_with("refs/remotes/") || to.starts_with("refs/tags/")))
}

fn harmless(key: &str, value: &str) -> bool {
    let Some((first, middle, last)) = parts(key) else { return false };
    match (first, middle, last) {
        // What Git writes itself.
        ("core", None, "repositoryformatversion") => matches!(value, "0" | "1"),
        ("core", None, "filemode" | "bare" | "ignorecase" | "precomposeunicode" | "symlinks" | "longpaths" | "sparsecheckout" | "sparsecheckoutcone") => is_bool(value),
        // Git's own service.
        ("core", None, "fsmonitor") => is_bool(value),
        ("core", None, "logallrefupdates") => is_bool(value) || value == "always",
        ("core", None, "autocrlf") => is_bool(value) || value == "input",
        ("core", None, "eol") => matches!(value, "lf" | "crlf" | "native"),
        ("core", None, "untrackedcache") => is_bool(value) || value == "keep",
        // No hooks at all.
        ("core", None, "hookspath") => value == "/dev/null",
        ("extensions", None, "worktreeconfig") => is_bool(value),
        ("extensions", None, "objectformat") => matches!(value, "sha1" | "sha256"),
        ("extensions", None, "refstorage") => matches!(value, "files" | "reftable"),
        ("index", None, "sparse") => is_bool(value),
        // A partial clone. Where it fetches from is looked at in `may_fetch_missing`.
        ("extensions", None, "partialclone") | ("remote", Some(_), "partialclonefilter") => is_plain(value),
        ("remote", Some(_), "promisor") => is_bool(value),
        // Remotes and branches.
        ("remote", Some(_), "url" | "pushurl") | ("submodule", Some(_), "url") => is_remote_url(value),
        ("remote", Some(_), "fetch") => is_fetch(value),
        ("remote", Some(_), "tagopt") => matches!(value, "--tags" | "--no-tags"),
        // The name of a remote is looked at with the others (`git_settings::read`).
        ("branch", Some(_), "remote" | "pushremote") | ("remote", None, "pushdefault") => value == "." || is_remote_url(value),
        ("branch", Some(_), "merge") => is_plain(value),
        ("branch", Some(_), "rebase") | ("pull", None, "rebase") => matches!(value, "true" | "false" | "merges"),
        ("pull" | "merge", None, "ff") => is_bool(value) || value == "only",
        ("push", None, "default") => matches!(value, "nothing" | "current" | "upstream" | "tracking" | "simple" | "matching"),
        ("push", None, "autosetupremote") | ("fetch", None, "prune") | ("rebase", None, "autostash") | ("rerere", None, "enabled") => is_bool(value),
        ("merge", None, "conflictstyle") => matches!(value, "merge" | "diff3" | "zdiff3"),
        ("submodule", Some(_), "active") => is_bool(value),
        ("submodule", Some(_), "update") => matches!(value, "checkout" | "merge" | "rebase" | "none"),
        // The person, and that they sign. Their own settings say with what.
        ("user", None, "name" | "email") => is_plain(value),
        ("commit" | "tag", None, "gpgsign") => is_bool(value),
        ("gc" | "maintenance", None, "auto") => is_bool(value) || is_number(value),
        ("maintenance", None, "strategy") => is_word(value),
        // Off in every call of the app, and only whether the person's own pager is used.
        ("log", None, "showsignature") | ("pager", None, _) => is_bool(value),
        // Notes that other tools leave, which Git does not read.
        ("branch", Some(_), "vscode-merge-base" | "github-pr-owner-number" | "gh-merge-base") => is_plain(value),
        ("branch", Some(_), last) if last.starts_with("gk-") => is_plain(value),
        ("remote", Some(_), "gh-resolved") => value == "base",
        // Git LFS, as `git lfs install --local` writes it. With another key of LFS open these are asked about too.
        ("filter", Some("lfs"), _) => !dangerous_key(key, value),
        ("lfs", None, "repositoryformatversion") => value == "0",
        ("lfs", Some(_), "access") => is_word(value),
        _ => false,
    }
}

#[cfg(test)]
#[path = "git_keys_tests.rs"]
mod tests;

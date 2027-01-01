//! A signed commit in a project that a phone turn may have changed. The key is out of reach in the sandbox, and it has to
//! stay so for everything that can start a filter or a hook. So the commit is made there without a signature, a second step
//! signs a copy of it (it reads the key, writes objects and starts no code of the project), and the branch is moved to that.

use std::path::{Path, PathBuf};

const KEYGEN: &str = "/usr/bin/ssh-keygen";
const ELSEWHERE: &str = "Commit in a terminal, or turn off signing for this project.";

/// What the signing step may use beside what Git needs.
#[derive(Clone, Debug, Default, PartialEq)]
pub(crate) struct Key {
    pub files: Vec<PathBuf>,
    pub agent: Option<PathBuf>,
}

/// `setting` asks for a key in the settings, `agent` is `SSH_AUTH_SOCK`. An error says why Ante does not sign here.
pub(crate) fn key(setting: impl Fn(&[&str]) -> Option<String>, agent: Option<PathBuf>) -> Result<Key, String> {
    let refused = |why: &str| Err(format!("A phone session has used this project, so Ante signs commits here only with an SSH key. {why} {ELSEWHERE}"));
    match setting(&["gpg.format"]).as_deref() {
        Some("ssh") => {}
        other => return refused(&format!("Your Git settings ask for {}.", other.unwrap_or("openpgp"))),
    }
    if let Some(program) = setting(&["--type=path", "gpg.ssh.program"]) {
        if program != "ssh-keygen" && Path::new(&program) != Path::new(KEYGEN) {
            return refused(&format!("Your Git settings sign with {program}."));
        }
    }
    let Some(named) = setting(&["user.signingKey"]) else { return refused("Your Git settings name no key (user.signingKey).") };
    let agent = agent.and_then(|path| std::fs::canonicalize(path).ok());
    if named.starts_with("key::") || named.starts_with("ssh-") {
        return if agent.is_some() { Ok(Key { files: Vec::new(), agent }) } else { refused("The key is in an SSH agent, and none is running.") };
    }
    let path = PathBuf::from(setting(&["--type=path", "user.signingKey"]).unwrap_or(named));
    if !path.is_absolute() {
        return refused("The key has to be named with its whole path.");
    }
    let private = if path.extension().is_some_and(|end| end == "pub") { path.with_extension("") } else { path };
    let mut public = private.clone().into_os_string();
    public.push(".pub");
    let mut files = Vec::new();
    for file in [private, PathBuf::from(public)] {
        // A link and what it leads to.
        files.extend(std::fs::canonicalize(&file).ok().filter(|real| *real != file));
        files.push(file);
    }
    Ok(Key { files, agent })
}

/// Runs Git in the project: its arguments, what it reads, and settings of its environment.
pub(crate) type Run<'a> = &'a dyn Fn(&[&str], Option<&[u8]>, &[(&str, &str)]) -> Result<Vec<u8>, String>;

/// `args` is a commit as the app makes it. Afterwards `HEAD` is a signed commit, or what it was.
pub(crate) fn commit(run: Run, args: &[&str]) -> Result<(), String> {
    let at = args.iter().position(|arg| *arg == "commit").ok_or("not a commit")?;
    let mut unsigned = args.to_vec();
    unsigned.insert(at + 1, "--no-gpg-sign");
    let head = || run(&["rev-parse", "--verify", "--quiet", "HEAD"], None, &[]).map(|out| String::from_utf8_lossy(&out).trim().to_string());
    let before = head().ok();
    run(&unsigned, None, &[])?;
    let made = head()?;
    let Err(why) = sign(run, &made) else { return Ok(()) };
    let back = match &before {
        Some(before) => run(&["update-ref", "-m", "commit: not signed", "HEAD", before, &made], None, &[]),
        None => run(&["update-ref", "-d", "HEAD", &made], None, &[]),
    };
    Err(match back {
        Ok(_) => why,
        Err(more) => format!("{why}\n\nThe commit is there without a signature, and could not be taken back: {more}"),
    })
}

fn sign(run: Run, made: &str) -> Result<(), String> {
    let raw = run(&["cat-file", "commit", made], None, &[])?;
    let end = raw.windows(2).position(|two| two == b"\n\n").ok_or("The commit cannot be read.")?;
    let head = std::str::from_utf8(&raw[..end]).map_err(|_| "The commit names its author in an encoding that Ante cannot sign.")?;
    let (mut tree, mut parents, mut author) = (None, Vec::new(), None);
    for line in head.lines() {
        match line.split_once(' ') {
            Some(("tree", id)) => tree = Some(id),
            Some(("parent", id)) => parents.push(id),
            Some(("author", who)) => author = Some(who),
            // Git writes these two again.
            Some(("committer" | "encoding", _)) => {}
            _ => return Err("The commit has something in it that Ante cannot repeat, so it was not signed.".into()),
        }
    }
    let odd = "The author of the commit cannot be read.";
    let (name, rest) = author.and_then(|who| who.split_once(" <")).ok_or(odd)?;
    let (mail, date) = rest.rsplit_once("> ").ok_or(odd)?;
    let mut args = vec!["commit-tree", "-S"];
    args.extend(parents.iter().flat_map(|id| ["-p", id]));
    args.extend(["-F", "-", tree.ok_or("The commit cannot be read.")?]);
    let date = format!("@{date}");
    let env = [("GIT_AUTHOR_NAME", name), ("GIT_AUTHOR_EMAIL", mail), ("GIT_AUTHOR_DATE", date.as_str())];
    let signed = run(&args, Some(&raw[end + 2..]), &env)?;
    let signed = String::from_utf8_lossy(&signed).trim().to_string();
    run(&["update-ref", "-m", "commit: signed", "HEAD", &signed, made], None, &[])?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_an_ssh_key_and_the_ssh_keygen_of_the_mac_are_taken() {
        let ask = |set: &'static [(&str, &str)]| move |key: &[&str]| set.iter().find(|(name, _)| Some(name) == key.last()).map(|(_, value)| value.to_string());
        let refused = |set, says: &str| {
            let error = key(ask(set), None).unwrap_err();
            assert!(error.contains(says) && error.contains("Commit in a terminal"), "{error}");
        };
        refused(&[], "openpgp");
        refused(&[("gpg.format", "x509")], "x509");
        refused(&[("gpg.format", "ssh")], "name no key");
        refused(&[("gpg.format", "ssh"), ("user.signingKey", "/k"), ("gpg.ssh.program", "/Applications/op-ssh-sign")], "op-ssh-sign");
        refused(&[("gpg.format", "ssh"), ("user.signingKey", "keys/k")], "whole path");
        refused(&[("gpg.format", "ssh"), ("user.signingKey", "ssh-ed25519 AAAA")], "none is running");
        for named in ["/no/such/k", "/no/such/k.pub"] {
            let set = move |key: &[&str]| match key.last() {
                Some(&"gpg.format") => Some("ssh".to_string()),
                Some(&"user.signingKey") => Some(named.to_string()),
                _ => None,
            };
            assert_eq!(key(set, None).unwrap().files, [PathBuf::from("/no/such/k"), PathBuf::from("/no/such/k.pub")]);
        }
    }
}

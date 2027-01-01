use super::*;

/// A setting that Git documents and that names a program, or hands work to one.
const PROGRAMS: &str = "alias.* alias.*.command browser.*.cmd browser.*.path core.alternaterefscommand core.askpass core.editor core.fsmonitor \
core.gitproxy core.hookspath core.pager core.sshcommand credential.helper diff.*.command diff.*.textconv diff.external diff.guitool \
diff.tool difftool.*.cmd difftool.*.path filter.*.clean filter.*.smudge gc.recentobjectshook gpg.*.program gpg.program \
gpg.ssh.defaultkeycommand guitool.*.cmd help.browser hook.*.command imap.tunnel init.templatedir instaweb.browser instaweb.httpd \
interactive.difffilter man.*.cmd man.*.path man.viewer merge.*.driver merge.guitool merge.tool mergetool.*.cmd mergetool.*.path pager.* \
remote.*.receivepack remote.*.uploadpack remote.*.vcs sequence.editor tar.*.command trailer.*.cmd trailer.*.command \
uploadpack.packobjectshook web.browser";

#[test]
fn every_setting_that_names_a_program_is_known_as_one() {
    let listed: Vec<_> = DOCUMENTED.lines().collect();
    for key in PROGRAMS.split_whitespace() {
        assert_eq!(class(&key.replace('*', "x"), "/tmp/tool"), Class::Program, "{key}");
        // Where Git's list has it under this spelling, it is no longer missing from ours.
        assert!(listed.contains(&key) || key.contains('*') || key.starts_with("diff."), "{key} is not in the list");
    }
    // Whatever sounds like one has been looked at.
    let sounds = ["cmd", "command", "program", "hook", "helper", "editor", "browser", "driver", "textconv", "askpass", "tunnel"];
    for key in listed {
        let last = key.rsplit('.').next().unwrap();
        // Whether the answers of one are kept, and the name of a database.
        if sounds.iter().any(|sound| last.ends_with(sound)) && !key.starts_with("advice.") && !matches!(last, "cachetextconv" | "dbdriver") {
            assert_eq!(class(&key.replace('*', "x"), "/tmp/tool"), Class::Program, "{key}");
        }
    }
}

/// With a value that no list expects, each documented setting is asked about. Only names are free.
#[test]
fn no_setting_passes_with_a_value_that_is_not_expected() {
    let free = ["user.name", "user.email", "extensions.partialclone", "remote.*.partialclonefilter", "branch.*.merge", "branch.*.vscode-merge-base", "branch.*.github-pr-owner-number"];
    for key in DOCUMENTED.lines() {
        let class = class(&key.replace('*', "x"), "/tmp/tool");
        assert_ne!(class, Class::Unknown, "{key}");
        assert_eq!(class == Class::Harmless, free.contains(&key), "{key}: {class:?}");
    }
    for value in ["", "-x", "a\nb", "a\u{7}", "\u{fffd}"] {
        for key in free {
            assert_ne!(class(&key.replace('*', "x"), value), Class::Harmless, "{key} {value:?}");
        }
    }
}

#[test]
fn what_git_and_ordinary_tools_write_passes() {
    for (key, value) in [
        ("core.repositoryformatversion", "0"), ("core.filemode", "true"), ("core.bare", "false"), ("core.logallrefupdates", "true"),
        ("core.ignorecase", "true"), ("core.precomposeunicode", "true"), ("core.fsmonitor", "true"), ("core.symlinks", "false"),
        ("core.longpaths", "true"), ("core.autocrlf", "input"), ("core.hookspath", "/dev/null"), ("core.sparsecheckout", "true"),
        ("remote.origin.url", "https://github.com/a/b.git"), ("remote.origin.url", "git@github.com:a/b.git"),
        ("remote.origin.pushurl", "ssh://git@h:22/a/b"), ("remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"),
        ("remote.origin.tagopt", "--no-tags"), ("remote.origin.gh-resolved", "base"), ("remote.origin.promisor", "true"),
        ("branch.main.remote", "."), ("branch.main.merge", "refs/heads/main"), ("branch.a.b.rebase", "true"), ("branch.main.vscode-merge-base", "origin/main"),
        ("submodule.lib.url", "https://h/lib"), ("submodule.lib.active", "true"), ("submodule.lib.update", "rebase"),
        ("user.name", "Someone Else"), ("user.email", "a@example.invalid"), ("commit.gpgsign", "true"), ("gc.auto", "0"),
        ("lfs.repositoryformatversion", "0"), ("lfs.https://h/r/info/lfs.access", "basic"), ("filter.lfs.clean", "git-lfs clean -- %f"),
        ("filter.lfs.smudge", "git-lfs smudge --skip -- %f"), ("filter.lfs.process", "git-lfs filter-process"), ("filter.lfs.required", "true"),
    ] {
        assert_eq!(class(key, value), Class::Harmless, "{key} = {value}");
    }
}

#[test]
fn what_was_found_to_start_something_or_lead_elsewhere_is_asked_about() {
    for (key, value, expected) in [
        ("include.path", "HEAD", Class::Include),
        ("includeif.gitdir:/.path", "x", Class::Include),
        ("lfs.extension.x.clean", "tool", Class::Program),
        ("lfs.extension.x.smudge", "tool", Class::Program),
        ("lfs.customtransfer.x.path", "tool", Class::Program),
        ("lfs.standalonetransferagent", "x", Class::Program),
        ("lfs.https://h/r.standalonetransferagent", "x", Class::Program),
        ("remote.origin.lfsurl", "https://h", Class::Lfs),
        ("lfs.url", "https://h", Class::Lfs),
        ("remote.origin.url", "./x.git", Class::Local),
        ("remote.origin.url", "/x.git", Class::Local),
        ("remote.origin.url", "file:///x.git", Class::Local),
        ("remote.origin.pushurl", "x.git", Class::Local),
        ("submodule.lib.url", "../lib", Class::Local),
        ("branch.main.remote", "./x.git", Class::Local),
        ("branch.main.pushremote", "./x.git", Class::Local),
        ("remote.pushdefault", "./x.git", Class::Local),
        ("remote.origin.url", "ext::sh -c x", Class::Program),
        ("branch.main.remote", "ext::sh -c x", Class::Program),
        ("remote.origin.url", "hg://h/r", Class::Program),
        ("remote.origin.url", "-oProxyCommand=x:r", Class::Program),
        ("url.ext::sh.insteadof", "https://h", Class::Program),
        ("remote.origin.fetch", "+refs/heads/*:refs/heads/*", Class::Other),
        ("remote.origin.push", "+HEAD:refs/heads/main", Class::Other),
        ("branch.main.rebase", "interactive", Class::Other),
        ("submodule.lib.update", "!tool", Class::Program),
        ("core.fsmonitor", "/tool", Class::Program),
        ("core.hookspath", ".hooks", Class::Program),
        ("core.repositoryformatversion", "7", Class::Other),
        ("other.tool.run", "tool", Class::Unknown),
        ("core.notdocumented", "1", Class::Unknown),
        ("core.x.bare", "true", Class::Unknown),
    ] {
        assert_eq!(class(key, value), expected, "{key} = {value}");
    }
}

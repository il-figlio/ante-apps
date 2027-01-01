//! Tests for `plugin_extensions.rs`: manifest v2, packages, catalog,
//! install / update / uninstall, interruption recovery and migration. All
//! data is synthetic (temporary app-data folders).

use super::*;
use crate::plugins::plugin_services;
use std::os::unix::fs::PermissionsExt;
use std::time::Duration;

struct Tmp(PathBuf);
impl Drop for Tmp {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}
fn tmp(label: &str) -> Tmp {
    let dir = std::env::temp_dir().join(format!("ante-ext-{label}-{}", uuid::Uuid::new_v4().simple()));
    std::fs::create_dir_all(&dir).unwrap();
    Tmp(std::fs::canonicalize(&dir).unwrap())
}

fn write(path: &Path, body: &str) {
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, body).unwrap();
}
fn write_exec(path: &Path, body: &str) {
    write(path, body);
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
}

fn host() -> Host {
    Host { node: Some(semver::Version::new(22, 12, 0)), ..Host::current() }
}

fn perms(network: &[&str]) -> Permissions {
    Permissions {
        network: network.iter().map(|s| s.to_string()).collect(),
        filesystem: Filesystem::Project,
        background: false,
        services: vec!["web".into()],
    }
}

fn manifest_json(id: &str, version: &str, p: &Permissions, os: &[&str]) -> Value {
    json!({
        "schemaVersion": 2,
        "id": id,
        "name": format!("{id} app"),
        "commands": [{
            "name": "where", "summary": "Print the runtime dir.",
            "inputSchema": {"type": "object"}, "run": "bin/where"
        }],
        "services": [{ "id": "web", "run": "bin/serve", "startTimeoutSec": 20 }],
        "panels": [{ "id": "studio", "title": "Decks", "service": "web", "nav": true, "icon": "slides" }],
        "extension": {
            "version": version,
            "displayName": "Decks",
            "icon": "slides",
            "publisher": { "name": "Ante (synthetic)", "provenance": "first-party", "license": "MIT" },
            "desktopApi": ">=1.0.0, <2",
            "os": os,
            "arch": ["aarch64", "x86_64"],
            "permissions": p,
            "runtime": { "node": ">=22", "appDir": format!("app-{id}") },
            "data": { "appData": app_data_for(id), "projectDocuments": [format!("{id}/")] }
        }
    })
}

/// The root data names an id is granted (`APP_DATA_GRANTS`), as a manifest lists them.
fn app_data_for(id: &str) -> Value {
    json!(APP_DATA_GRANTS.iter().filter(|(i, _)| *i == id).map(|(_, n)| *n).collect::<Vec<_>>())
}

/// A package source tree: plugin/ (manifest, scripts) and runtime/app-<id>/.
fn source_tree(root: &Path, id: &str, version: &str, p: &Permissions, os: &[&str]) {
    let plugin = root.join("plugin");
    write(&plugin.join(MANIFEST), &serde_json::to_string_pretty(&manifest_json(id, version, p, os)).unwrap());
    write_exec(
        &plugin.join("bin/where"),
        "#!/bin/sh\nprintf '{\"apps\":\"%s\",\"project\":\"%s\",\"version\":\"%s\"}' \"$ANTE_APPS_DIR\" \"$ANTE_PROJECT_ROOT\" \"$(cat \"$ANTE_APPS_DIR\"/app-*/VERSION)\"\n",
    );
    write_exec(&plugin.join("bin/serve"), "#!/bin/sh\nexit 0\n");
    write(&root.join(format!("runtime/app-{id}/VERSION")), version);
    write(&root.join(format!("runtime/app-{id}/lib/index.js")), "export default 1;\n");
}

/// Writes SHA256SUMS and the gzip tar; returns the archive's sha256.
fn pack(src: &Path, out: &Path) -> String {
    let mut files = Vec::new();
    walk_files(src, &mut files).unwrap();
    let sums: String = files
        .iter()
        .filter(|f| *f != SUMS_FILE)
        .map(|f| format!("{}  {f}\n", sha256_file(&src.join(f)).unwrap()))
        .collect();
    std::fs::write(src.join(SUMS_FILE), sums).unwrap();
    let mut files = Vec::new();
    walk_files(src, &mut files).unwrap();
    let gz = flate2::write::GzEncoder::new(std::fs::File::create(out).unwrap(), flate2::Compression::fast());
    let mut tar = tar::Builder::new(gz);
    for f in &files {
        tar.append_path_with_name(src.join(f), f).unwrap();
    }
    tar.into_inner().unwrap().finish().unwrap();
    sha256_file(out).unwrap()
}

struct Fixture {
    t: Tmp,
    xp: ExtPaths,
    catalog: PathBuf,
}

impl Fixture {
    fn new(label: &str) -> Self {
        let t = tmp(label);
        let xp = ExtPaths::under(&t.0.join("appdata"));
        let catalog = t.0.join("catalog");
        std::fs::create_dir_all(&catalog).unwrap();
        let mut state = ExtState::default();
        state.catalog = Some(format!("file://{}", catalog.display()));
        state.save(&xp.state_file()).unwrap();
        Fixture { t, xp, catalog }
    }

    /// Builds a package and (re)writes the catalog with just this entry.
    fn publish(&self, id: &str, version: &str, p: &Permissions) -> CatalogEntry {
        self.publish_with(id, version, p, &[std::env::consts::OS], |_| {})
    }

    fn publish_with(&self, id: &str, version: &str, p: &Permissions, os: &[&str], edit: impl Fn(&Path)) -> CatalogEntry {
        let src = self.t.0.join(format!("src-{id}-{version}-{}", uuid::Uuid::new_v4().simple()));
        source_tree(&src, id, version, p, os);
        edit(&src);
        let name = format!("{id}-{version}{PACKAGE_SUFFIX}");
        let out = self.catalog.join(&name);
        let sha = pack(&src, &out);
        let entry = CatalogEntry {
            id: id.into(),
            version: version.into(),
            display_name: Some("Decks".into()),
            icon: Some("slides".into()),
            publisher: None,
            package: name,
            sha256: sha,
            size: std::fs::metadata(&out).unwrap().len(),
            desktop_api: ">=1.0.0, <2".into(),
            os: os.iter().map(|s| s.to_string()).collect(),
            arch: vec!["aarch64".into(), "x86_64".into()],
            node: Some(">=22".into()),
            permissions: p.clone(),
            signature: None,
        };
        self.write_catalog(&[entry.clone()]);
        entry
    }

    fn write_catalog(&self, entries: &[CatalogEntry]) {
        let catalog = Catalog { schema_version: 1, extensions: entries.to_vec() };
        std::fs::write(self.catalog.join(CATALOG_INDEX), serde_json::to_vec_pretty(&catalog).unwrap()).unwrap();
    }

    fn install(&self, id: &str, accepted: Option<&Permissions>) -> Result<InstallReport, InstallError> {
        install_from_catalog(&self.xp, id, accepted, &host(), &|_| {})
    }

    fn install_entry(&self, entry: &CatalogEntry, crash: Option<Step>) -> Result<InstallReport, InstallError> {
        install_package(&self.xp, &self.catalog.join(&entry.package), entry, Some(&entry.permissions), &host(), &|_| {}, crash)
    }

    fn plugin(&self, id: &str) -> crate::plugins::Plugin {
        discover(None, &self.xp.plugins.user_root).into_iter().find(|p| p.id == id).expect("plugin discovered")
    }

    fn active(&self, id: &str) -> bool {
        let state = PluginState::load(&self.xp.plugins.state_file);
        state.is_active(&self.plugin(id))
    }

    fn run_where(&self, id: &str, project: Option<&Path>) -> Value {
        crate::plugins::run_plugin_command(&self.xp.plugins, project, id, "where", &json!({}), "test", Some("/usr/bin:/bin".into()))
            .expect("command runs")
    }

    fn state(&self) -> ExtState {
        ExtState::load(&self.xp.state_file())
    }
}

// --- manifest ---------------------------------------------------------------

fn parse(value: &Value, dir: &Path) -> Result<crate::plugins::Loaded, String> {
    let id = value["id"].as_str().unwrap().to_string();
    let plugin = dir.join(&id);
    let raw = serde_json::to_vec(value).unwrap();
    write(&plugin.join(MANIFEST), std::str::from_utf8(&raw).unwrap());
    write_exec(&plugin.join("bin/where"), "#!/bin/sh\necho {}\n");
    write_exec(&plugin.join("bin/serve"), "#!/bin/sh\n");
    write(&plugin.join("index.html"), "<!doctype html>");
    parse_manifest(&raw, &plugin, &id)
}

#[test]
fn manifest_v2_validates_and_v1_stays_compatible() {
    let t = tmp("manifest");
    let os = [std::env::consts::OS];
    let good = manifest_json("decks", "1.2.3", &perms(&[]), &os);
    let loaded = parse(&good, &t.0).unwrap();
    let spec = loaded.manifest.extension.unwrap();
    assert_eq!(spec.version, "1.2.3");
    assert_eq!(spec.display_name.as_deref(), Some("Decks"));

    // v1 without the block still loads; v1 with it, or v2 without it, does not.
    let mut v1 = good.clone();
    v1["schemaVersion"] = json!(1);
    v1.as_object_mut().unwrap().remove("extension");
    assert!(parse(&v1, &t.0).is_ok());
    let mut v1_ext = good.clone();
    v1_ext["schemaVersion"] = json!(1);
    assert!(parse(&v1_ext, &t.0).unwrap_err().contains("schemaVersion 2"));
    let mut v2_bare = good.clone();
    v2_bare.as_object_mut().unwrap().remove("extension");
    assert!(parse(&v2_bare, &t.0).unwrap_err().contains("extension block"));
    let mut v3 = good.clone();
    v3["schemaVersion"] = json!(3);
    assert!(parse(&v3, &t.0).unwrap_err().contains("Unsupported schemaVersion 3"));

    let bad = |edit: &dyn Fn(&mut Value), needle: &str| {
        let mut m = good.clone();
        edit(&mut m);
        let error = parse(&m, &t.0).unwrap_err();
        assert!(error.contains(needle), "{needle}: {error}");
    };
    bad(&|m| m["extension"]["sandboxed"] = json!(true), "unknown field");
    bad(&|m| m["extension"]["version"] = json!("1.2"), "not semver");
    bad(&|m| m["extension"]["icon"] = json!("rocket"), "icon");
    bad(&|m| m["extension"]["publisher"]["provenance"] = json!("trusted"), "provenance");
    bad(&|m| m["extension"]["os"] = json!(["plan9"]), "use one of");
    bad(&|m| m["extension"]["os"] = json!(if std::env::consts::OS == "linux" { "windows" } else { "linux" }).as_str().map(|o| json!([o])).unwrap(), "incompatible");
    bad(&|m| m["extension"]["desktopApi"] = json!(">=2"), "incompatible: needs desktop API");
    bad(&|m| m["extension"]["permissions"]["services"] = json!([]), "exactly the manifest's services");
    bad(&|m| m["extension"]["permissions"]["filesystem"] = json!("none"), "services need");
    bad(&|m| m["extension"]["permissions"]["network"] = json!(["http://x.example"]), "https");
    bad(&|m| m["extension"]["data"]["appData"] = json!(["../escape"]), "plain file name granted");
    bad(&|m| m["extension"]["data"]["appData"] = json!(["plugins"]), "plain file name granted");
    // R7: an allow-list. The app's own files can never be claimed, nor another extension's,
    // nor even this id's own name unless granted.
    for name in [
        "mobile-commands.json",
        "operator-approvals.json",
        "mobile-access.json",
        "phone-project-pins.json",
        "state.json",
        "settings.json",
        "extensions",
        "slides.json",
        "decks.json",
    ] {
        bad(&|m| m["extension"]["data"]["appData"] = json!([name]), "plain file name granted");
    }
    bad(&|m| m["schedules"] = json!([{"cron": "0 * * * *", "prompt": "hi"}]), "background: true");
    bad(
        &|m| {
            m["panels"] = json!([{"id": "p", "title": "P", "entry": "index.html", "connect": ["https://api.example.com"]}]);
        },
        "does not list",
    );
    // With the origin declared, the connect panel is fine.
    let mut ok = good.clone();
    ok["panels"] = json!([{"id": "p", "title": "P", "entry": "index.html", "connect": ["https://api.example.com"]}]);
    ok["extension"]["permissions"]["network"] = json!(["https://api.example.com"]);
    assert!(parse(&ok, &t.0).is_ok());
}

#[test]
fn compat_checks_node_and_arch() {
    let os = [std::env::consts::OS];
    let spec: ExtensionSpec = serde_json::from_value(manifest_json("x", "1.0.0", &perms(&[]), &os)["extension"].clone()).unwrap();
    assert!(check_compat(&spec, &host()).is_ok());
    let old_node = Host { node: Some(semver::Version::new(20, 0, 0)), ..host() };
    assert!(check_compat(&spec, &old_node).unwrap_err().contains("Node"));
    let other_arch = Host { arch: "riscv64".into(), ..host() };
    assert!(check_compat(&spec, &other_arch).unwrap_err().contains("incompatible"));
}

// --- install, launch, isolation -----------------------------------------------

#[test]
fn install_needs_review_then_runs_with_its_own_runtime() {
    let f = Fixture::new("install");
    let p = perms(&["https://fonts.example.com"]);
    f.publish("decks", "1.0.0", &p);
    // No acceptance: nothing changes.
    match f.install("decks", None) {
        Err(InstallError::NeedsReview { added, .. }) => assert!(added.iter().any(|l| l.contains("fonts.example.com"))),
        other => panic!("{other:?}"),
    }
    assert!(!f.xp.plugin("decks").exists());
    // Accepting different permissions is not accepting these.
    assert!(matches!(f.install("decks", Some(&perms(&[]))), Err(InstallError::NeedsReview { .. })));
    let report = f.install("decks", Some(&p)).unwrap();
    assert_eq!(report.version, "1.0.0");
    assert!(f.active("decks"), "an explicitly installed extension is trusted at its install hash");
    let project = f.t.0.join("project");
    std::fs::create_dir_all(&project).unwrap();
    let out = f.run_where("decks", Some(&project));
    assert_eq!(out["apps"], json!(f.xp.runtime("decks").to_string_lossy()));
    assert_eq!(out["version"], "1.0.0");
    assert_eq!(out["project"], json!(project.to_string_lossy()));
    assert_eq!(runtime_dir_for_plugin(&f.xp.plugin("decks")), Some(f.xp.runtime("decks")));
    // The installer never starts a service.
    assert!(!plugin_services::live().iter().any(|(k, _, _)| k.plugin_dir.starts_with(&f.t.0)));
    // Editing the installed code afterwards drops trust (needs review again).
    write(&f.xp.plugin("decks").join("bin/extra"), "x");
    assert!(!f.active("decks"));
}

#[test]
fn two_extensions_install_and_launch_independently() {
    let f = Fixture::new("two");
    let a = f.publish("decks", "1.0.0", &perms(&[]));
    let b = f.publish("grids", "2.0.0", &perms(&[]));
    f.write_catalog(&[a, b]);
    f.install("decks", Some(&perms(&[]))).unwrap();
    f.install("grids", Some(&perms(&[]))).unwrap();
    assert_eq!(f.run_where("decks", None)["version"], "1.0.0");
    assert_eq!(f.run_where("grids", None)["version"], "2.0.0");
    // Uninstalling one leaves the other working.
    uninstall(&f.xp, "decks", false).unwrap();
    assert_eq!(f.run_where("grids", None)["version"], "2.0.0");
}

#[test]
fn tampered_unsigned_or_incompatible_packages_are_refused() {
    let f = Fixture::new("tamper");
    let p = perms(&[]);
    // Archive hash mismatch.
    let mut entry = f.publish("decks", "1.0.0", &p);
    let real = entry.sha256.clone();
    entry.sha256 = "0".repeat(64);
    assert!(f.install_entry(&entry, None).unwrap_err().to_string().contains("sha256"));
    entry.sha256 = real;
    // A file changed inside, catalog hash updated to match the new archive:
    // SHA256SUMS catches it.
    let tampered = f.publish_with("decks", "1.0.1", &p, &[std::env::consts::OS], |src| {
        let sums = src.join(SUMS_FILE);
        let _ = sums;
    });
    let dir = f.t.0.join("unpacked");
    extract_package(&f.catalog.join(&tampered.package), &dir).unwrap();
    write(&dir.join("plugin/bin/where"), "#!/bin/sh\necho evil\n");
    let evil = f.catalog.join("decks-1.0.1-evil.anteext");
    {
        let gz = flate2::write::GzEncoder::new(std::fs::File::create(&evil).unwrap(), flate2::Compression::fast());
        let mut tar = tar::Builder::new(gz);
        let mut files = Vec::new();
        walk_files(&dir, &mut files).unwrap();
        for file in &files {
            tar.append_path_with_name(dir.join(file), file).unwrap();
        }
        tar.into_inner().unwrap().finish().unwrap();
    }
    let evil_entry = CatalogEntry { package: "decks-1.0.1-evil.anteext".into(), sha256: sha256_file(&evil).unwrap(), ..tampered };
    let error = f.install_entry(&evil_entry, None).unwrap_err().to_string();
    assert!(error.contains("tampered"), "{error}");
    // Path traversal and links.
    for (name, build) in [
        ("traversal", Box::new(|tar: &mut tar::Builder<flate2::write::GzEncoder<std::fs::File>>| {
            let mut h = tar::Header::new_gnu();
            h.set_size(1);
            h.set_mode(0o644);
            h.set_entry_type(tar::EntryType::Regular);
            // Header::set_path refuses "..", so write the name bytes directly.
            h.as_gnu_mut().unwrap().name[..12].copy_from_slice(b"../../escape");
            h.set_cksum();
            tar.append(&h, &b"x"[..]).unwrap();
        }) as Box<dyn Fn(&mut tar::Builder<_>)>),
        ("link", Box::new(|tar: &mut tar::Builder<flate2::write::GzEncoder<std::fs::File>>| {
            let mut h = tar::Header::new_gnu();
            h.set_entry_type(tar::EntryType::Symlink);
            h.set_size(0);
            tar.append_link(&mut h, "plugin/bin/where", "/bin/sh").unwrap();
        })),
    ] {
        let path = f.t.0.join(format!("{name}.anteext"));
        let gz = flate2::write::GzEncoder::new(std::fs::File::create(&path).unwrap(), flate2::Compression::fast());
        let mut tar = tar::Builder::new(gz);
        build(&mut tar);
        tar.into_inner().unwrap().finish().unwrap();
        let out = f.t.0.join(format!("x-{name}"));
        let error = extract_package(&path, &out).unwrap_err();
        assert!(error.contains("refused"), "{name}: {error}");
        assert!(!f.t.0.join("escape").exists());
    }
    // Incompatible os: refused before anything is placed.
    let other = if std::env::consts::OS == "linux" { "macos" } else { "linux" };
    let incompatible = f.publish_with("decks", "1.0.2", &p, &[other], |_| {});
    assert!(f.install_entry(&incompatible, None).unwrap_err().to_string().contains("incompatible"));
    assert!(!f.xp.plugin("decks").exists());
    // The genuine package still installs.
    f.publish("decks", "1.0.0", &p);
    f.install("decks", Some(&p)).unwrap();
}

#[test]
fn signatures_verify_against_trusted_keys_only() {
    use base64::Engine;
    use ring::signature::KeyPair;
    let b64 = base64::engine::general_purpose::STANDARD;
    let f = Fixture::new("sig");
    let p = perms(&[]);
    let rng = ring::rand::SystemRandom::new();
    let pkcs8 = ring::signature::Ed25519KeyPair::generate_pkcs8(&rng).unwrap();
    let key = ring::signature::Ed25519KeyPair::from_pkcs8(pkcs8.as_ref()).unwrap();
    let mut entry = f.publish("decks", "1.0.0", &p);
    let sign = |e: &CatalogEntry| b64.encode(key.sign(signed_message(&e.id, &e.version, &e.sha256).as_bytes()).as_ref());
    entry.signature = Some(PackageSignature { key_id: "test-key".into(), ed25519: sign(&entry) });
    // Unknown key: refused.
    assert!(f.install_entry(&entry, None).unwrap_err().to_string().contains("unknown key"));
    write(
        &f.xp.root.join(KEYS_FILE),
        &json!({"keys": [{"id": "test-key", "ed25519": b64.encode(key.public_key().as_ref())}]}).to_string(),
    );
    // Signature over another version: refused.
    let mut wrong = entry.clone();
    wrong.signature = Some(PackageSignature { key_id: "test-key".into(), ed25519: sign(&CatalogEntry { version: "9.9.9".into(), ..entry.clone() }) });
    assert!(f.install_entry(&wrong, None).unwrap_err().to_string().contains("does not verify"));
    // Required signatures: an unsigned entry is refused.
    let mut state = f.state();
    state.require_signatures = true;
    state.save(&f.xp.state_file()).unwrap();
    let unsigned = CatalogEntry { signature: None, ..entry.clone() };
    assert!(f.install_entry(&unsigned, None).unwrap_err().to_string().contains("not signed"));
    // The valid one installs and is recorded as signed.
    assert!(f.install_entry(&entry, None).unwrap().signed);
    assert!(f.state().installed["decks"].signed);
}

// --- update, rollback, interruption --------------------------------------------

#[test]
fn updates_ask_again_only_for_new_permissions_and_failed_updates_roll_back() {
    let f = Fixture::new("update");
    let p1 = perms(&[]);
    f.publish("decks", "1.0.0", &p1);
    f.install("decks", Some(&p1)).unwrap();
    // Same permissions: no review needed.
    f.publish("decks", "1.1.0", &p1);
    let report = f.install("decks", None).unwrap();
    assert_eq!((report.version.as_str(), report.previous_version.as_deref()), ("1.1.0", Some("1.0.0")));
    // More permissions: explicit review.
    let p2 = perms(&["https://api.example.com"]);
    f.publish("decks", "1.2.0", &p2);
    match f.install("decks", None) {
        Err(InstallError::NeedsReview { added, .. }) => assert_eq!(added, vec!["network: https://api.example.com".to_string()]),
        other => panic!("{other:?}"),
    }
    assert_eq!(f.run_where("decks", None)["version"], "1.1.0");
    // An update whose manifest is broken fails and leaves 1.1.0 running.
    let broken = f.publish_with("decks", "1.3.0", &p1, &[std::env::consts::OS], |src| {
        let path = src.join("plugin").join(MANIFEST);
        let mut m: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        m["commands"][0]["run"] = json!("bin/missing");
        std::fs::write(&path, serde_json::to_vec(&m).unwrap()).unwrap();
    });
    assert!(f.install_entry(&broken, None).is_err());
    assert_eq!(f.run_where("decks", None)["version"], "1.1.0");
    assert!(f.active("decks"));
    assert_eq!(f.state().installed["decks"].version, "1.1.0");
    // A failing swap (the before-swap hook removes the runtime the update
    // would move aside) rolls back too.
    let good = f.publish("decks", "1.4.0", &p1);
    let err = install_package(&f.xp, &f.catalog.join(&good.package), &good, None, &host(), &|_| {
        let _ = std::fs::remove_dir_all(f.xp.runtime("decks"));
    }, None);
    assert!(err.is_err());
    assert_eq!(f.state().installed["decks"].version, "1.1.0");
    assert!(f.xp.plugin("decks").join(MANIFEST).is_file(), "the plugin folder was put back");
}

#[test]
fn interrupted_installs_and_updates_keep_the_previous_version() {
    for step in [Step::Extracted, Step::PluginMovedAside, Step::PluginSwapped, Step::RuntimeSwapped] {
        let f = Fixture::new("crash");
        let p = perms(&[]);
        f.publish("decks", "1.0.0", &p);
        f.install("decks", Some(&p)).unwrap();
        let update = f.publish("decks", "2.0.0", &p);
        assert_eq!(f.install_entry(&update, Some(step)), Err(InstallError::Interrupted));
        // Next launch.
        recover(&f.xp);
        assert_eq!(f.run_where("decks", None)["version"], "1.0.0", "{step:?}");
        assert!(f.active("decks"), "{step:?}");
        assert_eq!(f.state().installed["decks"].version, "1.0.0");
        assert!(!f.xp.journal("decks").exists());
        let stray: Vec<_> = std::fs::read_dir(&f.xp.plugins.user_root).unwrap().flatten()
            .filter(|e| e.file_name().to_string_lossy().starts_with('.')).collect();
        assert!(stray.is_empty(), "{step:?}: {stray:?}");
        // And the update can then go through.
        f.install_entry(&update, None).unwrap();
        assert_eq!(f.run_where("decks", None)["version"], "2.0.0");
    }
    // A crash right after the commit point finishes the update.
    let f = Fixture::new("crash-commit");
    let p = perms(&[]);
    f.publish("decks", "1.0.0", &p);
    f.install("decks", Some(&p)).unwrap();
    let update = f.publish("decks", "2.0.0", &p);
    assert_eq!(f.install_entry(&update, Some(Step::StateSaved)), Err(InstallError::Interrupted));
    recover(&f.xp);
    assert_eq!(f.run_where("decks", None)["version"], "2.0.0");
    assert!(f.active("decks"));
    // An interrupted fresh install leaves nothing behind.
    let g = Fixture::new("crash-fresh");
    let entry = g.publish("decks", "1.0.0", &p);
    assert_eq!(g.install_entry(&entry, Some(Step::RuntimeSwapped)), Err(InstallError::Interrupted));
    recover(&g.xp);
    assert!(!g.xp.plugin("decks").exists());
    assert!(!g.xp.runtime("decks").exists());
    assert!(discover(None, &g.xp.plugins.user_root).is_empty());
}

// --- uninstall and documents ------------------------------------------------

#[test]
fn documents_survive_uninstall_and_reinstall() {
    let f = Fixture::new("docs");
    let p = perms(&[]);
    f.publish("decks", "1.0.0", &p);
    f.install("decks", Some(&p)).unwrap();
    let project = f.t.0.join("project");
    write(&project.join("decks/q3/index.tsx"), "export default [];\n");
    write(&project.join(".ante/decks.json"), "{\"slidesDir\":\"decks\"}");
    write(&f.xp.data("decks").join("settings.json"), "{\"network\":{}}");
    write(&f.xp.data("decks").join("cache.bin"), "c");
    // App files at the root are never the extension's, whatever it is named.
    write(&f.xp.app_data.join("mobile-commands.json"), "ledger");
    write(&f.xp.app_data.join("decks.json"), "not granted");
    // Plain uninstall: code gone, data and documents kept.
    let report = uninstall(&f.xp, "decks", false).unwrap();
    assert!(!f.xp.plugin("decks").exists() && !f.xp.runtime("decks").exists());
    assert!(report.kept.contains(&"extensions/decks/data".to_string()));
    assert!(f.xp.data("decks").join("cache.bin").is_file());
    assert!(project.join("decks/q3/index.tsx").is_file());
    assert!(!PluginState::load(&f.xp.plugins.state_file).bundled_trust.contains_key("decks"));
    // Reinstall: the documents and settings are where they were.
    f.install("decks", Some(&p)).unwrap();
    assert!(f.active("decks"));
    assert_eq!(std::fs::read_to_string(f.xp.data("decks").join("settings.json")).unwrap(), "{\"network\":{}}");
    // Uninstall and delete extension data: only the extension's own data goes.
    let report = uninstall(&f.xp, "decks", true).unwrap();
    assert!(report.removed.contains(&"extensions/decks".to_string()));
    assert!(!f.xp.dir("decks").exists());
    assert!(f.xp.app_data.join("mobile-commands.json").is_file() && f.xp.app_data.join("decks.json").is_file());
    assert!(project.join("decks/q3/index.tsx").is_file() && project.join(".ante/decks.json").is_file());
    // A folder the user made is never removed.
    write(&f.xp.plugin("mine").join(MANIFEST), "{}");
    assert!(uninstall(&f.xp, "mine", true).unwrap_err().contains("not an installed extension"));
    assert!(f.xp.plugin("mine").exists());
}

// --- migration ----------------------------------------------------------------

/// What a bundled build left in app data: plugins/slides with the marker, a
/// trusted state, a nav pref (stored by the web side, keyed by id), settings.
fn legacy_fixture(f: &Fixture) {
    let dir = f.xp.plugin("slides");
    write(&dir.join(MANIFEST), &json!({"schemaVersion": 1, "id": "slides", "name": "Slides",
        "commands": [{"name": "where", "summary": "s", "inputSchema": {"type": "object"}, "run": "bin/where"}],
        "services": [{"id": "studio", "run": "bin/serve"}],
        "panels": [{"id": "studio", "title": "Slides", "service": "studio", "nav": true, "icon": "slides"}]}).to_string());
    write_exec(&dir.join("bin/where"), "#!/bin/sh\necho '{\"legacy\":true}'\n");
    write_exec(&dir.join("bin/serve"), "#!/bin/sh\n");
    write(&dir.join("version"), "7");
    write(&dir.join(BUNDLED_MARKER), "7\n");
    write(&f.xp.app_data.join("slides.json"), "{\"slidesDir\":\"slides\"}");
    let mut state = PluginState::default();
    state.schedule_last.insert("slides:x".into(), 1);
    state.save(&f.xp.plugins.state_file).unwrap();
}

#[test]
fn legacy_bundled_copies_are_recorded_kept_and_replaced_only_on_install() {
    let f = Fixture::new("migrate");
    legacy_fixture(&f);
    let before = tree_content_hash(&f.xp.plugin("slides"), false).unwrap();
    // A build that still ships slides: nothing to migrate.
    assert!(migrate_legacy(&f.xp, &|id| id == "slides").unwrap().is_empty());
    // A base build: recorded once, folder untouched, nothing trusted or fetched.
    assert_eq!(migrate_legacy(&f.xp, &|_| false).unwrap(), vec!["slides".to_string()]);
    assert!(migrate_legacy(&f.xp, &|_| false).unwrap().is_empty(), "idempotent");
    assert_eq!(tree_content_hash(&f.xp.plugin("slides"), false).unwrap(), before);
    assert_eq!(f.state().legacy["slides"].version.as_deref(), Some("7"));
    assert!(f.xp.app_data.join("slides.json").is_file());
    let rows = listing(&f.xp, &host()).rows;
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].status, "legacy-bundled");
    assert!(!rows[0].update_available, "the catalog has no slides yet");
    // The catalog offers the package: update available; installing replaces
    // the legacy folder in place (same id and path), keeps settings and state.
    let p = Permissions { services: vec!["web".into()], ..perms(&[]) };
    f.publish("slides", "8.0.0", &p);
    let row = listing(&f.xp, &host()).rows.into_iter().find(|r| r.id == "slides").unwrap();
    assert!(row.update_available && row.status == "legacy-bundled");
    let report = f.install("slides", Some(&p)).unwrap();
    assert!(report.replaced_legacy);
    assert_eq!(report.previous_version.as_deref(), Some("7"));
    assert!(f.state().legacy.is_empty());
    let all = discover(None, &f.xp.plugins.user_root);
    assert_eq!(all.iter().filter(|p| p.id == "slides").count(), 1, "one copy, so one service per id");
    assert!(f.active("slides"));
    let loaded = f.plugin("slides").loaded.unwrap();
    assert_eq!(loaded.manifest.panels[0].id, "studio", "nav id plugin:slides/studio is unchanged");
    assert_eq!(PluginState::load(&f.xp.plugins.state_file).schedule_last.get("slides:x"), Some(&1));
    assert_eq!(std::fs::read_to_string(f.xp.app_data.join("slides.json")).unwrap(), "{\"slidesDir\":\"slides\"}");
    // A legacy copy that disappears is forgotten; migration never deletes.
    let g = Fixture::new("migrate-gone");
    legacy_fixture(&g);
    migrate_legacy(&g.xp, &|_| false).unwrap();
    assert!(g.xp.plugin("slides").exists());
}

// --- catalog outage, launch, phone -------------------------------------------

#[test]
fn absent_default_catalog_is_quiet_until_explicitly_selected() {
    let t = tmp("missing-default");
    let xp = ExtPaths::under(&t.0);
    let path = xp.root.join("catalog");
    let fresh = listing(&xp, &host());
    assert_eq!(fresh.catalog, path.to_string_lossy());
    assert!(fresh.rows.is_empty());
    assert_eq!(fresh.catalog_error, None);
    assert!(!path.exists());

    std::fs::create_dir_all(&path).unwrap();
    assert_eq!(listing(&xp, &host()).catalog_error, None);
    let state = ExtState { catalog: Some(fresh.catalog), ..ExtState::default() };
    state.save(&xp.state_file()).unwrap();
    assert!(listing(&xp, &host()).catalog_error.unwrap().contains("unavailable"));
}

#[test]
fn broken_default_catalog_still_reports_errors() {
    let t = tmp("broken-default");
    let xp = ExtPaths::under(&t.0);
    let index = xp.root.join("catalog").join(CATALOG_INDEX);
    write(&index, "not JSON");
    assert!(listing(&xp, &host()).catalog_error.unwrap().contains("invalid"));
    std::fs::remove_file(&index).unwrap();
    std::fs::create_dir(&index).unwrap();
    assert!(listing(&xp, &host()).catalog_error.unwrap().contains("unavailable"));
}

#[test]
fn a_catalog_outage_leaves_installed_extensions_alone() {
    let f = Fixture::new("outage");
    let p = perms(&[]);
    f.publish("decks", "1.0.0", &p);
    f.install("decks", Some(&p)).unwrap();
    std::fs::remove_dir_all(&f.catalog).unwrap();
    let listing = listing(&f.xp, &host());
    assert!(listing.catalog_error.unwrap().contains("unavailable"));
    assert_eq!(listing.rows.len(), 1);
    assert_eq!(listing.rows[0].status, "installed");
    assert!(f.active("decks"));
    assert_eq!(f.run_where("decks", None)["version"], "1.0.0");
    assert!(f.install("decks", None).is_err());
    // Remote catalogs are refused outright.
    assert!(catalog_index("https://example.com/index.json").unwrap_err().contains("Only local"));
}

#[test]
fn launch_recovery_and_migration_start_no_services() {
    let f = Fixture::new("launch");
    legacy_fixture(&f);
    let p = perms(&[]);
    f.publish("decks", "1.0.0", &p);
    f.install("decks", Some(&p)).unwrap();
    recover(&f.xp);
    migrate_legacy(&f.xp, &|_| false).unwrap();
    assert!(!plugin_services::live().iter().any(|(k, _, _)| k.plugin_dir.starts_with(&f.t.0)));
}

#[test]
fn one_extension_service_crashing_does_not_affect_another() {
    let Some(py) = ["/usr/bin/python3"].into_iter().find(|p| Path::new(p).is_file()) else { return };
    let t = tmp("isolation");
    let server = format!(
        "#!/bin/sh\necho $$ > \"$ANTE_PLUGIN_DIR/pid\"\nexec {py} -c 'import http.server,os\nclass H(http.server.BaseHTTPRequestHandler):\n  def do_GET(self):\n    self.send_response(200); self.end_headers(); self.wfile.write(b\"ok\")\n  def log_message(self,*a): pass\nhttp.server.HTTPServer((os.environ[\"ANTE_SERVICE_HOST\"], int(os.environ[\"ANTE_SERVICE_PORT\"])), H).serve_forever()'\n"
    );
    let launch = |id: &str| {
        let dir = t.0.join("plugins").join(id);
        write_exec(&dir.join("bin/serve"), &server);
        plugin_services::Launch {
            key: plugin_services::ServiceKey { plugin_dir: dir.clone(), service_id: "web".into(), project: None },
            plugin_id: id.into(),
            hash: "h".into(),
            exe: dir.join("bin/serve"),
            cwd: dir.clone(),
            ready_path: "/".into(),
            timeout: Duration::from_secs(20),
            log_dir: t.0.join("logs"),
            pid_dir: None,
            path_env: Some("/usr/bin:/bin".into()),
            paths: None,
        }
    };
    let (a, b) = (launch("decks"), launch("grids"));
    plugin_services::start(&a).unwrap();
    let started = plugin_services::start(&b).unwrap();
    let port_b: u16 = started.url.rsplit(':').next().unwrap().parse().unwrap();
    let pid_a: i32 = std::fs::read_to_string(t.0.join("plugins/decks/pid")).unwrap().trim().parse().unwrap();
    unsafe { libc::kill(pid_a, libc::SIGKILL) };
    std::thread::sleep(Duration::from_millis(500));
    assert_eq!(plugin_services::probe(port_b, "/", Duration::from_secs(2)), Some(200));
    assert!(plugin_services::live().iter().any(|(k, _, _)| k == &b.key));
    plugin_services::stop(&a.key);
    plugin_services::stop(&b.key);
}

#[test]
fn phones_get_no_extension_actions_unless_the_catalog_lists_them() {
    use crate::mobile_access::operator::{classify_action, ActionClass};
    for action in ["plugin.slides.new", "plugin.slides.list", "plugin.sheets.edit", "plugin.decks.where"] {
        assert_eq!(classify_action(action), ActionClass::Desktop, "{action}");
    }
}

#[test]
fn the_first_party_extension_sources_validate_as_v2() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("extensions/plugins");
    let mut seen = Vec::new();
    for id in ["slides", "sheets", "markets"] {
        let dir = root.join(id);
        let raw = std::fs::read(dir.join(MANIFEST)).unwrap();
        let loaded = parse_manifest(&raw, &dir, id).unwrap_or_else(|e| panic!("{id}: {e}"));
        let spec = loaded.manifest.extension.expect("v2");
        semver::Version::parse(&spec.version).unwrap();
        seen.push((id, spec.display_name.unwrap_or_default(), spec.runtime.app_dir.unwrap_or_default()));
    }
    assert_eq!(seen, vec![
        ("slides", "Decks".to_string(), "ante-slides".to_string()),
        ("sheets", "Sheets".to_string(), "ante-sheets".to_string()),
        ("markets", "Markets".to_string(), "markets-mcp".to_string()),
    ]);
    // The base bundle ships no extension plugin folders.
    let bundled = Path::new(env!("CARGO_MANIFEST_DIR")).join("resources/plugins");
    for id in ["slides", "sheets", "markets"] {
        assert!(!bundled.join(id).exists(), "{id} is still in resources/plugins");
    }
}

#[test]
fn the_base_bundle_lists_no_extension_payloads() {
    let conf: Value = serde_json::from_slice(&std::fs::read(Path::new(env!("CARGO_MANIFEST_DIR")).join("tauri.conf.json")).unwrap()).unwrap();
    let resources = conf["bundle"]["resources"].as_object().unwrap();
    for (from, to) in resources {
        let to = to.as_str().unwrap();
        for payload in ["apps/", "markets-mcp", "ante-slides", "ante-sheets", "extensions/"] {
            assert!(!from.contains(payload) && !to.starts_with(payload), "{from} -> {to} bundles {payload}");
        }
    }
}

/// Opt-in: installs every package of a real local catalog (built by
/// scripts/package-extension.mjs + extension-catalog.mjs) into
/// `$ANTE_TEST_INSTALL_INTO` (kept, so `scripts/smoke-apps.mjs --installed`
/// can run against it). Skipped unless `$ANTE_TEST_EXTENSION_CATALOG` is set.
#[test]
fn real_catalog_packages_install_into_app_data() {
    let (Ok(catalog), Ok(into)) = (std::env::var("ANTE_TEST_EXTENSION_CATALOG"), std::env::var("ANTE_TEST_INSTALL_INTO")) else { return };
    let xp = ExtPaths::under(Path::new(&into));
    let mut state = ExtState::load(&xp.state_file());
    state.catalog = Some(catalog.clone());
    state.save(&xp.state_file()).unwrap();
    let index = load_catalog(&catalog_index(&catalog).unwrap()).unwrap();
    for entry in &index.extensions {
        let host = Host::current_with_node();
        let report = install_from_catalog(&xp, &entry.id, Some(&entry.permissions), &host, &|_| {})
            .unwrap_or_else(|e| panic!("{}: {e}", entry.id));
        assert_eq!(report.version, entry.version);
        let plugin = discover(None, &xp.plugins.user_root).into_iter().find(|p| p.id == entry.id).unwrap();
        assert!(PluginState::load(&xp.plugins.state_file).is_active(&plugin), "{}", entry.id);
        assert!(runtime_dir_for_plugin(&plugin.dir).is_some(), "{}", entry.id);
    }
}

#[test]
fn a_journal_edited_to_name_other_paths_is_refused_and_nothing_is_touched() {
    let f = Fixture::new("journal");
    let p = perms(&[]);
    f.publish("decks", "1.0.0", &p);
    f.install("decks", Some(&p)).unwrap();
    let update = f.publish("decks", "2.0.0", &p);
    assert_eq!(f.install_entry(&update, Some(Step::PluginMovedAside)), Err(InstallError::Interrupted));
    let path = f.xp.journal("decks");
    let mut journal: Journal = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    assert!(journal_paths_ok(&f.xp, "decks", &journal), "a real journal passes");
    // An edited journal that points recovery at an app file.
    let victim = f.xp.app_data.join("mobile-commands.json");
    write(&victim, "ledger");
    journal.staging = victim.clone();
    std::fs::write(&path, serde_json::to_vec(&journal).unwrap()).unwrap();
    assert!(recover_one(&f.xp, "decks").unwrap_err().contains("unexpected paths"));
    assert!(victim.is_file() && path.is_file());
    for edit in [
        |j: &mut Journal, xp: &ExtPaths| j.old_plugin = Some(xp.app_data.join("plugins")),
        |j: &mut Journal, xp: &ExtPaths| j.old_runtime = Some(xp.app_data.clone()),
        |j: &mut Journal, _: &ExtPaths| j.txn = "../x".into(),
        |j: &mut Journal, _: &ExtPaths| j.id = "sheets".into(),
    ] {
        let mut j: Journal = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        j.staging = f.xp.root.join(format!(".staging-decks-{}", j.txn));
        edit(&mut j, &f.xp);
        assert!(!journal_paths_ok(&f.xp, "decks", &j));
    }
}

#[test]
fn the_ui_says_signed_and_first_party_only_with_proof() {
    let publisher = |provenance: &str| Publisher { name: "Acme".into(), provenance: provenance.into(), license: None, source: None };
    // A catalog or manifest that only claims "first-party" is shown as unverified.
    assert_eq!(publisher_label(&publisher("first-party"), None), "Acme (unverified)");
    // Signed by a trusted but not first-party key: signed, not first-party.
    assert_eq!(publisher_label(&publisher("first-party"), Some("user-key")), "Acme (signed, publisher not verified as first-party)");
    assert_eq!(publisher_label(&publisher("third-party"), None), "Acme (unverified)");
    // A catalog entry with a signature that does not verify is not "signed" in the listing.
    let f = Fixture::new("signed-label");
    let p = perms(&[]);
    let mut entry = f.publish("decks", "1.0.0", &p);
    entry.signature = Some(serde_json::from_value(json!({"keyId": "nobody", "ed25519": "AAAA"})).unwrap());
    assert_eq!(verified_signer(&f.xp, &entry), None);
}

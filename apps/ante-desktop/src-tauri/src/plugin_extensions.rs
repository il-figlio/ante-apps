//! Packaged extensions (S2): optional first-party apps such as Slides and
//! Sheets, shipped as `.anteext` packages instead of inside the base app.
//!
//! An extension is an ordinary plugin (same discovery, trust, commands,
//! services, panels and stable ids) whose manifest uses `schemaVersion: 2` and
//! carries an `extension` block ([`ExtensionSpec`]): version, publisher,
//! desktop-API / os / arch compatibility, declared permissions, runtime
//! requirements and data notes. Nothing here is a sandbox: extension commands
//! and services run as the user, like every plugin. The declared permissions
//! are a contract the host checks and partly enforces (see [`Permissions`]).
//!
//! Layout under `<app data>`:
//!
//! * `plugins/<id>/` — the plugin folder, with the installer's
//!   `.ante-extension` marker. Same place as before, so nav ids
//!   (`plugin:slides/studio`), enable state and logs carry over.
//! * `extensions/<id>/runtime/` — the extension's runtime (e.g.
//!   `ante-slides/`); the plugin gets it as `ANTE_APPS_DIR`.
//! * `extensions/<id>/data/` — data the extension may keep (removed only by
//!   "uninstall and delete extension data").
//! * `extensions/state.json` — installed versions, package hashes, accepted
//!   permissions, legacy bundled copies, the catalog location.
//!
//! A package (`<id>-<version>.anteext`) is a gzip tar holding `plugin/`,
//! optional `runtime/` and `SHA256SUMS` (one line per other file). The local
//! catalog (`index.json`, [`Catalog`]) lists each package with the sha256 of
//! the archive and an optional ed25519 signature.
//!
//! Install / update: verify archive hash (and signature) → extract into a
//! staging folder (no links, no `..`, size caps) → verify every file against
//! `SHA256SUMS` → validate the manifest (compatibility included) → permission
//! review (an update that asks for more needs explicit acceptance) → journal →
//! swap plugin and runtime folders (old ones kept aside) → commit state →
//! delete the old copies. Any error rolls back; a crash mid-swap is rolled back
//! at the next launch by [`recover`] from the journal, so the previous version
//! keeps working.

use super::{
    discover, parse_manifest, read_version, tree_content_hash, valid_id, Manifest, Paths,
    PluginState, BUNDLED_MARKER, BUNDLED_REFERENCE, MANIFEST, PANEL_ICONS,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::io::Read;
use std::path::{Component, Path, PathBuf};

/// The host API extensions declare compatibility with (`desktopApi`). The
/// major version changes when the plugin contract (manifest, env, stdin/stdout
/// protocol, service env) breaks; minor when it grows.
pub(crate) const DESKTOP_API: &str = "1.0.0";
/// Written by the installer into an installed extension's plugin folder.
pub(crate) const EXT_MARKER: &str = ".ante-extension";
pub(crate) const PACKAGE_SUFFIX: &str = ".anteext";
pub(crate) const SUMS_FILE: &str = "SHA256SUMS";
pub(crate) const CATALOG_INDEX: &str = "index.json";
const STATE_FILE: &str = "state.json";
const JOURNAL: &str = "txn.json";
const KEYS_FILE: &str = "trusted-keys.json";
const MAX_PACKAGE_FILES: usize = 100_000;
const MAX_PACKAGE_BYTES: u64 = 1024 * 1024 * 1024;
const MAX_APP_DATA_ENTRIES: usize = 8;
const KNOWN_OS: [&str; 3] = ["macos", "linux", "windows"];
const KNOWN_ARCH: [&str; 2] = ["aarch64", "x86_64"];
/// The only `<app data>` root names an extension may claim as its data (`data.appData`), by
/// extension id: an allow-list, not a deny-list, so the app's own files (the phone command
/// ledger `mobile-commands.json`, `operator-approvals.json`, the mobile config, plugin state...)
/// can never be named and so never deleted by "uninstall and delete data". These are the
/// files the first-party extensions wrote at the root before they left the base app. Any other
/// extension data belongs in `extensions/<id>/data`, which uninstall removes with the extension.
pub(crate) const APP_DATA_GRANTS: [(&str, &str); 3] = [("sheets", "sheets.json"), ("slides", "slides.json"), ("markets", "markets-alerts.json")];
/// Signing keys of first-party extension packages (key id, base64 ed25519
/// public key). Empty until a release key exists: local test catalogs are
/// unsigned or signed with a key from `<app data>/extensions/trusted-keys.json`.
const FIRST_PARTY_KEYS: [(&str, &str); 0] = [];

// ---------------------------------------------------------------------------
// Manifest (schemaVersion 2 `extension` block)

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ExtensionSpec {
    /// Semver of this package (`1.4.0`).
    pub version: String,
    /// What the UI shows (e.g. "Decks"); the id never changes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_name: Option<String>,
    /// One of the approved panel icons.
    pub icon: String,
    pub publisher: Publisher,
    /// Semver requirement on [`DESKTOP_API`] (`">=1.0, <2"`).
    pub desktop_api: String,
    /// `macos` / `linux` / `windows`.
    pub os: Vec<String>,
    /// `aarch64` / `x86_64`.
    pub arch: Vec<String>,
    pub permissions: Permissions,
    #[serde(default)]
    pub runtime: RuntimeSpec,
    #[serde(default)]
    pub data: DataSpec,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Publisher {
    pub name: String,
    /// `first-party` or `third-party`.
    pub provenance: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub license: Option<String>,
    /// Where the source lives (informational).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
}

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq, Default)]
#[serde(rename_all = "lowercase")]
pub enum Filesystem {
    /// Commands and services get the project folder (cwd and
    /// `ANTE_PROJECT_ROOT`).
    #[default]
    Project,
    /// Commands run in their own folder with no project path.
    None,
}

/// What an extension declares it does. Enforced: `services` must equal the
/// manifest's services; `background: false` forbids schedules and polled menu
/// values; panel `connect` and URL MCP servers must stay inside `network`;
/// `filesystem: none` withholds the project from commands and forbids
/// services. Not enforced (the code runs as the user, unsandboxed): what a
/// process does with the network or files once running.
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Default)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Permissions {
    /// https origins the extension talks to (panels' `connect` and URL MCP
    /// servers must be among them). Loopback services need no entry.
    #[serde(default)]
    pub network: Vec<String>,
    #[serde(default)]
    pub filesystem: Filesystem,
    /// Runs on a schedule or polls in the menu bar without being opened.
    #[serde(default)]
    pub background: bool,
    /// Local servers it starts (on demand only).
    #[serde(default)]
    pub services: Vec<String>,
}

impl Permissions {
    /// Human-readable lines, for the review dialog and diffs.
    pub fn lines(&self) -> Vec<String> {
        let mut out: Vec<String> = self.network.iter().map(|o| format!("network: {o}")).collect();
        out.push(match self.filesystem {
            Filesystem::Project => "files: the open project".to_string(),
            Filesystem::None => "files: none".to_string(),
        });
        if self.background {
            out.push("background work".into());
        }
        out.extend(self.services.iter().map(|s| format!("local service: {s}")));
        out
    }

    /// What `other` asks for beyond `self`.
    pub fn added_in(&self, other: &Permissions) -> Vec<String> {
        let mine: BTreeSet<String> = self.lines().into_iter().collect();
        other.lines().into_iter().filter(|l| !mine.contains(l)).collect()
    }
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Default)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct RuntimeSpec {
    /// Semver requirement on the bundled Node (`">=22"`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node: Option<String>,
    /// Folder under the package's `runtime/` the plugin needs (it finds it as
    /// `$ANTE_APPS_DIR/<appDir>`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app_dir: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Default)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct DataSpec {
    /// Files or folders in `<app data>` that belong to the extension (its
    /// settings, e.g. `slides.json`). Deleted only by "uninstall and delete
    /// extension data"; plain uninstall keeps them.
    #[serde(default)]
    pub app_data: Vec<String>,
    /// Where its documents live in a project (informational; never deleted).
    #[serde(default)]
    pub project_documents: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub migration: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rollback: Option<String>,
}

/// What this app is, for compatibility checks.
#[derive(Debug, Clone)]
pub(crate) struct Host {
    pub desktop_api: semver::Version,
    pub os: String,
    pub arch: String,
    /// Bundled Node version, when known (checked at install).
    pub node: Option<semver::Version>,
}

impl Host {
    pub(crate) fn current() -> Self {
        Host {
            desktop_api: semver::Version::parse(DESKTOP_API).expect("DESKTOP_API is semver"),
            os: std::env::consts::OS.to_string(),
            arch: std::env::consts::ARCH.to_string(),
            node: None,
        }
    }

    /// With the bundled Node's version (`Resources/node/VERSION`).
    pub(crate) fn current_with_node() -> Self {
        let node = crate::onboarding::resource_dir()
            .and_then(|dir| std::fs::read_to_string(dir.join("node/VERSION")).ok())
            .and_then(|v| parse_loose_version(&v));
        Host { node, ..Host::current() }
    }
}

fn parse_loose_version(raw: &str) -> Option<semver::Version> {
    semver::Version::parse(raw.trim().trim_start_matches('v')).ok()
}

/// Whether commands of this manifest get the project (v1 plugins always do).
pub(crate) fn wants_project(manifest: &Manifest) -> bool {
    manifest.extension.as_ref().is_none_or(|e| e.permissions.filesystem == Filesystem::Project)
}

fn text(value: &str, field: &str, max: usize) -> Result<(), String> {
    if value.trim().is_empty() {
        return Err(format!("extension.{field} is empty"));
    }
    if value.chars().count() > max {
        return Err(format!("extension.{field} is longer than {max} characters"));
    }
    Ok(())
}

/// Schema and compatibility rules for a parsed manifest. v1 must not carry an
/// `extension` block; v2 must. An incompatible v2 manifest is invalid, so it
/// never runs.
pub(crate) fn validate_manifest(manifest: &Manifest, host: &Host) -> Result<(), String> {
    match (manifest.schema_version, &manifest.extension) {
        (1, None) => Ok(()),
        (1, Some(_)) => Err("extension is only allowed with schemaVersion 2".into()),
        (_, None) => Err("schemaVersion 2 needs an extension block".into()),
        (_, Some(spec)) => {
            validate_spec(manifest, spec)?;
            check_compat(spec, host)
        }
    }
}

fn validate_spec(manifest: &Manifest, spec: &ExtensionSpec) -> Result<(), String> {
    semver::Version::parse(&spec.version)
        .map_err(|e| format!("extension.version \"{}\" is not semver: {e}", spec.version))?;
    if let Some(name) = &spec.display_name {
        text(name, "displayName", 40)?;
    }
    if !PANEL_ICONS.contains(&spec.icon.as_str()) {
        return Err(format!("extension.icon \"{}\": use one of {}", spec.icon, PANEL_ICONS.join(", ")));
    }
    text(&spec.publisher.name, "publisher.name", 80)?;
    if !matches!(spec.publisher.provenance.as_str(), "first-party" | "third-party") {
        return Err("extension.publisher.provenance must be first-party or third-party".into());
    }
    if let Some(license) = &spec.publisher.license {
        text(license, "publisher.license", 64)?;
    }
    if let Some(source) = &spec.publisher.source {
        text(source, "publisher.source", 300)?;
    }
    semver::VersionReq::parse(&spec.desktop_api)
        .map_err(|e| format!("extension.desktopApi \"{}\": {e}", spec.desktop_api))?;
    for (field, values, known) in [("os", &spec.os, &KNOWN_OS[..]), ("arch", &spec.arch, &KNOWN_ARCH[..])] {
        if values.is_empty() {
            return Err(format!("extension.{field} is empty"));
        }
        if let Some(bad) = values.iter().find(|v| !known.contains(&v.as_str())) {
            return Err(format!("extension.{field} \"{bad}\": use one of {}", known.join(", ")));
        }
    }
    let p = &spec.permissions;
    let declared: BTreeSet<&str> = p.services.iter().map(String::as_str).collect();
    let actual: BTreeSet<&str> = manifest.services.iter().map(|s| s.id.as_str()).collect();
    if declared != actual {
        return Err(format!(
            "extension.permissions.services must list exactly the manifest's services ({})",
            actual.into_iter().collect::<Vec<_>>().join(", ")
        ));
    }
    if !p.background && (!manifest.schedules.is_empty() || manifest.menu_bar.iter().any(|m| m.value.is_some())) {
        return Err("schedules and polled menuBar values need extension.permissions.background: true".into());
    }
    if p.filesystem == Filesystem::None && !manifest.services.is_empty() {
        return Err("a service is given the project folder: services need extension.permissions.filesystem: project".into());
    }
    let mut network = BTreeSet::new();
    for origin in &p.network {
        let normal = super::normalize_connect_origin(origin)
            .map_err(|e| format!("extension.permissions.network {e}"))?;
        if normal != *origin {
            return Err(format!("extension.permissions.network \"{origin}\": write it as \"{normal}\""));
        }
        network.insert(normal);
    }
    for panel in &manifest.panels {
        if let Some(origin) = panel.connect.iter().find(|o| !network.contains(*o)) {
            return Err(format!("panel \"{}\" connects to {origin}, which extension.permissions.network does not list", panel.id));
        }
    }
    for (name, server) in manifest.mcp_servers.iter().flatten() {
        if let Some(url) = server.get("url").and_then(Value::as_str) {
            let origin = url::Url::parse(url).map(|u| u.origin().ascii_serialization()).unwrap_or_default();
            if !network.contains(&origin) {
                return Err(format!("mcpServers.{name} uses {url}, which extension.permissions.network does not list"));
            }
        }
    }
    if let Some(node) = &spec.runtime.node {
        semver::VersionReq::parse(node).map_err(|e| format!("extension.runtime.node \"{node}\": {e}"))?;
    }
    if let Some(dir) = &spec.runtime.app_dir {
        if !valid_id(dir) {
            return Err(format!("extension.runtime.appDir \"{dir}\" must match ^[a-z0-9][a-z0-9-]*$"));
        }
    }
    if spec.data.app_data.len() > MAX_APP_DATA_ENTRIES {
        return Err(format!("extension.data.appData lists more than {MAX_APP_DATA_ENTRIES} entries"));
    }
    for name in &spec.data.app_data {
        if !valid_data_name(&manifest.id, name) {
            return Err(format!(
                "extension.data.appData \"{name}\" is not a plain file name granted to \"{}\"; keep extension data in extensions/{}/data",
                manifest.id, manifest.id
            ));
        }
    }
    for note in [&spec.data.migration, &spec.data.rollback].into_iter().flatten() {
        text(note, "data notes", 2000)?;
    }
    for doc in &spec.data.project_documents {
        text(doc, "data.projectDocuments", 200)?;
    }
    Ok(())
}

fn valid_data_name(id: &str, name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 64
        && !name.starts_with('.')
        && name.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, '.' | '-' | '_'))
        && APP_DATA_GRANTS.contains(&(id, name))
}

/// desktopApi, os, arch and (when the host knows it) Node.
pub(crate) fn check_compat(spec: &ExtensionSpec, host: &Host) -> Result<(), String> {
    let req = semver::VersionReq::parse(&spec.desktop_api).map_err(|e| e.to_string())?;
    if !req.matches(&host.desktop_api) {
        return Err(format!(
            "incompatible: needs desktop API {}, this app provides {}",
            spec.desktop_api, host.desktop_api
        ));
    }
    if !spec.os.iter().any(|o| *o == host.os) {
        return Err(format!("incompatible: built for {}, not {}", spec.os.join("/"), host.os));
    }
    if !spec.arch.iter().any(|a| *a == host.arch) {
        return Err(format!("incompatible: built for {}, not {}", spec.arch.join("/"), host.arch));
    }
    if let (Some(req), Some(node)) = (&spec.runtime.node, &host.node) {
        let req = semver::VersionReq::parse(req).map_err(|e| e.to_string())?;
        if !req.matches(node) {
            return Err(format!("incompatible: needs Node {req}, the bundled Node is {node}"));
        }
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Paths and state

pub(crate) struct ExtPaths {
    pub app_data: PathBuf,
    pub plugins: Paths,
    pub root: PathBuf,
}

impl ExtPaths {
    pub(crate) fn under(app_data: &Path) -> Self {
        ExtPaths {
            app_data: app_data.to_path_buf(),
            plugins: Paths::under(app_data),
            root: app_data.join("extensions"),
        }
    }
    fn state_file(&self) -> PathBuf {
        self.root.join(STATE_FILE)
    }
    fn dir(&self, id: &str) -> PathBuf {
        self.root.join(id)
    }
    pub(crate) fn runtime(&self, id: &str) -> PathBuf {
        self.dir(id).join("runtime")
    }
    pub(crate) fn data(&self, id: &str) -> PathBuf {
        self.dir(id).join("data")
    }
    fn journal(&self, id: &str) -> PathBuf {
        self.dir(id).join(JOURNAL)
    }
    fn plugin(&self, id: &str) -> PathBuf {
        self.plugins.user_root.join(id)
    }
}

/// `$ANTE_APPS_DIR` for a packaged extension's plugin folder
/// (`<app data>/plugins/<id>` with the installer's marker):
/// `<app data>/extensions/<id>/runtime`, when it exists.
pub(crate) fn runtime_dir_for_plugin(plugin_dir: &Path) -> Option<PathBuf> {
    if !std::fs::symlink_metadata(plugin_dir.join(EXT_MARKER)).is_ok_and(|m| m.is_file()) {
        return None;
    }
    let id = plugin_dir.file_name()?.to_str()?;
    let plugins = plugin_dir.parent()?;
    if plugins.file_name()? != "plugins" {
        return None;
    }
    let runtime = ExtPaths::under(plugins.parent()?).runtime(id);
    runtime.is_dir().then_some(runtime)
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct ExtState {
    pub installed: BTreeMap<String, Installed>,
    /// Copies the app used to bundle (`.ante-bundled`) that this build no
    /// longer ships: kept as they are until the user installs the package.
    pub legacy: BTreeMap<String, Legacy>,
    /// Local catalog: a folder holding `index.json`, the index file, or a
    /// `file://` URL of either.
    pub catalog: Option<String>,
    /// Refuse packages without a valid signature.
    pub require_signatures: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Installed {
    pub version: String,
    pub package_sha256: String,
    /// The plugin folder's trust hash at install (also in plugins state).
    pub plugin_hash: String,
    pub permissions: Permissions,
    pub signed: bool,
    pub installed_at: i64,
    #[serde(default)]
    pub previous_version: Option<String>,
    /// The install transaction that wrote this record (see [`recover`]).
    pub txn: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Legacy {
    pub version: Option<String>,
    pub content_hash: String,
    pub detected_at: i64,
}

impl ExtState {
    pub(crate) fn load(path: &Path) -> Self {
        std::fs::read(path).ok().and_then(|raw| serde_json::from_slice(&raw).ok()).unwrap_or_default()
    }
    pub(crate) fn save(&self, path: &Path) -> Result<(), String> {
        crate::kept::before_replacing(path, |bytes| serde_json::from_slice::<Self>(bytes).is_ok())?;
        write_json_atomic(path, &serde_json::to_value(self).map_err(|e| e.to_string())?)
    }
}

fn write_json_atomic(path: &Path, value: &Value) -> Result<(), String> {
    let parent = path.parent().ok_or("bad path")?;
    std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    let tmp = parent.join(format!(".{}.{}.tmp", path.file_name().and_then(|n| n.to_str()).unwrap_or("f"), uuid::Uuid::new_v4().simple()));
    std::fs::write(&tmp, serde_json::to_vec_pretty(value).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, path).map_err(|e| e.to_string())
}

fn now() -> i64 {
    crate::session_store::now_millis()
}

// ---------------------------------------------------------------------------
// Catalog

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Catalog {
    pub schema_version: u64,
    pub extensions: Vec<CatalogEntry>,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct CatalogEntry {
    pub id: String,
    pub version: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub publisher: Option<Publisher>,
    /// Package file name next to the index.
    pub package: String,
    /// sha256 (hex) of the package archive.
    pub sha256: String,
    pub size: u64,
    pub desktop_api: String,
    pub os: Vec<String>,
    pub arch: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node: Option<String>,
    /// Copied from the manifest; the installer refuses a package whose
    /// manifest says otherwise, so the review shows the truth.
    pub permissions: Permissions,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub signature: Option<PackageSignature>,
}

/// ed25519 over [`signed_message`], by a key the app trusts.
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct PackageSignature {
    pub key_id: String,
    /// base64 signature.
    pub ed25519: String,
}

pub(crate) fn signed_message(id: &str, version: &str, sha256: &str) -> String {
    format!("ante-extension-package-v1\n{id}\n{version}\n{sha256}\n")
}

/// Resolves a catalog location to its index file. Local only: a folder, a
/// file, or a `file://` URL. Anything else is refused (no network catalog in
/// this build).
pub(crate) fn catalog_index(location: &str) -> Result<PathBuf, String> {
    let location = location.trim();
    let path = if location.starts_with("file://") {
        url::Url::parse(location)
            .ok()
            .and_then(|u| u.to_file_path().ok())
            .ok_or_else(|| format!("{location} is not a valid file:// URL"))?
    } else if location.contains("://") {
        return Err("Only local catalogs (a folder or a file:// URL) are supported".into());
    } else {
        PathBuf::from(location)
    };
    Ok(if path.is_dir() { path.join(CATALOG_INDEX) } else { path })
}

pub(crate) fn load_catalog(index: &Path) -> Result<Catalog, String> {
    let raw = std::fs::read(index).map_err(|e| format!("The extension catalog is unavailable ({}): {e}", index.display()))?;
    let catalog: Catalog =
        serde_json::from_slice(&raw).map_err(|e| format!("The extension catalog is invalid: {e}"))?;
    if catalog.schema_version != 1 {
        return Err(format!("Unsupported catalog schemaVersion {}", catalog.schema_version));
    }
    for entry in &catalog.extensions {
        if !valid_id(&entry.id) || semver::Version::parse(&entry.version).is_err() {
            return Err(format!("Catalog entry {} {} is invalid", entry.id, entry.version));
        }
        if !plain_file_name(&entry.package) || !entry.package.ends_with(PACKAGE_SUFFIX) {
            return Err(format!("Catalog entry {}: package must be a {PACKAGE_SUFFIX} file next to the index", entry.id));
        }
        if entry.sha256.len() != 64 || !entry.sha256.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(format!("Catalog entry {}: sha256 must be 64 hex digits", entry.id));
        }
    }
    Ok(catalog)
}

fn plain_file_name(name: &str) -> bool {
    !name.is_empty() && !name.starts_with('.') && !name.contains(['/', '\\']) && name != ".."
}

/// The newest entry for `id`.
pub(crate) fn latest<'a>(catalog: &'a Catalog, id: &str) -> Option<&'a CatalogEntry> {
    catalog
        .extensions
        .iter()
        .filter(|e| e.id == id)
        .max_by(|a, b| {
            let v = |e: &CatalogEntry| semver::Version::parse(&e.version).ok();
            v(a).cmp(&v(b))
        })
}

fn entry_compat(entry: &CatalogEntry, host: &Host) -> Result<(), String> {
    let spec = ExtensionSpec {
        version: entry.version.clone(),
        display_name: None,
        icon: "puzzle".into(),
        publisher: Publisher { name: "-".into(), provenance: "third-party".into(), license: None, source: None },
        desktop_api: entry.desktop_api.clone(),
        os: entry.os.clone(),
        arch: entry.arch.clone(),
        permissions: Permissions::default(),
        runtime: RuntimeSpec { node: entry.node.clone(), app_dir: None },
        data: DataSpec::default(),
    };
    check_compat(&spec, host)
}

// ---------------------------------------------------------------------------
// Verification

pub(crate) fn sha256_file(path: &Path) -> Result<String, String> {
    let mut file = std::fs::File::open(path).map_err(|e| format!("{}: {e}", path.display()))?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 1 << 16];
    loop {
        let n = file.read(&mut buf).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hex(&hasher.finalize()))
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn trusted_keys(xp: &ExtPaths) -> Vec<(String, Vec<u8>)> {
    use base64::Engine;
    let b64 = base64::engine::general_purpose::STANDARD;
    let mut keys: Vec<(String, Vec<u8>)> = FIRST_PARTY_KEYS
        .iter()
        .filter_map(|(id, key)| Some((id.to_string(), b64.decode(key).ok()?)))
        .collect();
    let file: Value = std::fs::read(xp.root.join(KEYS_FILE))
        .ok()
        .and_then(|raw| serde_json::from_slice(&raw).ok())
        .unwrap_or(Value::Null);
    for key in file["keys"].as_array().into_iter().flatten() {
        if let (Some(id), Some(Ok(bytes))) = (key["id"].as_str(), key["ed25519"].as_str().map(|k| b64.decode(k))) {
            keys.push((id.to_string(), bytes));
        }
    }
    keys
}

/// The key id that verifiably signed this catalog entry (a trusted key, and the signature checks),
/// or None. What the UI may call "signed".
fn verified_signer(xp: &ExtPaths, entry: &CatalogEntry) -> Option<String> {
    let key = entry.signature.as_ref()?.key_id.clone();
    matches!(verify_signature(xp, entry, false), Ok(true)).then_some(key)
}

/// What the UI says about the publisher. "first-party" is shown only for a package signed by a
/// first-party release key ([`FIRST_PARTY_KEYS`]); a catalog's or manifest's own claim is not proof.
fn publisher_label(publisher: &Publisher, signer: Option<&str>) -> String {
    let first_party_key = signer.is_some_and(|k| FIRST_PARTY_KEYS.iter().any(|(id, _)| *id == k));
    match (publisher.provenance.as_str(), first_party_key, signer.is_some()) {
        ("first-party", true, _) => format!("{} (first-party)", publisher.name),
        (_, _, true) => format!("{} (signed, publisher not verified as first-party)", publisher.name),
        _ => format!("{} (unverified)", publisher.name),
    }
}

/// Ok(true) signed and valid, Ok(false) unsigned (allowed unless required).
fn verify_signature(xp: &ExtPaths, entry: &CatalogEntry, require: bool) -> Result<bool, String> {
    use base64::Engine;
    let Some(sig) = &entry.signature else {
        return if require { Err("refused: the package is not signed".into()) } else { Ok(false) };
    };
    let keys = trusted_keys(xp);
    let key = keys
        .iter()
        .find(|(id, _)| *id == sig.key_id)
        .ok_or_else(|| format!("refused: signed with an unknown key {}", sig.key_id))?;
    let signature = base64::engine::general_purpose::STANDARD
        .decode(&sig.ed25519)
        .map_err(|_| "refused: the signature is not base64".to_string())?;
    ring::signature::UnparsedPublicKey::new(&ring::signature::ED25519, &key.1)
        .verify(signed_message(&entry.id, &entry.version, &entry.sha256).as_bytes(), &signature)
        .map_err(|_| "refused: the package signature does not verify".to_string())?;
    Ok(true)
}

/// Unpacks a `.anteext` into `dest` (which must not exist): regular files and
/// folders only, every path relative and inside, bounded size.
pub(crate) fn extract_package(archive: &Path, dest: &Path) -> Result<(), String> {
    let file = std::fs::File::open(archive).map_err(|e| format!("{}: {e}", archive.display()))?;
    let mut tar = tar::Archive::new(flate2::read::GzDecoder::new(file));
    std::fs::create_dir_all(dest).map_err(|e| e.to_string())?;
    let (mut files, mut bytes) = (0usize, 0u64);
    for entry in tar.entries().map_err(|e| format!("not a package: {e}"))? {
        let mut entry = entry.map_err(|e| format!("damaged package: {e}"))?;
        let raw = entry.path().map_err(|e| format!("damaged package: {e}"))?.into_owned();
        let mut rel = PathBuf::new();
        for part in raw.components() {
            match part {
                Component::Normal(p) => rel.push(p),
                Component::CurDir => {}
                _ => return Err(format!("refused: package path {} leaves the package", raw.display())),
            }
        }
        if rel.as_os_str().is_empty() {
            continue;
        }
        let target = dest.join(&rel);
        let kind = entry.header().entry_type();
        if kind.is_dir() {
            std::fs::create_dir_all(&target).map_err(|e| e.to_string())?;
            continue;
        }
        if !kind.is_file() {
            return Err(format!("refused: package entry {} is a link or special file", rel.display()));
        }
        files += 1;
        bytes += entry.size();
        if files > MAX_PACKAGE_FILES || bytes > MAX_PACKAGE_BYTES {
            return Err("refused: package is too large".into());
        }
        if let Some(parent) = target.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        if std::fs::symlink_metadata(&target).is_ok() {
            return Err(format!("refused: package lists {} twice", rel.display()));
        }
        let mode = entry.header().mode().unwrap_or(0o644);
        let mut out = std::fs::File::create(&target).map_err(|e| e.to_string())?;
        std::io::copy(&mut entry, &mut out).map_err(|e| format!("damaged package: {e}"))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let perm = if mode & 0o111 != 0 { 0o755 } else { 0o644 };
            std::fs::set_permissions(&target, std::fs::Permissions::from_mode(perm)).map_err(|e| e.to_string())?;
        }
        #[cfg(not(unix))]
        let _ = mode;
    }
    Ok(())
}

fn walk_files(root: &Path, out: &mut Vec<String>) -> Result<(), String> {
    let mut stack = vec![(root.to_path_buf(), String::new())];
    while let Some((dir, prefix)) = stack.pop() {
        for entry in std::fs::read_dir(&dir).map_err(|e| e.to_string())?.flatten() {
            let name = entry.file_name().to_str().ok_or("file names must be UTF-8")?.to_string();
            let meta = std::fs::symlink_metadata(entry.path()).map_err(|e| e.to_string())?;
            let rel = format!("{prefix}{name}");
            if meta.is_dir() {
                stack.push((entry.path(), format!("{rel}/")));
            } else if meta.is_file() {
                out.push(rel);
            } else {
                return Err(format!("refused: {rel} is a link"));
            }
        }
    }
    out.sort();
    Ok(())
}

/// Every file of the unpacked package is listed in `SHA256SUMS` with its
/// hash, and every listed file exists. The package holds `plugin/`, optional
/// `runtime/` and the sums file, nothing else.
pub(crate) fn verify_unpacked(root: &Path) -> Result<(), String> {
    let sums = std::fs::read_to_string(root.join(SUMS_FILE)).map_err(|_| format!("refused: package has no {SUMS_FILE}"))?;
    let mut listed = BTreeMap::new();
    for line in sums.lines().filter(|l| !l.trim().is_empty()) {
        let (hash, path) = line.split_once("  ").ok_or_else(|| format!("refused: bad {SUMS_FILE} line"))?;
        if listed.insert(path.to_string(), hash.to_ascii_lowercase()).is_some() {
            return Err(format!("refused: {path} listed twice"));
        }
    }
    let mut files = Vec::new();
    walk_files(root, &mut files)?;
    for rel in files.iter().filter(|r| *r != SUMS_FILE) {
        let top = rel.split('/').next().unwrap_or_default();
        if !matches!(top, "plugin" | "runtime") || !rel.contains('/') {
            return Err(format!("refused: unexpected file {rel} in the package"));
        }
        let expected = listed.remove(rel).ok_or_else(|| format!("refused: {rel} is not in {SUMS_FILE}"))?;
        if sha256_file(&root.join(rel))? != expected {
            return Err(format!("refused: {rel} does not match its sha256 (tampered package)"));
        }
    }
    if let Some((missing, _)) = listed.into_iter().next() {
        return Err(format!("refused: {missing} is missing from the package"));
    }
    if !root.join("plugin").join(MANIFEST).is_file() {
        return Err(format!("refused: package has no plugin/{MANIFEST}"));
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Install / update

/// Points where a test simulates a crash (the process stops there: no
/// rollback runs until [`recover`]).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Step {
    Extracted,
    PluginMovedAside,
    PluginSwapped,
    RuntimeSwapped,
    StateSaved,
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) enum InstallError {
    /// The package asks for permissions the user has not accepted.
    NeedsReview { permissions: Permissions, added: Vec<String> },
    Refused(String),
    /// Simulated crash (tests only).
    Interrupted,
}

impl std::fmt::Display for InstallError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            InstallError::NeedsReview { added, .. } => write!(f, "Review the permissions first: {}", added.join("; ")),
            InstallError::Refused(e) => f.write_str(e),
            InstallError::Interrupted => f.write_str("interrupted"),
        }
    }
}

impl From<String> for InstallError {
    fn from(value: String) -> Self {
        InstallError::Refused(value)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
struct Journal {
    id: String,
    txn: String,
    version: String,
    /// The previous plugin folder, moved aside (None: there was none).
    old_plugin: Option<PathBuf>,
    old_runtime: Option<PathBuf>,
    staging: PathBuf,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct InstallReport {
    pub id: String,
    pub version: String,
    pub previous_version: Option<String>,
    pub signed: bool,
    pub replaced_legacy: bool,
}

fn ours(dir: &Path) -> bool {
    let marker = |name: &str| std::fs::symlink_metadata(dir.join(name)).is_ok_and(|m| m.is_file());
    std::fs::symlink_metadata(dir).is_ok_and(|m| m.is_dir()) && (marker(EXT_MARKER) || marker(BUNDLED_MARKER))
}

/// Installs or updates from the package file `package` described by
/// `entry`. `accepted`: the permissions the user reviewed (needed for a fresh
/// install and for an update that asks for more). `before_swap` runs right
/// before the folders change (the app stops the extension's services there).
pub(crate) fn install_package(
    xp: &ExtPaths,
    package: &Path,
    entry: &CatalogEntry,
    accepted: Option<&Permissions>,
    host: &Host,
    before_swap: &dyn Fn(&Path),
    crash_at: Option<Step>,
) -> Result<InstallReport, InstallError> {
    let id = entry.id.as_str();
    if !valid_id(id) || super::RESERVED_IDS.contains(&id) {
        return Err(format!("{id} is not an extension id").into());
    }
    let mut state = ExtState::load(&xp.state_file());
    if xp.journal(id).exists() {
        recover_one(xp, id)?;
        state = ExtState::load(&xp.state_file());
    }
    if sha256_file(package)? != entry.sha256.to_ascii_lowercase() {
        return Err("refused: the package does not match the catalog's sha256 (tampered or incomplete download)".to_string().into());
    }
    let signed = verify_signature(xp, entry, state.require_signatures)?;
    entry_compat(entry, host)?;
    let txn = uuid::Uuid::new_v4().simple().to_string();
    let staging = xp.root.join(format!(".staging-{id}-{txn}"));
    let result = stage_and_swap(xp, package, entry, accepted, host, before_swap, crash_at, &state, signed, &txn, &staging);
    match result {
        Err(InstallError::Interrupted) => Err(InstallError::Interrupted),
        Err(error) => {
            if xp.journal(id).exists() {
                let _ = recover_one(xp, id);
            }
            let _ = std::fs::remove_dir_all(&staging);
            Err(error)
        }
        Ok(report) => Ok(report),
    }
}

#[allow(clippy::too_many_arguments)]
fn stage_and_swap(
    xp: &ExtPaths,
    package: &Path,
    entry: &CatalogEntry,
    accepted: Option<&Permissions>,
    host: &Host,
    before_swap: &dyn Fn(&Path),
    crash_at: Option<Step>,
    state: &ExtState,
    signed: bool,
    txn: &str,
    staging: &Path,
) -> Result<InstallReport, InstallError> {
    let id = entry.id.as_str();
    let crash = |step: Step| if crash_at == Some(step) { Err(InstallError::Interrupted) } else { Ok(()) };
    extract_package(package, staging)?;
    verify_unpacked(staging)?;
    let staged_plugin = staging.join("plugin");
    let raw = std::fs::read(staged_plugin.join(MANIFEST)).map_err(|e| e.to_string())?;
    let loaded = parse_manifest(&raw, &staged_plugin, id).map_err(|e| format!("refused: {e}"))?;
    let spec = loaded
        .manifest
        .extension
        .clone()
        .ok_or_else(|| "refused: the package manifest is not schemaVersion 2".to_string())?;
    check_compat(&spec, host).map_err(|e| format!("refused: {e}"))?;
    if spec.version != entry.version {
        return Err(format!("refused: the package is {} but the catalog says {}", spec.version, entry.version).into());
    }
    if spec.permissions != entry.permissions {
        return Err("refused: the package's permissions differ from the catalog's".to_string().into());
    }
    if let Some(app_dir) = &spec.runtime.app_dir {
        if !staging.join("runtime").join(app_dir).is_dir() {
            return Err(format!("refused: the package has no runtime/{app_dir}").into());
        }
    }
    let previous = state.installed.get(id);
    let added = match previous {
        Some(prev) => prev.permissions.added_in(&spec.permissions),
        None => spec.permissions.lines(),
    };
    if !added.is_empty() && accepted != Some(&spec.permissions) {
        return Err(InstallError::NeedsReview { permissions: spec.permissions.clone(), added });
    }
    crash(Step::Extracted)?;
    let dest = xp.plugin(id);
    let existed = std::fs::symlink_metadata(&dest).is_ok();
    if existed && !ours(&dest) {
        return Err(format!("refused: plugins/{id} is a folder you made (no installer marker); rename it first").into());
    }
    let replaced_legacy = existed && dest.join(BUNDLED_MARKER).is_file() && !dest.join(EXT_MARKER).is_file();
    let marker = json!({ "id": id, "version": spec.version, "packageSha256": entry.sha256 });
    std::fs::write(staged_plugin.join(EXT_MARKER), serde_json::to_vec_pretty(&marker).unwrap_or_default())
        .map_err(|e| e.to_string())?;
    let hash = parse_manifest(&raw, &staged_plugin, id).map_err(|e| format!("refused: {e}"))?.hash;
    std::fs::create_dir_all(xp.dir(id)).map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&xp.plugins.user_root).map_err(|e| e.to_string())?;
    let runtime = xp.runtime(id);
    let journal = Journal {
        id: id.into(),
        txn: txn.into(),
        version: spec.version.clone(),
        old_plugin: existed.then(|| xp.plugins.user_root.join(format!(".{id}.old-{txn}"))),
        old_runtime: runtime.exists().then(|| xp.dir(id).join(format!(".runtime.old-{txn}"))),
        staging: staging.to_path_buf(),
    };
    write_json_atomic(&xp.journal(id), &serde_json::to_value(&journal).map_err(|e| e.to_string())?)?;
    before_swap(&dest);
    if let Some(old) = &journal.old_plugin {
        std::fs::rename(&dest, old).map_err(|e| e.to_string())?;
    }
    crash(Step::PluginMovedAside)?;
    std::fs::rename(&staged_plugin, &dest).map_err(|e| e.to_string())?;
    crash(Step::PluginSwapped)?;
    if let Some(old) = &journal.old_runtime {
        std::fs::rename(&runtime, old).map_err(|e| e.to_string())?;
    }
    if staging.join("runtime").is_dir() {
        std::fs::rename(staging.join("runtime"), &runtime).map_err(|e| e.to_string())?;
    }
    crash(Step::RuntimeSwapped)?;
    // Commit point: the state record names this transaction.
    let mut state = ExtState::load(&xp.state_file());
    let previous_version = state
        .installed
        .get(id)
        .map(|i| i.version.clone())
        .or_else(|| state.legacy.get(id).and_then(|l| l.version.clone()));
    state.installed.insert(
        id.into(),
        Installed {
            version: spec.version.clone(),
            package_sha256: entry.sha256.to_ascii_lowercase(),
            plugin_hash: hash.clone(),
            permissions: spec.permissions.clone(),
            signed,
            installed_at: now(),
            previous_version: previous_version.clone(),
            txn: txn.into(),
        },
    );
    state.legacy.remove(id);
    state.save(&xp.state_file())?;
    crash(Step::StateSaved)?;
    finish_commit(xp, &journal, &hash)?;
    Ok(InstallReport { id: id.into(), version: spec.version, previous_version, signed, replaced_legacy })
}

/// After the commit point: trust the installed hash, drop the old copies and
/// the journal.
fn finish_commit(xp: &ExtPaths, journal: &Journal, hash: &str) -> Result<(), String> {
    let mut plugin_state = PluginState::load(&xp.plugins.state_file);
    if plugin_state.bundled_trust.get(&journal.id).map(String::as_str) != Some(hash) {
        plugin_state.bundled_trust.insert(journal.id.clone(), hash.to_string());
        plugin_state.save(&xp.plugins.state_file)?;
    }
    for old in [&journal.old_plugin, &journal.old_runtime].into_iter().flatten() {
        let _ = std::fs::remove_dir_all(old);
    }
    let _ = std::fs::remove_dir_all(&journal.staging);
    std::fs::remove_file(xp.journal(&journal.id)).map_err(|e| e.to_string())
}

/// Finishes or undoes an install of `id` that stopped mid-way (crash, power
/// loss, failed rename). Committed (the state names the journal's
/// transaction): finish. Otherwise: put the previous plugin and runtime back.
pub(crate) fn recover_one(xp: &ExtPaths, id: &str) -> Result<(), String> {
    let path = xp.journal(id);
    let Ok(raw) = std::fs::read(&path) else { return Ok(()) };
    let Ok(journal) = serde_json::from_slice::<Journal>(&raw) else {
        return std::fs::remove_file(&path).map_err(|e| e.to_string());
    };
    // The journal names folders recovery renames and deletes: only the exact ones an install of
    // this id writes are accepted, never a path the file was edited to name.
    if !journal_paths_ok(xp, id, &journal) {
        return Err(format!("refused: the install journal of {id} names unexpected paths; left in place for review"));
    }
    let state = ExtState::load(&xp.state_file());
    if let Some(installed) = state.installed.get(id).filter(|i| i.txn == journal.txn) {
        return finish_commit(xp, &journal, &installed.plugin_hash.clone());
    }
    let dest = xp.plugin(id);
    if let Some(old) = journal.old_plugin.as_ref().filter(|o| o.exists()) {
        if dest.exists() {
            let _ = std::fs::remove_dir_all(&dest);
        }
        std::fs::rename(old, &dest).map_err(|e| e.to_string())?;
    } else if journal.old_plugin.is_none() && dest.join(EXT_MARKER).is_file() {
        // A fresh install that never committed: remove the half-placed copy.
        let _ = std::fs::remove_dir_all(&dest);
    }
    let runtime = xp.runtime(id);
    if let Some(old) = journal.old_runtime.as_ref().filter(|o| o.exists()) {
        if runtime.exists() {
            let _ = std::fs::remove_dir_all(&runtime);
        }
        std::fs::rename(old, &runtime).map_err(|e| e.to_string())?;
    } else if journal.old_runtime.is_none() && !state.installed.contains_key(id) {
        let _ = std::fs::remove_dir_all(&runtime);
    }
    let _ = std::fs::remove_dir_all(&journal.staging);
    std::fs::remove_file(&path).map_err(|e| e.to_string())
}

/// Whether every path in a journal is the one `stage_and_swap` would have written for `id` and
/// the journal's own transaction.
fn journal_paths_ok(xp: &ExtPaths, id: &str, journal: &Journal) -> bool {
    let txn_ok = !journal.txn.is_empty() && journal.txn.chars().all(|c| c.is_ascii_alphanumeric() || c == '-');
    txn_ok
        && journal.id == id
        && journal.staging == xp.root.join(format!(".staging-{id}-{}", journal.txn))
        && journal.old_plugin.as_ref().is_none_or(|p| *p == xp.plugins.user_root.join(format!(".{id}.old-{}", journal.txn)))
        && journal.old_runtime.as_ref().is_none_or(|p| *p == xp.dir(id).join(format!(".runtime.old-{}", journal.txn)))
}

/// At launch: every unfinished transaction, plus stray staging folders.
pub(crate) fn recover(xp: &ExtPaths) -> Vec<(String, Result<(), String>)> {
    let mut out = Vec::new();
    let Ok(entries) = std::fs::read_dir(&xp.root) else { return out };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with(".staging-") {
            let _ = std::fs::remove_dir_all(entry.path());
        } else if valid_id(&name) && entry.path().join(JOURNAL).is_file() {
            out.push((name.clone(), recover_one(xp, &name)));
        }
    }
    out
}

/// Installs the newest catalog version of `id` (the package is copied from
/// the local catalog into a private download folder first).
pub(crate) fn install_from_catalog(
    xp: &ExtPaths,
    id: &str,
    accepted: Option<&Permissions>,
    host: &Host,
    before_swap: &dyn Fn(&Path),
) -> Result<InstallReport, InstallError> {
    let state = ExtState::load(&xp.state_file());
    let (location, _) = catalog_location(xp, &state);
    let index = catalog_index(&location)?;
    let catalog = load_catalog(&index)?;
    let entry = latest(&catalog, id).ok_or_else(|| format!("{id} is not in the catalog"))?.clone();
    let source = index.parent().unwrap_or(Path::new(".")).join(&entry.package);
    let downloads = xp.root.join(".downloads");
    std::fs::create_dir_all(&downloads).map_err(|e| e.to_string())?;
    let local = downloads.join(format!("{}.{}", entry.package, uuid::Uuid::new_v4().simple()));
    std::fs::copy(&source, &local).map_err(|e| format!("The package could not be fetched from the catalog: {e}"))?;
    let result = install_package(xp, &local, &entry, accepted, host, before_swap, None);
    let _ = std::fs::remove_file(&local);
    result
}

/// The location and whether it is the implicit, optional default.
fn catalog_location(xp: &ExtPaths, state: &ExtState) -> (String, bool) {
    state
        .catalog
        .clone()
        .or_else(|| std::env::var("ANTE_EXTENSION_CATALOG").ok().filter(|v| !v.trim().is_empty()))
        .map(|location| (location, false))
        .unwrap_or_else(|| (xp.root.join("catalog").to_string_lossy().into_owned(), true))
}

// ---------------------------------------------------------------------------
// Uninstall

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UninstallReport {
    pub id: String,
    pub removed: Vec<String>,
    pub kept: Vec<String>,
}

/// Removes the extension's code (plugin folder and runtime). Keeps its data
/// unless `delete_data`, which removes only `<app data>/extensions/<id>/` and
/// the `<app data>` entries its manifest lists in `data.appData`. Project
/// documents are never touched (no project path is involved at all).
pub(crate) fn uninstall(xp: &ExtPaths, id: &str, delete_data: bool) -> Result<UninstallReport, String> {
    if !valid_id(id) {
        return Err(format!("{id} is not an extension id"));
    }
    recover_one(xp, id)?;
    let dest = xp.plugin(id);
    let mut state = ExtState::load(&xp.state_file());
    let exists = std::fs::symlink_metadata(&dest).is_ok();
    if exists && !ours(&dest) {
        return Err(format!("plugins/{id} is not an installed extension; remove it from Settings › Plugins instead"));
    }
    if !exists && !state.installed.contains_key(id) && !state.legacy.contains_key(id) {
        return Err(format!("{id} is not installed"));
    }
    let spec = std::fs::read(dest.join(MANIFEST))
        .ok()
        .and_then(|raw| serde_json::from_slice::<Value>(&raw).ok())
        .and_then(|v| serde_json::from_value::<ExtensionSpec>(v.get("extension")?.clone()).ok());
    let mut removed = Vec::new();
    let mut kept = Vec::new();
    if exists {
        let trash = xp.plugins.user_root.join(format!(".{id}.removing-{}", uuid::Uuid::new_v4().simple()));
        std::fs::rename(&dest, &trash).map_err(|e| e.to_string())?;
        let _ = std::fs::remove_dir_all(&trash);
        removed.push(format!("plugins/{id}"));
    }
    if xp.runtime(id).exists() {
        std::fs::remove_dir_all(xp.runtime(id)).map_err(|e| e.to_string())?;
        removed.push(format!("extensions/{id}/runtime"));
    }
    state.installed.remove(id);
    state.legacy.remove(id);
    state.save(&xp.state_file())?;
    let mut plugin_state = PluginState::load(&xp.plugins.state_file);
    if plugin_state.bundled_trust.remove(id).is_some() {
        plugin_state.save(&xp.plugins.state_file)?;
    }
    let data_names = spec.map(|s| s.data.app_data).unwrap_or_default();
    if delete_data {
        if xp.dir(id).exists() {
            std::fs::remove_dir_all(xp.dir(id)).map_err(|e| e.to_string())?;
            removed.push(format!("extensions/{id}"));
        }
        for name in data_names.iter().filter(|n| valid_data_name(id, n)) {
            let path = xp.app_data.join(name);
            if let Ok(meta) = std::fs::symlink_metadata(&path) {
                if meta.is_dir() {
                    std::fs::remove_dir_all(&path).map_err(|e| e.to_string())?;
                } else {
                    std::fs::remove_file(&path).map_err(|e| e.to_string())?;
                }
                removed.push(name.clone());
            }
        }
    } else {
        if xp.data(id).exists() {
            kept.push(format!("extensions/{id}/data"));
        }
        kept.extend(data_names.into_iter().filter(|n| xp.app_data.join(n).exists()));
    }
    kept.push("project documents (never removed)".into());
    Ok(UninstallReport { id: id.into(), removed, kept })
}

// ---------------------------------------------------------------------------
// Migration from bundled copies

/// Records every app-installed plugin copy (`.ante-bundled`) that this build
/// no longer ships (`shipped(id)` false) as "legacy bundled". Nothing is
/// moved, deleted, trusted or downloaded: the folder, its data, its enable
/// state and nav prefs stay; the settings list offers the package as an
/// update. Returns the ids newly recorded.
pub(crate) fn migrate_legacy(xp: &ExtPaths, shipped: &dyn Fn(&str) -> bool) -> Result<Vec<String>, String> {
    let mut state = ExtState::load(&xp.state_file());
    let mut found = Vec::new();
    let mut changed = false;
    let Ok(entries) = std::fs::read_dir(&xp.plugins.user_root) else { return Ok(found) };
    let mut present = BTreeSet::new();
    for entry in entries.flatten() {
        let Some(id) = entry.file_name().to_str().map(str::to_string) else { continue };
        let dir = entry.path();
        if !valid_id(&id) || !std::fs::symlink_metadata(dir.join(BUNDLED_MARKER)).is_ok_and(|m| m.is_file()) || dir.join(EXT_MARKER).exists() {
            continue;
        }
        if shipped(&id) || state.installed.contains_key(&id) {
            continue;
        }
        present.insert(id.clone());
        if state.legacy.contains_key(&id) {
            continue;
        }
        let content_hash = tree_content_hash(&dir, false).unwrap_or_default();
        state.legacy.insert(id.clone(), Legacy { version: read_version(&dir), content_hash, detected_at: now() });
        found.push(id);
        changed = true;
    }
    let before = state.legacy.len();
    state.legacy.retain(|id, _| present.contains(id));
    changed |= state.legacy.len() != before;
    if changed {
        state.save(&xp.state_file())?;
    }
    Ok(found)
}

// ---------------------------------------------------------------------------
// Listing

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionRow {
    pub id: String,
    pub display_name: String,
    pub icon: String,
    /// `installed`, `legacy-bundled`, `available` or `incompatible`.
    pub status: String,
    pub installed_version: Option<String>,
    pub legacy_version: Option<String>,
    pub available_version: Option<String>,
    pub update_available: bool,
    pub package_size: Option<u64>,
    pub signed: bool,
    /// The catalog package's permissions (to review before installing).
    pub permissions: Option<Permissions>,
    pub permission_lines: Vec<String>,
    /// What an update would add to what was accepted.
    pub added_permissions: Vec<String>,
    pub incompatible: Option<String>,
    pub publisher: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionsListing {
    pub catalog: String,
    /// Why the catalog could not be read (installed extensions are unaffected).
    pub catalog_error: Option<String>,
    pub require_signatures: bool,
    pub rows: Vec<ExtensionRow>,
}

/// Installed, legacy and catalog extensions. Only an absent implicit catalog
/// is optional; catalog errors never hide installed rows.
pub(crate) fn listing(xp: &ExtPaths, host: &Host) -> ExtensionsListing {
    let state = ExtState::load(&xp.state_file());
    let (location, is_default) = catalog_location(xp, &state);
    let catalog = catalog_index(&location).and_then(|index| {
        if is_default && matches!(index.symlink_metadata(), Err(e) if e.kind() == std::io::ErrorKind::NotFound) {
            return Ok(None);
        }
        load_catalog(&index).map(Some)
    });
    let (catalog, catalog_error) = match catalog {
        Ok(c) => (c, None),
        Err(e) => (None, Some(e)),
    };
    let mut ids: BTreeSet<String> = state.installed.keys().chain(state.legacy.keys()).cloned().collect();
    if let Some(c) = &catalog {
        ids.extend(c.extensions.iter().map(|e| e.id.clone()));
    }
    let rows = ids
        .into_iter()
        .map(|id| {
            let installed = state.installed.get(&id);
            let legacy = state.legacy.get(&id);
            let entry = catalog.as_ref().and_then(|c| latest(c, &id));
            let installed_spec = std::fs::read(xp.plugin(&id).join(MANIFEST))
                .ok()
                .and_then(|raw| serde_json::from_slice::<Value>(&raw).ok())
                .and_then(|v| serde_json::from_value::<ExtensionSpec>(v.get("extension")?.clone()).ok());
            let incompatible = entry.and_then(|e| entry_compat(e, host).err());
            let newer = |current: Option<&str>| {
                entry.is_some_and(|e| {
                    current.and_then(|c| semver::Version::parse(c).ok()).is_none_or(|c| {
                        semver::Version::parse(&e.version).is_ok_and(|v| v > c)
                    })
                })
            };
            let status = if installed.is_some() {
                "installed"
            } else if legacy.is_some() {
                "legacy-bundled"
            } else if incompatible.is_some() {
                "incompatible"
            } else {
                "available"
            };
            let update_available = match (installed, legacy) {
                (Some(i), _) => newer(Some(&i.version)),
                (None, Some(_)) => entry.is_some(),
                _ => false,
            } && incompatible.is_none();
            let added = match (installed, entry) {
                (Some(i), Some(e)) => i.permissions.added_in(&e.permissions),
                (None, Some(e)) => e.permissions.lines(),
                _ => Vec::new(),
            };
            ExtensionRow {
                display_name: entry
                    .and_then(|e| e.display_name.clone())
                    .or_else(|| installed_spec.as_ref().and_then(|s| s.display_name.clone()))
                    .unwrap_or_else(|| id.clone()),
                icon: entry
                    .and_then(|e| e.icon.clone())
                    .or_else(|| installed_spec.as_ref().map(|s| s.icon.clone()))
                    .unwrap_or_else(|| "puzzle".into()),
                status: status.into(),
                installed_version: installed.map(|i| i.version.clone()),
                legacy_version: legacy.and_then(|l| l.version.clone()),
                available_version: entry.map(|e| e.version.clone()),
                update_available,
                package_size: entry.map(|e| e.size),
                // Only a signature that verifies against a trusted key counts as "signed".
                signed: entry.is_some_and(|e| verified_signer(xp, e).is_some()),
                permission_lines: entry.map(|e| e.permissions.lines()).unwrap_or_default(),
                permissions: entry.map(|e| e.permissions.clone()),
                added_permissions: added,
                incompatible,
                publisher: match entry.and_then(|e| e.publisher.as_ref().map(|p| (p, verified_signer(xp, e)))) {
                    Some((p, signer)) => Some(publisher_label(p, signer.as_deref())),
                    None => installed_spec.as_ref().map(|s| {
                        let signer = installed.filter(|i| i.signed).map(|_| "installed-signed");
                        publisher_label(&s.publisher, signer)
                    }),
                },
                id,
            }
        })
        .collect();
    ExtensionsListing { catalog: location, catalog_error, require_signatures: state.require_signatures, rows }
}

/// Whether the packaged extension `id` is installed, trusted and enabled.
pub(crate) fn extension_active(xp: &ExtPaths, id: &str) -> bool {
    if !xp.plugin(id).join(EXT_MARKER).is_file() {
        return false;
    }
    let state = PluginState::load(&xp.plugins.state_file);
    discover(None, &xp.plugins.user_root)
        .iter()
        .any(|p| p.id == id && p.scope == super::Scope::User && state.is_active(p))
}

// ---------------------------------------------------------------------------
// App wiring

fn ext_paths(app: &tauri::AppHandle) -> Result<ExtPaths, String> {
    use tauri::Manager;
    Ok(ExtPaths::under(&app.path().app_data_dir().map_err(|e| e.to_string())?))
}

/// At launch, after `install_bundled_plugins`: finish or undo interrupted
/// installs, then record legacy bundled copies. Starts nothing and fetches
/// nothing.
pub fn startup(app: &tauri::AppHandle) {
    let Ok(xp) = ext_paths(app) else { return };
    for (id, result) in recover(&xp) {
        crate::app_log::warn("extensions.recovered", json!({ "id": id, "error": result.err() }));
    }
    let shipped = |id: &str| BUNDLED_REFERENCE.lock().map(|t| t.contains_key(id)).unwrap_or(false);
    if let Ok(found) = migrate_legacy(&xp, &shipped) {
        if !found.is_empty() {
            crate::app_log::warn("extensions.legacy_bundled", json!({ "ids": found }));
        }
    }
}

/// Stops every running service of the plugin folder `dir` (before its code
/// is replaced or removed). Other extensions' services are untouched.
fn stop_services_of(dir: &Path) {
    let canonical = std::fs::canonicalize(dir).unwrap_or_else(|_| dir.to_path_buf());
    for (key, _, _) in super::plugin_services::known() {
        if key.plugin_dir == canonical || key.plugin_dir == dir {
            super::plugin_services::stop(&key);
        }
    }
}

fn changed(app: &tauri::AppHandle) {
    use tauri::Emitter;
    super::sync_mcp_servers(app);
    super::sync_services(app);
    let _ = app.emit(super::CHANGED_EVENT, json!({ "cwd": null }));
}

#[tauri::command]
pub async fn extensions_list(app: tauri::AppHandle) -> Result<ExtensionsListing, String> {
    tauri::async_runtime::spawn_blocking(move || Ok(listing(&ext_paths(&app)?, &Host::current_with_node())))
        .await
        .map_err(|e| e.to_string())?
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum InstallResult {
    Installed { report: InstallReport, listing: ExtensionsListing },
    NeedsReview { permissions: Permissions, added: Vec<String> },
}

/// Install or update `id` from the local catalog. Pass the permissions the
/// user reviewed; without them (or when they differ) the answer is
/// `needsReview` and nothing changes.
#[tauri::command]
pub async fn extensions_install(
    app: tauri::AppHandle,
    id: String,
    accepted_permissions: Option<Permissions>,
) -> Result<InstallResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let xp = ext_paths(&app)?;
        let result = install_from_catalog(&xp, &id, accepted_permissions.as_ref(), &Host::current_with_node(), &stop_services_of);
        match result {
            Ok(report) => {
                changed(&app);
                Ok(InstallResult::Installed { report, listing: listing(&xp, &Host::current_with_node()) })
            }
            Err(InstallError::NeedsReview { permissions, added }) => Ok(InstallResult::NeedsReview { permissions, added }),
            Err(error) => Err(error.to_string()),
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn extensions_uninstall(app: tauri::AppHandle, id: String, delete_data: bool) -> Result<UninstallReport, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let xp = ext_paths(&app)?;
        stop_services_of(&xp.plugin(&id));
        let report = uninstall(&xp, &id, delete_data)?;
        changed(&app);
        Ok(report)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn extensions_set_catalog(app: tauri::AppHandle, location: Option<String>) -> Result<ExtensionsListing, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let xp = ext_paths(&app)?;
        let location = location.map(|l| l.trim().to_string()).filter(|l| !l.is_empty());
        if let Some(l) = &location {
            catalog_index(l)?;
        }
        let mut state = ExtState::load(&xp.state_file());
        state.catalog = location;
        state.save(&xp.state_file())?;
        Ok(listing(&xp, &Host::current_with_node()))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Whether a packaged extension is installed and active (the base UI hides
/// features such as Markets without it).
#[tauri::command(async)]
pub fn extensions_active(app: tauri::AppHandle, id: String) -> Result<bool, String> {
    Ok(extension_active(&ext_paths(&app)?, &id))
}

#[cfg(test)]
#[path = "plugin_extensions_tests.rs"]
mod tests;

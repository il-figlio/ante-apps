//! Carries keychain items across the rename from Ante Desktop to Ante Desktop.
//!
//! macOS keys a generic-password item to its service name, and several of ours were named after
//! the old product. Renaming them alone would look to the app exactly like a fresh install: the
//! saved Claude token gone, the desktop's mobile identity missing (so a desktop with paired phones
//! refuses to start a new one and every pairing has to be made again), and the integrity key gone,
//! which makes everything already on disk fail verification.
//!
//! Each item is **copied**, not moved. The new bundle identifier makes this a separate application
//! to macOS, so the previous build stays installed beside it and an owner who opens it again must
//! still find it working. That is the same reason [`crate::data_migration`] copies the data folder.
//!
//! Reading an item the previous app saved makes macOS ask for the login password, once per item,
//! because the item's access list names that app. On macOS only an explicit Settings action reads
//! the optional phone token. Other items migrate once at [`run_at_launch`]. It first finds
//! which old items exist from their attributes alone (which never prompts), says in a dialog what
//! is about to happen, and lets the owner skip it; then it reads them back to back so the prompts
//! arrive together. What became of each item is kept in [`RECORD_FILE`] in the data folder, and
//! nothing reads an old name for that item again. Only a key explicitly denied or skipped is replaced
//! once, so data the old build signed fails verification once and everything works after that.
//!
//! One item is deliberately absent: the owner updater key's password
//! belongs to the build machine, not to an install, and renaming it would break signing until
//! someone recreated it by hand.

// The launch carry-over is macOS only: the data folder (and so the old app's items) is only
// carried across there.
#![cfg_attr(not(target_os = "macos"), allow(dead_code))]

use serde::{Deserialize, Serialize};
use std::path::Path;

/// The desktop's mobile identity and the integrity key, which share a service.
pub(crate) const MOBILE_LINK_SERVICE: &str = "xyz.roguelitelabs.ante-desktop.mobile-link";
/// The Claude token for sandboxed phone turns.
pub(crate) const PHONE_CLAUDE_SERVICE: &str = "ante-desktop-phone-claude";

/// Only migrate services used by this Desktop, not upstream Ante Desktop's separate namespace.
const LEGACY: [(&str, &[&str]); 2] = [
    (
        MOBILE_LINK_SERVICE,
        &[crate::desktop_compatibility::LINK_SERVICE],
    ),
    (PHONE_CLAUDE_SERVICE, &[crate::desktop_compatibility::PHONE_SERVICE]),
];

/// What became of each item, in the app data folder: `{"v":1,"items":[{"service":…,"account":…,
/// "outcome":…}]}`, with the item's new service and account.
pub(crate) const RECORD_FILE: &str = "keychain-carry-over.json";

/// The dialog's two buttons.
const BRING_OVER: &str = "Bring them over";
const START_FRESH: &str = "Start fresh";

/// Copies `account`'s value from the first pre-rename name that has one, when `service` has none.
///
/// On macOS it never touches an old name: each read of one can raise a keychain prompt, and only
/// the announced carry-over at launch ([`run_at_launch`]) may cause those. Elsewhere it stops once
/// an outcome is recorded for the item.
///
/// A denied read must never be treated as permission to generate a replacement key.
pub(crate) fn carry_over(service: &str, account: &str) -> keyring::Result<bool> {
    let Some((_, legacy)) = LEGACY.iter().find(|(name, _)| *name == service) else {
        return Ok(false);
    };
    if cfg!(target_os = "macos") || recorded(service, account).is_some() {
        return Ok(false);
    }
    carry_over_from(service, legacy, account)
}

// The service and the Application Support component of the account changed together.
fn legacy_account(account: &str) -> String {
    let Some((kind, path)) = account.split_once(':') else {
        return account.to_owned();
    };
    let mut old = std::path::PathBuf::new();
    for component in std::path::Path::new(path).components() {
        if component.as_os_str() == "xyz.roguelitelabs.ante-desktop"
            && old.ends_with("Application Support")
        {
            old.push(crate::data_migration::LEGACY_BUNDLE_ID);
        } else {
            old.push(component);
        }
    }
    format!("{kind}:{}", old.display())
}

/// The part that does the work, with the old names given explicitly so a test can use throwaways.
fn carry_over_from(service: &str, legacy: &[&str], account: &str) -> keyring::Result<bool> {
    if read(service, account)?.is_some() {
        return Ok(false);
    }
    let previous = legacy_account(account);
    for old in legacy {
        if let Some(value) = read(old, &previous)? {
            keyring::Entry::new(service, account)?.set_password(&value)?;
            return Ok(true);
        }
    }
    Ok(false)
}

fn read(service: &str, account: &str) -> keyring::Result<Option<String>> {
    match keyring::Entry::new(service, account)?.get_password() {
        Ok(value) => Ok(Some(value)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(error) => Err(error),
    }
}

// ---------------------------------------------------------------------------
// The one announced carry-over at launch

/// What became of one item. Once one is recorded, the item's old name is never read again.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Outcome {
    /// Read under the old name and saved under the new one.
    Copied,
    /// The owner denied or cancelled the macOS authentication prompt.
    Denied,
    /// Neither name held it.
    Absent,
    /// The owner chose Start fresh.
    Skipped,
    /// The new name already held it, so the old one was not needed.
    Present,
}

/// What an item is, which decides what replaces it when it is not brought over.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Kind {
    /// The desktop's mobile identity: never invented while phones are paired with the old one.
    Identity,
    /// An integrity key: replaced by a new one, so old signed data fails once (fail closed).
    Key,
    /// A "done once" marker: set, so the one-time step it guards is treated as done (fail closed).
    Marker,
    /// The Claude token for phone turns: simply absent.
    Token,
}

struct Item {
    kind: Kind,
    service: &'static str,
    account: String,
}

/// Every item this app keeps under a renamed service, for the data folder `data`. Each account
/// comes from the function its reader uses, so the two cannot drift apart.
fn items(data: &Path) -> Vec<Item> {
    let item = |kind, service, account| Item { kind, service, account };
    vec![
        item(
            Kind::Identity,
            MOBILE_LINK_SERVICE,
            crate::mobile_access::identity_account(&crate::mobile_access::config_path(data)),
        ),
        item(Kind::Key, MOBILE_LINK_SERVICE, crate::mobile_access::operator::integrity_account(data)),
        item(Kind::Key, MOBILE_LINK_SERVICE, crate::origin_cutoff::key_account(data)),
        item(Kind::Marker, MOBILE_LINK_SERVICE, crate::origin_cutoff::marker_account(data)),
        item(Kind::Key, MOBILE_LINK_SERVICE, crate::ante::signing_account_in(data)),
    ]
}

/// Only the workspace's explicit import action may request the old phone token.
pub(crate) fn import_phone_token() -> keyring::Result<bool> {
    carry_over_from(PHONE_CLAUDE_SERVICE, legacy_names(PHONE_CLAUDE_SERVICE), crate::claude_phone_token::ACCOUNT)
}

fn legacy_names(service: &str) -> &'static [&'static str] {
    LEGACY.iter().find(|(name, _)| *name == service).map_or(&[], |(_, legacy)| legacy)
}

#[derive(Default, Serialize, Deserialize)]
struct Record {
    #[serde(default = "record_version")]
    v: u32,
    #[serde(default)]
    items: Vec<Entry>,
    // Launch-only: no persisted outcome means the next launch can retry.
    #[serde(skip)]
    pending: Vec<(&'static str, String)>,
}

#[derive(Serialize, Deserialize)]
struct Entry {
    service: String,
    account: String,
    outcome: Outcome,
}

fn record_version() -> u32 {
    1
}

impl Record {
    fn outcome(&self, service: &str, account: &str) -> Option<Outcome> {
        self.items.iter().find(|e| e.service == service && e.account == account).map(|e| e.outcome)
    }

    fn set(&mut self, service: &str, account: &str, outcome: Outcome) {
        self.items.retain(|e| !(e.service == service && e.account == account));
        self.items.push(Entry { service: service.to_owned(), account: account.to_owned(), outcome });
    }

    /// A missing or unreadable record settles nothing: the next launch asks again, announced.
    fn load(path: &Path) -> Self {
        std::fs::read(path).ok().and_then(|bytes| serde_json::from_slice(&bytes).ok()).unwrap_or_default()
    }

    fn save(&mut self, path: &Path) -> std::io::Result<()> {
        self.v = record_version();
        let temp = path.with_file_name(format!(".{RECORD_FILE}.{}", uuid::Uuid::new_v4().simple()));
        std::fs::write(&temp, serde_json::to_vec_pretty(self)?)?;
        std::fs::rename(&temp, path).inspect_err(|_| {
            let _ = std::fs::remove_file(&temp);
        })
    }
}

/// The record this launch settled, for readers that need to say why an item is missing.
static SETTLED: std::sync::OnceLock<Record> = std::sync::OnceLock::new();

/// What became of `account` under `service` at the launch carry-over, if it has run.
pub(crate) fn recorded(service: &str, account: &str) -> Option<Outcome> {
    SETTLED.get()?.outcome(service, account)
}

/// A temporary failure must not let first use persist a replacement over the
/// pending key or marker. A fresh install has no pending items.
#[cfg(not(test))]
pub(crate) fn pending(service: &str, account: &str) -> bool {
    SETTLED.get().is_some_and(|record| record.pending.iter().any(|(s, a)| *s == service && a == account))
}

/// What is known about one item before anything secret is read.
#[derive(Clone, Copy, Debug, Default)]
struct Seen {
    recorded: Option<Outcome>,
    /// Whether the new name holds it; `None` when not looked at, or the keychain could not tell.
    in_new: Option<bool>,
    /// Whether an old name holds it, likewise.
    in_legacy: Option<bool>,
    /// Whether bringing it over means reading its secret, which is what prompts. A marker's whole
    /// meaning is that it exists, so it is copied from its attributes alone and never asked about.
    secret: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Choice {
    BringOver,
    StartFresh,
}

/// What the carry-over does with one item.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Action {
    /// Nothing now: settled already, no old folder, or the keychain could not tell.
    Leave,
    /// Only an old name holds it, and the owner has not chosen yet.
    Ask,
    /// Read it under the old name (this is what prompts, unless it is a marker) and save it under
    /// the new one.
    Read,
    /// Record this without reading anything.
    Record(Outcome),
}

/// The decision, from facts alone: it touches neither the keychain nor the disk. Without the old
/// data folder nothing happens, and an item with a recorded outcome is never read again. Only an
/// item that the new name lacks and an old name holds is ever read, and only once the owner chose
/// to bring it over.
fn plan(legacy_folder: bool, seen: &[Seen], choice: Option<Choice>) -> Vec<Action> {
    seen.iter()
        .map(|s| {
            if !legacy_folder || s.recorded.is_some() {
                return Action::Leave;
            }
            match (s.in_new, s.in_legacy) {
                (Some(true), _) => Action::Record(Outcome::Present),
                (Some(false), Some(false)) => Action::Record(Outcome::Absent),
                (Some(false), Some(true)) if !s.secret => Action::Read,
                (Some(false), Some(true)) => match choice {
                    None => Action::Ask,
                    Some(Choice::BringOver) => Action::Read,
                    Some(Choice::StartFresh) => Action::Record(Outcome::Skipped),
                },
                _ => Action::Leave,
            }
        })
        .collect()
}

/// What replaces an item that was not brought over.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Fill {
    FreshKey,
    SetMarker,
}

/// Never the old value: a denied read is no permission to reuse or guess it.
fn fill(kind: Kind, outcome: Outcome) -> Option<Fill> {
    match (kind, outcome) {
        (Kind::Key, Outcome::Denied | Outcome::Skipped) => Some(Fill::FreshKey),
        (Kind::Marker, Outcome::Denied | Outcome::Skipped) => Some(Fill::SetMarker),
        _ => None,
    }
}

/// The dialog's title and text for the items about to be read, in plain words.
fn dialog_text(kinds: &[Kind]) -> (String, String) {
    let has = |wanted: &[Kind]| kinds.iter().any(|k| wanted.contains(k));
    let mut what = Vec::new();
    let mut lost = Vec::new();
    if has(&[Kind::Identity]) {
        what.push("your phone pairing");
        lost.push("paired phones will need pairing again");
    }
    if has(&[Kind::Key, Kind::Marker]) {
        what.push("the keys that protect your saved approvals and Ante files");
        lost.push("saved approvals will be reset");
        lost.push("your Ante files will ask you to accept them again");
    }
    if has(&[Kind::Token]) {
        what.push("your Claude token for phone turns");
        lost.push("the Claude token will need pasting again");
    }
    let ask = match kinds.len() {
        1 => "macOS will ask for your login password once; choose Always Allow.".to_owned(),
        n => format!("macOS will ask for your login password once for each of the {n} items; choose Always Allow."),
    };
    let message = format!(
        "Ante Desktop can bring over {} from the previous version of the app. {ask} Choose {START_FRESH} to skip: {}. \
         The previous version keeps its own copies either way.",
        list(&what),
        list(&lost),
    );
    ("Bring over your keychain items from the previous version?".to_owned(), message)
}

fn list(parts: &[&str]) -> String {
    match parts {
        [] => String::new(),
        [one] => (*one).to_owned(),
        [a, b] => format!("{a} and {b}"),
        [rest @ .., last] => format!("{}, and {last}", rest.join(", ")),
    }
}

#[derive(Debug, PartialEq, Eq)]
enum ReadFailure {
    Denied,
    Retry,
}

#[cfg(target_os = "macos")]
fn read_failure(error: keyring::Error) -> ReadFailure {
    // keyring wraps Security.framework's OSStatus. Never infer intent from
    // localized messages or from a locked/unavailable keychain.
    const AUTH_FAILED: i32 = -25293; // errSecAuthFailed
    const USER_CANCELED: i32 = -128; // errSecUserCanceled
    if let keyring::Error::PlatformFailure(cause) | keyring::Error::NoStorageAccess(cause) = error {
        if let Some(error) = cause.downcast_ref::<security_framework::base::Error>() {
            if matches!(error.code(), AUTH_FAILED | USER_CANCELED) {
                return ReadFailure::Denied;
            }
        }
    }
    ReadFailure::Retry
}

/// The keychain, as the carry-over uses it; a test supplies an in-memory one.
trait Store {
    /// Whether the item exists, from its attributes alone, so never a prompt. `None` when the
    /// keychain cannot tell.
    fn exists(&self, service: &str, account: &str) -> Option<bool>;
    /// The secret. For an item the previous app saved, this is what makes macOS ask.
    fn read(&self, service: &str, account: &str) -> Result<Option<String>, ReadFailure>;
    fn write(&self, service: &str, account: &str, value: &str) -> keyring::Result<()>;
}

/// Runs the carry-over against `store`: looks without reading, asks once through `ask` when an
/// old item is to be read, reads the chosen items back to back, replaces what was not brought over,
/// and records every outcome in `record_path`. Returns the record.
fn settle(
    legacy_folder: bool,
    record_path: &Path,
    items: &[Item],
    store: &impl Store,
    ask: impl FnOnce(&[Kind]) -> Choice,
) -> Record {
    let mut record = Record::load(record_path);
    let mut seen = Vec::with_capacity(items.len());
    let mut sources = Vec::with_capacity(items.len());
    for item in items {
        let mut s = Seen {
            recorded: record.outcome(item.service, &item.account),
            secret: item.kind != Kind::Marker,
            ..Seen::default()
        };
        let mut source = None;
        if legacy_folder && s.recorded.is_none() {
            s.in_new = store.exists(item.service, &item.account);
            if s.in_new == Some(false) {
                let previous = legacy_account(&item.account);
                s.in_legacy = Some(false);
                for old in legacy_names(item.service) {
                    match store.exists(old, &previous) {
                        Some(false) => {}
                        Some(true) => {
                            (s.in_legacy, source) = (Some(true), Some(*old));
                            break;
                        }
                        None => {
                            s.in_legacy = None;
                            break;
                        }
                    }
                }
            }
        }
        seen.push(s);
        sources.push(source);
    }

    let first = plan(legacy_folder, &seen, None);
    let asked: Vec<Kind> =
        items.iter().zip(&first).filter(|(_, a)| **a == Action::Ask).map(|(item, _)| item.kind).collect();
    let actions = if asked.is_empty() {
        first
    } else {
        let choice = ask(&asked);
        crate::app_log::info(
            "keychain.carry_over.choice",
            serde_json::json!({ "items": asked.len(), "choice": format!("{choice:?}") }),
        );
        plan(legacy_folder, &seen, Some(choice))
    };

    let mut changed = false;
    for ((item, action), source) in items.iter().zip(actions).zip(sources) {
        let outcome = match (action, source) {
            (Action::Record(outcome), _) => Some(outcome),
            (Action::Read, Some(old)) => copy(store, item, old),
            _ => None,
        };
        let Some(outcome) = outcome else {
            if legacy_folder && record.outcome(item.service, &item.account).is_none() {
                record.pending.push((item.service, item.account.clone()));
            }
            continue;
        };
        let kind = item.account.split_once(':').map_or(item.account.as_str(), |(kind, _)| kind);
        if let Some(fill) = fill(item.kind, outcome) {
            let filled = replace(store, item, fill);
            crate::app_log::warn(
                "keychain.carry_over.replaced",
                serde_json::json!({ "item": kind, "outcome": outcome, "fill": format!("{fill:?}"), "saved": filled }),
            );
        }
        crate::app_log::info("keychain.carry_over.item", serde_json::json!({ "item": kind, "outcome": outcome }));
        record.set(item.service, &item.account, outcome);
        changed = true;
    }
    if changed {
        if let Err(error) = record.save(record_path) {
            crate::app_log::error("keychain.carry_over.record", serde_json::json!({ "error": error.to_string() }));
        }
    }
    record
}

/// A failed read or write leaves the item unsettled (`None`) for a later
/// launch. Only an explicit denial authorizes a permanent replacement.
fn copy(store: &impl Store, item: &Item, old: &str) -> Option<Outcome> {
    let value = if item.kind == Kind::Marker {
        // Set is all a marker says, and the old one exists (that is why this runs).
        Ok(Some("1".to_owned()))
    } else {
        store.read(old, &legacy_account(&item.account))
    };
    match value {
        Ok(Some(value)) => match store.exists(item.service, &item.account)? {
            // Never replace an item that is already there.
            true => Some(Outcome::Present),
            false => store.write(item.service, &item.account, &value).ok().map(|()| Outcome::Copied),
        },
        Ok(None) => Some(Outcome::Absent),
        Err(ReadFailure::Denied) => Some(Outcome::Denied),
        Err(ReadFailure::Retry) => None,
    }
}

/// Saves the replacement under the new name, unless something is already there. A key that cannot
/// be saved now is made and saved on first use by `integrity::keychain_key`.
fn replace(store: &impl Store, item: &Item, fill: Fill) -> bool {
    if store.exists(item.service, &item.account) != Some(false) {
        return false;
    }
    let value = match fill {
        Fill::FreshKey => crate::integrity::hex(&crate::integrity::fresh_key()),
        Fill::SetMarker => "1".to_owned(),
    };
    store.write(item.service, &item.account, &value).is_ok()
}

/// The login keychain, through the same default keychain `keyring` reads and writes.
#[cfg(target_os = "macos")]
struct System;

#[cfg(target_os = "macos")]
impl Store for System {
    fn exists(&self, service: &str, account: &str) -> Option<bool> {
        exists(service, account)
    }
    fn read(&self, service: &str, account: &str) -> Result<Option<String>, ReadFailure> {
        read(service, account).map_err(read_failure)
    }
    fn write(&self, service: &str, account: &str, value: &str) -> keyring::Result<()> {
        keyring::Entry::new(service, account)?.set_password(value)
    }
}

/// Asks for the item's attributes only, never its data. The access list behind "wants to use your
/// confidential information" guards the data, so this needs no consent; and it runs with keychain
/// user interaction turned off, so even if it did, macOS would refuse it (and this answers `None`)
/// rather than prompt. It searches the user domain's default keychain, the one `keyring` uses.
#[cfg(target_os = "macos")]
fn exists(service: &str, account: &str) -> Option<bool> {
    use security_framework::item::{ItemClass, ItemSearchOptions};
    use security_framework::os::macos::keychain::{SecKeychain, SecPreferencesDomain};
    const NOT_FOUND: i32 = -25300; // errSecItemNotFound
    let keychain = SecKeychain::default_for_domain(SecPreferencesDomain::User).ok()?;
    // Process-wide while held, so only around this one query.
    let _no_prompt = SecKeychain::disable_user_interaction().ok()?;
    match ItemSearchOptions::new()
        .keychains(&[keychain])
        .class(ItemClass::generic_password())
        .service(service)
        .account(account)
        .load_attributes(true)
        .limit(1)
        .search()
    {
        Ok(found) => Some(!found.is_empty()),
        Err(error) if error.code() == NOT_FOUND => Some(false),
        Err(_) => None,
    }
}

/// Once per launch, right after the data folder is carried across, and only when the old data
/// folder exists. Settles every renamed item, asking the owner first through a native dialog when
/// an old one is to be read.
#[cfg(target_os = "macos")]
pub(crate) fn run_at_launch(app: &tauri::AppHandle) {
    use tauri::Manager;
    use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
    let Ok(data) = app.path().app_data_dir() else { return };
    let legacy_folder = crate::data_migration::legacy_dir_of(&data).is_some_and(|dir| dir.is_dir());
    let record = settle(legacy_folder, &data.join(RECORD_FILE), &items(&data), &System, |kinds| {
        let (title, message) = dialog_text(kinds);
        // Setup runs on the main thread, which the plugin warns against blocking. On macOS it is
        // safe for a dialog with no parent window: the plugin's main-thread task runs inline, and
        // rfd shows the alert (CFUserNotificationDisplayAlert) on a thread of its own.
        let bring = app
            .dialog()
            .message(message)
            .title(title)
            .kind(MessageDialogKind::Info)
            .buttons(MessageDialogButtons::OkCancelCustom(BRING_OVER.into(), START_FRESH.into()))
            .blocking_show();
        if bring { Choice::BringOver } else { Choice::StartFresh }
    });
    let _ = SETTLED.set(record);
}

#[cfg(test)]
fn write(service: &str, account: &str, value: &str) -> bool {
    keyring::Entry::new(service, account).is_ok_and(|e| e.set_password(value).is_ok())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn throwaway() -> String {
        format!("ante-desktop-rename-test-{}", uuid::Uuid::new_v4().simple())
    }

    #[test]
    fn migration_uses_the_previous_support_directory_for_path_scoped_accounts() {
        let root = "/Users/test/Library/Application Support";
        for (kind, suffix) in [
            ("desktop", "/mobile-access.json"),
            ("operator-approvals", ""),
            ("origin-cutoff", ""),
            ("origin-cutoff-set", ""),
            ("ante-files", "/antes"),
        ] {
            assert_eq!(
                legacy_account(&format!(
                    "{kind}:{root}/xyz.roguelitelabs.ante-desktop{suffix}"
                )),
                format!("{kind}:{root}/{}{suffix}", crate::desktop_compatibility::BUNDLE_ID)
            );
        }
        for account in ["oauth", "desktop:/tmp/xyz.roguelitelabs.ante-desktop/mobile-access.json",
            "desktop:/Library/Application Support/xyz.roguelitelabs.ante-desktop-dev/mobile-access.json"] {
            assert_eq!(legacy_account(account), account);
        }
    }

    /// A typo in any of these strands the owner's item under a name nothing reads, which looks
    /// exactly like losing it. They are the whole contract, so they are asserted literally.
    #[test]
    fn the_names_each_item_moves_between_are_exact() {
        assert_eq!(
            MOBILE_LINK_SERVICE,
            "xyz.roguelitelabs.ante-desktop.mobile-link"
        );
        assert_eq!(PHONE_CLAUDE_SERVICE, "ante-desktop-phone-claude");
        assert_eq!(
            LEGACY[0].1,
            [crate::desktop_compatibility::LINK_SERVICE]
        );
        assert_eq!(LEGACY[1].1, [crate::desktop_compatibility::PHONE_SERVICE]);
    }

    #[test]
    fn every_service_this_app_renames_has_an_old_name_to_look_under() {
        for (service, legacy) in LEGACY {
            assert!(!legacy.is_empty(), "{service} has no pre-rename name");
            for old in legacy {
                assert_ne!(*old, service, "{service} lists itself as its own old name");
            }
        }
    }

    #[test]
    fn a_value_under_an_old_name_is_copied_and_the_old_one_is_left_readable() {
        let (new, old) = (throwaway(), throwaway());
        let account = "desktop:/Users/test/Library/Application Support/xyz.roguelitelabs.ante-desktop/mobile-access.json";
        let previous = crate::desktop_compatibility::TEST_PREVIOUS_ACCOUNT;
        if !write(&old, previous, "carried") {
            eprintln!("keychain not writable here; skipping");
            return;
        }
        assert!(carry_over_from(&new, &[&old], account).unwrap());
        assert_eq!(read(&new, account).unwrap().as_deref(), Some("carried"));
        // The previous build is still installed and still has to work.
        assert_eq!(read(&old, previous).unwrap().as_deref(), Some("carried"));
        // A second launch finds the item in place and does nothing.
        assert!(!carry_over_from(&new, &[&old], account).unwrap());
        let _ = keyring::Entry::new(&new, account).map(|e| e.delete_credential());
        let _ = keyring::Entry::new(&old, previous).map(|e| e.delete_credential());
    }

    #[test]
    fn the_newest_old_name_wins_when_more_than_one_has_a_value() {
        let (new, newer_old, older_old, account) = (throwaway(), throwaway(), throwaway(), "acct");
        if !write(&newer_old, account, "newer") {
            eprintln!("keychain not writable here; skipping");
            return;
        }
        write(&older_old, account, "older");
        assert!(carry_over_from(&new, &[&newer_old, &older_old], account).unwrap());
        assert_eq!(read(&new, account).unwrap().as_deref(), Some("newer"));
        for s in [&new, &newer_old, &older_old] {
            let _ = keyring::Entry::new(s, account).map(|e| e.delete_credential());
        }
    }

    #[test]
    fn an_item_that_is_already_there_is_never_replaced() {
        let (new, old, account) = (throwaway(), throwaway(), "acct");
        if !write(&new, account, "mine") {
            eprintln!("keychain not writable here; skipping");
            return;
        }
        write(&old, account, "theirs");
        assert!(!carry_over_from(&new, &[&old], account).unwrap());
        assert_eq!(read(&new, account).unwrap().as_deref(), Some("mine"));
        for s in [&new, &old] {
            let _ = keyring::Entry::new(s, account).map(|e| e.delete_credential());
        }
    }

    #[test]
    fn nothing_happens_when_no_old_name_holds_a_value() {
        let (new, old, account) = (throwaway(), throwaway(), "acct");
        assert!(!carry_over_from(&new, &[&old], account).unwrap());
        assert_eq!(read(&new, account).unwrap(), None);
    }

    #[test]
    fn a_service_this_app_does_not_rename_is_left_alone() {
        assert!(!carry_over("some.other.service", "acct").unwrap());
    }

    // The launch carry-over, against an in-memory keychain that counts what it is asked.

    const SUPPORT: &str = "/Users/t/Library/Application Support/xyz.roguelitelabs.ante-desktop";
    const OLD_LINK: &str = crate::desktop_compatibility::LINK_SERVICE;
    const OLD_TOKEN: &str = crate::desktop_compatibility::PHONE_SERVICE;

    #[derive(Default)]
    struct Memory {
        items: std::cell::RefCell<std::collections::HashMap<(String, String), String>>,
        /// Old items whose read the owner denies at the macOS prompt.
        denied: Vec<(String, String)>,
        unavailable: bool,
        /// Every secret read of an old name: each one is a prompt on a real Mac.
        legacy_reads: std::cell::Cell<usize>,
        legacy_lookups: std::cell::Cell<usize>,
    }

    impl Memory {
        fn put(&self, service: &str, account: &str, value: &str) {
            self.items.borrow_mut().insert((service.into(), account.into()), value.into());
        }
        fn get(&self, service: &str, account: &str) -> Option<String> {
            self.items.borrow().get(&(service.into(), account.into())).cloned()
        }
        fn is_legacy(service: &str) -> bool {
            [OLD_LINK, OLD_TOKEN].contains(&service)
        }
    }

    impl Store for Memory {
        fn exists(&self, service: &str, account: &str) -> Option<bool> {
            if Self::is_legacy(service) {
                self.legacy_lookups.set(self.legacy_lookups.get() + 1);
            }
            Some(self.get(service, account).is_some())
        }
        fn read(&self, service: &str, account: &str) -> Result<Option<String>, ReadFailure> {
            if Self::is_legacy(service) {
                self.legacy_reads.set(self.legacy_reads.get() + 1);
            }
            if self.denied.iter().any(|(s, a)| s == service && a == account) {
                return Err(ReadFailure::Denied);
            }
            if self.unavailable {
                return Err(ReadFailure::Retry);
            }
            Ok(self.get(service, account))
        }
        fn write(&self, service: &str, account: &str, value: &str) -> keyring::Result<()> {
            self.put(service, account, value);
            Ok(())
        }
    }

    fn test_items() -> Vec<Item> {
        let item = |kind, service, account: String| Item { kind, service, account };
        vec![
            item(Kind::Identity, MOBILE_LINK_SERVICE, format!("desktop:{SUPPORT}/mobile-access.json")),
            item(Kind::Key, MOBILE_LINK_SERVICE, format!("operator-approvals:{SUPPORT}")),
            item(Kind::Marker, MOBILE_LINK_SERVICE, format!("origin-cutoff-set:{SUPPORT}")),
            item(Kind::Token, PHONE_CLAUDE_SERVICE, "oauth".into()),
        ]
    }

    /// The old app's copies of every test item, under the old service and data-folder names.
    fn old_install(denied: &[usize]) -> Memory {
        let items = test_items();
        let old_service = |item: &Item| if item.service == PHONE_CLAUDE_SERVICE { OLD_TOKEN } else { OLD_LINK };
        let memory = Memory {
            denied: denied
                .iter()
                .map(|&i| (old_service(&items[i]).to_owned(), legacy_account(&items[i].account)))
                .collect(),
            ..Memory::default()
        };
        for (i, item) in items.iter().enumerate() {
            memory.put(old_service(item), &legacy_account(&item.account), &format!("old-{i}"));
        }
        memory
    }

    fn outcomes(record: &Record) -> Vec<Option<Outcome>> {
        test_items().iter().map(|item| record.outcome(item.service, &item.account)).collect()
    }

    #[test]
    fn launch_skips_the_optional_phone_token() {
        assert!(items(Path::new(SUPPORT)).iter().all(|item| item.service != PHONE_CLAUDE_SERVICE));
    }

    #[test]
    fn without_the_old_data_folder_nothing_is_asked_read_or_recorded() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(RECORD_FILE);
        let memory = old_install(&[]);
        let record = settle(false, &path, &test_items(), &memory, |_| panic!("asked without an old install"));
        assert_eq!(outcomes(&record), vec![None; 4]);
        assert_eq!((memory.legacy_lookups.get(), memory.legacy_reads.get()), (0, 0));
        assert!(!path.exists());
    }

    #[test]
    fn bringing_items_over_asks_once_about_the_secrets_and_copies_everything() {
        let dir = tempfile::tempdir().unwrap();
        let memory = old_install(&[]);
        let mut asked = Vec::new();
        let record = settle(true, &dir.path().join(RECORD_FILE), &test_items(), &memory, |kinds| {
            asked.push(kinds.to_vec());
            Choice::BringOver
        });
        // The marker is copied from its attributes, so it is neither asked about nor read.
        assert_eq!(asked, vec![vec![Kind::Identity, Kind::Key, Kind::Token]]);
        assert_eq!(memory.legacy_reads.get(), 3);
        assert_eq!(outcomes(&record), vec![Some(Outcome::Copied); 4]);
        for (i, item) in test_items().iter().enumerate() {
            let expected = if item.kind == Kind::Marker { "1".to_owned() } else { format!("old-{i}") };
            assert_eq!(memory.get(item.service, &item.account), Some(expected));
        }
        // The old app keeps its copies.
        assert_eq!(memory.get(OLD_TOKEN, "oauth").as_deref(), Some("old-3"));
    }

    #[test]
    fn once_recorded_an_old_name_is_never_looked_at_again() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(RECORD_FILE);
        let memory = old_install(&[1]);
        settle(true, &path, &test_items(), &memory, |_| Choice::BringOver);
        let (lookups, reads) = (memory.legacy_lookups.get(), memory.legacy_reads.get());
        // A later launch, even after the owner removed the new items by hand.
        memory.items.borrow_mut().retain(|(service, _), _| Memory::is_legacy(service));
        let record = settle(true, &path, &test_items(), &memory, |_| panic!("asked again"));
        assert_eq!((memory.legacy_lookups.get(), memory.legacy_reads.get()), (lookups, reads));
        assert_eq!(outcomes(&record)[1], Some(Outcome::Denied));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn only_explicit_authentication_failures_are_denials() {
        for (status, expected) in [
            (-25293, ReadFailure::Denied),
            (-128, ReadFailure::Denied),
            (-25291, ReadFailure::Retry), // errSecNotAvailable
            (-25308, ReadFailure::Retry), // errSecInteractionNotAllowed
        ] {
            let error = security_framework::base::Error::from_code(status);
            assert_eq!(read_failure(keyring::macos::decode_error(error)), expected);
        }
        assert_eq!(read_failure(keyring::Error::BadEncoding(vec![])), ReadFailure::Retry);
    }

    #[test]
    fn transient_key_read_retries_without_recording_denial_or_replacing_the_key() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(RECORD_FILE);
        let mut memory = old_install(&[]);
        memory.unavailable = true;
        let items = test_items();
        let key = &items[1];
        let first = settle(true, &path, &items, &memory, |_| Choice::BringOver);
        assert!(first.pending.contains(&(key.service, key.account.clone())));
        assert_eq!(memory.get(key.service, &key.account), None);
        assert_eq!(outcomes(&Record::load(&path))[1], None);
        memory.unavailable = false;
        let second = settle(true, &path, &items, &memory, |_| Choice::BringOver);
        assert!(second.pending.is_empty());
        assert_eq!(outcomes(&second)[1], Some(Outcome::Copied));
        assert_eq!(memory.get(key.service, &key.account).as_deref(), Some("old-1"));
    }

    #[test]
    fn a_denied_key_is_replaced_once_by_a_new_one_never_by_the_old_value() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(RECORD_FILE);
        let memory = old_install(&[1]);
        let items = test_items();
        let record = settle(true, &path, &items, &memory, |_| Choice::BringOver);
        assert_eq!(
            outcomes(&record),
            vec![Some(Outcome::Copied), Some(Outcome::Denied), Some(Outcome::Copied), Some(Outcome::Copied)]
        );
        let key = memory.get(items[1].service, &items[1].account).expect("a new key is saved");
        assert_ne!(key, "old-1");
        assert!(crate::integrity::decode_key(&key).is_some(), "the new key is a 32-byte hex key");
        settle(true, &path, &items, &memory, |_| panic!("asked again"));
        assert_eq!(memory.get(items[1].service, &items[1].account), Some(key), "replaced only once");
    }

    #[test]
    fn starting_fresh_reads_nothing_secret_and_leaves_safe_replacements() {
        let dir = tempfile::tempdir().unwrap();
        let memory = old_install(&[]);
        let items = test_items();
        let record = settle(true, &dir.path().join(RECORD_FILE), &items, &memory, |_| Choice::StartFresh);
        assert_eq!(memory.legacy_reads.get(), 0);
        assert_eq!(
            outcomes(&record),
            vec![Some(Outcome::Skipped), Some(Outcome::Skipped), Some(Outcome::Copied), Some(Outcome::Skipped)]
        );
        // No identity is invented and no token appears; the key is new; the marker stays set.
        assert_eq!(memory.get(items[0].service, &items[0].account), None);
        assert_eq!(memory.get(items[3].service, &items[3].account), None);
        assert!(memory.get(items[1].service, &items[1].account).is_some_and(|k| k != "old-1"));
        assert_eq!(memory.get(items[2].service, &items[2].account).as_deref(), Some("1"));
    }

    #[test]
    fn an_item_already_under_the_new_name_is_kept_and_not_asked_about() {
        let dir = tempfile::tempdir().unwrap();
        let memory = old_install(&[]);
        let items = test_items();
        for item in &items {
            memory.put(item.service, &item.account, "mine");
        }
        let record = settle(true, &dir.path().join(RECORD_FILE), &items, &memory, |_| panic!("asked"));
        assert_eq!(outcomes(&record), vec![Some(Outcome::Present); 4]);
        assert!(items.iter().all(|item| memory.get(item.service, &item.account).as_deref() == Some("mine")));
        assert_eq!(memory.legacy_reads.get(), 0);
    }

    #[test]
    fn the_dialog_counts_the_prompts_and_says_what_starting_fresh_costs() {
        let (_, message) = dialog_text(&[Kind::Identity, Kind::Key, Kind::Token]);
        assert!(message.contains("once for each of the 3 items"));
        assert!(message.contains("Always Allow"));
        assert!(message.contains("paired phones will need pairing again"));
    }
}

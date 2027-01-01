//! In-app updates (Tauri updater): what this build is allowed to update to, and "install on quit".
//!
//! The channel is baked in at build time. `scripts/release.mjs --sign` passes `--config` to `tauri build`
//! with the one feed URL for the build's audience (`<base>/<feed tag>/latest.json`, see [`FEED_TAGS`]), so the endpoint in the
//! compiled config decides the channel: an owner build can only ever ask the `owner` feed, an external
//! build only `stable`. The webview reads it through [`updater_info`] and never builds a URL itself.
//!
//! The plugin verifies every download against `plugins.updater.pubkey`. Nothing here weakens that. The signature covers the
//! app and not what the feed says about it, so an older signed app could be offered under a newer number. [`install`] is the
//! only way to install, and compares the version in the app itself. The window may only ask the plugin for its `check`.

use serde::Serialize;
use std::sync::Mutex;
use std::time::Duration;
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager, ResourceId, Webview, WebviewWindow};
use tauri_plugin_updater::Update;

/// The only channels a feed may belong to. `stable` is for external releases, `owner` for the owner's own
/// `--audience owner` builds (including `--with-phone`).
pub const CHANNELS: [&str; 2] = ["stable", "owner"];

/// The fixed release tag whose `latest.json` is each channel's feed, in [`CHANNELS`] order.
/// Mirrors `FEED_TAGS` in scripts/updater-lib.mjs.
pub const FEED_TAGS: [&str; 2] = ["ante-desktop-latest", crate::desktop_compatibility::OWNER_FEED];

/// What the webview needs to decide whether and where to check.
#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UpdaterInfo {
    pub build: Option<&'static str>,
    pub commit: Option<&'static str>,
    /// `stable` or `owner`; `None` when this build has no usable feed.
    pub channel: Option<String>,
    pub endpoint: Option<String>,
    /// `phone` for a `phone-pairing` build, else `plain`. A feed for the other flavor is ignored.
    pub flavor: &'static str,
    /// Why updates are off in this build (unbundled dev build, no feed, bad config).
    pub disabled_reason: Option<String>,
    /// Only the main window runs the automatic checks and shows the banner.
    pub main_window: bool,
}

pub fn build_flavor() -> &'static str {
    if cfg!(feature = "phone-pairing") {
        "phone"
    } else {
        "plain"
    }
}

/// The channel in `https://<host>/.../<feed tag>/latest.json`, if the URL has exactly that shape.
pub fn channel_of_endpoint(endpoint: &str) -> Option<&'static str> {
    let url = url::Url::parse(endpoint).ok()?;
    if url.scheme() != "https" || url.query().is_some() || url.fragment().is_some() {
        return None;
    }
    let segments: Vec<&str> = url.path_segments()?.collect();
    let [.., tag, file] = segments.as_slice() else {
        return None;
    };
    if *file != "latest.json" {
        return None;
    }
    FEED_TAGS.iter().position(|t| t == tag).map(|i| CHANNELS[i])
}

/// Pure: the updater plugin config (`plugins.updater`) as the compiled-in JSON, to the info the webview gets.
pub fn info_from_config(updater: Option<&serde_json::Value>, debug_build: bool) -> (Option<String>, Option<String>, Option<String>) {
    // (channel, endpoint, disabled_reason)
    if debug_build {
        return (None, None, Some("this is a development build".into()));
    }
    let Some(updater) = updater else {
        return (None, None, Some("this build has no updater configuration".into()));
    };
    let pubkey = updater.get("pubkey").and_then(|v| v.as_str()).unwrap_or("").trim();
    if pubkey.is_empty() {
        return (None, None, Some("this build has no update signing key".into()));
    }
    let endpoints: Vec<&str> = updater
        .get("endpoints")
        .and_then(|v| v.as_array())
        .map(|a| a.iter().filter_map(|e| e.as_str()).collect())
        .unwrap_or_default();
    match endpoints.as_slice() {
        [] => (None, None, Some("this build has no update feed".into())),
        [one] => match channel_of_endpoint(one) {
            Some(channel) => (Some(channel.to_string()), Some((*one).to_string()), None),
            None => (None, None, Some("this build's update feed does not use the configured HTTPS channel".into())),
        },
        _ => (None, None, Some("this build lists more than one update feed".into())),
    }
}

#[tauri::command]
pub fn updater_info(app: AppHandle, window: WebviewWindow) -> UpdaterInfo {
    let updater = app.config().plugins.0.get("updater");
    let (channel, endpoint, disabled_reason) = info_from_config(updater, cfg!(debug_assertions));
    UpdaterInfo {
        build: option_env!("ANTE_BUILD_NUMBER"),
        commit: option_env!("ANTE_DESKTOP_COMMIT"),
        channel,
        endpoint,
        flavor: build_flavor(),
        disabled_reason,
        main_window: window.label() == "main",
    }
}

/// The exact version the owner was shown and armed, or `None` when quit-time install is off.
static INSTALL_ON_QUIT: Mutex<Option<String>> = Mutex::new(None);

/// Pure: what the armed state becomes. Armed needs a version; a bare `armed: true` arms nothing.
pub fn armed_version(armed: bool, version: Option<String>) -> Option<String> {
    if !armed {
        return None;
    }
    version.map(|v| v.trim().to_string()).filter(|v| !v.is_empty())
}

/// The webview arms this only while an update it already showed the owner is waiting AND the owner turned
/// "Install on quit" on. It is never armed otherwise, so a normal quit does no network work. The version it
/// passes is the only one installed at quit: a newer build the feed offers by then is not.
#[tauri::command]
pub fn updater_arm_install_on_quit(armed: bool, version: Option<String>) {
    *INSTALL_ON_QUIT.lock().unwrap_or_else(|e| e.into_inner()) = armed_version(armed, version);
}

/// Pure: `candidate` is strictly newer than `current` (x.y.z, a pre-release sorts below its release).
/// Anything that does not parse is not newer. The plugin compares too; this guard is the app's own.
pub fn version_is_newer(candidate: &str, current: &str) -> bool {
    fn parse(v: &str) -> Option<(Vec<u64>, Option<String>)> {
        let v = v.trim().trim_start_matches('v');
        let v = v.split('+').next()?;
        let (core, pre) = match v.split_once('-') {
            Some((c, p)) => (c, Some(p.to_string())),
            None => (v, None),
        };
        let nums = core.split('.').map(|p| p.parse::<u64>().ok()).collect::<Option<Vec<_>>>()?;
        (!nums.is_empty()).then_some((nums, pre))
    }
    let (Some((a, apre)), Some((b, bpre))) = (parse(candidate), parse(current)) else { return false };
    for i in 0..a.len().max(b.len()) {
        let (x, y) = (a.get(i).copied().unwrap_or(0), b.get(i).copied().unwrap_or(0));
        if x != y {
            return x > y;
        }
    }
    match (apre, bpre) {
        (None, Some(_)) => true,
        (Some(_), None) | (None, None) => false,
        (Some(x), Some(y)) => x > y,
    }
}

/// Pure: install only the armed version, and only when it is newer than the running build.
pub fn may_install_on_quit(armed: &str, offered: &str, running: &str) -> Result<(), &'static str> {
    if offered != armed {
        return Err("the feed offers a different version than the one the owner was shown");
    }
    if !version_is_newer(offered, running) {
        return Err("the offered version is not newer than this build");
    }
    Ok(())
}

/// How long a quit may wait for the download. Past it the app quits without updating.
const INSTALL_ON_QUIT_TIMEOUT: Duration = Duration::from_secs(180);

/// Pure: may this feed answer be installed by this build? Same rule the webview applies.
pub fn feed_matches_build(raw: &serde_json::Value, channel: &str, flavor: &str) -> bool {
    raw.get("channel").and_then(|v| v.as_str()) == Some(channel) && raw.get("flavor").and_then(|v| v.as_str()) == Some(flavor)
}

/// Pure: what a quit installs. A logout or shutdown must not wait for a download.
fn install_at_exit(armed: Option<String>, session_is_ending: bool) -> Option<String> {
    armed.filter(|_| !session_is_ending)
}

/// What the window shows while it waits, in the words of the plugin's own commands.
#[derive(Clone, Serialize)]
#[serde(tag = "event", content = "data")]
pub enum DownloadEvent {
    #[serde(rename_all = "camelCase")]
    Started { content_length: Option<u64> },
    #[serde(rename_all = "camelCase")]
    Progress { chunk_length: usize },
    Finished,
}

/// The version in the `Info.plist` of the app in an update (`<name>.app/Contents/Info.plist`, not one of a helper in it).
fn version_in(archive: &[u8]) -> Result<String, String> {
    use std::io::Read;
    use std::path::Component;
    let unread = |why: String| format!("The version of the app in the update could not be read ({why}).");
    let mut found = None;
    let mut files = tar::Archive::new(flate2::read::GzDecoder::new(archive));
    for file in files.entries().map_err(|e| unread(e.to_string()))? {
        let mut file = file.map_err(|e| unread(e.to_string()))?;
        let path = file.path().map_err(|e| unread(e.to_string()))?.into_owned();
        let parts: Vec<_> = path.components().filter(|part| *part != Component::CurDir).collect();
        if parts.len() != 3 || parts[1].as_os_str() != "Contents" || parts[2].as_os_str() != "Info.plist" {
            continue;
        }
        // The plugin writes them one over the other.
        if found.is_some() {
            return Err(unread("there are two".into()));
        }
        let mut text = String::new();
        file.by_ref().take(1024 * 1024).read_to_string(&mut text).map_err(|e| unread(e.to_string()))?;
        found = Some(text);
    }
    let text = found.ok_or_else(|| unread("there is no Info.plist".into()))?;
    let version = text.split_once("<key>CFBundleShortVersionString</key>").and_then(|(_, rest)| rest.trim_start().strip_prefix("<string>")?.split_once("</string>"));
    version.map(|(version, _)| version.trim().to_string()).filter(|version| !version.is_empty()).ok_or_else(|| unread("it is not named".into()))
}

/// Pure: may the app with this version be installed, which the feed offered as `offered`?
fn is_the_offered(inside: &str, offered: &str, running: &str) -> Result<(), String> {
    if inside != offered.trim_start_matches('v') {
        return Err(format!("The update was offered as version {offered}, but the app in it is version {inside}. It was not installed."));
    }
    if !version_is_newer(inside, running) {
        return Err(format!("The app in the update is version {inside}, which is not newer than this one. It was not installed."));
    }
    Ok(())
}

/// Downloads an update, which checks its signature, compares the version in it, and only then puts it in place.
async fn install(app: &AppHandle, update: &Update, on_chunk: impl FnMut(usize, Option<u64>), on_finish: impl FnOnce()) -> Result<(), String> {
    let running = app.package_info().version.to_string();
    let (Some(channel), _, None) = info_from_config(app.config().plugins.0.get("updater"), cfg!(debug_assertions)) else {
        return Err("This build does not update itself.".into());
    };
    if !feed_matches_build(&update.raw_json, &channel, build_flavor()) {
        return Err("the feed does not match this build's channel and flavor".into());
    }
    let bytes = update.download(on_chunk, on_finish).await.map_err(|e| e.to_string())?;
    let offered = update.version.clone();
    let bytes = tauri::async_runtime::spawn_blocking(move || {
        // Elsewhere an update is an installer, and there is no release.
        if cfg!(target_os = "macos") {
            is_the_offered(&version_in(&bytes)?, &offered, &running)?;
        }
        Ok::<_, String>(bytes)
    })
    .await
    .map_err(|e| e.to_string())??;
    // Without a wait in between: at quit a time limit ends this at the next one, and the app must not be left half replaced.
    update.install(bytes).map_err(|e| e.to_string())
}

/// "Install and relaunch" in the window. `rid` is what the plugin's `check` gave it.
#[tauri::command]
pub async fn updater_install(app: AppHandle, webview: Webview, rid: ResourceId, on_event: Channel<DownloadEvent>) -> Result<(), String> {
    let update = webview.resources_table().get::<Update>(rid).map_err(|e| e.to_string())?;
    let mut started = false;
    let on_chunk = |chunk_length, content_length| {
        if !std::mem::replace(&mut started, true) {
            let _ = on_event.send(DownloadEvent::Started { content_length });
        }
        let _ = on_event.send(DownloadEvent::Progress { chunk_length });
    };
    install(&app, &update, on_chunk, || {
        let _ = on_event.send(DownloadEvent::Finished);
    })
    .await
}

/// Runs from `RunEvent::Exit`, after window-state has saved. It blocks the main thread, so the windows are
/// hidden first. The plugin checks the feed, verifies the signature and replaces the app bundle; this build
/// then exits. Nothing relaunches it.
pub fn install_on_exit(app: &AppHandle) {
    use tauri_plugin_updater::UpdaterExt;
    let armed = INSTALL_ON_QUIT.lock().unwrap_or_else(|e| e.into_inner()).take();
    let Some(armed_version) = install_at_exit(armed, crate::window::session_is_ending()) else {
        return;
    };
    for window in app.webview_windows().values() {
        let _ = window.hide();
    }
    let running = app.package_info().version.to_string();
    if info_from_config(app.config().plugins.0.get("updater"), cfg!(debug_assertions)).2.is_some() {
        return;
    }
    let Ok(updater) = app.updater() else { return };
    let outcome = tauri::async_runtime::block_on(async move {
        tokio::time::timeout(INSTALL_ON_QUIT_TIMEOUT, async move {
            let update = updater.check().await.map_err(|e| e.to_string())?;
            let Some(update) = update else { return Ok::<Option<String>, String>(None) };
            may_install_on_quit(&armed_version, &update.version, &running).map_err(|e| e.to_string())?;
            let version = update.version.clone();
            install(app, &update, |_, _| {}, || {}).await?;
            Ok(Some(version))
        })
        .await
    });
    match outcome {
        Ok(Ok(Some(version))) => crate::app_log::info("updater.installed_on_quit", serde_json::json!({ "version": version })),
        Ok(Ok(None)) => {}
        Ok(Err(error)) => crate::app_log::info("updater.install_on_quit_failed", serde_json::json!({ "error": error })),
        Err(_) => crate::app_log::info("updater.install_on_quit_failed", serde_json::json!({ "error": "timed out" })),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn channel_comes_from_the_feed_path() {
        let base = "https://github.com/example-org/ante-apps/releases/download";
        assert_eq!(channel_of_endpoint(&format!("{base}/ante-desktop-latest/latest.json")), Some("stable"));
        assert_eq!(channel_of_endpoint(&format!("{base}/{}/latest.json", crate::desktop_compatibility::OWNER_FEED)), Some("owner"));
        assert_eq!(channel_of_endpoint(crate::desktop_compatibility::TEST_OWNER_FEED), Some("owner"));
    }

    #[test]
    fn anything_else_is_not_a_feed() {
        for bad in [
            "http://example.com/download/ante-desktop-latest/latest.json",
            "https://example.com/download/ante-desktop-beta-latest/latest.json",
            "https://example.com/download/ante-desktop-latest/other.json",
            "https://example.com/download/stable/latest.json",
            "https://example.com/download/ante-desktop-latest/latest.json?x=1",
            "https://example.com/download/ante-desktop-latest/owner/latest.json",
            "https://example.com/download/ante-desktop-v0.17.0/latest.json",
            "not a url",
        ] {
            assert_eq!(channel_of_endpoint(bad), None, "{bad}");
        }
    }

    #[test]
    fn config_needs_a_key_and_exactly_one_feed() {
        let ok = json!({ "pubkey": "abc", "endpoints": [crate::desktop_compatibility::TEST_OWNER_URL] });
        let (channel, endpoint, reason) = info_from_config(Some(&ok), false);
        assert_eq!(channel.as_deref(), Some("owner"));
        assert_eq!(endpoint.as_deref(), Some(crate::desktop_compatibility::TEST_OWNER_URL));
        assert_eq!(reason, None);

        for bad in [
            json!({ "pubkey": "", "endpoints": [crate::desktop_compatibility::TEST_OWNER_URL] }),
            json!({ "pubkey": "abc", "endpoints": [] }),
            json!({ "pubkey": "abc", "endpoints": [crate::desktop_compatibility::TEST_OWNER_URL, "https://h/download/ante-desktop-latest/latest.json"] }),
            json!({ "pubkey": "abc", "endpoints": ["https://h/latest.json"] }),
        ] {
            let (channel, endpoint, reason) = info_from_config(Some(&bad), false);
            assert_eq!((channel, endpoint), (None, None));
            assert!(reason.is_some(), "{bad}");
        }
        assert!(info_from_config(None, false).2.is_some());
    }

    #[test]
    fn development_builds_never_update() {
        let ok = json!({ "pubkey": "abc", "endpoints": ["https://h/download/ante-desktop-latest/latest.json"] });
        assert!(info_from_config(Some(&ok), true).2.is_some());
    }

    #[test]
    fn a_feed_answer_must_name_this_channel_and_flavor() {
        let raw = json!({ "channel": "owner", "flavor": "plain" });
        assert!(feed_matches_build(&raw, "owner", "plain"));
        assert!(!feed_matches_build(&raw, "stable", "plain"));
        assert!(!feed_matches_build(&raw, "owner", "phone"));
        assert!(!feed_matches_build(&json!({}), "owner", "plain"));
    }

    #[test]
    fn quit_install_is_armed_with_the_shown_version_only() {
        assert_eq!(armed_version(true, Some("0.18.0".into())), Some("0.18.0".into()));
        assert_eq!(armed_version(true, None), None);
        assert_eq!(armed_version(true, Some("  ".into())), None);
        assert_eq!(armed_version(false, Some("0.18.0".into())), None);
    }

    #[test]
    fn a_logout_never_waits_for_an_update() {
        assert_eq!(install_at_exit(Some("0.18.0".into()), true), None);
        assert_eq!(
            install_at_exit(Some("0.18.0".into()), false).as_deref(),
            Some("0.18.0")
        );
        assert_eq!(install_at_exit(None, false), None);
    }

    #[test]
    fn quit_install_refuses_any_other_version_and_any_not_newer() {
        assert_eq!(may_install_on_quit("0.18.0", "0.18.0", "0.17.0"), Ok(()));
        // a newer build appeared after the owner armed: not installed
        assert!(may_install_on_quit("0.18.0", "0.19.0", "0.17.0").is_err());
        assert!(may_install_on_quit("0.18.0", "0.17.9", "0.17.0").is_err());
        // armed version is itself not newer (feed replayed an old signed build)
        assert!(may_install_on_quit("0.17.0", "0.17.0", "0.17.0").is_err());
        assert!(may_install_on_quit("0.16.0", "0.16.0", "0.17.0").is_err());
    }

    fn archive(files: &[(&str, &str)]) -> Vec<u8> {
        let mut tar = tar::Builder::new(flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast()));
        for (path, text) in files {
            let mut header = tar::Header::new_gnu();
            header.set_size(text.len() as u64);
            header.set_mode(0o644);
            tar.append_data(&mut header, path, text.as_bytes()).unwrap();
        }
        tar.into_inner().unwrap().finish().unwrap()
    }

    fn plist(version: &str) -> String {
        format!("<plist><dict>\n\t<key>CFBundleName</key>\n\t<string>Ante</string>\n\t<key>CFBundleShortVersionString</key>\n\t<string>{version}</string>\n</dict></plist>")
    }

    #[test]
    fn the_version_is_read_from_the_app_and_not_from_a_helper_in_it() {
        let (own, helper) = (plist("0.17.9"), plist("1.0.0"));
        let inner = ("Ante.app/Contents/Helpers/Ante Voice.app/Contents/Info.plist", helper.as_str());
        let app = ("Ante.app/Contents/Info.plist", own.as_str());
        assert_eq!(version_in(&archive(&[inner, app, inner])).unwrap(), "0.17.9");
        assert_eq!(version_in(&archive(&[("./Ante.app/Contents/Info.plist", own.as_str())])).unwrap(), "0.17.9");
        for (files, why) in [
            (vec![inner], "there is no Info.plist"),
            (vec![app, ("Other.app/Contents/Info.plist", helper.as_str())], "there are two"),
            (vec![("Ante.app/Contents/Info.plist", "<plist><dict/></plist>")], "it is not named"),
            (vec![("Ante.app/Contents/Info.plist", "<key>CFBundleShortVersionString</key><string></string>")], "it is not named"),
        ] {
            let said = version_in(&archive(&files)).unwrap_err();
            assert!(said.contains(why), "{said}");
        }
        assert!(version_in(b"not an archive").is_err());
        let whole = archive(&[app]);
        assert!(version_in(&whole[..whole.len() / 2]).is_err());
    }

    #[test]
    fn an_older_app_under_a_newer_number_is_not_installed() {
        assert_eq!(is_the_offered("0.18.0", "0.18.0", "0.17.9"), Ok(()));
        assert_eq!(is_the_offered("0.18.0", "v0.18.0", "0.17.9"), Ok(()));
        assert!(is_the_offered("0.17.2", "0.18.0", "0.17.9").unwrap_err().contains("the app in it is version 0.17.2"));
        // Signed and newer, but not what the owner was shown.
        assert!(is_the_offered("0.19.0", "0.18.0", "0.17.9").is_err());
        assert!(is_the_offered("0.17.9", "0.17.9", "0.17.9").unwrap_err().contains("not newer"));
        assert!(is_the_offered("0.17.2", "0.17.2", "0.17.9").is_err());
    }

    /// The plugin's own commands install without this look.
    #[test]
    fn there_is_one_way_to_install() {
        let source = include_str!("updates.rs");
        let code = &source[..source.find("#[cfg(test)]").unwrap()];
        assert!(!code.contains("download_and_install("));
        assert_eq!(code.matches(".install(").count(), 1);
        let (check, install) = (code.find("is_the_offered(&version_in").unwrap(), code.find(".install(").unwrap());
        assert!(check < install);
        for file in std::fs::read_dir(concat!(env!("CARGO_MANIFEST_DIR"), "/capabilities")).unwrap() {
            let text = std::fs::read_to_string(file.unwrap().path()).unwrap();
            let allowed: Vec<_> = text.split('"').filter(|word| word.starts_with("updater:")).collect();
            assert!(allowed.iter().all(|one| *one == "updater:allow-check"), "{allowed:?}");
        }
    }

    #[test]
    fn version_order() {
        assert!(version_is_newer("0.18.0", "0.17.9"));
        assert!(version_is_newer("1.0.0", "0.99.99"));
        assert!(version_is_newer("0.17.1", "0.17"));
        assert!(version_is_newer("0.18.0", "0.18.0-beta.1"));
        assert!(!version_is_newer("0.18.0-beta.1", "0.18.0"));
        assert!(!version_is_newer("0.17.0", "0.17.0"));
        assert!(!version_is_newer("0.16.0", "0.17.0"));
        assert!(!version_is_newer("garbage", "0.17.0"));
        assert!(!version_is_newer("0.18.0", "garbage"));
    }

    #[test]
    fn the_committed_stable_and_owner_pubkeys_are_different_keys() {
        let conf: serde_json::Value = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        let owner: serde_json::Value = serde_json::from_str(include_str!("../updater-pubkeys.json")).unwrap();
        let stable = conf["plugins"]["updater"]["pubkey"].as_str().unwrap().trim();
        let owner = owner["owner"].as_str().unwrap().trim();
        assert!(!stable.is_empty() && !owner.is_empty());
        assert_ne!(stable, owner, "one key per channel: a stable build must not trust the owner key");
        assert!(info_from_config(Some(&conf["plugins"]["updater"]), false).2.is_some());
    }

    #[test]
    fn flavor_follows_the_cargo_feature() {
        assert_eq!(build_flavor(), if cfg!(feature = "phone-pairing") { "phone" } else { "plain" });
    }
}

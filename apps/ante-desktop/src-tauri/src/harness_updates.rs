use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use serde_json::Value;

use crate::harness::{check_harness_binary, exec_output};

const REGISTRY_URL: &str = "https://registry.npmjs.org";
const USER_AGENT: &str = "AnteDesktop";
const HTTP_TIMEOUT: Duration = Duration::from_secs(10);

/// Only harnesses whose releases are published to npm. The rest ship through
/// their own installers with no public version feed to compare against.
fn npm_package(provider: &str) -> Option<&'static str> {
    match provider {
        "claude" => Some("@anthropic-ai/claude-code"),
        "codex" => Some("@openai/codex"),
        "opencode" => Some("opencode-ai"),
        _ => None,
    }
}

/// Each CLI's own updater, which knows how it was installed (native, npm,
/// Homebrew) better than Ante Desktop could guess from the binary path.
fn update_args(provider: &str) -> Option<&'static [&'static str]> {
    match provider {
        "claude" => Some(&["update"]),
        "codex" => Some(&["update"]),
        "opencode" => Some(&["upgrade"]),
        _ => None,
    }
}

/// A download plus, for npm installs, a full dependency install.
const UPDATE_TIMEOUT: Duration = Duration::from_secs(300);

static LAUNCH_CHECK_CLAIMED: AtomicBool = AtomicBool::new(false);

/// True for the first caller per app process, so a window opened later in the
/// same run does not repeat the launch check.
#[tauri::command]
pub fn harness_update_check_claim() -> bool {
    !LAUNCH_CHECK_CLAIMED.swap(true, Ordering::SeqCst)
}

#[tauri::command]
pub async fn harness_latest_version(provider: String) -> Result<String, String> {
    let package =
        npm_package(&provider).ok_or_else(|| format!("No update feed for harness: {provider}"))?;
    tauri::async_runtime::spawn_blocking(move || {
        let agent = ureq::AgentBuilder::new().timeout(HTTP_TIMEOUT).build();
        let text = agent
            .get(&format!("{REGISTRY_URL}/{package}/latest"))
            .set("User-Agent", USER_AGENT)
            .set("Accept", "application/json")
            .call()
            .map_err(|error| format!("npm registry request failed: {error}"))?
            .into_string()
            .map_err(|error| format!("npm registry response unreadable: {error}"))?;
        let body: Value = serde_json::from_str(&text)
            .map_err(|error| format!("npm registry returned invalid JSON: {error}"))?;
        latest_version(&body).ok_or_else(|| "npm registry returned no version".to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Install-delay policy found in the user's package-manager config, in days.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HarnessReleaseInfo {
    /// ISO timestamp npm recorded for the release, when it could be read.
    published_at: Option<String>,
    cooldown_days: Option<f64>,
    /// Which config file the delay came from (file name only).
    policy_source: Option<String>,
}

fn key_value(line: &str, separator: char) -> Option<(&str, &str)> {
    let line = line.trim();
    if line.starts_with('#') || line.starts_with(';') {
        return None;
    }
    let (key, value) = line.split_once(separator)?;
    Some((
        key.trim(),
        value.trim().trim_matches(|c| c == '"' || c == '\''),
    ))
}

fn parse_number(value: &str) -> Option<f64> {
    value
        .parse::<f64>()
        .ok()
        .filter(|n| n.is_finite() && *n > 0.0)
}

/// `.npmrc`: min-release-age is days.
fn npmrc_days(text: &str) -> Option<f64> {
    text.lines()
        .filter_map(|l| key_value(l, '='))
        .find(|(k, _)| *k == "min-release-age")
        .and_then(|(_, v)| parse_number(v))
}

/// pnpm rc: minimum-release-age is minutes.
fn pnpm_rc_days(text: &str) -> Option<f64> {
    text.lines()
        .filter_map(|l| key_value(l, '='))
        .find(|(k, _)| *k == "minimum-release-age")
        .and_then(|(_, v)| parse_number(v))
        .map(|minutes| minutes / 1440.0)
}

/// bunfig.toml: minimumReleaseAge is seconds.
fn bunfig_days(text: &str) -> Option<f64> {
    text.lines()
        .filter_map(|l| key_value(l, '='))
        .find(|(k, _)| *k == "minimumReleaseAge")
        .and_then(|(_, v)| parse_number(v))
        .map(|seconds| seconds / 86400.0)
}

/// .yarnrc.yml: npmMinimalAgeGate is a duration such as "3d"; a bare number
/// is minutes.
fn yarnrc_days(text: &str) -> Option<f64> {
    let (_, value) = text
        .lines()
        .filter_map(|l| key_value(l, ':'))
        .find(|(k, _)| *k == "npmMinimalAgeGate")?;
    let split = value
        .find(|c: char| !(c.is_ascii_digit() || c == '.'))
        .unwrap_or(value.len());
    let amount = parse_number(&value[..split])?;
    let per_day = match value[split..].trim() {
        "d" | "day" | "days" => 1.0,
        "h" | "hour" | "hours" => 24.0,
        "w" | "week" | "weeks" => 1.0 / 7.0,
        "s" | "sec" | "second" | "seconds" => 86400.0,
        "" | "m" | "min" | "minute" | "minutes" => 1440.0,
        _ => return None,
    };
    Some(amount / per_day)
}

/// The strictest delay configured at machine level. Read-only; unreadable
/// files are skipped.
fn machine_cooldown() -> Option<(f64, &'static str)> {
    let home = std::path::PathBuf::from(
        std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE"))?,
    );
    let sources: [(&str, std::path::PathBuf, fn(&str) -> Option<f64>); 5] = [
        (".npmrc", home.join(".npmrc"), npmrc_days),
        (".bunfig.toml", home.join(".bunfig.toml"), bunfig_days),
        (".yarnrc.yml", home.join(".yarnrc.yml"), yarnrc_days),
        ("pnpm/rc", home.join(".config/pnpm/rc"), pnpm_rc_days),
        (
            "pnpm/rc",
            home.join("Library/Preferences/pnpm/rc"),
            pnpm_rc_days,
        ),
    ];
    sources
        .iter()
        .filter_map(|(name, path, parse)| {
            let text = std::fs::read_to_string(path).ok()?;
            parse(&text).map(|days| (days, *name))
        })
        .max_by(|a, b| a.0.total_cmp(&b.0))
}

/// Release date of one version plus the machine's install delay. The
/// registry's full document is only fetched when a delay is configured.
#[tauri::command]
pub async fn harness_release_info(
    provider: String,
    version: String,
) -> Result<HarnessReleaseInfo, String> {
    let package =
        npm_package(&provider).ok_or_else(|| format!("No update feed for harness: {provider}"))?;
    tauri::async_runtime::spawn_blocking(move || {
        let Some((days, source)) = machine_cooldown() else {
            return Ok(HarnessReleaseInfo {
                published_at: None,
                cooldown_days: None,
                policy_source: None,
            });
        };
        let agent = ureq::AgentBuilder::new().timeout(HTTP_TIMEOUT).build();
        let text = agent
            .get(&format!("{REGISTRY_URL}/{package}"))
            .set("User-Agent", USER_AGENT)
            .set("Accept", "application/json")
            .call()
            .map_err(|error| format!("npm registry request failed: {error}"))?
            .into_string()
            .map_err(|error| format!("npm registry response unreadable: {error}"))?;
        let body: Value = serde_json::from_str(&text)
            .map_err(|error| format!("npm registry returned invalid JSON: {error}"))?;
        let published_at = body
            .get("time")
            .and_then(|time| time.get(&version))
            .and_then(Value::as_str)
            .map(str::to_string);
        Ok(HarnessReleaseInfo {
            published_at,
            cooldown_days: Some(days),
            policy_source: Some(source.to_string()),
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Runs the harness's self-update against the binary Ante Desktop resolved for
/// it. stdin is closed, so an updater that stops to ask fails instead of
/// hanging.
#[tauri::command]
pub async fn harness_update(
    command: String,
    binary_provider: String,
    binary_path: Option<String>,
) -> Result<(), String> {
    let args: Vec<String> = update_args(&binary_provider)
        .ok_or_else(|| format!("No updater for harness: {binary_provider}"))?
        .iter()
        .map(|arg| arg.to_string())
        .collect();
    tauri::async_runtime::spawn_blocking(move || {
        check_harness_binary("harness_update", &command, Some(&binary_provider), binary_path.as_deref())?;
        let output = exec_output(&command, &args, None, UPDATE_TIMEOUT)?;
        if output.status.success() {
            return Ok(());
        }
        Err(update_failure(&output.stdout, &output.stderr))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Updaters print their reason to either stream; the last line is the one
/// that says what went wrong.
fn update_failure(stdout: &[u8], stderr: &[u8]) -> String {
    [stderr, stdout]
        .iter()
        .filter_map(|bytes| {
            String::from_utf8_lossy(bytes)
                .lines()
                .map(str::trim)
                .rfind(|line| !line.is_empty())
                .map(str::to_string)
        })
        .next()
        .unwrap_or_else(|| "Update failed".to_string())
}

fn latest_version(body: &Value) -> Option<String> {
    let version = body.get("version")?.as_str()?.trim();
    (!version.is_empty()).then(|| version.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn maps_only_npm_published_harnesses() {
        assert_eq!(npm_package("claude"), Some("@anthropic-ai/claude-code"));
        assert_eq!(npm_package("pi"), None);
        assert_eq!(npm_package("cursor"), None);
        assert_eq!(npm_package("../../evil"), None);
    }

    #[test]
    fn updates_only_through_each_cli_own_updater() {
        assert_eq!(update_args("pi"), None);
        assert_eq!(update_args("opencode"), Some(&["upgrade"][..]));
        assert_eq!(update_args("cursor"), None);
    }

    #[test]
    fn reports_the_last_line_an_updater_printed() {
        assert_eq!(
            update_failure(
                b"checking\n",
                b"npm ERR! code EACCES\nnpm ERR! permission denied\n\n"
            ),
            "npm ERR! permission denied"
        );
        assert_eq!(update_failure(b"no write access\n", b""), "no write access");
        assert_eq!(update_failure(b"", b""), "Update failed");
    }

    #[test]
    fn reads_install_delay_from_package_manager_configs() {
        assert_eq!(
            npmrc_days("//x/:_authToken=a\nmin-release-age=3\n"),
            Some(3.0)
        );
        assert_eq!(npmrc_days("# min-release-age=3"), None);
        assert_eq!(pnpm_rc_days("minimum-release-age=2880"), Some(2.0));
        assert_eq!(
            bunfig_days("[install]\nminimumReleaseAge = 259200"),
            Some(3.0)
        );
        assert_eq!(yarnrc_days("npmMinimalAgeGate: \"3d\""), Some(3.0));
        assert_eq!(yarnrc_days("npmMinimalAgeGate: 12h"), Some(0.5));
        assert_eq!(yarnrc_days("nodeLinker: node-modules"), None);
    }

    #[test]
    fn reads_version_from_registry_payload() {
        assert_eq!(
            latest_version(&json!({ "name": "opencode-ai", "version": "1.18.33" })),
            Some("1.18.33".to_string())
        );
        assert_eq!(latest_version(&json!({ "version": " " })), None);
        assert_eq!(latest_version(&json!({})), None);
    }
}

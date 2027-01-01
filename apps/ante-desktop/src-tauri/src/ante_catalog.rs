//! Edits the credential pool of one provider in Ante's `catalog.json`.
//!
//! Schema (Ante docs, reference/catalog-reference "catalog.json schema" and
//! "Credentials"): a top-level `providers` map keyed by provider id, each entry
//! optionally carrying `credential` as a reference string, a list of
//! references, or `null`. A user `credential` replaces the preset's list whole;
//! omitting it keeps the catalog default.

use serde::Serialize;
use serde_json::{Map, Value};
use std::io::Write;
use std::path::{Path, PathBuf};

#[derive(Serialize, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AnteCredentialPool {
    pub references: Option<Vec<String>>,
}

#[derive(Serialize, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AnteCredentialPoolWrite {
    /// Empty when there was no existing file to back up.
    pub backup_path: String,
}

fn catalog_path() -> Result<PathBuf, String> {
    if let Some(home) = std::env::var_os("ANTE_HOME") {
        if !home.is_empty() {
            return Ok(PathBuf::from(home).join("catalog.json"));
        }
    }
    let home = crate::dirs_home().ok_or("Could not determine the home directory")?;
    Ok(PathBuf::from(home).join(".ante").join("catalog.json"))
}

fn valid_segment(s: &str) -> bool {
    let mut chars = s.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    s.len() <= 64
        && first.is_ascii_alphanumeric()
        && chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
}

fn valid_provider(id: &str) -> bool {
    valid_segment(id)
}

/// `^(oauth|secret|helper|env):NAME(/LABEL)?$`
fn valid_reference(r: &str) -> bool {
    let Some((kind, rest)) = r.split_once(':') else {
        return false;
    };
    if !matches!(kind, "oauth" | "secret" | "helper" | "env") {
        return false;
    }
    match rest.split_once('/') {
        Some((name, label)) => valid_segment(name) && valid_segment(label),
        None => valid_segment(rest),
    }
}

fn read_catalog(path: &Path) -> Result<Option<Map<String, Value>>, String> {
    let text = match std::fs::read_to_string(path) {
        Ok(t) => t,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("Could not read {}: {e}", path.display())),
    };
    match serde_json::from_str::<Value>(&text) {
        Ok(Value::Object(map)) => Ok(Some(map)),
        Ok(_) => Err(format!("{} is not a JSON object", path.display())),
        Err(e) => Err(format!("{} is not valid JSON: {e}", path.display())),
    }
}

fn get_pool(path: &Path, provider: &str) -> Result<AnteCredentialPool, String> {
    if !valid_provider(provider) {
        return Err(format!("Invalid provider id: {provider}"));
    }
    let references = read_catalog(path)?
        .and_then(|root| {
            root.get("providers")?
                .get(provider)?
                .get("credential")
                .cloned()
        })
        .and_then(|cred| match cred {
            Value::String(s) => Some(vec![s]),
            Value::Array(items) => Some(
                items
                    .into_iter()
                    .filter_map(|v| v.as_str().map(str::to_owned))
                    .collect(),
            ),
            _ => None,
        });
    Ok(AnteCredentialPool { references })
}

fn open_private(path: &Path, create_new: bool) -> std::io::Result<std::fs::File> {
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true);
    if create_new {
        opts.create_new(true);
    } else {
        opts.create(true).truncate(true);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    opts.open(path)
}

fn backup_catalog(path: &Path) -> Result<PathBuf, String> {
    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let bytes = std::fs::read(path).map_err(|e| format!("Could not read catalog: {e}"))?;
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "catalog.json".into());
    for n in 0..100u32 {
        let suffix = if n == 0 {
            format!("{name}.bak-{ts}")
        } else {
            format!("{name}.bak-{ts}-{n}")
        };
        let candidate = path.with_file_name(suffix);
        match open_private(&candidate, true) {
            Ok(mut f) => {
                f.write_all(&bytes)
                    .and_then(|_| f.sync_all())
                    .map_err(|e| format!("Could not write backup: {e}"))?;
                return Ok(candidate);
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(format!("Could not create backup: {e}")),
        }
    }
    Err("Could not allocate a backup file name".into())
}

fn write_atomic(path: &Path, text: &str) -> Result<(), String> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)
            .map_err(|e| format!("Could not create {}: {e}", dir.display()))?;
    }
    let tmp = path.with_file_name(format!(
        ".catalog.json.tmp-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.subsec_nanos())
            .unwrap_or(0)
    ));
    let result = (|| -> std::io::Result<()> {
        let mut f = open_private(&tmp, true)?;
        f.write_all(text.as_bytes())?;
        f.sync_all()?;
        drop(f);
        std::fs::rename(&tmp, path)
    })();
    if let Err(e) = result {
        let _ = std::fs::remove_file(&tmp);
        return Err(format!("Could not write {}: {e}", path.display()));
    }
    Ok(())
}

/// Where a write must land: a symlinked catalog is written through to its
/// target (backup, temp file and rename all in the target's directory), so
/// the link itself survives.
fn write_target(path: &Path) -> PathBuf {
    let is_link = std::fs::symlink_metadata(path)
        .map(|m| m.file_type().is_symlink())
        .unwrap_or(false);
    if !is_link {
        return path.to_path_buf();
    }
    if let Ok(real) = std::fs::canonicalize(path) {
        return real;
    }
    // Dangling link: write the file it points at.
    match std::fs::read_link(path) {
        Ok(link) if link.is_absolute() => link,
        Ok(link) => path.parent().map(|p| p.join(&link)).unwrap_or(link),
        Err(_) => path.to_path_buf(),
    }
}

fn set_pool(
    path: &Path,
    provider: &str,
    references: &[String],
) -> Result<AnteCredentialPoolWrite, String> {
    let target = write_target(path);
    let path = target.as_path();
    if !valid_provider(provider) {
        return Err(format!("Invalid provider id: {provider}"));
    }
    if let Some(bad) = references.iter().find(|r| !valid_reference(r)) {
        return Err(format!("Invalid credential reference: {bad}"));
    }
    let existing = read_catalog(path)?;
    let existed = existing.is_some();
    let mut root = existing.unwrap_or_default();

    if references.is_empty() {
        // Nothing to clear when the file or the override is absent.
        let providers = match root.get_mut("providers") {
            Some(Value::Object(p)) => p,
            Some(_) => return Err("catalog.json `providers` is not an object".into()),
            None => {
                return Ok(AnteCredentialPoolWrite {
                    backup_path: String::new(),
                })
            }
        };
        let has_override = providers
            .get(provider)
            .and_then(Value::as_object)
            .is_some_and(|p| p.contains_key("credential"));
        if !has_override {
            return Ok(AnteCredentialPoolWrite {
                backup_path: String::new(),
            });
        }
        let entry = providers.get_mut(provider).and_then(Value::as_object_mut);
        if let Some(entry) = entry {
            entry.shift_remove("credential");
            if entry.is_empty() {
                providers.shift_remove(provider);
            }
        }
    } else {
        let providers = root
            .entry("providers")
            .or_insert_with(|| Value::Object(Map::new()));
        let providers = providers
            .as_object_mut()
            .ok_or("catalog.json `providers` is not an object")?;
        let entry = providers
            .entry(provider)
            .or_insert_with(|| Value::Object(Map::new()))
            .as_object_mut()
            .ok_or_else(|| format!("catalog.json provider `{provider}` is not an object"))?;
        entry.insert(
            "credential".into(),
            Value::Array(references.iter().cloned().map(Value::String).collect()),
        );
    }

    let mut text = serde_json::to_string_pretty(&Value::Object(root))
        .map_err(|e| format!("Could not serialize catalog: {e}"))?;
    text.push('\n');
    let backup_path = if existed {
        backup_catalog(path)?.to_string_lossy().into_owned()
    } else {
        String::new()
    };
    write_atomic(path, &text)?;
    Ok(AnteCredentialPoolWrite { backup_path })
}

#[tauri::command(async)]
pub fn ante_credential_pool_get(provider: String) -> Result<AnteCredentialPool, String> {
    get_pool(&catalog_path()?, &provider)
}

#[tauri::command(async)]
pub fn ante_credential_pool_set(
    provider: String,
    references: Vec<String>,
) -> Result<AnteCredentialPoolWrite, String> {
    set_pool(&catalog_path()?, &provider, &references)
}

/// The default provider and model Ante uses when a chat names none: the
/// top-level `provider` and `model` keys of the user's `settings.json`.
#[derive(Serialize, Debug, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct AnteDefaultModel {
    pub provider: Option<String>,
    pub model: Option<String>,
}

/// Catalog model ids: `claude-opus-5-5`, `qwen/qwen3.8-max`, `llama3:8b`.
fn valid_model(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id.chars().next().is_some_and(|c| c.is_ascii_alphanumeric())
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-' | '/' | ':' | '@'))
}

fn read_default(path: &Path) -> AnteDefaultModel {
    let root = crate::mcp::read_json(path).unwrap_or_default();
    let text = |key: &str| root.get(key).and_then(Value::as_str).map(str::to_string);
    AnteDefaultModel {
        provider: text("provider"),
        model: text("model"),
    }
}

/// Sets both keys, or removes both when `choice` is None so Ante falls back to
/// its own default. Every other key is kept; a file with comments is refused.
fn set_default(path: &Path, choice: Option<(&str, &str)>) -> Result<(), String> {
    if let Some((provider, model)) = choice {
        if !valid_provider(provider) {
            return Err(format!("Invalid provider id: {provider}"));
        }
        if !valid_model(model) {
            return Err(format!("Invalid model id: {model}"));
        }
    }
    let outcome = crate::mcp::edit_json_config(path, true, |root| {
        let object = root
            .as_object_mut()
            .ok_or("Ante's settings.json is not an object")?;
        let before = (object.get("provider").cloned(), object.get("model").cloned());
        match choice {
            Some((provider, model)) => {
                object.insert("provider".into(), Value::String(provider.into()));
                object.insert("model".into(), Value::String(model.into()));
            }
            None => {
                object.shift_remove("provider");
                object.shift_remove("model");
            }
        }
        Ok(before != (object.get("provider").cloned(), object.get("model").cloned()))
    })?;
    match outcome {
        crate::mcp::ConfigWrite::HasComments => Err(
            "Ante's settings.json has comments, so Ante Desktop leaves it alone. Set the default model in Ante instead."
                .into(),
        ),
        _ => Ok(()),
    }
}

fn settings_path() -> Result<PathBuf, String> {
    Ok(crate::mcp::user_ante_home()
        .ok_or("Could not determine the home directory")?
        .join("settings.json"))
}

#[tauri::command(async)]
pub fn ante_default_model_get() -> Result<AnteDefaultModel, String> {
    Ok(read_default(&settings_path()?))
}

#[tauri::command(async)]
pub fn ante_default_model_set(provider: Option<String>, model: Option<String>) -> Result<(), String> {
    let choice = match (provider.as_deref(), model.as_deref()) {
        (Some(p), Some(m)) => Some((p, m)),
        (None, None) => None,
        _ => return Err("Set both the provider and the model, or neither.".into()),
    };
    set_default(&settings_path()?, choice)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_model_round_trip_keeps_other_keys() {
        let dir = temp_dir("default-model");
        let path = dir.join("settings.json");
        std::fs::write(&path, "{\"theme\":\"dark\",\"providers\":{\"openrouter\":{\"model\":\"x\"}}}").unwrap();
        assert_eq!(read_default(&path), AnteDefaultModel::default());
        set_default(&path, Some(("openrouter", "qwen/qwen3.8-max"))).unwrap();
        assert_eq!(
            read_default(&path),
            AnteDefaultModel {
                provider: Some("openrouter".into()),
                model: Some("qwen/qwen3.8-max".into()),
            }
        );
        let root: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(root["theme"], "dark");
        assert_eq!(root["providers"]["openrouter"]["model"], "x");
        set_default(&path, None).unwrap();
        let root: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert!(root.get("provider").is_none() && root.get("model").is_none());
        assert_eq!(root["theme"], "dark");
    }

    #[test]
    fn default_model_refuses_bad_ids_and_commented_files() {
        let dir = temp_dir("default-model-bad");
        let path = dir.join("settings.json");
        assert!(set_default(&path, Some(("a/b", "m"))).is_err());
        assert!(set_default(&path, Some(("openai", "gpt 6"))).is_err());
        assert!(set_default(&path, Some(("openai", "-rm"))).is_err());
        assert!(!path.exists());
        std::fs::write(&path, "{\n  // mine\n  \"theme\": \"dark\"\n}").unwrap();
        assert!(set_default(&path, Some(("openai", "gpt-6.2-sol"))).is_err());
        assert!(std::fs::read_to_string(&path).unwrap().contains("// mine"));
    }

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "ante-catalog-test-{tag}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn refs(items: &[&str]) -> Vec<String> {
        items.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn reference_validation() {
        for ok in [
            "oauth:anthropic",
            "oauth:anthropic/work",
            "secret:corp.key_1-x",
            "helper:corp",
            "env:ANTHROPIC_API_KEY",
        ] {
            assert!(valid_reference(ok), "{ok}");
        }
        for bad in [
            "",
            "env:",
            "oauth:",
            "oauth:/x",
            "oauth:a/",
            "oauth:a/b/c",
            "oauth:-a",
            "oauth:a b",
            "sk-abc",
            "oauth:a\n",
            &format!("oauth:{}", "a".repeat(65)),
        ] {
            assert!(!valid_reference(bad), "{bad}");
        }
        assert!(valid_reference(&format!("oauth:{}", "a".repeat(64))));
        assert!(valid_provider("anthropic-subscription"));
        assert!(!valid_provider("a/b"));
        assert!(!valid_provider(""));
    }

    #[test]
    fn get_reads_string_list_and_missing() {
        let dir = temp_dir("get");
        let path = dir.join("catalog.json");
        assert_eq!(get_pool(&path, "anthropic").unwrap().references, None);
        std::fs::write(
            &path,
            r#"{"providers":{"a":{"credential":"oauth:a"},"b":{"credential":["oauth:b/x","secret:b"]},"c":{"credential":null},"d":{}}}"#,
        )
        .unwrap();
        assert_eq!(
            get_pool(&path, "a").unwrap().references,
            Some(refs(&["oauth:a"]))
        );
        assert_eq!(
            get_pool(&path, "b").unwrap().references,
            Some(refs(&["oauth:b/x", "secret:b"]))
        );
        assert_eq!(get_pool(&path, "c").unwrap().references, None);
        assert_eq!(get_pool(&path, "d").unwrap().references, None);
        assert_eq!(get_pool(&path, "zzz").unwrap().references, None);
        assert!(get_pool(&path, "bad/id").is_err());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn env_references_are_valid() {
        assert!(valid_reference("env:ANTHROPIC_API_KEY"));
        assert!(!valid_reference("env:"));
        assert!(!valid_reference("env:a b"));
    }

    #[cfg(unix)]
    #[test]
    fn set_through_symlink_keeps_the_link() {
        let dir = temp_dir("symlink");
        let real_dir = dir.join("dotfiles");
        std::fs::create_dir_all(&real_dir).unwrap();
        let real = real_dir.join("catalog.json");
        std::fs::write(&real, r#"{"providers":{}}"#).unwrap();
        let link = dir.join("catalog.json");
        std::os::unix::fs::symlink(&real, &link).unwrap();

        let out = set_pool(&link, "anthropic-subscription", &refs(&["env:KEY"])).unwrap();

        assert!(std::fs::symlink_metadata(&link)
            .unwrap()
            .file_type()
            .is_symlink());
        let v: Value = serde_json::from_str(&std::fs::read_to_string(&real).unwrap()).unwrap();
        assert_eq!(
            v,
            serde_json::json!({"providers":{"anthropic-subscription":{"credential":["env:KEY"]}}})
        );
        assert!(Path::new(&out.backup_path).starts_with(std::fs::canonicalize(&real_dir).unwrap()));
        assert!(std::fs::read_dir(&dir).unwrap().all(|e| !e
            .unwrap()
            .file_name()
            .to_string_lossy()
            .contains(".bak-")));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn set_creates_minimal_file_without_backup() {
        let dir = temp_dir("create");
        let path = dir.join("nested").join("catalog.json");
        let out = set_pool(
            &path,
            "anthropic-subscription",
            &refs(&["oauth:anthropic/work"]),
        )
        .unwrap();
        assert_eq!(out.backup_path, "");
        let v: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(
            v,
            serde_json::json!({"providers":{"anthropic-subscription":{"credential":["oauth:anthropic/work"]}}})
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                std::fs::metadata(&path).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn set_preserves_content_order_and_backs_up() {
        let dir = temp_dir("preserve");
        let path = dir.join("catalog.json");
        let original = r#"{"zeta":1,"providers":{"openai-subscription":{"preferred_models":["x"]},"anthropic-subscription":{"base_url":"u","credential":["oauth:anthropic/personal"]}},"helpers":{"h":{}}}"#;
        std::fs::write(&path, original).unwrap();
        let out = set_pool(
            &path,
            "anthropic-subscription",
            &refs(&["oauth:anthropic/personal", "oauth:anthropic/work"]),
        )
        .unwrap();
        assert!(out.backup_path.contains("catalog.json.bak-"));
        assert_eq!(std::fs::read_to_string(&out.backup_path).unwrap(), original);
        let text = std::fs::read_to_string(&path).unwrap();
        let v: Value = serde_json::from_str(&text).unwrap();
        let keys: Vec<_> = v.as_object().unwrap().keys().cloned().collect();
        assert_eq!(keys, ["zeta", "providers", "helpers"]);
        let pkeys: Vec<_> = v["providers"]
            .as_object()
            .unwrap()
            .keys()
            .cloned()
            .collect();
        assert_eq!(pkeys, ["openai-subscription", "anthropic-subscription"]);
        assert_eq!(v["providers"]["anthropic-subscription"]["base_url"], "u");
        assert_eq!(
            v["providers"]["anthropic-subscription"]["credential"],
            serde_json::json!(["oauth:anthropic/personal", "oauth:anthropic/work"])
        );
        assert_eq!(
            v["providers"]["openai-subscription"]["preferred_models"][0],
            "x"
        );
        // A second write in the same second must not clobber the first backup.
        let out2 = set_pool(&path, "anthropic-subscription", &refs(&["oauth:anthropic"])).unwrap();
        assert_ne!(out.backup_path, out2.backup_path);
        assert_eq!(std::fs::read_to_string(&out.backup_path).unwrap(), original);
        let leftovers = std::fs::read_dir(&dir)
            .unwrap()
            .filter(|e| {
                e.as_ref()
                    .unwrap()
                    .file_name()
                    .to_string_lossy()
                    .contains(".tmp-")
            })
            .count();
        assert_eq!(leftovers, 0);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn empty_references_remove_override() {
        let dir = temp_dir("clear");
        let path = dir.join("catalog.json");
        std::fs::write(
            &path,
            r#"{"providers":{"a":{"credential":["oauth:a"]},"b":{"credential":["oauth:b"],"base_url":"u"}}}"#,
        )
        .unwrap();
        set_pool(&path, "a", &[]).unwrap();
        set_pool(&path, "b", &[]).unwrap();
        let v: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(v, serde_json::json!({"providers":{"b":{"base_url":"u"}}}));
        // Clearing an absent override is a no-op without backup.
        let before = std::fs::read_dir(&dir).unwrap().count();
        assert_eq!(set_pool(&path, "zzz", &[]).unwrap().backup_path, "");
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), before);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn set_rejects_invalid_input_and_bad_files() {
        let dir = temp_dir("invalid");
        let path = dir.join("catalog.json");
        assert!(set_pool(&path, "a/b", &refs(&["oauth:x"])).is_err());
        assert!(set_pool(&path, "a", &refs(&["oauth:x", "sk-secret"])).is_err());
        assert!(!path.exists());
        std::fs::write(&path, "not json").unwrap();
        assert!(set_pool(&path, "a", &refs(&["oauth:x"])).is_err());
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "not json");
        std::fs::write(&path, "[]").unwrap();
        assert!(set_pool(&path, "a", &refs(&["oauth:x"])).is_err());
        std::fs::write(&path, r#"{"providers":[]}"#).unwrap();
        assert!(set_pool(&path, "a", &refs(&["oauth:x"])).is_err());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn serializes_camel_case() {
        let v = serde_json::to_value(AnteCredentialPoolWrite {
            backup_path: "p".into(),
        })
        .unwrap();
        assert_eq!(v, serde_json::json!({"backupPath":"p"}));
        let v = serde_json::to_value(AnteCredentialPool { references: None }).unwrap();
        assert_eq!(v, serde_json::json!({"references":null}));
    }
}

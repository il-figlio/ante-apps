use std::path::{Path, PathBuf};

use serde::Serialize;
use serde_json::Value;
use tauri::State;

use crate::dirs_home;
use crate::fs::expand_home;

fn claude_desktop_config(home: &Path) -> PathBuf {
    #[cfg(target_os = "macos")]
    {
        home.join("Library/Application Support/Claude/claude_desktop_config.json")
    }
    #[cfg(target_os = "windows")]
    {
        std::env::var_os("APPDATA")
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join("AppData/Roaming"))
            .join("Claude/claude_desktop_config.json")
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        home.join(".config/Claude/claude_desktop_config.json")
    }
}

/// Ante's home: `$ANTE_HOME`, else `~/.ante`. MCP servers live under the
/// `mcp_servers` key of `settings.json` there (user scope) or of the project's
/// `.ante/settings.json`. Ante has no `mcp` CLI subcommand, so we edit that
/// file directly and preserve every other key.
fn ante_home(home: &Path, override_path: Option<&Path>) -> PathBuf {
    override_path
        .map(Path::to_path_buf)
        .unwrap_or_else(|| home.join(".ante"))
}

fn ante_home_env() -> Option<PathBuf> {
    std::env::var_os("ANTE_HOME")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
}

/// Ante accepts `command` (+ `args`/`env`) for stdio or `url` (+ `headers`) for
/// Streamable HTTP, never both. `type` is not an Ante key, so drop it.
pub(crate) fn normalize_ante_server(server: Value) -> Result<Value, String> {
    let mut object = server
        .as_object()
        .ok_or("Server configuration must be an object")?
        .clone();
    object.remove("type");
    let remote = object.contains_key("url");
    if remote {
        if object.contains_key("args") || object.contains_key("env") {
            return Err("Ante URL servers take headers, not args or env".into());
        }
        let url = object.get("url").and_then(Value::as_str).unwrap_or("");
        let parsed = url::Url::parse(url).map_err(|_| "Invalid server URL")?;
        if !matches!(parsed.scheme(), "http" | "https") {
            return Err("MCP URL must use HTTP or HTTPS".into());
        }
    } else if object.contains_key("headers") {
        return Err("Ante command servers take args and env, not headers".into());
    }
    Ok(Value::Object(object))
}

fn write_ante_server(path: &Path, name: &str, server: Value) -> Result<(), String> {
    let server = normalize_ante_server(server)?;
    write_json_config(path, |root| {
        let object = root
            .as_object_mut()
            .ok_or("Existing config must be a JSON object")?;
        let servers = object
            .entry("mcp_servers")
            .or_insert_with(|| serde_json::json!({}));
        let servers = servers
            .as_object_mut()
            .ok_or("Existing mcp_servers must be an object")?;
        if servers.contains_key(name) {
            return Err(format!("{name} is already configured in this file"));
        }
        servers.insert(name.to_owned(), server);
        Ok(())
    })
}

fn remove_ante_server(path: &Path, name: &str) -> Result<(), String> {
    if !path.is_file() {
        return Err(format!("{name} is not configured: {} does not exist", path.display()));
    }
    write_json_config(path, |root| {
        let servers = root
            .as_object_mut()
            .ok_or("Existing config must be a JSON object")?
            .get_mut("mcp_servers")
            .and_then(Value::as_object_mut)
            .ok_or_else(|| format!("{name} is not configured in this file"))?;
        servers
            .remove(name)
            .map(|_| ())
            .ok_or_else(|| format!("{name} is not configured in this file"))
    })
}

fn server_from_json(provider: &str, name: &str, config: &str) -> Result<(String, Value), String> {
    let value: Value = serde_json::from_str(config).map_err(|e| format!("Invalid JSON: {e}"))?;
    let (name, mut server) = if let Some(servers) = value.get("mcpServers") {
        let servers = servers.as_object().ok_or("mcpServers must be an object")?;
        if servers.len() != 1 {
            return Err("Add one server at a time".into());
        }
        let (server_name, server) = servers.iter().next().unwrap();
        if !name.trim().is_empty() && name.trim() != server_name {
            return Err("Name does not match the mcpServers entry".into());
        }
        (server_name.clone(), server.clone())
    } else {
        (name.trim().to_owned(), value)
    };
    if name.is_empty() || name.chars().any(char::is_control) {
        return Err("Server name cannot be empty or contain control characters".into());
    }
    if provider != "opencode"
        && !name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err("Server name must use letters, numbers, hyphens, or underscores".into());
    }
    if !server.is_object() {
        return Err("Server configuration must be an object".into());
    }
    if provider == "opencode" {
        if let Some(parts) = server.get("command").and_then(Value::as_array) {
            let parts = parts
                .iter()
                .map(|part| {
                    part.as_str()
                        .filter(|text| !text.is_empty())
                        .map(str::to_owned)
                })
                .collect::<Option<Vec<_>>>()
                .ok_or("OpenCode command must contain non-empty strings")?;
            let (command, args) = parts
                .split_first()
                .ok_or("OpenCode command cannot be empty")?;
            let object = server.as_object_mut().unwrap();
            if object.contains_key("args") {
                return Err("Use either a command array or separate args".into());
            }
            object.insert("command".into(), Value::String(command.clone()));
            object.insert("args".into(), serde_json::json!(args));
        }
    }
    let command = server
        .get("command")
        .and_then(Value::as_str)
        .is_some_and(|s| !s.is_empty());
    let url = server
        .get("url")
        .and_then(Value::as_str)
        .is_some_and(|s| !s.is_empty());
    if command == url {
        return Err("Server needs either a command or a URL".into());
    }
    Ok((name, server))
}

#[tauri::command]
pub async fn mcp_add(
    app: tauri::AppHandle,
    host: State<'_, crate::harness::HarnessHost>,
    cwd: String,
    provider: String,
    scope: String,
    name: String,
    config: String,
) -> Result<(), String> {
    let (name, server) = server_from_json(&provider, &name, &config)?;
    let binary_path = host.runtime_binary_path(&provider);
    tauri::async_runtime::spawn_blocking(move || {
        let home = dirs_home().ok_or("Home directory not found")?;
        let project = expand_home(&cwd);
        if !project.is_dir() {
            return Err("Project directory does not exist".into());
        }
        // These run the agent's program in the project.
        let allowed = || crate::project_files::check_spawn(&app, Some(&provider), &project);
        match provider.as_str() {
            "cursor" | "claude_desktop" => {
                let path = match (provider.as_str(), scope.as_str()) {
                    ("cursor", "user") => Path::new(&home).join(".cursor/mcp.json"),
                    ("cursor", "project") => project.join(".cursor/mcp.json"),
                    ("claude_desktop", "user") => claude_desktop_config(Path::new(&home)),
                    _ => return Err("Unsupported scope for this provider".into()),
                };
                if provider == "claude_desktop" && server.get("command").is_none() {
                    return Err("Claude Desktop local configuration requires a command".into());
                }
                write_json_server(&path, &name, server)
            }
            "opencode" => {
                if !matches!(scope.as_str(), "user" | "project") {
                    return Err("Invalid OpenCode MCP scope".into());
                }
                let major = crate::harness::opencode_major_version(&allowed()?, &cwd, binary_path.as_deref())?;
                let override_path = std::env::var_os("OPENCODE_CONFIG").map(PathBuf::from);
                let path = opencode_config_path(
                    Path::new(&home),
                    &project,
                    &scope,
                    override_path.as_deref(),
                );
                write_opencode_server(&path, &name, server, major)
            }
            "ante" => {
                let path = match scope.as_str() {
                    "user" => ante_home(Path::new(&home), ante_home_env().as_deref())
                        .join("settings.json"),
                    "project" => project.join(".ante/settings.json"),
                    _ => return Err("Unsupported scope for this provider".into()),
                };
                write_ante_server(&path, &name, server)
            }
            "claude" | "codex" => crate::harness::add_mcp_via_cli(
                &allowed()?,
                &provider,
                &scope,
                &cwd,
                &name,
                &server,
                binary_path.as_deref(),
            ),
            _ => Err("Unsupported MCP provider".into()),
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn mcp_remove(
    cwd: String,
    provider: String,
    scope: String,
    name: String,
) -> Result<(), String> {
    if provider != "ante" {
        return Err("Unsupported MCP provider".into());
    }
    let name = name.trim().to_owned();
    if name.is_empty() {
        return Err("Server name is required".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let home = dirs_home().ok_or("Home directory not found")?;
        let path = match scope.as_str() {
            "user" => {
                ante_home(Path::new(&home), ante_home_env().as_deref()).join("settings.json")
            }
            "project" => {
                let project = expand_home(&cwd);
                if !project.is_dir() {
                    return Err("Project directory does not exist".into());
                }
                project.join(".ante/settings.json")
            }
            _ => return Err("Unsupported scope for this provider".into()),
        };
        remove_ante_server(&path, &name)
    })
    .await
    .map_err(|e| e.to_string())?
}

fn opencode_config_path(
    home: &Path,
    project: &Path,
    scope: &str,
    override_path: Option<&Path>,
) -> PathBuf {
    if scope == "user" {
        if let Some(path) = override_path {
            return path.to_path_buf();
        }
    }
    let directory = if scope == "user" {
        home.join(".config/opencode")
    } else {
        project.to_path_buf()
    };
    let candidates: &[&str] = if scope == "user" {
        &["opencode.json", "opencode.jsonc"]
    } else {
        &[
            "opencode.json",
            "opencode.jsonc",
            ".opencode/opencode.json",
            ".opencode/opencode.jsonc",
        ]
    };
    candidates
        .iter()
        .map(|name| directory.join(name))
        .find(|path| path.exists())
        .unwrap_or_else(|| directory.join("opencode.json"))
}

fn normalize_opencode_server(server: Value, major: u32) -> Result<Value, String> {
    let mut object = server
        .as_object()
        .ok_or("Server configuration must be an object")?
        .clone();
    let local = object.get("command").is_some();
    let allowed: &[&str] = if local {
        &[
            "type",
            "command",
            "args",
            "env",
            "environment",
            "enabled",
            "disabled",
            "cwd",
            "timeout",
            "codemode",
            "protocol",
        ]
    } else {
        &[
            "type", "url", "headers", "enabled", "disabled", "oauth", "timeout", "codemode",
            "protocol",
        ]
    };
    if let Some(key) = object.keys().find(|key| !allowed.contains(&key.as_str())) {
        return Err(format!("OpenCode configuration cannot preserve '{key}'"));
    }
    let kind = object
        .remove("type")
        .and_then(|value| value.as_str().map(str::to_owned));
    if local {
        if !matches!(kind.as_deref(), None | Some("stdio") | Some("local")) {
            return Err("OpenCode local server type must be local".into());
        }
        let command = object
            .remove("command")
            .ok_or("Local server needs a command")?;
        let mut parts = if let Some(command) = command.as_str() {
            vec![Value::String(command.to_owned())]
        } else {
            command
                .as_array()
                .cloned()
                .ok_or("OpenCode command must be an array or string")?
        };
        if let Some(args) = object.remove("args") {
            parts.extend(
                args.as_array()
                    .ok_or("args must be an array")?
                    .iter()
                    .cloned(),
            );
        }
        if parts.is_empty()
            || parts
                .iter()
                .any(|part| part.as_str().is_none_or(str::is_empty))
        {
            return Err("OpenCode command must contain non-empty strings".into());
        }
        if object.contains_key("env") && object.contains_key("environment") {
            return Err("Use either env or environment".into());
        }
        if let Some(environment) = object
            .remove("env")
            .or_else(|| object.remove("environment"))
        {
            let values = environment
                .as_object()
                .ok_or("environment must be an object")?;
            if values.values().any(|value| !value.is_string()) {
                return Err("environment values must be strings".into());
            }
            object.insert("environment".into(), environment);
        }
        object.insert("command".into(), Value::Array(parts));
        object.insert("type".into(), Value::String("local".into()));
    } else {
        if !matches!(
            kind.as_deref(),
            None | Some("http") | Some("sse") | Some("remote")
        ) {
            return Err("OpenCode remote server type must be remote".into());
        }
        let url = object
            .get("url")
            .and_then(Value::as_str)
            .ok_or("Remote server needs a URL")?;
        let parsed = url::Url::parse(url).map_err(|_| "Invalid server URL")?;
        if !matches!(parsed.scheme(), "http" | "https") {
            return Err("MCP URL must use HTTP or HTTPS".into());
        }
        object.insert("type".into(), Value::String("remote".into()));
    }
    if major == 1 {
        if let Some(disabled) = object.remove("disabled") {
            object.insert(
                "enabled".into(),
                Value::Bool(!disabled.as_bool().ok_or("disabled must be a boolean")?),
            );
        }
    } else if let Some(enabled) = object.remove("enabled") {
        object.insert(
            "disabled".into(),
            Value::Bool(!enabled.as_bool().ok_or("enabled must be a boolean")?),
        );
    }
    Ok(Value::Object(object))
}

fn is_opencode_timeout_settings(value: &Value) -> bool {
    value.as_object().is_some_and(|timeouts| {
        timeouts.iter().all(|(key, value)| {
            matches!(key.as_str(), "startup" | "catalog" | "execution")
                && value
                    .as_f64()
                    .is_some_and(|milliseconds| milliseconds > 0.0 && milliseconds.fract() == 0.0)
        })
    })
}

fn write_opencode_server(path: &Path, name: &str, server: Value, major: u32) -> Result<(), String> {
    let server = normalize_opencode_server(server, major)?;
    write_json_config(path, |root| {
        let object = root
            .as_object_mut()
            .ok_or("Existing config must be a JSON object")?;
        let mcp = object.entry("mcp").or_insert_with(|| serde_json::json!({}));
        let mcp = mcp
            .as_object_mut()
            .ok_or("Existing mcp must be an object")?;
        let servers = if major == 1 {
            if mcp
                .get("servers")
                .and_then(Value::as_object)
                .is_some_and(|nested| nested.values().all(Value::is_object))
            {
                return Err("Existing OpenCode config uses the 2.x MCP layout".into());
            }
            mcp
        } else {
            if mcp.iter().any(|(key, value)| {
                key != "servers"
                    && value.is_object()
                    && !(key == "timeout" && is_opencode_timeout_settings(value))
            }) {
                return Err("Existing OpenCode config uses the 1.x MCP layout".into());
            }
            mcp.entry("servers")
                .or_insert_with(|| serde_json::json!({}))
                .as_object_mut()
                .ok_or("Existing mcp.servers must be an object")?
        };
        if servers.contains_key(name) {
            return Err(format!("{name} is already configured in this file"));
        }
        servers.insert(name.to_owned(), server);
        Ok(())
    })
}

#[cfg(test)]
pub(crate) fn write_test_server(path: &Path) {
    write_json_server(path, "test", serde_json::json!({ "command": "true" })).unwrap();
}

fn write_json_server(path: &Path, name: &str, server: Value) -> Result<(), String> {
    write_json_config(path, |root| {
        let object = root
            .as_object_mut()
            .ok_or("Existing config must be a JSON object")?;
        let servers = object
            .entry("mcpServers")
            .or_insert_with(|| serde_json::json!({}));
        let servers = servers
            .as_object_mut()
            .ok_or("Existing mcpServers must be an object")?;
        if servers.contains_key(name) {
            return Err(format!("{name} is already configured in this file"));
        }
        servers.insert(name.to_owned(), server);
        Ok(())
    })
}

fn write_json_config(
    path: &Path,
    update: impl FnOnce(&mut Value) -> Result<(), String>,
) -> Result<(), String> {
    let mut update = Some(update);
    let write = edit_json_config(path, true, |root| (update.take().expect("called once"))(root).map(|_| true))?;
    if write != ConfigWrite::HasComments {
        return Ok(());
    }
    let mut example = serde_json::json!({});
    let how = match update.take().map(|update| update(&mut example)) {
        Some(Ok(())) => {
            hide_values(&mut example);
            format!("Add this to it yourself, with your own values for \"…\":\n{}", serde_json::to_string_pretty(&example).unwrap_or_default())
        }
        _ => "Take the server out there yourself.".into(),
    };
    Err(format!("{} has comments or extra commas, which would be lost, so nothing was changed. {how}", path.display()))
}

/// Keys and passwords do not belong into a message.
fn hide_values(value: &mut Value) {
    match value {
        Value::Object(map) => {
            for (key, value) in map {
                match value {
                    Value::Object(secrets) if matches!(key.as_str(), "env" | "environment" | "headers") => {
                        secrets.values_mut().for_each(|value| *value = "…".into())
                    }
                    _ => hide_values(value),
                }
            }
        }
        Value::Array(list) => list.iter_mut().for_each(hide_values),
        _ => {}
    }
}

/// Outcome of an automatic (not user-typed) edit of a config file.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ConfigWrite {
    Changed,
    Unchanged,
    /// The file has comments or trailing commas: rewriting it would drop them,
    /// so it was left alone.
    HasComments,
}

/// Whether `raw` uses JSONC syntax (comments / trailing commas) that a
/// rewrite through serde_json would lose.
pub(crate) fn has_jsonc_syntax(raw: &str) -> bool {
    strip_jsonc(raw) != raw
}

/// Reads, updates and atomically rewrites `path` under its lock. `update`
/// returns whether it changed anything (false: no write). With
/// `refuse_jsonc`, a file with comments is never rewritten.
pub(crate) fn edit_json_config(
    path: &Path,
    refuse_jsonc: bool,
    update: impl FnOnce(&mut Value) -> Result<bool, String>,
) -> Result<ConfigWrite, String> {
    let parent = path.parent().ok_or("Invalid config path")?;
    std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    let lock_path = parent.join(format!(
        ".{}.lock",
        path.file_name()
            .and_then(|part| part.to_str())
            .unwrap_or("mcp")
    ));
    let lock = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(lock_path)
        .map_err(|e| e.to_string())?;
    lock.lock().map_err(|e| e.to_string())?;
    // A link, for example into a folder with all of a person's settings, stays one: what it leads to is replaced.
    let resolved;
    let (path, parent) = if path.is_symlink() {
        resolved = std::fs::canonicalize(path)
            .map_err(|error| format!("{} is a link that leads nowhere, so nothing was changed ({error}).", path.display()))?;
        (resolved.as_path(), resolved.parent().ok_or("Invalid config path")?)
    } else {
        (path, parent)
    };
    let mut shown = None;
    let mut root: Value = if path.exists() {
        let raw = std::fs::read_to_string(path).map_err(|e| e.to_string())?;
        shown = Some(raw.clone());
        if refuse_jsonc && has_jsonc_syntax(&raw) {
            return Ok(ConfigWrite::HasComments);
        }
        serde_json::from_str(&raw)
            .or_else(|_| serde_json::from_str(&strip_jsonc(&raw)))
            .map_err(|e| format!("Existing config is invalid JSON: {e}"))?
    } else {
        serde_json::json!({})
    };
    if !update(&mut root)? {
        return Ok(ConfigWrite::Unchanged);
    }
    let encoded = serde_json::to_vec_pretty(&root).map_err(|e| e.to_string())?;
    let temporary = parent.join(format!(
        ".{}.{}.tmp",
        path.file_name()
            .and_then(|name| name.to_str())
            .unwrap_or("mcp"),
        uuid::Uuid::new_v4()
    ));
    let result = (|| -> std::io::Result<()> {
        use std::io::Write;
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&temporary)?;
        file.write_all(&encoded)?;
        let original = crate::nofollow::open(path).ok();
        crate::keep_meta::attributes(original.as_ref(), &file);
        file.sync_all()?;
        // Its own program may have saved it since, and does not know the lock.
        let now = match std::fs::read_to_string(path) {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
            now => Some(now?),
        };
        if now != shown {
            return Err(std::io::Error::other(format!("{} was changed by another program meanwhile, so it was left as it is. Try again.", path.display())));
        }
        std::fs::rename(&temporary, path)?;
        crate::keep_meta::access_list(original.as_ref(), &file);
        Ok(())
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&temporary);
    }
    result.map_err(|e| e.to_string()).map(|_| ConfigWrite::Changed)
}

/// Brings the app-managed `plugin-*` servers in Ante's user `settings.json`
/// in line with `desired` (name → server). Only names in `owned` (what the
/// app registered before) are ever changed or removed; a server of the user's
/// with a clashing name is left alone. A file with comments is never
/// rewritten. Returns the outcome and the names the app now owns.
pub(crate) fn sync_plugin_servers(
    settings: &Path,
    desired: &std::collections::BTreeMap<String, Value>,
    owned: &std::collections::BTreeSet<String>,
) -> Result<(ConfigWrite, std::collections::BTreeSet<String>), String> {
    if desired.is_empty() && owned.is_empty() {
        return Ok((ConfigWrite::Unchanged, owned.clone()));
    }
    if desired.is_empty() && !settings.exists() {
        return Ok((ConfigWrite::Unchanged, Default::default()));
    }
    let mut next = std::collections::BTreeSet::new();
    let write = edit_json_config(settings, true, |root| {
        let object = root
            .as_object_mut()
            .ok_or("Existing config must be a JSON object")?;
        if desired.is_empty() && !object.contains_key("mcp_servers") {
            return Ok(false);
        }
        let servers = object
            .entry("mcp_servers")
            .or_insert_with(|| serde_json::json!({}))
            .as_object_mut()
            .ok_or("Existing mcp_servers must be an object")?;
        let mut changed = false;
        for name in owned {
            if !desired.contains_key(name) && servers.remove(name).is_some() {
                changed = true;
            }
        }
        for (name, server) in desired {
            match servers.get(name) {
                Some(current) if current == server => {
                    next.insert(name.clone());
                }
                Some(_) if !owned.contains(name) => {} // the user's own server
                _ => {
                    servers.insert(name.clone(), server.clone());
                    next.insert(name.clone());
                    changed = true;
                }
            }
        }
        Ok(changed)
    })?;
    Ok(match write {
        ConfigWrite::HasComments => (write, owned.clone()),
        _ => (write, next),
    })
}

/// Ante's user home as the app resolves it (`$ANTE_HOME`, else `~/.ante`).
pub(crate) fn user_ante_home() -> Option<PathBuf> {
    let home = dirs_home()?;
    Some(ante_home(Path::new(&home), ante_home_env().as_deref()))
}

/// The `mcp_servers` entry that exposes Ante Desktop's actions to Ante agents.
pub(crate) const APP_TOOLS_SERVER: &str = "ante-desktop";
const LEGACY_APP_TOOLS_SERVER: &str = crate::desktop_compatibility::EXECUTABLE;

fn app_tools_entry(command: &str) -> Value {
    serde_json::json!({"command": command, "args": ["mcp"]})
}

fn desktop_binary(command: &str) -> bool {
    matches!(
        command.rsplit(['/', '\\']).next(),
        Some("ante-desktop" | crate::desktop_compatibility::EXECUTABLE | "ante-desktop.exe" | crate::desktop_compatibility::WINDOWS_EXECUTABLE)
    )
}

fn owns_app_tools(entry: &Value) -> bool {
    entry.get("url").is_none()
        && (entry.get("args") == Some(&serde_json::json!(["mcp"]))
            || entry.get("command").and_then(Value::as_str).is_some_and(desktop_binary))
}

fn read_app_tools_entry(path: &Path) -> Option<Value> {
    let config = read_json(path)?;
    let servers = config.get("mcp_servers")?;
    [APP_TOOLS_SERVER, LEGACY_APP_TOOLS_SERVER]
        .into_iter()
        .filter_map(|name| servers.get(name))
        .find(|entry| owns_app_tools(entry))
        .cloned()
}

/// What an `app_tools_mcp_set` call did, for the Settings row.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AppToolsSync {
    /// "changed" | "unchanged" | "has-comments" | "skipped-debug"
    pub status: &'static str,
    pub message: Option<String>,
    /// For "has-comments": the entry to add by hand.
    pub snippet: Option<String>,
}

impl AppToolsSync {
    fn from_write(write: ConfigWrite, snippet: impl FnOnce() -> String) -> Self {
        match write {
            ConfigWrite::Changed => Self { status: "changed", message: None, snippet: None },
            ConfigWrite::Unchanged => Self { status: "unchanged", message: None, snippet: None },
            ConfigWrite::HasComments => Self {
                status: "has-comments",
                message: Some(HAS_COMMENTS_MESSAGE.into()),
                snippet: Some(snippet()),
            },
        }
    }
}

pub(crate) const HAS_COMMENTS_MESSAGE: &str =
    "settings.json has comments; add the entry manually";

/// `{"mcp_servers": {name: server}}`, pretty, for a manual edit.
pub(crate) fn mcp_snippet(name: &str, server: &Value) -> String {
    let mut servers = serde_json::Map::new();
    servers.insert(name.to_owned(), server.clone());
    serde_json::to_string_pretty(&serde_json::json!({ "mcp_servers": servers }))
        .unwrap_or_default()
}

/// Registers (or repoints) the `ante-desktop` server, migrating any legacy
/// old server entry in place. An existing entry keeps every key but
/// `command`/`args` (env, enabled_tools, …); every other server and key is
/// preserved; a file with comments is never rewritten.
fn set_app_tools_server(path: &Path, command: &str) -> Result<AppToolsSync, String> {
    let entry = app_tools_entry(command);
    let write = edit_json_config(path, true, |root| {
        let object = root
            .as_object_mut()
            .ok_or("Existing config must be a JSON object")?;
        let servers = object
            .entry("mcp_servers")
            .or_insert_with(|| serde_json::json!({}))
            .as_object_mut()
            .ok_or("Existing mcp_servers must be an object")?;
        let current = servers.get(APP_TOOLS_SERVER);
        if current.is_some_and(|entry| !owns_app_tools(entry)) {
            return Err(format!("{APP_TOOLS_SERVER} is already used by another MCP server"));
        }
        let legacy = servers.get(LEGACY_APP_TOOLS_SERVER).filter(|entry| owns_app_tools(entry));
        if let (Some(new), Some(old)) = (current, legacy) {
            // A binary rename is expected. Don't silently choose between different
            // wrappers, environments or tool restrictions.
            let mut normalized = old.clone();
            if old["command"].as_str().is_some_and(desktop_binary)
                && new["command"].as_str().is_some_and(desktop_binary)
            {
                normalized["command"] = new["command"].clone();
            }
            if normalized != *new {
                return Err(format!(
                    "Conflicting {APP_TOOLS_SERVER} and {LEGACY_APP_TOOLS_SERVER} MCP settings; reconcile them in settings.json"
                ));
            }
        }
        let migrating = legacy.is_some();
        let mut updated = current.or(legacy).cloned().unwrap_or_else(|| entry.clone());
        for key in ["command", "args"] {
            updated[key] = entry[key].clone();
        }
        let changed = migrating || current != Some(&updated);
        servers.insert(APP_TOOLS_SERVER.to_owned(), updated);
        if migrating {
            servers.remove(LEGACY_APP_TOOLS_SERVER);
            if let Some(disabled) = object.get_mut("disabled_mcp_servers") {
                let names = disabled.as_array_mut().ok_or("disabled_mcp_servers must be an array")?;
                // Retain coverage for the old application, which may still be installed.
                if names.iter().any(|name| name == LEGACY_APP_TOOLS_SERVER)
                    && !names.iter().any(|name| name == APP_TOOLS_SERVER)
                {
                    names.push(Value::from(APP_TOOLS_SERVER));
                }
            }
        }
        Ok(changed)
    })?;
    Ok(AppToolsSync::from_write(write, || {
        mcp_snippet(APP_TOOLS_SERVER, &entry)
    }))
}

/// Registers (or repoints) the stdio server `name` to `entry`'s `command` and
/// `args`. An existing entry keeps every other key (env, enabled_tools, …);
/// every other server and key is preserved; a file with comments is never
/// rewritten (the result carries the snippet to add by hand).
pub(crate) fn set_stdio_server(
    path: &Path,
    name: &str,
    entry: Value,
) -> Result<AppToolsSync, String> {
    let write = edit_json_config(path, true, |root| {
        let object = root
            .as_object_mut()
            .ok_or("Existing config must be a JSON object")?;
        let servers = object
            .entry("mcp_servers")
            .or_insert_with(|| serde_json::json!({}))
            .as_object_mut()
            .ok_or("Existing mcp_servers must be an object")?;
        match servers.get_mut(name).and_then(Value::as_object_mut) {
            Some(existing) => {
                let mut changed = false;
                for key in ["command", "args"] {
                    if existing.get(key) != entry.get(key) {
                        existing.insert(key.to_owned(), entry[key].clone());
                        changed = true;
                    }
                }
                Ok(changed)
            }
            None => {
                servers.insert(name.to_owned(), entry.clone());
                Ok(true)
            }
        }
    })?;
    Ok(AppToolsSync::from_write(write, || mcp_snippet(name, &entry)))
}

/// Removes the `ante-desktop` server and its legacy entry if
/// present (never from a file with comments: the user removes it by hand).
fn clear_app_tools_server(path: &Path) -> Result<AppToolsSync, String> {
    if !path.try_exists().map_err(|e| e.to_string())? {
        return Ok(AppToolsSync::from_write(ConfigWrite::Unchanged, String::new));
    }
    let write = edit_json_config(path, true, |root| {
        let Some(servers) = root.get_mut("mcp_servers").and_then(Value::as_object_mut) else {
            return Ok(false);
        };
        let before = servers.len();
        servers.retain(|name, entry| {
            !matches!(name.as_str(), APP_TOOLS_SERVER | LEGACY_APP_TOOLS_SERVER) || !owns_app_tools(entry)
        });
        Ok(servers.len() != before)
    })?;
    let mut sync = AppToolsSync::from_write(write, String::new);
    if write == ConfigWrite::HasComments {
        let config = read_json(path).ok_or("Could not read commented settings.json")?;
        let names: Vec<_> = [APP_TOOLS_SERVER, LEGACY_APP_TOOLS_SERVER]
            .into_iter()
            .filter(|name| owns_app_tools(&config["mcp_servers"][*name]))
            .collect();
        if names.is_empty() {
            return Ok(AppToolsSync::from_write(ConfigWrite::Unchanged, String::new));
        }
        sync.message = Some(format!(
            "settings.json has comments; manually remove {} from mcp_servers", names.join(" and ")
        ));
        sync.snippet = None;
    }
    Ok(sync)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppToolsStatus {
    enabled: bool,
    command: Option<String>,
}

fn user_settings_path() -> Result<PathBuf, String> {
    Ok(user_ante_home()
        .ok_or("Home directory not found")?
        .join("settings.json"))
}

#[tauri::command]
pub fn app_tools_mcp_status() -> Result<AppToolsStatus, String> {
    let entry = read_app_tools_entry(&user_settings_path()?);
    Ok(AppToolsStatus {
        enabled: entry.is_some(),
        command: entry
            .as_ref()
            .and_then(|entry| entry.get("command"))
            .and_then(Value::as_str)
            .map(str::to_owned),
    })
}

/// Syncs Ante's user `mcp_servers` with the "App tools (MCP)" setting. The
/// command is this app's own executable, so a moved or updated app repoints it.
/// `launch`: the automatic sync at startup, skipped in debug builds so a dev
/// build never repoints the user's real Ante at a target/debug binary (the
/// explicit Settings toggle still writes).
#[tauri::command]
pub async fn app_tools_mcp_set(enabled: bool, launch: Option<bool>) -> Result<AppToolsSync, String> {
    if launch == Some(true) && cfg!(debug_assertions) {
        return Ok(AppToolsSync {
            status: "skipped-debug",
            message: Some("Debug build: the automatic sync at launch is off".into()),
            snippet: None,
        });
    }
    tauri::async_runtime::spawn_blocking(move || {
        let path = user_settings_path()?;
        if enabled {
            let exe = std::env::current_exe().map_err(|e| e.to_string())?;
            set_app_tools_server(&path, &exe.to_string_lossy())
        } else {
            clear_app_tools_server(&path)
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Only a byte-for-byte match for a previously shipped skill may be upgraded.
/// Use a sibling temporary file so updates never truncate a linked file in place.
fn install_skill(home: &Path, name: &str, content: &str, previous_sha256: &str) -> Result<bool, String> {
    use sha2::{Digest, Sha256};
    use std::fs;
    use std::io::{ErrorKind, Write};

    let skills = home.join("skills");
    let dir = skills.join(name);
    for folder in [&skills, &dir] {
        match fs::symlink_metadata(folder) {
            Ok(meta) if meta.is_dir() => {}
            Ok(_) => return Err(format!("Not a real skill directory: {}", folder.display())),
            Err(e) if e.kind() == ErrorKind::NotFound => {
                fs::create_dir_all(folder).map_err(|e| e.to_string())?;
            }
            Err(e) => return Err(e.to_string()),
        }
    }
    let path = dir.join("SKILL.md");
    let upgrade = match fs::symlink_metadata(&path) {
        Ok(meta) if meta.is_file() => {
            let bytes = fs::read(&path).map_err(|e| e.to_string())?;
            if bytes == content.as_bytes() || format!("{:x}", Sha256::digest(&bytes)) != previous_sha256 {
                return Ok(false);
            }
            true
        }
        Ok(_) => return Err(format!("Not a regular skill file: {}", path.display())),
        Err(e) if e.kind() == ErrorKind::NotFound => false,
        Err(e) => return Err(e.to_string()),
    };
    let mut temp = tempfile::NamedTempFile::new_in(&dir).map_err(|e| e.to_string())?;
    temp.write_all(content.as_bytes()).map_err(|e| e.to_string())?;
    if upgrade {
        temp.persist(&path)
    } else {
        temp.persist_noclobber(&path)
    }.map_err(|e| e.to_string())?;
    Ok(true)
}

pub(crate) fn install_bundled_skill(ante_home: &Path) -> Result<bool, String> {
    install_skill(
        ante_home,
        crate::app_guide::SKILL_NAME,
        crate::app_guide::SKILL_MD,
        // Pre-rename desktop guide.
        "5c1952e058247b103dddaff01905cce2814413117f7df9aee54a99a4131805a3",
    )
}

fn install_authoring_skill(_ante_home: &Path) -> Result<bool, String> {
    // No bundled authoring resource in this source distribution.
    Ok(false)
}

pub(crate) fn install_bundled_skill_at_launch() {
    if let Some(home) = user_ante_home() {
        let _ = install_bundled_skill(&home);
        let _ = install_authoring_skill(&home);
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpConnection {
    provider: String,
    name: String,
    scope: String,
    config_path: String,
    transport: String,
    enabled: bool,
}

#[tauri::command]
pub async fn mcp_discover(cwd: String) -> Result<Vec<McpConnection>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let home = dirs_home().ok_or("Home directory not found")?;
        let project = expand_home(&cwd);
        let codex_home = std::env::var_os("CODEX_HOME").map(PathBuf::from);
        let desktop_config = claude_desktop_config(Path::new(&home));
        let opencode_config = std::env::var_os("OPENCODE_CONFIG").map(PathBuf::from);
        Ok(discover(
            Path::new(&home),
            &project,
            codex_home.as_deref(),
            &desktop_config,
            opencode_config.as_deref(),
            ante_home_env().as_deref(),
        ))
    })
    .await
    .map_err(|e| e.to_string())?
}

fn discover(
    home: &Path,
    project: &Path,
    codex_home_override: Option<&Path>,
    desktop_config: &Path,
    opencode_config: Option<&Path>,
    ante_home_override: Option<&Path>,
) -> Vec<McpConnection> {
    let mut connections = Vec::new();
    add_json_file(
        &mut connections,
        "ante",
        "user",
        &ante_home(home, ante_home_override).join("settings.json"),
        "mcp_servers",
    );
    let claude = home.join(".claude.json");
    if let Some(config) = read_json(&claude) {
        add_json_servers(
            &mut connections,
            "claude",
            "user",
            &claude,
            config.get("mcpServers"),
        );
        add_json_servers(
            &mut connections,
            "claude",
            "local",
            &claude,
            config
                .get("projects")
                .and_then(|projects| projects.get(project.to_string_lossy().as_ref()))
                .and_then(|entry| entry.get("mcpServers")),
        );
    }
    let cursor = home.join(".cursor/mcp.json");
    add_json_file(&mut connections, "cursor", "user", &cursor, "mcpServers");
    add_json_file(
        &mut connections,
        "claude_desktop",
        "user",
        desktop_config,
        "mcpServers",
    );

    let codex_home = codex_home_override
        .map(Path::to_path_buf)
        .unwrap_or_else(|| home.join(".codex"));
    add_toml_file(
        &mut connections,
        "codex",
        "user",
        &codex_home.join("config.toml"),
    );

    for file in ["opencode.json", "opencode.jsonc"] {
        add_json_file(
            &mut connections,
            "opencode",
            "user",
            &home.join(".config/opencode").join(file),
            "mcp",
        );
    }
    if let Some(custom) = opencode_config {
        add_json_file(&mut connections, "opencode", "user", custom, "mcp");
    }

    // Project configuration is inherited from parent directories. Stop at the
    // repository boundary so an unrelated parent project is not shown.
    for directory in project.ancestors() {
        if directory == home {
            break;
        }
        add_json_file(
            &mut connections,
            "ante",
            "project",
            &directory.join(".ante/settings.json"),
            "mcp_servers",
        );
        add_json_file(
            &mut connections,
            "claude",
            "project",
            &directory.join(".mcp.json"),
            "mcpServers",
        );
        add_json_file(
            &mut connections,
            "cursor",
            "project",
            &directory.join(".cursor/mcp.json"),
            "mcpServers",
        );
        add_toml_file(
            &mut connections,
            "codex",
            "project",
            &directory.join(".codex/config.toml"),
        );
        for file in [
            "opencode.json",
            "opencode.jsonc",
            ".opencode/opencode.json",
            ".opencode/opencode.jsonc",
        ] {
            add_json_file(
                &mut connections,
                "opencode",
                "project",
                &directory.join(file),
                "mcp",
            );
        }
        if directory.join(".git").exists() {
            break;
        }
    }
    connections.sort_by(|a, b| {
        (&a.provider, &a.name, &a.scope, &a.config_path).cmp(&(
            &b.provider,
            &b.name,
            &b.scope,
            &b.config_path,
        ))
    });
    connections
}

fn add_json_file(
    connections: &mut Vec<McpConnection>,
    provider: &str,
    scope: &str,
    path: &Path,
    key: &str,
) {
    if let Some(config) = read_json(path) {
        add_json_servers(connections, provider, scope, path, config.get(key));
    }
}

fn add_json_servers(
    connections: &mut Vec<McpConnection>,
    provider: &str,
    scope: &str,
    path: &Path,
    servers: Option<&Value>,
) {
    // OpenCode 2.x nests the map under mcp.servers; older versions use mcp.
    // A server can itself be named "servers", so inspect the nested shape.
    let servers = servers.map(|value| {
        if provider == "opencode" {
            if let Some(nested) = value.get("servers").and_then(Value::as_object) {
                if nested.values().all(Value::is_object) {
                    return &value["servers"];
                }
            }
        }
        value
    });
    let Some(servers) = servers.and_then(Value::as_object) else {
        return;
    };
    for (name, config) in servers {
        if !config.is_object() {
            continue;
        }
        if provider == "opencode" && name == "timeout" && is_opencode_timeout_settings(config) {
            continue;
        }
        connections.push(McpConnection {
            provider: provider.into(),
            name: name.clone(),
            scope: scope.into(),
            config_path: path.to_string_lossy().into_owned(),
            transport: transport(config).into(),
            enabled: config.get("enabled").and_then(Value::as_bool) != Some(false)
                && config.get("disabled").and_then(Value::as_bool) != Some(true),
        });
    }
}

fn add_toml_file(connections: &mut Vec<McpConnection>, provider: &str, scope: &str, path: &Path) {
    let Some(raw) = std::fs::read_to_string(path).ok() else {
        return;
    };
    let Some(config) = toml::from_str::<toml::Value>(&raw).ok() else {
        return;
    };
    let Some(servers) = config.get("mcp_servers").and_then(toml::Value::as_table) else {
        return;
    };
    for (name, entry) in servers {
        connections.push(McpConnection {
            provider: provider.into(),
            name: name.clone(),
            scope: scope.into(),
            config_path: path.to_string_lossy().into_owned(),
            transport: if entry.get("url").is_some() {
                "http"
            } else {
                "stdio"
            }
            .into(),
            enabled: entry.get("enabled").and_then(toml::Value::as_bool) != Some(false),
        });
    }
}

fn transport(config: &Value) -> &str {
    config
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or_else(|| {
            if config.get("url").is_some() {
                "http"
            } else {
                "stdio"
            }
        })
}

/// Parse JSON, falling back to JSONC (comments / trailing commas).
pub(crate) fn parse_json_or_jsonc(raw: &str) -> Option<Value> {
    serde_json::from_str(raw)
        .or_else(|_| serde_json::from_str(&strip_jsonc(raw)))
        .ok()
}

pub(crate) fn read_json(path: &Path) -> Option<Value> {
    let raw = std::fs::read_to_string(path).ok()?;
    serde_json::from_str(&raw)
        .or_else(|_| serde_json::from_str(&strip_jsonc(&raw)))
        .ok()
}

/// Remove JSONC comments and trailing commas without touching quoted text.
fn strip_jsonc(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut clean = Vec::with_capacity(bytes.len());
    let mut index = 0;
    let mut quoted = false;
    while index < bytes.len() {
        let byte = bytes[index];
        if quoted {
            clean.push(byte);
            if byte == b'\\' && index + 1 < bytes.len() {
                index += 1;
                clean.push(bytes[index]);
            } else if byte == b'"' {
                quoted = false;
            }
        } else if byte == b'"' {
            quoted = true;
            clean.push(byte);
        } else if byte == b'/' && bytes.get(index + 1) == Some(&b'/') {
            index += 2;
            while index < bytes.len() && bytes[index] != b'\n' {
                index += 1;
            }
            clean.push(b'\n');
        } else if byte == b'/' && bytes.get(index + 1) == Some(&b'*') {
            index += 2;
            while index + 1 < bytes.len() && !(bytes[index] == b'*' && bytes[index + 1] == b'/') {
                index += 1;
            }
            index = (index + 1).min(bytes.len() - 1);
        } else {
            clean.push(byte);
        }
        index += 1;
    }
    let mut result = Vec::with_capacity(clean.len());
    quoted = false;
    let mut escaped = false;
    for (index, byte) in clean.iter().enumerate() {
        if quoted {
            if escaped {
                escaped = false;
            } else if *byte == b'\\' {
                escaped = true;
            } else if *byte == b'"' {
                quoted = false;
            }
        } else if *byte == b'"' {
            quoted = true;
        }
        if !quoted
            && *byte == b','
            && clean[index + 1..]
                .iter()
                .find(|b| !b.is_ascii_whitespace())
                .is_some_and(|b| *b == b'}' || *b == b']')
        {
            continue;
        }
        result.push(*byte);
    }
    String::from_utf8(result).unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_config_that_its_own_program_saved_meanwhile_is_left_alone() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        for before in [Some("{}"), None] {
            let _ = std::fs::remove_file(&path);
            if let Some(text) = before {
                std::fs::write(&path, text).unwrap();
            }
            let result = edit_json_config(&path, false, |root| {
                std::fs::write(&path, "{\"theirs\":1}").unwrap();
                root["ours"] = 1.into();
                Ok(true)
            });
            assert!(result.err().unwrap().contains("another program"));
            assert_eq!(std::fs::read_to_string(&path).unwrap(), "{\"theirs\":1}");
        }
        assert!(edit_json_config(&path, false, |root| { root["ours"] = 1.into(); Ok(true) }).is_ok());
        assert!(std::fs::read_to_string(&path).unwrap().contains("theirs"));
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 2); // It and its lock.
    }

    #[test]
    fn a_config_with_comments_is_left_as_it_is_and_the_message_says_what_to_add() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        let text = "{\n  // why\n  \"mcp_servers\": {\n    // \"old\": { \"command\": \"keep-me\" },\n    \"here\": { \"command\": \"x\" }\n  }\n}\n";
        std::fs::write(&path, text).unwrap();
        let error = write_ante_server(&path, "new", serde_json::json!({"command": "echo", "env": {"TOKEN": "geheim"}})).unwrap_err();
        assert!(error.contains("comments") && error.contains("\"new\"") && error.contains("TOKEN") && !error.contains("geheim"), "{error}");
        assert!(remove_ante_server(&path, "here").unwrap_err().contains("yourself"));
        assert_eq!(std::fs::read_to_string(&path).unwrap(), text);
    }

    #[cfg(unix)]
    #[test]
    fn a_linked_config_stays_a_link_and_its_target_gets_the_change() {
        let dir = tempfile::tempdir().unwrap();
        let (real, path) = (dir.path().join("dotfiles/settings.json"), dir.path().join("settings.json"));
        std::fs::create_dir(dir.path().join("dotfiles")).unwrap();
        std::fs::write(&real, "{\"model\":\"x\"}").unwrap();
        std::os::unix::fs::symlink(&real, &path).unwrap();
        write_ante_server(&path, "new", serde_json::json!({"command": "echo"})).unwrap();
        assert!(path.is_symlink() && std::fs::read_to_string(&real).unwrap().contains("echo"));
        std::fs::remove_file(&real).unwrap();
        assert!(write_ante_server(&path, "new", serde_json::json!({"command": "echo"})).unwrap_err().contains("leads nowhere"));
        assert!(path.is_symlink() && !real.exists());
    }

    #[test]
    fn app_tools_server_registers_repoints_and_removes_preserving_keys() {
        let root = std::env::temp_dir().join(format!("ante-apptools-{}", uuid::Uuid::new_v4()));
        let path = root.join("settings.json");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(
            &path,
            r#"{"theme":"dark","mcp_servers":{"keep":{"command":"x","env":{"K":"v"}}}}"#,
        )
        .unwrap();
        assert_eq!(set_app_tools_server(&path, "/Apps/ante-desktop").unwrap().status, "changed");
        assert_eq!(set_app_tools_server(&path, "/Apps/ante-desktop").unwrap().status, "unchanged");
        let config: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(config["theme"], "dark");
        assert_eq!(config["mcp_servers"]["keep"]["env"]["K"], "v");
        assert_eq!(config["mcp_servers"]["ante-desktop"]["command"], "/Apps/ante-desktop");
        assert_eq!(config["mcp_servers"]["ante-desktop"]["args"], serde_json::json!(["mcp"]));
        // A moved app repoints the entry.
        assert_eq!(set_app_tools_server(&path, "/Moved/ante-desktop").unwrap().status, "changed");
        assert_eq!(read_app_tools_entry(&path).unwrap()["command"], "/Moved/ante-desktop");
        assert_eq!(clear_app_tools_server(&path).unwrap().status, "changed");
        assert_eq!(clear_app_tools_server(&path).unwrap().status, "unchanged");
        let config: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert!(config["mcp_servers"].get("ante-desktop").is_none());
        assert_eq!(config["mcp_servers"]["keep"]["command"], "x");
        // Disabling with no file at all is a no-op, not an error.
        assert_eq!(clear_app_tools_server(&root.join("none.json")).unwrap().status, "unchanged");
        let _ = std::fs::remove_dir_all(root);
    }

    /// A temp `$ANTE_HOME` with `settings.json` holding `text`.
    fn temp_ante_home(text: &str) -> (PathBuf, PathBuf) {
        let home = std::env::temp_dir().join(format!("ante-home-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&home).unwrap();
        let path = home.join("settings.json");
        std::fs::write(&path, text).unwrap();
        (home, path)
    }

    #[test]
    fn app_tools_never_rewrites_a_settings_file_with_comments() {
        for text in [
            "{\n  // my servers\n  \"mcp_servers\": {}\n}\n",
            "{ /* block */ \"theme\": \"dark\" }",
            "{ \"theme\": \"dark\", }",
        ] {
            let (home, path) = temp_ante_home(text);
            let sync = set_app_tools_server(&path, "/Apps/ante-desktop").unwrap();
            assert_eq!(sync.status, "has-comments");
            assert_eq!(sync.message.as_deref(), Some(HAS_COMMENTS_MESSAGE));
            let snippet: Value = serde_json::from_str(sync.snippet.as_deref().unwrap()).unwrap();
            assert_eq!(snippet["mcp_servers"]["ante-desktop"]["command"], "/Apps/ante-desktop");
            assert_eq!(std::fs::read_to_string(&path).unwrap(), text, "file was rewritten");
            let _ = std::fs::remove_dir_all(home);
        }
        // Clearing an entry from a commented file is refused too.
        let text = include_str!("../../crates/desktop-compatibility/mcp-commented.jsonc");
        let (home, path) = temp_ante_home(text);
        let sync = clear_app_tools_server(&path).unwrap();
        assert_eq!(sync.status, "has-comments");
        assert!(sync.message.unwrap().contains(crate::desktop_compatibility::TEST_REMOVE_MESSAGE));
        assert_eq!(std::fs::read_to_string(&path).unwrap(), text);
        let _ = std::fs::remove_dir_all(home);
    }

    #[test]
    fn app_tools_updates_only_command_and_args_of_an_existing_entry() {
        let (home, path) = temp_ante_home(
            include_str!("../../crates/desktop-compatibility/mcp-installed.jsonc"),
        );
        assert_eq!(set_app_tools_server(&path, "/New/ante-desktop").unwrap().status, "changed");
        let config: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert!(config["mcp_servers"].get(crate::desktop_compatibility::EXECUTABLE).is_none());
        let entry = read_app_tools_entry(&path).unwrap();
        assert_eq!(entry["command"], "/New/ante-desktop");
        assert_eq!(entry["args"], serde_json::json!(["mcp"]));
        assert_eq!(entry["env"]["A"], "1");
        assert_eq!(entry["enabled_tools"], serde_json::json!(["x"]));
        // Extra keys alone do not count as a difference.
        assert_eq!(set_app_tools_server(&path, "/New/ante-desktop").unwrap().status, "unchanged");
        let _ = std::fs::remove_dir_all(home);
    }

    #[test]
    fn app_tools_respects_unrelated_entries_on_enable_and_disable() {
        for (owned, other) in [
            (APP_TOOLS_SERVER, LEGACY_APP_TOOLS_SERVER),
            (LEGACY_APP_TOOLS_SERVER, APP_TOOLS_SERVER),
        ] {
            let mut servers = serde_json::json!({});
            servers[owned] = serde_json::json!({"command": crate::desktop_compatibility::TEST_OLD_EXECUTABLE});
            servers[other] = serde_json::json!({"command": "my-ante-desktop", "args": ["mcp", "extra"]});
            let original = serde_json::json!({"mcp_servers": servers}).to_string();
            let (home, path) = temp_ante_home(&original);
            let result = set_app_tools_server(&path, "/New/ante-desktop");
            if other == APP_TOOLS_SERVER {
                assert!(result.is_err());
                assert_eq!(std::fs::read_to_string(&path).unwrap(), original);
            } else {
                assert_eq!(result.unwrap().status, "changed");
            }
            assert_eq!(read_json(&path).unwrap()["mcp_servers"][other], servers[other]);
            assert_eq!(clear_app_tools_server(&path).unwrap().status, "changed");
            let remaining = read_json(&path).unwrap()["mcp_servers"].clone();
            assert!(remaining.get(owned).is_none());
            assert_eq!(remaining[other], servers[other]);
            assert!(read_app_tools_entry(&path).is_none());
            assert_eq!(clear_app_tools_server(&path).unwrap().status, "unchanged");
            let _ = std::fs::remove_dir_all(home);
        }
    }

    #[test]
    fn conflicting_app_tool_restrictions_require_resolution() {
        let text = include_str!("../../crates/desktop-compatibility/mcp-restricted.jsonc");
        let (home, path) = temp_ante_home(text);
        assert!(set_app_tools_server(&path, "ante-desktop").is_err());
        assert_eq!(std::fs::read_to_string(&path).unwrap(), text);
        let _ = std::fs::remove_dir_all(home);
    }

    #[test]
    fn app_tools_migration_retains_both_exclusions_without_duplicates() {
        for already_disabled in [false, true] {
            let mut config = serde_json::json!({
                "disabled_mcp_servers": ["mine", crate::desktop_compatibility::EXECUTABLE],
                "mcp_servers": {(crate::desktop_compatibility::EXECUTABLE): {"command": "wrapper", "args": ["mcp"]}}
            });
            if already_disabled {
                config["disabled_mcp_servers"].as_array_mut().unwrap().push(Value::from(APP_TOOLS_SERVER));
            }
            let (home, path) = temp_ante_home(&config.to_string());
            assert_eq!(set_app_tools_server(&path, "ante-desktop").unwrap().status, "changed");
            assert_eq!(set_app_tools_server(&path, "ante-desktop").unwrap().status, "unchanged");
            let result = read_json(&path).unwrap();
            assert_eq!(result["disabled_mcp_servers"], serde_json::json!(["mine", crate::desktop_compatibility::EXECUTABLE, "ante-desktop"]));
            assert!(result["mcp_servers"].get(LEGACY_APP_TOOLS_SERVER).is_none());
            let _ = std::fs::remove_dir_all(home);
        }
    }

    #[test]
    fn plugin_servers_are_added_updated_and_removed_without_touching_others() {
        use std::collections::{BTreeMap, BTreeSet};
        let (home, path) = temp_ante_home(
            r#"{"theme":"dark","mcp_servers":{"mine":{"command":"x"},"plugin-a-clash":{"command":"user"}}}"#,
        );
        let mut desired = BTreeMap::new();
        desired.insert("plugin-a-db".to_string(), serde_json::json!({"command": "/p/a/bin/db"}));
        desired.insert("plugin-a-clash".to_string(), serde_json::json!({"command": "/p/a/bin/c"}));
        let (write, owned) = sync_plugin_servers(&path, &desired, &BTreeSet::new()).unwrap();
        assert_eq!(write, ConfigWrite::Changed);
        // The user's own server with a clashing name is not taken over.
        assert_eq!(owned, BTreeSet::from(["plugin-a-db".to_string()]));
        let config: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(config["theme"], "dark");
        assert_eq!(config["mcp_servers"]["mine"]["command"], "x");
        assert_eq!(config["mcp_servers"]["plugin-a-clash"]["command"], "user");
        assert_eq!(config["mcp_servers"]["plugin-a-db"]["command"], "/p/a/bin/db");
        // Again: nothing to do.
        let (write, owned) = sync_plugin_servers(&path, &desired, &owned).unwrap();
        assert_eq!(write, ConfigWrite::Unchanged);
        // Plugin disabled / untrusted / removed: its servers go.
        let (write, owned) = sync_plugin_servers(&path, &BTreeMap::new(), &owned).unwrap();
        assert_eq!(write, ConfigWrite::Changed);
        assert!(owned.is_empty());
        let config: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert!(config["mcp_servers"].get("plugin-a-db").is_none());
        assert_eq!(config["mcp_servers"]["plugin-a-clash"]["command"], "user");
        assert_eq!(config["mcp_servers"]["mine"]["command"], "x");
        let _ = std::fs::remove_dir_all(home);
        // No settings file and nothing to add: no file is created.
        let none = std::env::temp_dir().join(format!("ante-home-none-{}", uuid::Uuid::new_v4()));
        let (write, _) =
            sync_plugin_servers(&none.join("settings.json"), &BTreeMap::new(), &BTreeSet::from(["x".to_string()]))
                .unwrap();
        assert_eq!(write, ConfigWrite::Unchanged);
        assert!(!none.exists());
    }

    #[test]
    fn plugin_servers_leave_a_commented_settings_file_alone() {
        use std::collections::{BTreeMap, BTreeSet};
        let text = "{\n  // mine\n  \"mcp_servers\": {}\n}\n";
        let (home, path) = temp_ante_home(text);
        let mut desired = BTreeMap::new();
        desired.insert("plugin-a-db".to_string(), serde_json::json!({"command": "/x"}));
        let owned = BTreeSet::from(["plugin-old-x".to_string()]);
        let (write, kept) = sync_plugin_servers(&path, &desired, &owned).unwrap();
        assert_eq!(write, ConfigWrite::HasComments);
        assert_eq!(kept, owned);
        assert_eq!(std::fs::read_to_string(&path).unwrap(), text);
        let _ = std::fs::remove_dir_all(home);
    }

    // Debug builds only: this returns before touching any settings file.
    #[cfg(debug_assertions)]
    #[test]
    fn app_tools_launch_sync_is_skipped_in_debug_builds() {
        for enabled in [true, false] {
            let sync =
                tauri::async_runtime::block_on(app_tools_mcp_set(enabled, Some(true))).unwrap();
            assert_eq!(sync.status, "skipped-debug");
        }
    }

    #[test]
    fn bundled_skills_upgrade_exact_prior_content_but_preserve_customizations() {
        let home = tempfile::tempdir().unwrap();
        let home = home.path();
        assert!(install_bundled_skill(home).unwrap());
        assert!(!install_bundled_skill(home).unwrap());
        let file = home.join("skills/ante-desktop/SKILL.md");
        let old = crate::app_guide::SKILL_MD.replace("ante-desktop", crate::desktop_compatibility::EXECUTABLE)
            .replace("ante_desktop__", crate::desktop_compatibility::COMMAND_PREFIX);
        std::fs::write(&file, old).unwrap();
        assert!(install_bundled_skill(home).unwrap());
        assert_eq!(std::fs::read_to_string(&file).unwrap(), crate::app_guide::SKILL_MD);
        let custom = format!("{}my edits", crate::app_guide::SKILL_MD);
        std::fs::write(&file, &custom).unwrap();
        assert!(!install_bundled_skill(home).unwrap());
        assert_eq!(std::fs::read_to_string(&file).unwrap(), custom);

        assert!(install_authoring_skill(home).unwrap());
        let file = home.join("skills/ante-plugin-authoring/SKILL.md");
        let old = crate::plugins::AUTHORING_SKILL_MD.replace("ante-desktop app", crate::desktop_compatibility::APP_COMMAND)
            .replace("ante_desktop__", crate::desktop_compatibility::COMMAND_PREFIX);
        std::fs::write(&file, old).unwrap();
        assert!(install_authoring_skill(home).unwrap());
        assert_eq!(std::fs::read_to_string(file).unwrap(), crate::plugins::AUTHORING_SKILL_MD);
    }

    #[cfg(unix)]
    #[test]
    fn bundled_skill_refuses_symlinked_directories_and_files() {
        use std::os::unix::fs::symlink;
        for component in ["skills", "skills/ante-desktop", "skills/ante-desktop/SKILL.md"] {
            let home = tempfile::tempdir().unwrap();
            let target = tempfile::tempdir().unwrap();
            let link = home.path().join(component);
            std::fs::create_dir_all(link.parent().unwrap()).unwrap();
            symlink(target.path(), &link).unwrap();
            assert!(install_bundled_skill(home.path()).is_err());
            assert_eq!(std::fs::read_dir(target.path()).unwrap().count(), 0);
            std::fs::remove_file(&link).unwrap();
            let missing = target.path().join("missing");
            symlink(&missing, &link).unwrap();
            assert!(install_bundled_skill(home.path()).is_err());
            assert!(!missing.exists());
        }
    }

    #[test]
    fn ante_round_trip_preserves_unknown_keys_and_is_discovered() {
        let root = std::env::temp_dir().join(format!("ante-desktop-mcp-{}", uuid::Uuid::new_v4()));
        let ante = root.join(".ante");
        std::fs::create_dir_all(&ante).unwrap();
        let path = ante.join("settings.json");
        std::fs::write(
            &path,
            r#"{"theme":"dark","future_key":{"a":[1,2]},"mcp_servers":{"keep":{"command":"x","args":["y"],"env":{"K":"secret"},"enabled_tools":["t"],"extra":1}}}"#,
        )
        .unwrap();
        let (name, server) =
            server_from_json("ante", "docs", r#"{"type":"http","url":"https://example.com/mcp","headers":{"A":"b"}}"#)
                .unwrap();
        write_ante_server(&path, &name, server).unwrap();
        assert!(write_ante_server(&path, "docs", serde_json::json!({"url":"https://example.com"})).is_err());
        assert!(write_ante_server(&path, "bad", serde_json::json!({"url":"https://e.com","args":["x"]})).is_err());
        assert!(write_ante_server(&path, "bad", serde_json::json!({"command":"x","headers":{}})).is_err());
        let config: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(config["theme"], "dark");
        assert_eq!(config["future_key"]["a"], serde_json::json!([1, 2]));
        assert_eq!(config["mcp_servers"]["keep"]["extra"], 1);
        assert_eq!(config["mcp_servers"]["keep"]["env"]["K"], "secret");
        assert_eq!(config["mcp_servers"]["docs"]["url"], "https://example.com/mcp");
        assert!(config["mcp_servers"]["docs"].get("type").is_none());

        let project = root.join("repo");
        std::fs::create_dir_all(project.join(".ante")).unwrap();
        std::fs::create_dir_all(project.join(".git")).unwrap();
        std::fs::write(
            project.join(".ante/settings.json"),
            r#"{"mcp_servers":{"local":{"command":"node"}}}"#,
        )
        .unwrap();
        let found = discover(&root, &project, None, &root.join("d.json"), None, Some(&ante));
        let ante_found: Vec<_> = found
            .iter()
            .filter(|c| c.provider == "ante")
            .map(|c| (c.name.as_str(), c.scope.as_str(), c.transport.as_str()))
            .collect();
        assert_eq!(
            ante_found,
            [
                ("docs", "user", "http"),
                ("keep", "user", "stdio"),
                ("local", "project", "stdio")
            ]
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn removes_ante_server_preserving_everything_else() {
        let root = std::env::temp_dir().join(format!("ante-desktop-mcp-rm-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let path = root.join("settings.json");
        assert!(remove_ante_server(&path, "gone").is_err());
        assert!(!path.exists());
        std::fs::write(
            &path,
            r#"{"theme":"dark","future_key":{"a":[1]},"mcp_servers":{"a":{"command":"x"},"keep":{"url":"https://e.com","extra":1}}}"#,
        )
        .unwrap();
        remove_ante_server(&path, "a").unwrap();
        assert!(remove_ante_server(&path, "a").is_err());
        let config: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(config["theme"], "dark");
        assert_eq!(config["future_key"]["a"], serde_json::json!([1]));
        assert!(config["mcp_servers"].get("a").is_none());
        assert_eq!(config["mcp_servers"]["keep"]["extra"], 1);
        std::fs::write(&path, r#"{"theme":"dark"}"#).unwrap();
        assert!(remove_ante_server(&path, "keep").is_err());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn parses_single_server_from_standard_json() {
        let (name, server) = server_from_json(
            "claude",
            "",
            r#"{"mcpServers":{"docs":{"command":"npx","args":["server"]}}}"#,
        )
        .unwrap();
        assert_eq!(name, "docs");
        assert_eq!(server["command"], "npx");
        assert!(server_from_json(
            "claude",
            "",
            r#"{"mcpServers":{"one":{"command":"npx"},"two":{"command":"node"}}}"#
        )
        .is_err());
        assert!(server_from_json(
            "claude",
            "different",
            r#"{"mcpServers":{"docs":{"command":"npx"}}}"#
        )
        .is_err());
    }

    #[test]
    fn accepts_opencode_names_and_command_arrays() {
        let (name, server) = server_from_json(
            "opencode",
            "docs server",
            r#"{"type":"local","command":["npx","-y","server"]}"#,
        )
        .unwrap();
        assert_eq!(name, "docs server");
        assert_eq!(server["command"], "npx");
        assert_eq!(server["args"], serde_json::json!(["-y", "server"]));
        assert!(server_from_json("claude", "docs server", r#"{"command":"npx"}"#).is_err());
        assert!(server_from_json("opencode", "docs", r#"{"command":[]}"#).is_err());
    }

    #[test]
    fn writes_opencode_one_config_with_environment() {
        let root =
            std::env::temp_dir().join(format!("ante-opencode-one-{}", uuid::Uuid::new_v4()));
        let path = root.join("opencode.jsonc");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(&path, "{\n \"theme\": \"dark\", \"mcp\": {\"existing\": {\"type\": \"remote\", \"url\": \"https://example.com\"}}\n}").unwrap();
        let (_, server) = server_from_json(
            "opencode",
            "docs",
            r#"{"type":"local","command":["npx","-y","docs"],"environment":{"TOKEN":"{env:DOCS_TOKEN}"},"enabled":true}"#,
        ).unwrap();
        write_opencode_server(&path, "docs", server, 1).unwrap();
        let config: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(config["theme"], "dark");
        assert_eq!(config["mcp"]["existing"]["url"], "https://example.com");
        assert_eq!(
            config["mcp"]["docs"]["command"],
            serde_json::json!(["npx", "-y", "docs"])
        );
        assert_eq!(
            config["mcp"]["docs"]["environment"]["TOKEN"],
            "{env:DOCS_TOKEN}"
        );
        assert_eq!(config["mcp"]["docs"]["enabled"], true);
        assert!(
            write_opencode_server(&path, "docs", serde_json::json!({"command":"npx"}), 1).is_err()
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn writes_opencode_two_config_and_normalizes_standard_env() {
        let root =
            std::env::temp_dir().join(format!("ante-opencode-two-{}", uuid::Uuid::new_v4()));
        let path = root.join("opencode.json");
        let (_, server) = server_from_json(
            "opencode",
            "docs",
            r#"{"mcpServers":{"docs":{"command":"npx","args":["docs"],"env":{"TOKEN":"{env:DOCS_TOKEN}"},"enabled":false}}}"#,
        ).unwrap();
        write_opencode_server(&path, "docs", server, 2).unwrap();
        let config: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(
            config["mcp"]["servers"]["docs"]["command"],
            serde_json::json!(["npx", "docs"])
        );
        assert_eq!(
            config["mcp"]["servers"]["docs"]["environment"]["TOKEN"],
            "{env:DOCS_TOKEN}"
        );
        assert_eq!(config["mcp"]["servers"]["docs"]["disabled"], true);
        assert!(config["mcp"]["docs"].is_null());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn adds_opencode_two_server_without_changing_existing_timeouts_or_servers() {
        let root = std::env::temp_dir().join(format!(
            "ante-opencode-timeout-{}",
            uuid::Uuid::new_v4()
        ));
        let path = root.join("opencode.json");
        std::fs::create_dir_all(&root).unwrap();
        let original = serde_json::json!({
            "mcp": {
                "timeout": {"startup": 45000, "catalog": 30000, "execution": 600000},
                "servers": {
                    "existing": {"type": "local", "command": ["node", "server.js"]}
                }
            }
        });
        std::fs::write(&path, serde_json::to_vec(&original).unwrap()).unwrap();

        let result = write_opencode_server(
            &path,
            "docs",
            serde_json::json!({"url": "https://example.com/mcp"}),
            2,
        );
        let config: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        std::fs::remove_dir_all(root).unwrap();

        result.unwrap();
        assert_eq!(config["mcp"]["timeout"], original["mcp"]["timeout"]);
        assert_eq!(
            config["mcp"]["servers"]["existing"],
            original["mcp"]["servers"]["existing"]
        );
        assert_eq!(
            config["mcp"]["servers"]["docs"],
            serde_json::json!({"type": "remote", "url": "https://example.com/mcp"})
        );
    }

    #[test]
    fn rejects_legacy_server_named_timeout_without_changing_config() {
        for server in [
            serde_json::json!({"type": "remote", "url": "https://old.example/mcp"}),
            serde_json::json!({"type": "local", "command": ["node", "server.js"]}),
        ] {
            let root = std::env::temp_dir().join(format!(
                "ante-opencode-legacy-timeout-{}",
                uuid::Uuid::new_v4()
            ));
            let path = root.join("opencode.json");
            std::fs::create_dir_all(&root).unwrap();
            let original = serde_json::to_vec(&serde_json::json!({
                "mcp": {"timeout": server}
            }))
            .unwrap();
            std::fs::write(&path, &original).unwrap();

            let result = write_opencode_server(
                &path,
                "timeout",
                serde_json::json!({"url": "https://new.example/mcp"}),
                2,
            );
            let contents = std::fs::read(&path).unwrap();
            std::fs::remove_dir_all(root).unwrap();

            assert_eq!(
                result,
                Err("Existing OpenCode config uses the 1.x MCP layout".into())
            );
            assert_eq!(contents, original);
        }
    }

    #[test]
    fn adds_opencode_two_server_with_timeouts_and_no_existing_servers_map() {
        for timeout in [
            serde_json::json!({"startup": 45000, "catalog": 30000, "execution": 600000}),
            serde_json::json!({"catalog": 30000.0}),
            serde_json::json!({}),
        ] {
            let root = std::env::temp_dir().join(format!(
                "ante-opencode-timeout-only-{}",
                uuid::Uuid::new_v4()
            ));
            let path = root.join("opencode.json");
            std::fs::create_dir_all(&root).unwrap();
            std::fs::write(
                &path,
                serde_json::to_vec(&serde_json::json!({"mcp": {"timeout": timeout}})).unwrap(),
            )
            .unwrap();

            let result = write_opencode_server(
                &path,
                "docs",
                serde_json::json!({"url": "https://example.com/mcp"}),
                2,
            );
            let config: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
            std::fs::remove_dir_all(root).unwrap();

            result.unwrap();
            assert_eq!(config["mcp"]["timeout"], timeout);
            assert_eq!(
                config["mcp"]["servers"]["docs"],
                serde_json::json!({"type": "remote", "url": "https://example.com/mcp"})
            );
        }
    }

    #[test]
    fn chooses_existing_opencode_jsonc_and_custom_user_config() {
        let root =
            std::env::temp_dir().join(format!("ante-opencode-path-{}", uuid::Uuid::new_v4()));
        let home = root.join("home");
        let project = root.join("project");
        std::fs::create_dir_all(&project).unwrap();
        std::fs::write(project.join("opencode.jsonc"), "{}").unwrap();
        assert_eq!(
            opencode_config_path(&home, &project, "project", None),
            project.join("opencode.jsonc")
        );
        std::fs::remove_file(project.join("opencode.jsonc")).unwrap();
        std::fs::create_dir_all(project.join(".opencode")).unwrap();
        std::fs::write(project.join(".opencode/opencode.jsonc"), "{}").unwrap();
        assert_eq!(
            opencode_config_path(&home, &project, "project", None),
            project.join(".opencode/opencode.jsonc")
        );
        let custom = root.join("custom.jsonc");
        assert_eq!(
            opencode_config_path(&home, &project, "user", Some(&custom)),
            custom
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn concurrent_additions_keep_every_server() {
        let root = std::env::temp_dir().join(format!("ante-desktop-mcp-lock-{}", uuid::Uuid::new_v4()));
        let path = root.join(".cursor/mcp.json");
        std::thread::scope(|scope| {
            for index in 0..8 {
                let path = path.clone();
                scope.spawn(move || {
                    write_json_server(
                        &path,
                        &format!("server-{index}"),
                        serde_json::json!({"command":"npx"}),
                    )
                    .unwrap();
                });
            }
        });
        let value: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(value["mcpServers"].as_object().unwrap().len(), 8);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn replacing_config_restricts_permissions() {
        use std::os::unix::fs::PermissionsExt;

        let root = std::env::temp_dir().join(format!("ante-desktop-mcp-mode-{}", uuid::Uuid::new_v4()));
        let path = root.join("mcp.json");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(&path, r#"{"mcpServers":{}}"#).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).unwrap();
        write_json_server(&path, "new", serde_json::json!({"command":"npx"})).unwrap();
        assert_eq!(
            std::fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn writes_server_without_discarding_other_configuration() {
        let root =
            std::env::temp_dir().join(format!("ante-desktop-mcp-write-{}", uuid::Uuid::new_v4()));
        let path = root.join(".cursor/mcp.json");
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(
            &path,
            r#"{"otherSetting":true,"mcpServers":{"existing":{"command":"node"}}}"#,
        )
        .unwrap();
        write_json_server(&path, "new", serde_json::json!({"command":"npx"})).unwrap();
        let value: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(value["otherSetting"], true);
        assert_eq!(value["mcpServers"]["existing"]["command"], "node");
        assert_eq!(value["mcpServers"]["new"]["command"], "npx");
        assert!(write_json_server(&path, "new", serde_json::json!({"command":"npx"})).is_err());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn adds_to_an_existing_cursor_config_but_not_over_its_comments() {
        let root =
            std::env::temp_dir().join(format!("ante-desktop-mcp-jsonc-{}", uuid::Uuid::new_v4()));
        let path = root.join(".cursor/mcp.json");
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(
            &path,
            "{\n // existing server\n \"mcpServers\": {\"old\": {\"command\": \"node\",},},\n}",
        )
        .unwrap();
        // Its comment would be lost.
        assert!(write_json_server(&path, "new", serde_json::json!({"command":"npx"})).is_err());
        assert!(std::fs::read_to_string(&path).unwrap().contains("// existing server"));
        std::fs::write(&path, "{\"mcpServers\": {\"old\": {\"command\": \"node\"}}}").unwrap();
        write_json_server(&path, "new", serde_json::json!({"command":"npx"})).unwrap();
        let value: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(value["mcpServers"]["old"]["command"], "node");
        assert_eq!(value["mcpServers"]["new"]["command"], "npx");
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn jsonc_preserves_urls_and_removes_comments_and_trailing_commas() {
        let input = r#"{"mcp":{"servers":{"docs":{"url":"https://example.com/mcp",},},}, // comment
        }"#;
        let value: Value = serde_json::from_str(&strip_jsonc(input)).unwrap();
        assert_eq!(
            value["mcp"]["servers"]["docs"]["url"],
            "https://example.com/mcp"
        );
    }

    #[test]
    fn discovers_provider_configs_without_exposing_credentials() {
        let root = std::env::temp_dir().join(format!("ante-desktop-mcp-{}", uuid::Uuid::new_v4()));
        let home = root.join("home");
        let project = root.join("project");
        std::fs::create_dir_all(home.join(".cursor")).unwrap();
        std::fs::create_dir_all(home.join(".codex")).unwrap();
        std::fs::create_dir_all(home.join(".config/opencode")).unwrap();
        std::fs::create_dir_all(&project).unwrap();
        // Stop the ancestor walk inside the fixture so real user configs (which
        // live in ancestors of the temp dir on a dev machine) are never read.
        std::fs::create_dir_all(root.join(".git")).unwrap();
        std::fs::write(home.join(".claude.json"), r#"{"mcpServers":{"one":{"type":"http","url":"https://example.com","headers":{"Authorization":"secret"}}}}"#).unwrap();
        std::fs::write(
            home.join(".cursor/mcp.json"),
            r#"{"mcpServers":{"two":{"command":"npx"}}}"#,
        )
        .unwrap();
        let desktop = root.join("claude_desktop_config.json");
        std::fs::create_dir_all(desktop.parent().unwrap()).unwrap();
        std::fs::write(&desktop, r#"{"mcpServers":{"desktop":{"command":"npx"}}}"#).unwrap();
        std::fs::write(
            home.join(".codex/config.toml"),
            "[mcp_servers.three]\nurl = 'https://example.com'\n",
        )
        .unwrap();
        let codex_raw = std::fs::read_to_string(home.join(".codex/config.toml")).unwrap();
        let codex_config: toml::Value = toml::from_str(&codex_raw).unwrap();
        assert!(codex_config.get("mcp_servers").is_some());
        std::fs::write(home.join(".config/opencode/opencode.jsonc"), "{\"mcp\": {\"servers\": {\"four\": {\"type\": \"remote\", \"url\": \"https://example.com\",},},}}").unwrap();
        let found = discover(&home, &project, None, &desktop, None, None);
        let names: Vec<_> = found
            .iter()
            .map(|entry| (entry.provider.as_str(), entry.name.as_str()))
            .collect();
        assert_eq!(
            names,
            [
                ("claude", "one"),
                ("claude_desktop", "desktop"),
                ("codex", "three"),
                ("cursor", "two"),
                ("opencode", "four")
            ]
        );
        assert!(!serde_json::to_string(&found).unwrap().contains("secret"));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn discovery_preserves_disabled_servers_across_opencode_versions() {
        for servers in [
            serde_json::json!({
                "off": {"type":"local", "command":["node"], "enabled":false},
                "on": {"type":"local", "command":["node"]}
            }),
            serde_json::json!({"servers": {
                "off": {"type":"local", "command":["node"], "disabled":true},
                "on": {"type":"local", "command":["node"], "disabled":false}
            }}),
        ] {
            let mut found = Vec::new();
            add_json_servers(
                &mut found,
                "opencode",
                "project",
                Path::new("opencode.json"),
                Some(&servers),
            );
            assert_eq!(found.len(), 2);
            assert!(
                !found
                    .iter()
                    .find(|server| server.name == "off")
                    .unwrap()
                    .enabled
            );
            assert!(
                found
                    .iter()
                    .find(|server| server.name == "on")
                    .unwrap()
                    .enabled
            );
        }
    }

    #[test]
    fn discovery_does_not_treat_opencode_timeouts_as_servers() {
        for timeouts in [
            serde_json::json!({}),
            serde_json::json!({"startup":45000}),
            serde_json::json!({"startup":45000,"catalog":60000,"execution":60000}),
        ] {
            let mut found = Vec::new();
            add_json_servers(
                &mut found,
                "opencode",
                "project",
                Path::new("opencode.json"),
                Some(&serde_json::json!({"timeout":timeouts})),
            );
            assert!(found.is_empty());
        }
        let mut found = Vec::new();
        add_json_servers(
            &mut found,
            "opencode",
            "project",
            Path::new("opencode.json"),
            Some(&serde_json::json!({"timeout":{"type":"local","command":["node"]}})),
        );
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].name, "timeout");
    }

    #[test]
    fn discovery_preserves_codex_enablement() {
        let root =
            std::env::temp_dir().join(format!("ante-desktop-mcp-enabled-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let path = root.join("config.toml");
        std::fs::write(
            &path,
            "[mcp_servers.off]\ncommand = 'node'\nenabled = false\n[mcp_servers.on]\ncommand = 'node'\n",
        ).unwrap();
        let mut found = Vec::new();
        add_toml_file(&mut found, "codex", "user", &path);
        assert_eq!(found.len(), 2);
        assert!(
            !found
                .iter()
                .find(|server| server.name == "off")
                .unwrap()
                .enabled
        );
        assert!(
            found
                .iter()
                .find(|server| server.name == "on")
                .unwrap()
                .enabled
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn does_not_duplicate_home_configs_or_hide_a_server_named_servers() {
        let root = std::env::temp_dir().join(format!("ante-desktop-mcp-{}", uuid::Uuid::new_v4()));
        let project = root.join("work/notes");
        std::fs::create_dir_all(root.join(".cursor")).unwrap();
        std::fs::create_dir_all(&project).unwrap();
        std::fs::write(
            root.join(".cursor/mcp.json"),
            r#"{"mcpServers":{"servers":{"command":"npx"},"docs":{"command":"node"}}}"#,
        )
        .unwrap();
        let found = discover(&root, &project, None, &root.join("desktop.json"), None, None);
        assert_eq!(found.len(), 2);
        assert!(found.iter().all(|server| server.scope == "user"));
        assert!(found.iter().any(|server| server.name == "servers"));
        std::fs::remove_dir_all(root).unwrap();
    }
}

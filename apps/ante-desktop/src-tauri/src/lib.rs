use tauri::Manager;

mod account_identity;
mod account_sign_in;
mod app_log;
mod data_migration;
#[cfg(target_os = "macos")]
mod legacy_preferences;
mod kept;
mod keychain_rename;
mod diagnostics;
mod disclaim;
mod ante_catalog;
mod artifacts;
mod automations;
mod background_schedule;
mod azure_devops;
mod background_work;
mod chat_background;
mod chat_export;
mod checkpoint;
mod cleanup;
mod codex_ante_store;
mod control;
pub mod control_cli;
mod app_guide;
pub mod mcp_server;
mod cursor_store;
mod devin_config;
mod devin_usage;
mod external_editor;
mod freeze_recovery;
mod fs;
mod git_harden;
mod git_keys;
mod git_settings;
mod git_sign;
mod gitlab;
mod harness;
mod health;
mod harness_updates;
mod inbox_media;
mod item_files;
mod items;
mod jira;
mod jsonc;
mod linear;
mod link_preview;
#[cfg(target_os = "macos")]
pub mod launch_hotkey;
#[cfg(target_os = "macos")]
mod macos;
#[cfg(target_os = "macos")]
mod fork_safety;
#[cfg(target_os = "macos")]
mod macos_background;
mod markets;
mod markets_alerts;
mod markets_bridge;
mod menubar;
mod mcp;
mod menu;
mod mobile_access;
#[cfg(feature = "phone-pairing")]
mod mobile_router;
mod integrity;
mod ante;
#[path = "../../crates/desktop_storage.rs"]
mod desktop_storage;
#[path = "../../crates/desktop_compatibility.rs"]
mod desktop_compatibility;
mod origin_cutoff;
#[cfg(target_os = "macos")]
mod ante_chat;
mod ante_transcript;
mod keep_meta;
mod git_whole;
mod nofollow;
mod notes;
mod trash;
mod notifications;
mod onboarding;
mod claude_phone_token;
mod pasteboard;
mod peer_pid;
mod phone_places;
mod phone_sandbox;
mod plugins;
mod preview;
mod project_cleanup;
mod project_files;
mod project_logo;
mod provider_session_transfer;
mod pty;
#[cfg(target_os = "macos")]
mod single_instance;
mod start_failure;
#[cfg(target_os = "macos")]
mod quick_composer;
#[cfg(target_os = "macos")]
mod quit_macos;
mod rate_limits;
mod reminders;
mod remote;
mod remote_forward;
mod remote_gate;
mod remote_ssh;
mod resources;
mod sandboxes;
mod search;
mod session_owners;
mod session_store;
mod skills;
pub mod ssh_askpass;
mod tool_detail;
mod turn_slots;
mod web_search;
mod ui_browse;
#[cfg(target_os = "macos")]
mod trackpad_zoom;
#[cfg(any(target_os = "windows", target_os = "macos"))]
mod tray;
mod updates;
#[cfg_attr(not(feature = "voice-core"), allow(dead_code))]
mod voice;
#[cfg(all(feature = "voice-core", target_os = "macos"))]
mod voice_helper;
mod window;
mod chat_writers;
mod window_owner;
mod window_transfer;
#[cfg(windows)]
mod windows;
mod worktree_lifecycle;
mod workspace_files;
mod worktrees;

// Phase 1 seam: spawn / kill harness children per Ante Desktop thread.
// Adapters own the protocol; this host only supervises processes.

/// True when a launch directory is a place the app was started from rather
/// than a project the user chose: the filesystem root, the home directory, an
/// application bundle or install directory, or the app's own source tree
/// (`tauri dev` runs with the `src-tauri` crate as its cwd).
pub(crate) fn launch_dir_is_unsuitable(
    dir: &std::path::Path,
    home: Option<&std::path::Path>,
    exe: Option<&std::path::Path>,
) -> bool {
    if dir.parent().is_none() {
        return true;
    }
    if let Some(home) = home {
        if dir == home {
            return true;
        }
    }
    let is_bundle = |component: std::path::Component| {
        component
            .as_os_str()
            .to_str()
            .map(|name| name.to_ascii_lowercase().ends_with(".app"))
            .unwrap_or(false)
    };
    if dir.components().any(is_bundle) {
        return true;
    }
    for ancestor in dir.ancestors() {
        let named_src_tauri = ancestor
            .file_name()
            .map(|name| name == "src-tauri")
            .unwrap_or(false);
        let is_tauri_crate = ["tauri.conf.json", "tauri.conf.json5", "Tauri.toml"]
            .iter()
            .any(|name| ancestor.join(name).is_file());
        if named_src_tauri || is_tauri_crate {
            return true;
        }
    }
    if let Some(install_dir) = exe.and_then(|exe| exe.parent()) {
        if install_dir.parent().is_some() && dir.starts_with(install_dir) {
            return true;
        }
    }
    false
}

/// Project directory for new sessions. The launch directory counts only when
/// it looks like somewhere the user chose; otherwise home. The frontend
/// prefers its last active project before asking for this.
#[tauri::command]
fn default_cwd() -> String {
    let home = dirs_home().map(std::path::PathBuf::from);
    let exe = std::env::current_exe().ok();
    if let Ok(cwd) = std::env::current_dir() {
        if !launch_dir_is_unsuitable(&cwd, home.as_deref(), exe.as_deref()) {
            return fs::path_to_js(&cwd);
        }
    }
    home.map(|home| fs::path_to_js(&home))
        .unwrap_or_else(|| "~".into())
}

#[tauri::command]
fn home_dir() -> String {
    dirs_home()
        .map(|home| fs::path_to_js(std::path::Path::new(&home)))
        .unwrap_or_else(|| "~".into())
}

/// The real path of each path (symlinks resolved), or null when it does not resolve. The
/// phone's project checks compare real paths on both sides.
#[tauri::command]
fn canonical_paths(paths: Vec<String>) -> std::collections::HashMap<String, Option<String>> {
    paths
        .into_iter()
        .take(512)
        .map(|path| {
            let real = std::fs::canonicalize(&path)
                .ok()
                .map(|real| fs::path_to_js(&real));
            (path, real)
        })
        .collect()
}

pub(crate) struct PasswdIdentity {
    pub home: String,
    pub user: String,
    pub shell: String,
}

pub(crate) fn dirs_home() -> Option<String> {
    #[cfg(windows)]
    let keys = ["USERPROFILE", "HOME"];
    #[cfg(not(windows))]
    let keys = ["HOME", "USERPROFILE"];
    for key in keys {
        if let Some(home) = std::env::var_os(key) {
            let home = home.to_string_lossy().into_owned();
            if !home.is_empty() {
                return Some(home);
            }
        }
    }
    match (std::env::var("HOMEDRIVE"), std::env::var("HOMEPATH")) {
        (Ok(drive), Ok(path)) if !drive.is_empty() && !path.is_empty() => {
            Some(format!("{drive}{path}"))
        }
        _ => passwd_identity().map(|id| id.home),
    }
}

/// Hide the console window that Windows allocates for GUI-spawned children.
pub(crate) fn hide_window_console(cmd: &mut std::process::Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(WINDOWS_BACKGROUND_CREATION_FLAGS);
    }
    let _ = cmd;
}

#[cfg(windows)]
const WINDOWS_BACKGROUND_CREATION_FLAGS: u32 = 0x0800_0000; // CREATE_NO_WINDOW

#[cfg(all(test, windows))]
mod background_command_tests {
    use super::*;

    #[test]
    fn background_commands_keep_piped_output_and_exit_status() {
        assert_eq!(WINDOWS_BACKGROUND_CREATION_FLAGS, 0x0800_0000);

        let mut cmd = std::process::Command::new("cmd.exe");
        cmd.args(["/D", "/C", "(echo stdout)&(echo stderr 1>&2)&exit /b 7"]);
        hide_window_console(&mut cmd);

        let output = cmd.output().expect("background command should run");
        assert_eq!(output.status.code(), Some(7));
        assert!(String::from_utf8_lossy(&output.stdout).contains("stdout"));
        assert!(String::from_utf8_lossy(&output.stderr).contains("stderr"));
    }
}

/// Finder-launched .app bundles often omit HOME/USER/SHELL. Fall back to the
/// passwd database so harness CLIs still find `~/.fx` and the login keychain.
pub(crate) fn passwd_identity() -> Option<PasswdIdentity> {
    #[cfg(unix)]
    {
        let uid = unsafe { libc::getuid() };
        let mut buf = vec![0u8; 4096];
        let mut pwd = unsafe { std::mem::zeroed::<libc::passwd>() };
        let mut result = std::ptr::null_mut::<libc::passwd>();
        let rc = unsafe {
            libc::getpwuid_r(
                uid,
                &mut pwd,
                buf.as_mut_ptr() as *mut libc::c_char,
                buf.len(),
                &mut result,
            )
        };
        if rc != 0 || result.is_null() {
            return None;
        }
        unsafe {
            let user = std::ffi::CStr::from_ptr(pwd.pw_name)
                .to_string_lossy()
                .into_owned();
            let home = std::ffi::CStr::from_ptr(pwd.pw_dir)
                .to_string_lossy()
                .into_owned();
            let shell = std::ffi::CStr::from_ptr(pwd.pw_shell)
                .to_string_lossy()
                .into_owned();
            if user.is_empty() || home.is_empty() {
                return None;
            }
            Some(PasswdIdentity { home, user, shell })
        }
    }
    #[cfg(not(unix))]
    {
        None
    }
}

#[tauri::command]
fn set_traffic_lights_visible(
    #[allow(unused_variables)] window: tauri::WebviewWindow,
    #[allow(unused_variables)] visible: bool,
) {
    #[cfg(target_os = "macos")]
    macos::set_visible(&window, visible);
}

#[tauri::command]
fn set_window_background_blur(
    #[allow(unused_variables)] window: tauri::WebviewWindow,
    #[allow(unused_variables)] radius: u8,
) {
    #[cfg(target_os = "macos")]
    macos::set_background_blur_radius(&window, radius);
}

#[tauri::command]
fn set_dock_badge(
    #[allow(unused_variables)] window: tauri::WebviewWindow,
    #[allow(unused_variables)] count: u32,
) {
    #[cfg(target_os = "macos")]
    macos::set_window_badge(&window, count);
}

#[tauri::command]
fn set_trackpad_zoom_enabled(
    #[allow(unused_variables)] window: tauri::WebviewWindow,
    #[allow(unused_variables)] enabled: bool,
) {
    #[cfg(target_os = "macos")]
    trackpad_zoom::set_enabled(&window, enabled);
}

// Async so the window is built off the main thread. Building it from a sync
// command deadlocks WebView2 on Windows and leaves the new window blank.
#[tauri::command]
async fn open_new_window(app: tauri::AppHandle) -> Result<(), String> {
    window::open_new_window(&app)
}

fn should_request_quit(code: Option<i32>) -> bool {
    code.is_some() || cfg!(any(target_os = "linux", target_os = "windows"))
}

#[cfg(target_os = "macos")]
#[tauri::command]
async fn legacy_desktop_preferences(window: tauri::WebviewWindow) -> Result<Vec<(String, String)>, String> {
    let url = window.url().map_err(|e| e.to_string())?;
    if window.label() != "main" || url.scheme() != "tauri" || url.host_str() != Some("localhost") || url.port().is_some() {
        return Err("Only the desktop workspace can import preferences".into());
    }
    let root = window.app_handle().path().home_dir().map_err(|e| e.to_string())?
        .join("Library/WebKit").join(data_migration::LEGACY_BUNDLE_ID).join("WebsiteData/Default");
    legacy_preferences::read(&root).map_err(|_| "Unable to read previous desktop preferences".into())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let context = tauri::generate_context!();
    #[cfg(all(debug_assertions, target_os = "macos"))]
    {
        let version = context.package_info().version.to_string();
        let bundle_version = context
            .config()
            .bundle
            .macos
            .bundle_version
            .as_deref()
            .unwrap_or(&version);
        macos::ensure_dev_bundle(&version, bundle_version);
    }
    #[cfg(target_os = "macos")]
    macos::register_spellcheck_default();
    #[cfg(windows)]
    windows::initialize().expect("Failed to initialize Windows process safety");
    let builder = tauri::Builder::default();
    // Closing to the tray leaves the process running without a taskbar entry,
    // so a second launch must reopen it instead of starting another instance.
    // Registered first so the duplicate exits before any setup runs.
    #[cfg(target_os = "windows")]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
        let _ = window::show_hidden_or_open_new(app);
    }));
    #[cfg(target_os = "macos")]
    let builder = builder.plugin(single_instance::plugin());
    let app = builder
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(
            tauri_plugin_window_state::Builder::default()
                .with_filter(window::is_workspace_window)
                .build(),
        )
        .register_uri_scheme_protocol(artifacts::HTML_SCHEME, |ctx, request| {
            artifacts::serve_html(ctx.app_handle(), &request)
        })
        .register_uri_scheme_protocol(plugins::PANEL_SCHEME, |ctx, request| {
            plugins::serve_panel(ctx.app_handle(), ctx.webview_label(), &request)
        })
        .manage(harness::HarnessHost::new())
        .manage(turn_slots::TurnSlots::new())
        .manage(pty::PtyHost::new())
        .manage(preview::PreviewHost::default())
        .manage(remote::RemoteConnections::default())
        .manage(window_transfer::WindowTransferState::new())
        .setup(|app| {
            let start = |app: &mut tauri::App| -> Result<(), Box<dyn std::error::Error>> {
            // The data folder was carried across the rename in single_instance, before its first use.
            app_log::init(app.handle());
            // The keychain items the old app saved, once and announced, before anything reads them
            // (keychain_rename). After the log starts, so what it settled is recorded there.
            #[cfg(target_os = "macos")]
            keychain_rename::run_at_launch(app.handle());
            harness::reap_orphaned_harness_processes();
            mcp::install_bundled_skill_at_launch();
            plugins::install_bundled_plugins(app.handle());
            plugins::extensions::startup(app.handle());
            session_store::init(app.handle()).map_err(|e| format!("The chats could not be opened: {e}"))?;
            control::init(app.handle())?;
            origin_cutoff::stamp(app.handle());
            mobile_access::init(app.handle())?;
            reminders::init(app.handle());
            voice::init(app.handle());
            plugins::init(app.handle());
            background_schedule::init(app.handle());
            item_files::init(app.handle());
            checkpoint::init(app.handle())?;
            menu::install(app.handle())?;
            #[cfg(any(target_os = "windows", target_os = "macos"))]
            tray::install(app.handle())?;
            #[cfg(target_os = "macos")]
            {
                launch_hotkey::init(app.handle());
                quick_composer::init(app.handle())?;
                ante_chat::init(app.handle())?;
                macos::install_dock_menu(app.handle());
                if let Some(window) = app.get_webview_window("main") {
                    macos::install(&window);
                }
            }
            #[cfg(not(target_os = "macos"))]
            {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.set_decorations(false);
                    let _ = window.set_shadow(true);
                }
            }
            // Setup can wait for macOS Keychain consent. Restarting here would
            // interrupt the pending request and present it again on relaunch.
            app_log::start_watchdog(app.handle());
            Ok(())
            };
            if let Err(error) = start(app) {
                start_failure::exit(&error.to_string(), app.path().app_data_dir().ok().as_deref());
            }
            Ok(())
        })
        .on_menu_event(|app, event| {
            menu::dispatch(app, event.id().as_ref());
        })
        // Plugin panels (plugin-panel-*) reach only their bridge commands;
        // preview-* webviews and anteartifact: pages reach none.
        .invoke_handler(app_log::timed_invoke(plugins::guard_invoke(tauri::generate_handler![
            app_log::app_log,
            app_log::app_log_pong,
            app_log::app_log_location,
            diagnostics::session_log_preview,
            diagnostics::diagnostics_preview,
            diagnostics::diagnostics_export,
            chat_export::chat_export_markdown,
            health::health_snapshot,
            freeze_recovery::app_take_freeze_notice,
            freeze_recovery::app_freeze_recovery_enabled,
            freeze_recovery::app_set_freeze_recovery,
            updates::updater_info,
            updates::updater_install,
            updates::updater_arm_install_on_quit,
            mobile_access::mobile_status,
            mobile_access::mobile_configure,
            mobile_access::mobile_set_operator_link,
            mobile_access::mobile_set_sandbox_phone_turns,
            mobile_access::mobile_sandbox_phone_turns,
            claude_phone_token::claude_phone_token_status,
            claude_phone_token::claude_phone_token_import,
            claude_phone_token::claude_phone_token_save,
            claude_phone_token::claude_phone_token_remove,
            web_search::web_search_providers,
            web_search::web_search_key_save,
            web_search::web_search_key_remove,
            web_search::web_search,
            web_search::web_fetch,
            ui_browse::browse_status,
            ui_browse::browse_set,
            ui_browse::browse_tools,
            ui_browse::browse_call,
            ui_browse::browse_end,
            mobile_access::mobile_invite,
            mobile_access::mobile_cancel_invite,
            mobile_access::mobile_revoke,
            mobile_access::mobile_publish,
            mobile_access::mobile_reply,
            mobile_access::mobile_keep_owner,
            mobile_access::mobile_ack,
            mobile_access::mobile_window_ready,
            mobile_access::mobile_set_keep_awake,
            mobile_access::mobile_push,
            mobile_access::operator::operator_raise_attention,
            mobile_access::operator::operator_ack_attention,
            mobile_access::operator::operator_request_approval,
            mobile_access::operator::operator_resolve_approval,
            mobile_access::operator::operator_get_approval,
            mobile_access::operator::operator_claim_approval,
            mobile_access::operator::operator_withdraw_approval,
            mobile_access::operator::operator_finish_approval,
            mobile_access::operator::operator_recover_approvals,
            mobile_access::operator::operator_confirm_run_approval,
            mobile_access::operator::operator_append_audit,
            mobile_access::operator::operator_list_approvals,
            remote_gate::remote_machines_gate,
            remote_gate::remote_machines_set_enabled,
            remote::remote_machines,
            remote::remote_connect,
            remote::remote_disconnect,
            remote::remote_request,
            remote::remote_forward_open,
            remote::remote_forward_close,
            remote::remote_forward_list,
            pty::pty_spawn_remote,
            remote::remote_ssh_begin,
            remote::remote_ssh_reconnect,
            remote::remote_ssh_poll,
            remote::remote_ssh_answer,
            remote::remote_ssh_cancel,
            remote::remote_viewer_forward_open,
            remote::remote_browser_window_open,
            sandboxes::sandbox_status,
            sandboxes::sandbox_set_exe_token,
            sandboxes::sandbox_create,
            sandboxes::sandbox_connect,
            sandboxes::sandbox_push_project,
            preview::preview_open,
            preview::preview_navigate,
            preview::preview_back,
            preview::preview_forward,
            preview::preview_reload,
            preview::preview_set_bounds,
            preview::preview_set_visible,
            preview::preview_close,
            plugins::plugins_list,
            plugins::plugins_catalog,
            plugins::plugins_run,
            plugins::plugins_trust,
            plugins::plugins_set_enabled,
            plugins::plugins_reload,
            plugins::plugins_new,
            plugins::plugins_logs,
            plugins::plugins_log_path,
            plugins::plugins_take_scheduled_prompts,
            plugins::plugin_panel_open,
            plugins::plugin_panel_set_bounds,
            plugins::plugin_panel_set_visible,
            plugins::plugin_panel_close,
            plugins::plugin_panel_refresh,
            plugins::plugin_panel_set_session,
            plugins::plugin_panel_call,
            plugins::plugin_panel_context,
            plugins::plugin_services::plugin_service_start,
            plugins::plugin_services::plugin_service_stop,
            plugins::plugin_services::plugin_services,
            plugins::extensions::extensions_list,
            plugins::extensions::extensions_install,
            plugins::extensions::extensions_uninstall,
            plugins::extensions::extensions_set_catalog,
            plugins::extensions::extensions_active,
            plugins::plugin_services::plugin_service_health,
            preview::preview_state,
            preview::preview_console,
            preview::preview_screenshot,
            control::control_enable,
            control::control_disable,
            control::control_reply,
            control::control_save,
            control::control_load,
            control::control_scopes,
            control::control_write_path,
            control::control_attach_worker,
            control::control_authorize_turn,
            control::control_turn_finished,
            turn_slots::turn_slot_acquire,
            turn_slots::turn_slot_release,
            turn_slots::turn_slots_configure,
            turn_slots::turn_slots_snapshot,
            turn_slots::turn_slots_window_ready,
            control::app_cli_path,
            default_cwd,
            home_dir,
            canonical_paths,
            notifications::notification_permission,
            notifications::request_notification_permission,
            notifications::show_notification,
            notifications::open_notification_settings,
            background_schedule::schedule_configure,
            reminders::reminder_list,
            reminders::reminder_set,
            reminders::reminder_set_on_reply,
            reminders::reminder_fire_on_reply,
            reminders::reminder_clear,
            reminders::reminder_configure,
            reminders::reminder_take_open,
            reminders::reminder_register_window,
            reminders::reminder_open,
            automations::automations_list,
            automations::automations_upsert,
            automations::automations_delete,
            automations::automation_runs_list,
            automations::automation_runs_recover,
            automations::automation_run_now,
            automations::automations_claim_due,
            automations::automations_claim_event,
            automations::automation_run_update,
            external_editor::list_external_editors,
            external_editor::open_in_external_editor,
            fs::resolve_project_location,
            fs::open_path_with_default_app,
            fs::list_dir,
            fs::list_project_files,
            fs::git_diff_stats,
            fs::git_diff_index,
            git_settings::git_settings_pending,
            fs::git_diff_files,
            fs::git_file_diff,
            fs::git_history,
            fs::git_commit_files,
            fs::git_commit_file_diff,
            fs::git_stage_file,
            fs::git_stage_contents,
            fs::git_unstage_file,
            fs::git_discard_file,
            fs::git_discard_versions,
            fs::git_stage_all,
            fs::git_unstage_all,
            fs::git_commit,
            fs::git_locate_files,
            fs::git_head_message,
            fs::git_staged_context,
            fs::git_push,
            fs::git_pull,
            fs::git_sync,
            fs::git_range_context,
            fs::git_pr_status,
            fs::git_pr_create,
            fs::git_github_status,
            fs::github_ante_star_status,
            fs::github_star_ante,
            fs::git_github_repo,
            fs::git_github_repositories,
            cleanup::cleanup_open_prs,
            cleanup::cleanup_close_pr,
            cleanup::cleanup_local,
            cleanup::cleanup_delete_branch,
            cleanup::cleanup_prepare_branch,
            fs::git_github_work_item,
            fs::git_github_work_items,
            fs::git_github_work_item_details,
            fs::git_github_work_item_thread,
            fs::git_github_work_item_comment,
            fs::git_github_pr_action,
            fs::git_github_pr_diff,
            fs::git_github_pr_checks,
            fs::git_github_check_details,
            inbox_media::fetch_inbox_media,
            gitlab::gitlab_status,
            gitlab::gitlab_set_config,
            gitlab::gitlab_repo,
            gitlab::gitlab_list_work_items,
            gitlab::gitlab_list_todos,
            gitlab::gitlab_work_item_details,
            gitlab::gitlab_work_item_thread,
            gitlab::gitlab_work_item_comment,
            gitlab::gitlab_mr_diff,
            azure_devops::azure_devops_status,
            azure_devops::azure_devops_set_config,
            azure_devops::azure_devops_repo,
            azure_devops::azure_devops_list_work_items,
            azure_devops::azure_devops_list_todos,
            azure_devops::azure_devops_work_item_details,
            azure_devops::azure_devops_work_item_thread,
            azure_devops::azure_devops_work_item_comment,
            azure_devops::azure_devops_mr_diff,
            linear::linear_status,
            linear::linear_set_token,
            linear::linear_list_teams,
            linear::linear_list_issues,
            linear::linear_issue_details,
            linear::linear_issue_thread,
            linear::linear_issue_comment,
            jira::jira_status,
            jira::jira_set_config,
            jira::jira_list_projects,
            jira::jira_list_issues,
            jira::jira_issue_details,
            jira::jira_issue_thread,
            jira::jira_issue_comment,
            link_preview::fetch_link_preview,
            fs::git_branches,
            fs::git_checkout,
            fs::git_create_branch,
            fs::git_stash,
            workspace_files::workspace_rules,
            worktrees::worktree_setup_approve,
            worktrees::swarm_check_run,
            worktrees::swarm_check_approve,
            worktrees::git_worktrees,
            worktrees::mobile_worktree,
            worktrees::git_worktree_create,
            worktrees::git_orchestration_worktree_create,
            worktrees::git_worktree_rename_branch,
            worktrees::git_worktree_check_remove,
            worktrees::git_worktree_remove,
            worktrees::git_orchestration_worktree_remove,
            worktrees::git_orchestration_branch_remove,
            project_cleanup::project_cleanup_branches,
            project_cleanup::project_cleanup_delete_branch,
            fs::create_path,
            fs::rename_path,
            fs::delete_path,
            fs::copy_path,
            fs::move_path,
            fs::reveal_path,
            pasteboard::clipboard_file_paths,
            pasteboard::clipboard_image,
            pasteboard::copy_file_to_clipboard,
            fs::clone_repo,
            fs::read_file_preview,
            fs::stat_files,
            fs::inspect_paths,
            fs::read_file_base64,
            fs::read_binary_file,
            fs::read_project_image,
            fs::allow_video_stream,
            fs::write_attachment,
            fs::stage_attachment,
            fs::save_generated_image,
            fs::delete_generated_images,
            fs::read_text_file,
            fs::mobile_list_dir,
            fs::mobile_read_text_file,
            fs::omp_session_interjections,
            fs::omp_active_assistant_texts,
            fs::claude_shell_commands,
            fs::write_text_file,
            fs::paths_inside,
            skills::list_skills,
            search::search_project,
            search::cancel_project_search,
            cursor_store::cursor_tool_calls,
            cursor_store::cursor_subagent_runs,
            harness::harness_resolve_cursor,
            harness::harness_resolve_codex,
            harness::harness_resolve_opencode,
            harness::harness_resolve_configured,
            harness::harness_runtime_binary_paths,
            harness::harness_resolve_claude,
            harness::claude_mcp_list,
            mcp::mcp_discover,
            mcp::mcp_add,
            mcp::mcp_remove,
            mcp::app_tools_mcp_status,
            mcp::app_tools_mcp_set,
            harness::claude_mcp_add,
            harness::claude_mcp_remove,
            harness::mcp_provider_login,
            harness::harness_resolve_grok,
            harness::harness_resolve_hermes,
            harness::harness_resolve_devin,
            harness::harness_resolve_ante,
            onboarding::onboarding_state,
            onboarding::onboarding_ante_release,
            onboarding::onboarding_install_ante,
            onboarding::onboarding_set_workspace,
            onboarding::onboarding_complete,
            onboarding::onboarding_remove_path,
            onboarding::onboarding_reset,
            onboarding::onboarding_node_status,
            ante_catalog::ante_credential_pool_get,
            ante_catalog::ante_credential_pool_set,
            ante_catalog::ante_default_model_get,
            ante_catalog::ante_default_model_set,
            markets::markets_status,
            markets::markets_call,
            markets::markets_server_report,
            markets::markets_use_bundled,
            markets::markets_feature,
            markets_alerts::markets_alerts_status,
            markets_alerts::markets_alerts_set_background,
            markets_alerts::markets_alerts_load,
            markets_alerts::markets_alerts_change,
            markets_alerts::markets_alerts_test,
            markets_alerts::markets_alerts_set_paused,
            markets_alerts::markets_alerts_take_open,
            #[cfg(any(target_os = "windows", target_os = "macos"))]
            tray::menubar_get,
            #[cfg(any(target_os = "windows", target_os = "macos"))]
            tray::menubar_change,
            #[cfg(any(target_os = "windows", target_os = "macos"))]
            tray::menubar_preview,
            harness::harness_resolve_antigravity,
            harness::harness_free_port,
            harness::harness_spawn,
            phone_sandbox::text_helper_begin,
            phone_sandbox::text_helper_end,
            codex_ante_store::codex_ante_store_prepare,
            codex_ante_store::codex_ante_store_copy,
            codex_ante_store::codex_ante_store_restore_agent_state,
            provider_session_transfer::provider_session_transfer,
            harness::harness_write,
            harness::harness_kill,
            harness::harness_is_sandboxed,
            harness::harness_sandbox_mismatch,
            harness::phone_pin_project,
            project_files::project_files_pending,
            project_files::project_files_allow,
            project_files::project_files_read,
            project_files::project_files_check,
            harness::phone_turn_boundary,
            harness::harness_kill_all,
            harness::harness_http,
            harness::harness_sse_open,
            harness::harness_sse_close,
            harness::harness_exec,
            harness_updates::harness_latest_version,
            harness_updates::harness_release_info,
            harness_updates::harness_update_check_claim,
            harness_updates::harness_update,
            harness::provider_account_remove,
            account_identity::provider_account_identity,
            rate_limits::fetch_claude_usage,
            rate_limits::fetch_opencode_go_usage,
            devin_usage::fetch_devin_usage,
            pty::pty_spawn,
            pty::pty_write,
            pty::pty_resize,
            pty::pty_status,
            pty::pty_kill,
            pty::pty_kill_all,
            session_store::session_upsert,
            session_store::session_list_by_project,
            session_store::session_rebase_project,
            session_store::session_list_linked,
            session_store::session_search,
            session_store::cancel_session_search,
            session_store::session_get,
            session_store::session_tool_detail,
            ante_transcript::ante_session_get,
            ante_transcript::ante_session_page,
            ante_transcript::ante_session_upsert,
            ante_transcript::ante_session_find,
            session_owners::session_note_launch,
            session_owners::session_owners,
            session_store::session_delete,
            session_store::session_set_archived,
            session_store::session_set_pinned,
            session_store::session_set_title,
            session_store::session_show_in_sidebar,
            session_store::session_set_linked_work_item,
            session_store::session_set_in_flight,
            session_store::session_take_in_flight,
            session_store::workspace_set_snapshot,
            window_owner::workspace_boot,
            session_store::workspace_keep_damaged,
            window_owner::workspace_set_open_sessions,
            window_owner::workspace_claim_session,
            window_owner::workspace_end_claim,
            window_owner::workspace_reveal_session,
            window_owner::workspace_session_elsewhere,
            window_owner::workspace_reap_children,
            notes::notes_list,
            notes::notes_get,
            notes::notes_upsert,
            artifacts::artifacts_list,
            artifacts::artifacts_get,
            artifacts::artifacts_upsert,
            artifacts::artifacts_delete,
            notes::notes_delete,
            items::items_due,
            item_files::item_files_sync,
            item_files::item_file_path,
            items::items_mark_reminded,
            items::item_folders_list,
            items::item_folders_save,
            items::item_folders_delete,
            notes::notes_save_image,
            notes::notes_image_path,
            ante::ante_load,
            ante::ante_read,
            ante::ante_peek_identity,
            ante::ante_save,
            ante::ante_verify,
            ante::ante_review,
            #[cfg(target_os = "macos")]
            legacy_desktop_preferences,
            origin_cutoff::origin_migration_cutoff,
            checkpoint::session_checkpoint_ensure,
            checkpoint::session_checkpoint_begin_turn,
            checkpoint::session_checkpoint_finish_turn,
            checkpoint::session_checkpoint_prepare,
            checkpoint::session_checkpoint_capture,
            checkpoint::session_checkpoint_status,
            checkpoint::session_checkpoint_apply,
            checkpoint::session_checkpoint_cleanup_safe,
            checkpoint::session_checkpoint_forget,
            checkpoint::session_checkpoint_file_diff,
            checkpoint::session_checkpoint_undo,
            checkpoint::session_checkpoint_keep,
            set_traffic_lights_visible,
            set_window_background_blur,
            set_dock_badge,
            set_trackpad_zoom_enabled,
            #[cfg(target_os = "macos")]
            menu::keybindings_set_overrides,
            #[cfg(target_os = "macos")]
            menu::autosave_set_enabled,
            open_new_window,
            window::hide_window,
            window::destroy_window,
            window::quit_poll_reply,
            window::quit_decision,
            window::quit_ready,
            window::quit_and_relaunch,
            window::set_window_glass_enabled,
            voice::voice_built,
            voice::voice_status,
            voice::voice_release,
            voice::voice_start,
            voice::voice_finish,
            voice::voice_cancel,
            voice::voice_dictionary_get,
            voice::voice_dictionary_put,
            voice::voice_history_append,
            voice::voice_history_set,
            voice::voice_history_get,
            voice::voice_history_clear,
            voice::voice_open_microphone_settings,
            #[cfg(target_os = "macos")]
            launch_hotkey::launch_hotkey_set_enabled,
            #[cfg(target_os = "macos")]
            quick_composer::quick_composer_set_enabled,
            #[cfg(target_os = "macos")]
            quick_composer::quick_composer_prepare,
            #[cfg(target_os = "macos")]
            quick_composer::quick_composer_fit,
            #[cfg(target_os = "macos")]
            quick_composer::quick_composer_submit,
            #[cfg(target_os = "macos")]
            quick_composer::quick_composer_take,
            #[cfg(target_os = "macos")]
            quick_composer::quick_composer_ack,
            #[cfg(target_os = "macos")]
            quick_composer::screenshots::quick_composer_release_capture,
            #[cfg(target_os = "macos")]
            quick_composer::quick_composer_capture,
            #[cfg(target_os = "macos")]
            quick_composer::git_popup::quick_git_open,
            #[cfg(target_os = "macos")]
            quick_composer::git_popup::quick_git_state,
            #[cfg(target_os = "macos")]
            quick_composer::git_popup::quick_git_fit,
            #[cfg(target_os = "macos")]
            quick_composer::git_popup::quick_git_complete,
            #[cfg(target_os = "macos")]
            quick_composer::git_popup::quick_composer_dismiss,
            #[cfg(target_os = "macos")]
            ante_chat::ante_chat_open,
            #[cfg(target_os = "macos")]
            ante_chat::ante_chat_sync,
            #[cfg(target_os = "macos")]
            ante_chat::ante_chat_publish,
            #[cfg(target_os = "macos")]
            ante_chat::ante_chat_state,
            #[cfg(target_os = "macos")]
            ante_chat::ante_chat_ready,
            #[cfg(target_os = "macos")]
            ante_chat::ante_chat_action,
            #[cfg(target_os = "macos")]
            ante_chat::ante_chat_take,
            #[cfg(target_os = "macos")]
            ante_chat::ante_chat_accept,
            #[cfg(target_os = "macos")]
            ante_chat::ante_chat_reply,
            #[cfg(target_os = "macos")]
            ante_chat::ante_chat_keep_alive,
            #[cfg(target_os = "macos")]
            ante_chat::ante_chat_switch,
            #[cfg(target_os = "macos")]
            ante_chat::ante_menu_bar_set_visible,
            window_transfer::stage_window_transfer,
            window_transfer::take_window_transfer,
            chat_background::save_chat_background,
            resources::resource_usage,
            resources::resource_processes,
            resources::resource_stop_tool,
            chat_background::remove_chat_background,
            chat_background::save_project_chat_background,
            chat_background::remove_project_chat_background,
            project_logo::save_project_logo,
            project_logo::remove_project_logo,
            project_logo::forget_logo_file,
        ])))
        .build(context)
        .unwrap_or_else(|error| start_failure::exit(&error.to_string(), None));

    app.run(|handle, event| match event {
        #[cfg(target_os = "macos")]
        tauri::RunEvent::Reopen { .. } => {
            // A visible floating panel must not make a hidden workspace
            // unreachable from the Dock.
            if !window::workspace_windows(handle)
                .iter()
                .any(|window| window.is_visible().unwrap_or(false))
            {
                let _ = window::show_hidden_or_open_new(handle);
            }
        }
        tauri::RunEvent::Ready => {
            #[cfg(target_os = "macos")]
            {
                macos::request_badge_authorization();
                quit_macos::install(handle);
                notifications::install_delegate(handle);
                #[cfg(debug_assertions)]
                macos::prefer_bundle_dock_icon();
            }
            window::ensure_launch_window_visible(handle);
        }
        tauri::RunEvent::WindowEvent {
            label,
            event: tauri::WindowEvent::Focused(false),
            ..
        } => {
            // A dictation take belongs to the window that started it: losing focus discards it.
            voice::window_gone(handle, &label);
        }
        tauri::RunEvent::WindowEvent {
            label,
            event: tauri::WindowEvent::Destroyed,
            ..
        } => {
            voice::window_gone(handle, &label);
            window::forget_quit_window(handle, &label);
            window_owner::window_closed(handle, &label);
            let other_window = window::workspace_windows(handle)
                .iter()
                .any(|window| window.label() != label);
            control::window_closed(handle, &label);
            turn_slots::window_closed(handle, &label);
            mobile_access::window_closed(handle, &label);
            #[cfg(target_os = "macos")]
            ante_chat::window_closed(handle, &label);
            if !other_window {
                reap_harness_children(handle);
            }
        }
        tauri::RunEvent::ExitRequested { api, code, .. } => {
            if window::allow_exit() {
                return;
            }
            api.prevent_exit();
            // Last window destroyed (red button). Stay in the dock on macOS;
            // ⌘Q is a separate menu handler and arrives with an exit code.
            // Linux and Windows have no dock, so the last close is a quit.
            if !should_request_quit(code) {
                return;
            }
            window::request_quit(handle);
        }
        tauri::RunEvent::Exit => {
            app_log::stop_watchdog();
            app_log::info("app.exit", serde_json::json!({}));
            handle.state::<remote::RemoteConnections>().shutdown();
            plugins::plugin_services::stop_all();
            reap_harness_children(handle);
            updates::install_on_exit(handle);
            // Last: once released, the launch agent may start a new instance.
            background_schedule::shutdown(handle);
        }
        _ => {}
    });
}

fn reap_harness_children(handle: &tauri::AppHandle) {
    if let Some(host) = handle.try_state::<harness::HarnessHost>() {
        host.kill_all();
    }
    if let Some(host) = handle.try_state::<pty::PtyHost>() {
        host.kill_all();
    }
}

#[cfg(test)]
mod tests {
    use super::should_request_quit;

    #[test]
    fn explicit_exit_requests_quit() {
        assert!(should_request_quit(Some(0)));
    }

    #[cfg(any(target_os = "linux", target_os = "windows"))]
    #[test]
    fn last_window_close_requests_quit_without_dock() {
        assert!(should_request_quit(None));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn last_window_close_stays_alive_with_dock() {
        assert!(!should_request_quit(None));
    }
}

#[cfg(test)]
mod launch_dir_tests {
    use super::launch_dir_is_unsuitable;
    use std::path::Path;

    #[test]
    fn rejects_root_home_and_bundles() {
        let home = Path::new("/Users/me");
        assert!(launch_dir_is_unsuitable(Path::new("/"), Some(home), None));
        assert!(launch_dir_is_unsuitable(home, Some(home), None));
        assert!(launch_dir_is_unsuitable(
            Path::new("/Applications/Ante.app/Contents/MacOS"),
            Some(home),
            None
        ));
        assert!(!launch_dir_is_unsuitable(
            Path::new("/Users/me/code/app"),
            Some(home),
            None
        ));
    }

    #[test]
    fn rejects_src_tauri_and_anything_inside_it() {
        assert!(launch_dir_is_unsuitable(
            Path::new("/Users/me/vault/ante-desktop/src-tauri"),
            None,
            None
        ));
        assert!(launch_dir_is_unsuitable(
            Path::new("/Users/me/vault/ante-desktop/src-tauri/target/debug"),
            None,
            None
        ));
    }

    #[test]
    fn rejects_a_tauri_crate_under_any_name() {
        let dir = std::env::temp_dir().join(format!("ante-launch-{}", uuid::Uuid::new_v4()));
        let nested = dir.join("shell").join("target");
        std::fs::create_dir_all(&nested).unwrap();
        std::fs::write(dir.join("shell").join("tauri.conf.json"), "{}").unwrap();
        assert!(launch_dir_is_unsuitable(&dir.join("shell"), None, None));
        assert!(launch_dir_is_unsuitable(&nested, None, None));
        assert!(!launch_dir_is_unsuitable(&dir, None, None));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn rejects_the_executable_install_directory() {
        let exe = Path::new("/opt/ante/bin/ante");
        assert!(launch_dir_is_unsuitable(
            Path::new("/opt/ante/bin"),
            None,
            Some(exe)
        ));
        assert!(!launch_dir_is_unsuitable(
            Path::new("/opt/work/proj"),
            None,
            Some(exe)
        ));
    }
}

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    #[cfg(target_os = "macos")]
    if let Some(code) = ante_desktop_lib::launch_hotkey::agent::maybe_run() {
        std::process::exit(code);
    }
    if let Some(code) = ante_desktop_lib::ssh_askpass::maybe_run() {
        std::process::exit(code);
    }
    if std::env::args().nth(1).as_deref() == Some("control") {
        std::process::exit(ante_desktop_lib::control_cli::run(
            std::env::args().skip(2).collect(),
        ));
    }
    if std::env::args().nth(1).as_deref() == Some("mcp") {
        std::process::exit(ante_desktop_lib::mcp_server::run(
            std::env::args().skip(2).collect(),
        ));
    }
    if std::env::args().nth(1).as_deref() == Some("plugin-mcp") {
        std::process::exit(ante_desktop_lib::control_cli::run_plugin_mcp(
            std::env::args().skip(2).collect(),
        ));
    }
    if std::env::args().nth(1).as_deref() == Some("app") {
        std::process::exit(ante_desktop_lib::control_cli::run_app(
            std::env::args().skip(2).collect(),
        ));
    }
    ante_desktop_lib::run()
}

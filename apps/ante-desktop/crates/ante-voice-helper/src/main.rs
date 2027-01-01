//! Ante Voice. See the library documentation: launchd starts this process for the app's Mach service, it serves the
//! app over XPC and nothing else, and it prints nothing.
#[cfg(all(target_os = "macos", feature = "real"))]
fn main() -> std::process::ExitCode {
    use ante_voice_helper::{macos, real::RealPlatform, EXIT_UNAVAILABLE};
    let args: Vec<String> = std::env::args().skip(1).collect();
    let Some(service) = macos::service_from_args(&args) else {
        return std::process::ExitCode::from(EXIT_UNAVAILABLE);
    };
    macos::run(&service, std::sync::Arc::new(RealPlatform::new()))
}

#[cfg(not(all(target_os = "macos", feature = "real")))]
fn main() -> std::process::ExitCode {
    std::process::ExitCode::FAILURE
}

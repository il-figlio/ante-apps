/// Records the source commit for the support bundle unless the build environment already did.
fn record_commit() {
    println!("cargo:rerun-if-env-changed=ANTE_DESKTOP_COMMIT");
    if std::env::var("ANTE_DESKTOP_COMMIT").is_ok_and(|v| !v.is_empty()) {
        return;
    }
    let out = std::process::Command::new("git").args(["rev-parse", "--short=12", "HEAD"]).output();
    if let Some(out) = out.ok().filter(|o| o.status.success()) {
        let commit = String::from_utf8_lossy(&out.stdout).trim().to_string();
        if !commit.is_empty() && commit.chars().all(|c| c.is_ascii_hexdigit()) {
            println!("cargo:rustc-env=ANTE_DESKTOP_COMMIT={commit}");
        }
    }
}

/// The web files and the Rust code must agree on whether account sign-in is in the app. A dev
/// build takes its web files from the dev server, so only builds that carry them are held to it.
fn check_account_sign_in() {
    println!("cargo:rerun-if-env-changed=VITE_NO_ACCOUNT_SIGN_IN");
    let rust = std::env::var_os("CARGO_FEATURE_NO_ACCOUNT_SIGN_IN").is_some();
    let web = std::env::var("VITE_NO_ACCOUNT_SIGN_IN").is_ok_and(|v| v == "1");
    if !tauri_build::is_dev() && rust != web {
        panic!("the no-account-sign-in feature and VITE_NO_ACCOUNT_SIGN_IN=1 go together; build with scripts/release.mjs or scripts/build-app.mjs --no-account-sign-in");
    }
}

fn main() {
    record_commit();
    check_account_sign_in();
    // generate_context! embeds icons; cargo ignores them unless we watch here.
    println!("cargo:rerun-if-changed=icons");
    println!("cargo:rerun-if-changed=macos/Assets.car");
    // GNU ld exports every symbol from the Tauri cdylib and blows past the
    // 65535 PE ordinal limit. Hide them; the desktop exe links the rlib.
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows")
        && std::env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("gnu")
    {
        println!("cargo::rustc-link-arg-cdylib=-Wl,--exclude-libs=ALL,--exclude-all-symbols");
    }
    tauri_build::build()
}

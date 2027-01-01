/**
 * Whether this build offers signing in to Claude or ChatGPT with an account.
 *
 * Off only when built with `VITE_NO_ACCOUNT_SIGN_IN=1` (`release.mjs --no-account-sign-in`), always
 * together with the Rust side, which refuses the same things (`account_sign_in.rs`). When off:
 * Ante signs in to Antix only, usage that needs another tool's saved login is not looked up, and
 * no Claude token can be pasted. API keys, local models and the person's own `claude` or `codex`
 * are the same in both. Read on every call so tests can set either build.
 */
export const accountSignInBuilt = () => import.meta.env?.VITE_NO_ACCOUNT_SIGN_IN !== "1";

export const NO_ACCOUNT_SIGN_IN =
  "This version of Ante Desktop does not sign in to that account. Add an API key in Settings › Accounts instead.";

/** Whether Ante may run `auth login NAME`. A list of what may, so a new provider starts out refused. */
export const mayAnteSignIn = (name: string) => accountSignInBuilt() || name.split("/")[0] === "antix";

import { accountSignInBuilt } from "../../../shared/lib/accountSignIn";
/**
 * What a phone turn's auth failure should add when the harness ran in the phone
 * sandbox. The sandbox cannot reach the macOS keychain, so a harness whose login
 * lives there (Claude Code's default on macOS) is "not logged in" inside it.
 */
export const SANDBOX_AUTH_HINT =
  "Phone turns on Claude need a token: Settings \u203a Connections \u203a Claude for phone turns.";

const AUTH_FAILURE =
  /not logged in|please run \/login|\/login|invalid api key|authentication|unauthori[sz]ed|\b401\b|sign in|no credentials|keychain/i;

/**
 * Codex and Ante sign-in files are linked into the phone state read-only: a token refresh inside the
 * sandbox cannot be saved (and never rewrites the desktop's own sign-in). When the provider has
 * rotated the token the sandboxed turn fails, and the desktop's sign-in may need renewing as well.
 */
export const SANDBOX_REFRESH_HINT =
  "The phone sandbox could not save a refreshed sign-in (it never writes your desktop's own). Use this harness once on the desktop, or sign in again there, then send again.";

const REFRESH_FAILURE =
  /refresh[ _-]?token|token (?:has )?expired|token_expired|token refresh|read-only file system|failed to (?:save|write|persist) (?:the )?(?:auth|credentials|token)|auth\.json/i;

/** The message, with the sandbox hint appended when it looks like an auth failure and the turn was sandboxed. */
export function withSandboxHint(message: string, sandboxed: boolean | undefined): string {
  if (message.includes(SANDBOX_REFRESH_HINT)) return message;
  if (sandboxed && REFRESH_FAILURE.test(message)) {
    return `${message.trimEnd()}\n\n${SANDBOX_REFRESH_HINT}`;
  }
  if (!sandboxed || !accountSignInBuilt() || !AUTH_FAILURE.test(message) || message.includes(SANDBOX_AUTH_HINT)) {
    return message;
  }
  return `${message.trimEnd()}\n\n${SANDBOX_AUTH_HINT}`;
}

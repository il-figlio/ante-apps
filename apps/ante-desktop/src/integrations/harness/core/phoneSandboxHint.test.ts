import { describe, expect, it } from "vitest";
import { SANDBOX_AUTH_HINT, SANDBOX_REFRESH_HINT, withSandboxHint } from "./phoneSandboxHint";

describe("the sandbox auth hint", () => {
  it("is appended to a sandboxed turn's auth failure, once", () => {
    for (const message of ["Not logged in · Please run /login", "Invalid API key", "401 Unauthorized"]) {
      const out = withSandboxHint(message, true);
      expect(out.startsWith(message)).toBe(true);
      expect(out).toContain(SANDBOX_AUTH_HINT);
      expect(withSandboxHint(out, true)).toBe(out);
    }
  });
  it("leaves other errors and unsandboxed turns alone", () => {
    expect(withSandboxHint("rate limited", true)).toBe("rate limited");
    expect(withSandboxHint("Not logged in", false)).toBe("Not logged in");
    expect(withSandboxHint("Not logged in", undefined)).toBe("Not logged in");
  });
  it("explains a token refresh that the read-only sign-in could not save, for a sandboxed turn only", () => {
    for (const message of ["Your access token could not be refreshed: refresh_token was already used", "token expired", "Failed to write auth.json: Read-only file system"]) {
      const out = withSandboxHint(message, true);
      expect(out).toContain(SANDBOX_REFRESH_HINT);
      expect(out).not.toContain(SANDBOX_AUTH_HINT);
      expect(withSandboxHint(out, true)).toBe(out);
      expect(withSandboxHint(message, false)).toBe(message);
    }
  });
});

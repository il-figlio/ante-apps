import { afterEach, expect, it, vi } from "vitest";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

import { needsProviderLogin } from "../../../app/shell/usage/UsageProviderChip";
import { withSandboxHint } from "../../../integrations/harness/core/phoneSandboxHint";
import { accountStatus } from "./accountUsage";
import { fetchClaudeRateLimits, fetchDevinRateLimits, fetchOpencodeGoRateLimits } from "./rateLimitsFetch";

afterEach(() => vi.unstubAllEnvs());

it("usage this build does not look up reads as unavailable, not as an error or a missing sign-in", async () => {
  vi.stubEnv("VITE_NO_ACCOUNT_SIGN_IN", "1");
  invoke.mockResolvedValue({ status: "not_offered", message: "x", error: "Usage is not shown in this version." });
  for (const limits of await Promise.all([
    fetchClaudeRateLimits(), fetchOpencodeGoRateLimits(), fetchDevinRateLimits(),
  ])) {
    expect(limits).toMatchObject({ status: "unavailable", notOffered: true, session: null });
    expect(needsProviderLogin(limits)).toBe(false);
    expect(accountStatus(limits, 0)).toMatchObject({ tone: "unknown", label: "Usage is not shown in this version." });
  }
});

it("does not send anyone to a token field that is not there", () => {
  expect(withSandboxHint("Not logged in", true)).toContain("Claude for phone turns");
  vi.stubEnv("VITE_NO_ACCOUNT_SIGN_IN", "1");
  expect(withSandboxHint("Not logged in", true)).toBe("Not logged in");
});

import { describe, expect, it } from "vitest";
import {
  parseAnteCatalog,
  parseAnteCredentials,
} from "../../../integrations/harness/providers/ante/anteProtocol";
import {
  accountRowStatusText,
  buildAccountsView,
  decodeDefaultModel,
  defaultModelOptions,
  expiredRows,
} from "./anteAccountsView";
import { toAnteAccounts } from "./anteAccounts";

// Synthetic catalog with an unassigned login and two expired sign-ins.
const credentials = parseAnteCredentials(
  JSON.stringify({
    credentials: [
      { reference: "oauth:anthropic/personal", kind: "oauth", name: "anthropic/personal", state: "valid", used_by: ["anthropic-subscription"] },
      { reference: "oauth:anthropic/work", kind: "oauth", name: "anthropic/work", state: "valid", used_by: [] },
      { reference: "oauth:antix", kind: "oauth", name: "antix", state: "expired", used_by: ["antix"] },
      { reference: "oauth:antix/work", kind: "oauth", name: "antix/work", state: "expired", used_by: ["antix"] },
      { reference: "oauth:openai", kind: "oauth", name: "openai", state: "valid", used_by: ["openai-subscription"] },
    ],
  }),
);
const providers = parseAnteCatalog(
  JSON.stringify({
    providers: [
      { id: "antix", display_name: "Antix", credential: ["oauth:antix", "env:ANTIX_API_KEY", "secret:antix"], preferred_models: [{ id: "grok-4.7" }] },
      { id: "deepseek", display_name: "DeepSeek", credential: ["env:DEEPSEEK_API_KEY", "secret:deepseek"], preferred_models: [{ id: "deepseek-flash" }] },
      { id: "openai-subscription", display_name: "OpenAI Subscription", credential: "oauth:openai", preferred_models: [{ id: "gpt-6-astra" }] },
      { id: "anthropic-subscription", display_name: "Anthropic Subscription", credential: "oauth:anthropic/personal", preferred_models: [{ id: "claude-opus-5-5" }] },
      { id: "openai", display_name: "OpenAI Response API", credential: ["env:OPENAI_API_KEY", "secret:openai"], preferred_models: [{ id: "gpt-6-astra" }] },
      { id: "zai", display_name: "Z.ai", credential: ["env:ZAI_API_KEY"], preferred_models: [{ id: "glm-5.3" }] },
      { id: "openai-compatible", display_name: "OpenAI Compatible", credential: [] },
    ],
  }),
);

describe("accounts view", () => {
  const view = buildAccountsView(providers, credentials);
  const row = (profile: string) => view.rows.find((r) => r.profile === profile)!;

  it("summarises each OAuth provider", () => {
    expect(row("anthropic").summary).toBe("Connected · personal · Unassigned · work");
    expect(row("anthropic").title).toBe("Anthropic subscription");
    expect(row("anthropic").status).toBe("connected");
    expect(row("openai").summary).toBe("Connected");
    expect(row("antix").summary).toBe("Sign-in expired · Automatic, work");
    expect(row("antix").status).toBe("expired");
    expect(view.headline).toBe("OpenAI subscription, Anthropic subscription · Antix sign-in expired");
    expect(view.readyCount).toBe(2);
    expect(view.otherReady).toEqual([]);
  });

  it("puts one primary action beside the row and the rest in the menu", () => {
    expect(row("antix").primary).toMatchObject({ kind: "reconnect", text: "Reconnect" });
    expect(row("antix").menu.map((a) => a.text)).toEqual([
      "Reconnect work",
      "Add account",
      "Sign out",
      "Sign out work",
    ]);
    expect(row("anthropic").primary).toBeUndefined();
    expect(row("anthropic").menu.slice(0, 2)).toEqual([
      { kind: "use", name: "anthropic/work", catalogId: "anthropic-subscription", text: "Use work account with Anthropic" },
      { kind: "add", profile: "anthropic", text: "Add account" },
    ]);
    expect(expiredRows(view).map((r) => r.profile)).toEqual(["antix"]);
  });

  it("lists providers without a usable credential under More providers", () => {
    expect(view.more.map((m) => m.id)).toEqual(["deepseek", "openai", "zai"]);
    expect(view.more.find((m) => m.id === "openai")).toMatchObject({
      title: "OpenAI API",
      kind: "apikey",
      envVar: "OPENAI_API_KEY",
      secretName: "openai",
    });
    expect(view.more.some((m) => m.id === "openai-compatible")).toBe(false);
    // Sign-in rows own their providers; they are not repeated in More.
    expect(view.more.some((m) => m.id === "antix")).toBe(false);
  });

  it("routes an OAuth-pool provider to sign-in", () => {
    const v = buildAccountsView(
      [{ id: "acme", displayName: "Acme", credentialPool: ["oauth:acme/x"], models: [{ id: "m" }] }],
      [],
    );
    expect(v.more[0]).toMatchObject({ kind: "oauth", profile: "acme" });
  });

  it("detects first run (no valid credential) and no usable route", () => {
    const empty = buildAccountsView(providers, []);
    expect(empty.hasValidCredential).toBe(false);
    expect(empty.hasUsableRoute).toBe(false);
    expect(empty.headline).toBe("Not connected");
    expect(empty.rows.every((r) => r.primary?.kind === "signin")).toBe(true);
    expect(view.hasValidCredential).toBe(true);
    expect(view.hasUsableRoute).toBe(true);
  });

  it("rolls up mixed states", () => {
    const accounts = toAnteAccounts([
      { reference: "oauth:a/one", state: "valid", usedBy: ["a"] },
      { reference: "oauth:a/two", state: "expired", usedBy: ["a"] },
    ]);
    expect(accountRowStatusText(accounts, { profile: "a", catalogId: "a", label: "A" }, true)).toEqual({
      status: "connected",
      summary: "Connected · one · Sign-in expired · two",
    });
  });

  it("requires an assigned usable provider with a model, even for valid sign-ins", () => {
    for (const usedBy of [[], ["unknown"], ["openai-compatible"]]) {
      const noRoute = buildAccountsView(providers, [{ ...credentials[0], usedBy }]);
      expect(noRoute.hasValidCredential).toBe(true);
      expect(noRoute.hasUsableRoute).toBe(false);
      expect(noRoute.readyCount).toBe(0);
      expect(noRoute.rows.find((r) => r.profile === "anthropic")?.status).toBe("saved");
    }
    const saved = buildAccountsView(providers, [credentials[1]]);
    expect(saved.rows.find((r) => r.profile === "anthropic")?.primary).toMatchObject({
      kind: "use", name: "anthropic/work", catalogId: "anthropic-subscription",
    });
    const missingCatalog = buildAccountsView([], [credentials[0]]);
    expect(missingCatalog.hasUsableRoute).toBe(false);
    expect(missingCatalog.rows.find((r) => r.profile === "anthropic")?.summary)
      .toBe("Assigned, no models available · personal");
  });

  it("counts a ready API provider once and keeps it visible, including when sign-in is expired", () => {
    const key = {
      kind: "secret", name: "openai", reference: "secret:openai", provider: "openai",
      state: "valid", usedBy: ["openai"],
    };
    const onlyKey = buildAccountsView(providers, [key, { ...key, kind: "env", reference: "env:OPENAI_API_KEY" }]);
    expect(onlyKey.readyCount).toBe(1);
    expect(onlyKey.hasUsableRoute).toBe(true);
    expect(onlyKey.headline).toBe("OpenAI API");
    expect(onlyKey.otherReady).toEqual([{ id: "openai", title: "OpenAI API", method: "API key" }]);
    expect(onlyKey.more.some((p) => p.id === "openai")).toBe(false);
    const mixed = buildAccountsView(providers, [key, credentials[3]]);
    expect(mixed.readyCount).toBe(1);
    expect(mixed.rows.find((r) => r.profile === "antix")?.primary)
      .toMatchObject({ kind: "reconnect", name: "antix/work", text: "Reconnect work" });
    expect(buildAccountsView(providers, [{ ...key, state: "expired" }]).otherReady).toEqual([]);
  });
});

describe("default model options", () => {
  it("offers only providers with a usable credential, skipping expired sign-ins", () => {
    expect(defaultModelOptions(providers, credentials).map((o) => o.value)).toEqual([
      "openai-subscription~gpt-6-astra",
      "anthropic-subscription~claude-opus-5-5",
    ]);
  });

  it("keeps a saved default on an unconnected provider, first and marked", () => {
    const options = defaultModelOptions(providers, credentials, {
      provider: "deepseek",
      model: "deepseek-flash",
    });
    expect(options[0].value).toBe("deepseek~deepseek-flash");
    expect(options[0].modelName).toMatch(/\(not connected\)$/);
    expect(options).toHaveLength(3);
  });

  it("distinguishes a missing model from a disconnected provider", () => {
    const options = defaultModelOptions(providers, credentials, {
      provider: "anthropic-subscription", model: "retired-model",
    });
    expect(options[0].modelName).toBe("retired-model (model unavailable)");
  });

  it("splits a value at the first ~ only, so model ids keep their slashes", () => {
    expect(decodeDefaultModel("openrouter~qwen/qwen3.8-max")).toEqual({
      provider: "openrouter",
      model: "qwen/qwen3.8-max",
    });
    expect(decodeDefaultModel("")).toBeNull();
    expect(decodeDefaultModel("openrouter~")).toBeNull();
  });
});

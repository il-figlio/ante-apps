// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanupMounted, mount } from "../../../../tests/support/render";
import type { AnteCatalogProvider, AnteCredential } from "../../../integrations/harness/providers/ante/anteProtocol";
import { buildAccountsView } from "../connections/anteAccountsView";
import { assignmentNotice, signInNotice } from "../connections/accountNotices";
import { AnteConnectionsSection } from "./AnteConnectionsSection";
import { AnteFlyoutBody } from "./AnteFlyoutBody";

const actions = vi.hoisted(() => ({
  signInAnte: vi.fn(), useAnteAccountWith: vi.fn(), refreshAnteAccounts: vi.fn(),
  anteDefaultModelGet: vi.fn(() => new Promise(() => {})),
}));
vi.mock("../connections/anteAuthController", () => actions);
vi.mock("../anteApi", () => ({ anteDefaultModelGet: actions.anteDefaultModelGet }));
vi.mock("./AnteAuthRunBanner", () => ({ AnteAuthRunBanner: () => null }));
vi.mock("../../providers/ui/ProviderLogo", () => ({ ProviderLogo: () => null }));
vi.mock("../../../shared/ui/SearchableSelect", () => ({ SearchableSelect: () => null }));
vi.mock("./useAnteAuth", () => ({
  useAnteAuth: () => ({
    snapshot, view: buildAccountsView(snapshot.providers, snapshot.credentials), auth: {},
  }),
}));

const subscription: AnteCatalogProvider = {
  id: "anthropic-subscription", displayName: "Anthropic Subscription",
  credentialPool: ["oauth:anthropic/team"], models: [{ id: "example" }],
};
const api: AnteCatalogProvider = {
  id: "anthropic", displayName: "Anthropic API",
  credentialPool: ["secret:anthropic"], models: [{ id: "example" }],
};
const login: AnteCredential = {
  kind: "oauth", name: "anthropic/team", provider: "anthropic", reference: "oauth:anthropic/team",
  state: "valid", usedBy: [subscription.id],
};
const key: AnteCredential = {
  kind: "secret", name: "anthropic", provider: "anthropic", reference: "secret:anthropic",
  state: "valid", usedBy: [api.id],
};
const snapshot = {
  loaded: true, loading: false, error: null as string | null,
  providers: [subscription, api], credentials: [] as AnteCredential[],
};
const flyout = () => mount(
  <AnteFlyoutBody enabled onNavigate={vi.fn()}><span>Model choices</span></AnteFlyoutBody>,
);

beforeEach(() => {
  vi.clearAllMocks();
  snapshot.credentials = [];
  snapshot.providers = [subscription, api];
  snapshot.error = null;
});
afterEach(cleanupMounted);

it("keeps the local CLI default selectable without a hosted account", () => {
  const page = mount(
    <AnteFlyoutBody enabled defaultOnly onNavigate={vi.fn()}><span>Ante default</span></AnteFlyoutBody>,
  );
  expect(page.text()).toContain("Ante default");
  expect(page.text()).toContain("Provider accounts");
  expect(page.text()).not.toMatch(/to use Ante|Claude Code|Codex/);
});

it("describes the provider and distinguishes a named account without a CLI identifier", () => {
  expect(signInNotice("anthropic")).toBe("Signed in to Anthropic.");
  expect(signInNotice("openai/work")).toBe("Signed in to OpenAI · work.");
  expect(signInNotice("another")).toBe("Signed in.");
  expect(assignmentNotice("Anthropic subscription")).toBe("Account assigned to Anthropic subscription.");
  expect(assignmentNotice("Anthropic subscription", "team")).toBe("Assigned team to Anthropic subscription.");
});

it("keeps the provider, its expired account and the exact reconnect action together", () => {
  const label = "research-".padEnd(64, "a");
  const name = "anthropic/" + label;
  snapshot.credentials = [key, { ...login, state: "expired", name, reference: "oauth:" + name }];
  const page = flyout();
  const row = page.query('[role="group"][aria-label="Anthropic subscription"]')!;
  expect(row.textContent).toContain("Sign-in expired · " + label);
  page.click("Reconnect " + label);
  expect(actions.signInAnte).toHaveBeenCalledWith(name, "~");
});

it("shows a ready API provider in the collapsed count, expanded picker and Settings", () => {
  snapshot.credentials = [key];
  const page = flyout();
  expect(page.text()).toContain("Model choices");
  expect(page.text()).toContain("1 ready");
  page.click("[data-ante-accounts] > button");
  expect(page.text()).toContain("Anthropic API");
  expect(page.text()).toContain("API key · Ready");
  expect(page.text()).toContain("Anthropic subscription");
  const settings = mount(<AnteConnectionsSection cwd="example" />);
  expect(settings.text()).toContain("Anthropic API");
  expect(settings.text()).toContain("API key");
  expect(settings.text()).not.toContain("Add key");
});

it("offers the existing assignment action for a saved login without an assigned provider", () => {
  snapshot.credentials = [{ ...login, usedBy: [] }];
  const page = flyout();
  expect(page.text()).not.toContain("Model choices");
  expect(page.text()).toContain("Unassigned · team");
  page.click("Use team");
  expect(actions.useAnteAccountWith).toHaveBeenCalledWith(subscription.id, "Anthropic subscription", login.reference);
  expect(actions.signInAnte).not.toHaveBeenCalled();
});

it("leaves an assigned login without models out of the ready count", () => {
  snapshot.credentials = [login];
  snapshot.providers = [{ ...subscription, models: [] }];
  const page = flyout();
  expect(page.text()).toContain("Assigned, no models available");
  expect(page.text()).not.toContain("Model choices");
  expect(page.text()).not.toContain("Use team");
  const settings = mount(<AnteConnectionsSection cwd="example" />);
  expect(settings.text()).toContain("Assigned");
  expect(settings.text()).not.toContain("Ready");
});

it("reconnects the precise expired login in the empty picker", () => {
  snapshot.credentials = [{ ...login, state: "expired" }];
  const page = flyout();
  page.click("Reconnect Anthropic subscription · team");
  expect(actions.signInAnte).toHaveBeenCalledWith("anthropic/team", "~");
});

it("keeps a working API route available beside an expired, assigned subscription", () => {
  snapshot.credentials = [key, { ...login, state: "expired" }];
  const page = flyout();
  expect(page.text()).toContain("1 ready · 1 expired");
  expect(page.text()).toContain("Model choices");
  page.click("Reconnect team");
  expect(actions.signInAnte).toHaveBeenCalledWith("anthropic/team", "~");
  const settings = mount(<AnteConnectionsSection cwd="example" />);
  expect(settings.text()).toContain("Assigned");
  expect(settings.text()).toContain("Sign-in expired");
  expect(settings.text()).not.toContain("In use");
});

it("does not label an unavailable account snapshot as a confirmed count", () => {
  snapshot.error = "Could not refresh";
  const page = flyout();
  expect(page.text()).toContain("Status unavailable");
  expect(page.text()).not.toContain("None ready");
  expect(page.text()).toContain("Could not refresh");
});

it("keeps timeout diagnostics behind Details and lets the user refresh from either surface", () => {
  snapshot.error = "/example/bin/ante timed out after 10 seconds";
  const picker = flyout();
  const settings = mount(<AnteConnectionsSection cwd="example" />);
  for (const page of [picker, settings]) {
    expect(page.text()).toContain("The account check timed out. Refresh to retry.");
    const details = page.query<HTMLDetailsElement>('[role="alert"] details')!;
    expect(details.open).toBe(false);
    expect(details.querySelector("p")?.textContent).toBe(snapshot.error);
    expect(page.query('[role="alert"]')?.firstChild?.textContent).not.toContain("/example/");
  }
  picker.click("Refresh");
  settings.click("Refresh accounts");
  expect(actions.refreshAnteAccounts).toHaveBeenCalledTimes(2);
});

it("offers a retry for an unreadable default model without changing any account", async () => {
  actions.anteDefaultModelGet
    .mockRejectedValueOnce(new Error("Failed to read /example/model"))
    .mockResolvedValueOnce({ provider: null, model: null });
  const page = mount(<AnteConnectionsSection cwd="example" />);
  await page.act(() => Promise.resolve());
  expect(page.text()).toContain("Could not load the default model.");
  expect(page.query("details p")?.textContent).toBe("Failed to read /example/model");
  page.click("Retry");
  await page.act(() => Promise.resolve());
  expect(page.query('[role="alert"]')).toBeNull();
  expect(actions.anteDefaultModelGet).toHaveBeenCalledTimes(2);
  expect(actions.useAnteAccountWith).not.toHaveBeenCalled();
  expect(actions.signInAnte).not.toHaveBeenCalled();
});

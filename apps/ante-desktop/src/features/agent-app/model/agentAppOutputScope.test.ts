// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { newSession, type Session } from "../../sessions/model/session";
import {
  clearSessionPreviews,
  sessionPreview,
} from "../../preview/model/agentPreviewOutputs";
import { DEFERRED_PREVIEW_NOTE } from "../../preview/model/agentPreview";
import type { Artifact } from "../../artifacts/artifacts";
import {
  FIELDS,
  handleAgentApp,
  OUTPUT_SCOPE_ACTIONS,
  type AgentAppHost,
} from "./agentApp";
import { registerCatalogSource } from "./agentAppCatalog";

vi.mock("../../../integrations/harness/core/availability", () => ({
  isHarnessAvailable: () => true,
}));

afterEach(() => clearSessionPreviews());

function fixture(scope: "full" | "output" | null = "output") {
  const source = newSession("codex", "/tmp/project", "codex:test");
  source.id = "app-chat-r1";
  source.title = "Deck";
  source.blocks = [
    {
      id: "a",
      role: "assistant",
      text: "Wrote [deck](slides/deck/index.tsx).",
      artifactCards: [{ id: "artifact-x", kind: "document", title: "Notes" }],
    },
  ];
  const saved = new Map<string, Artifact>();
  const other: Session = { ...newSession("codex", "/tmp/project", "codex:test"), id: "other" };
  const host: AgentAppHost = {
    turnOrigin: () => "desktop",
    start: vi.fn(async () => {}),
    sessions: vi.fn(async () => [
      { id: "other", title: "Other", harness: "codex", model: "codex:test", busy: false, hasDraft: false, archived: false },
    ]),
    session: vi.fn(async (id) => (id === "other" ? other : null)),
    send: vi.fn(async () => ({ alreadySubmitted: false })),
    draft: vi.fn(async () => ({ alreadySaved: false, draft: true })),
    stop: vi.fn(async () => {}),
    remove: vi.fn(async () => {}),
    worktrees: vi.fn(async () => ({ worktrees: [], defaultRoot: "/tmp" })),
    createWorktree: vi.fn(),
    notes: vi.fn(async () => []),
    note: vi.fn(async () => null),
    saveNote: vi.fn(),
    artifacts: vi.fn(async () => [...saved.values()]),
    artifact: vi.fn(async (id) => saved.get(id) ?? null),
    saveArtifact: vi.fn(async (input) => {
      const artifact = { ...input, createdAt: 1, updatedAt: 1 } as Artifact;
      saved.set(artifact.id, artifact);
      return artifact;
    }),
    postArtifact: vi.fn(),
    isAnte: () => false,
    agentFiles: vi.fn(),
    readAgentFile: vi.fn(),
    writeAgentFile: vi.fn(),
    ...(scope ? { accessScope: () => scope } : {}),
  } as AgentAppHost;
  return { source, host };
}

const REFUSAL = /may only show and publish what it made/;

describe("output access (J-D4)", () => {
  it.each([...FIELDS.keys()].filter((name) => !OUTPUT_SCOPE_ACTIONS.has(name)))(
    "refuses %s with a sentence naming the limit",
    async (action) => {
      const { source, host } = fixture();
      await expect(handleAgentApp(source, "r", action, {}, host)).rejects.toThrow(REFUSAL);
      expect(host.start).not.toHaveBeenCalled();
      expect(host.remove).not.toHaveBeenCalled();
    },
  );

  it("refuses plugin commands before a catalog source runs them", async () => {
    const call = vi.fn(() => Promise.resolve("ran"));
    const unregister = registerCatalogSource({ list: () => [], call });
    try {
      const { source, host } = fixture();
      await expect(
        handleAgentApp(source, "r", "plugin.slides.new", {}, host),
      ).rejects.toThrow(REFUSAL);
      expect(call).not.toHaveBeenCalled();
      // plugins.openPanel is in scope and reaches its source.
      await expect(
        handleAgentApp(source, "r", "plugins.openPanel", { id: "slides", panel: "studio" }, host),
      ).resolves.toBe("ran");
    } finally {
      unregister();
    }
  });

  it("lets a launched session write and read artifacts", async () => {
    const { source, host } = fixture();
    const card = (await handleAgentApp(source, "req1", "artifacts.write", { title: "Plan", body: "# Plan" }, host)) as { id: string };
    expect(card).toMatchObject({ saved: true, attached: true });
    expect(host.postArtifact).toHaveBeenCalledWith("app-chat-r1", expect.objectContaining({ id: card.id }));
    await expect(handleAgentApp(source, "r2", "artifacts.read", { id: card.id }, host)).resolves.toMatchObject({ title: "Plan" });
    await expect(handleAgentApp(source, "r3", "artifacts.list", {}, host)).resolves.toMatchObject({ total: 1 });
    // Without output access, a regular session still cannot.
    const full = fixture("full");
    await expect(
      handleAgentApp(full.source, "r4", "artifacts.list", {}, full.host),
    ).rejects.toThrow("Only an Ante agent");
  });

  it("reaches only the artifacts the session created", async () => {
    const { source, host } = fixture();
    await host.saveArtifact!({
      id: "artifact-agent-x",
      kind: "document",
      title: "Agent's",
      body: "secret",
      sourceSessionId: "chat",
    });
    await host.saveArtifact!({ id: "artifact-old", kind: "document", title: "Unsourced", body: "x" });
    const mine = (await handleAgentApp(source, "req1", "artifacts.write", { title: "Mine", body: "# Mine" }, host)) as { id: string };
    const list = (await handleAgentApp(source, "r2", "artifacts.list", {}, host)) as {
      total: number;
      artifacts: { id: string }[];
    };
    expect(list.total).toBe(1);
    expect(list.artifacts.map((a) => a.id)).toEqual([mine.id]);
    for (const id of ["artifact-agent-x", "artifact-old"]) {
      await expect(handleAgentApp(source, "r3", "artifacts.read", { id }, host)).rejects.toThrow(/only read or update artifacts it created/);
      await expect(
        handleAgentApp(source, "r4", "artifacts.write", { id, kind: "document", body: "overwritten" }, host),
      ).rejects.toThrow(/only read or update artifacts it created/);
    }
    expect((await host.artifact!("artifact-agent-x"))?.body).toBe("secret");
    // Its own artifact can be updated.
    await expect(
      handleAgentApp(source, "r5", "artifacts.write", { id: mine.id, kind: "document", body: "# v2" }, host),
    ).resolves.toMatchObject({ saved: true });
  });

  it("passes the caller's foreground state to catalog sources", async () => {
    const call = vi.fn(() => Promise.resolve("ran"));
    const unregister = registerCatalogSource({ list: () => [], call });
    try {
      const { source, host } = fixture();
      host.isForeground = () => false;
      await handleAgentApp(source, "r", "plugins.openPanel", { id: "slides", panel: "studio" }, host);
      expect(call).toHaveBeenCalledWith(
        "plugins.openPanel",
        expect.anything(),
        expect.objectContaining({ sessionId: "app-chat-r1", foreground: false }),
      );
    } finally {
      unregister();
    }
  });

  it("leaves full access unchanged", async () => {
    const { source, host } = fixture(null);
    await expect(handleAgentApp(source, "r", "sessions.list", {}, host)).resolves.toMatchObject({ cwd: "/tmp/project" });
  });
});

describe("deferred preview (J-D5)", () => {
  it("keeps a background session's page as its output and leaves the pane alone", async () => {
    const { source, host } = fixture();
    host.isForeground = () => false;
    const result = await handleAgentApp(source, "r", "preview.open", { url: "http://127.0.0.1:5183/" }, host);
    expect(result).toEqual({ deferred: true, url: "http://127.0.0.1:5183/", note: DEFERRED_PREVIEW_NOTE });
    expect(sessionPreview("app-chat-r1")?.url).toBe("http://127.0.0.1:5183/");
  });

  it("still validates the url first", async () => {
    const { source, host } = fixture();
    host.isForeground = () => false;
    await expect(handleAgentApp(source, "r", "preview.open", { url: "javascript:x" }, host)).rejects.toThrow();
    expect(sessionPreview("app-chat-r1")).toBeUndefined();
  });
});

describe("sessions.outputs", () => {
  it("lists the caller's own outputs with absolute paths and its link", async () => {
    const { source, host } = fixture();
    host.isForeground = () => false;
    await handleAgentApp(source, "r", "preview.open", { url: "http://127.0.0.1:5183/" }, host);
    const result = await handleAgentApp(source, "r2", "sessions.outputs", { sessionId: source.id }, host);
    expect(result).toMatchObject({
      sessionId: "app-chat-r1",
      title: "Deck",
      workCwd: "/tmp/project",
      artifacts: [{ id: "artifact-x", kind: "document", title: "Notes" }],
      files: [{ path: "/tmp/project/slides/deck/index.tsx", kind: "other" }],
      preview: { url: "http://127.0.0.1:5183/" },
      link: "ante://session/app-chat-r1",
    });
  });

  it("follows sessions.read's project rule for another session", async () => {
    const { source, host } = fixture(null);
    await expect(handleAgentApp(source, "r", "sessions.outputs", { sessionId: "other" }, host)).resolves.toMatchObject({ sessionId: "other", files: [] });
    await expect(handleAgentApp(source, "r", "sessions.outputs", { sessionId: "elsewhere" }, host)).rejects.toThrow("not found in this project");
    await expect(handleAgentApp(source, "r", "sessions.outputs", { sessionId: "other", project: "/x" }, host)).rejects.toThrow("only for an Ante agent");
  });
});

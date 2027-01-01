import { readFileSync } from "node:fs";
import { beforeEach, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
const antes = vi.hoisted(() => [
  { id: "a1", mascot: "fox", color: "blue", projects: ["/tmp/p"], sessionId: "conv" },
]);
vi.mock("./ante", async (original) => ({
  ...(await original<typeof import("./ante")>()),
  listAntes: () => antes,
}));
import { mobileCatalog } from "../../mobile/model/mobileWorkspace";
import { newDefaultSession } from "../../sessions/model/session";

let owners: () => Promise<unknown>;
const summary = (id: string) => ({
  id, cwd: "/tmp/p", harness: "codex", model: "m", runtimeMode: "auto", title: "T", createdAt: 1, updatedAt: 1,
});
beforeEach(() => {
  vi.mocked(invoke).mockReset();
  vi.mocked(invoke).mockImplementation(async (command) => {
    if (command === "session_owners") return owners();
    if (command === "session_list_by_project") return [summary("plain"), summary("app-run-1-req")];
    return null;
  });
});
const published = async () => {
  // The Ante's chat as a cold start loads it: the launch card is on an older page.
  const chat = { ...newDefaultSession("/tmp", "auto"), id: "conv" };
  const live = { ...newDefaultSession("/tmp/p", "auto"), id: "app-run-1-live" };
  const { sessions } = await mobileCatalog([chat, live]);
  return Object.fromEntries(sessions.map((s) => [s.id, (s as { anteId?: string }).anteId]));
};

it("publishes the recorded Ante of a session whose launch card is not loaded", async () => {
  owners = async () => ({ "app-run-1-req": "a1", "app-run-1-live": "a1" });
  expect(await published()).toEqual({ plain: undefined, "app-run-1-req": "a1", "app-run-1-live": "a1" });
  expect(invoke).toHaveBeenCalledWith("session_owners", {
    antes: [{ id: "a1", sessionId: "conv" }],
    sessionIds: ["app-run-1-req", "app-run-1-live"],
  });
});

it("treats sessions started through the app as an Ante's when the record cannot be read", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  owners = async () => Promise.reject(new Error("locked"));
  expect(await published()).toEqual({ plain: undefined, "app-run-1-req": "unknown", "app-run-1-live": "unknown" });
});

it("records the owner before the session is launched, a habit run's Ante included", () => {
  const app = readFileSync("src/app/App.tsx", "utf8");
  const start = app.split("start: async (launch, id, placement, notifyAnteId) => {")[1];
  const note = start.indexOf(
    "await noteSessionLaunch(id, source.id, sourceAnte?.id ?? habitRunAnte(source.id));",
  );
  expect(note).toBeGreaterThan(0);
  expect(note).toBeLessThan(start.indexOf("await launchQuickSessionRef.current("));
});

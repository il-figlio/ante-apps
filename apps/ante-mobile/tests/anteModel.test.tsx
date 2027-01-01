import { anteConversationId } from "@/features/connection/anteIdentity";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { openHost } from "@/features/connection/hostWrites";
import { settleChanges } from "@/features/models/choiceChanges";
import { catalogVersion, useSessionChoice } from "@/features/models/sessionChoice";
import { useModelCatalog } from "@/features/models/useModelCatalog";
import type { ModelCatalog } from "@/features/models/types";
import { useAnteModel } from "@/features/models/useAnteModel";
import type { Ante } from "@/features/workspace/types";

const desktop = vi.hoisted(() => ({ configure: vi.fn(), listModels: vi.fn(), ids: 0 }));
vi.mock("react-native", () => ({ Alert: { alert: vi.fn() } }));
vi.mock("@/features/connection/ConnectionProvider", () => ({
  useConnection: () => ({ pairing: { desktop: { fingerprint: "ante-desktop" } } }),
}));
vi.mock("@/features/settings/defaultModel", () => ({ useDefaultModel: () => null, useDefaultRuntimeMode: () => null }));
vi.mock("@/features/workspace/WorkspaceProvider", () => ({
  anteConversationId: (id: string) => anteConversationId(id),
  useWorkspace: () => ({
    sessions: [],
    configureSession: desktop.configure,
    listModels: desktop.listModels,
    newCommandId: () => `id-${++desktop.ids}`,
  }),
}));
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const catalog = (model: string, runtimeMode: "supervised" | "auto"): ModelCatalog => ({
  harnesses: [], runtimeModes: [],
  models: ["a", "b", "c"].map((id) => ({ id, harness: "claude", name: id.toUpperCase(), settings: [] })),
  current: { harness: "claude", model, modelSettings: {}, runtimeMode },
});
let ante = { id: "x", model: "a" } as Ante;
let root: ReturnType<typeof createRoot>;
let shown: ReturnType<typeof useAnteModel>;
let choice: ReturnType<typeof useSessionChoice>;
function Probe() {
  shown = useAnteModel(ante);
  choice = useSessionChoice(undefined, anteConversationId("x"));
  return null;
}
beforeEach(() => {
  openHost("ante-desktop");
  desktop.configure.mockResolvedValue(undefined);
  root = createRoot(document.createElement("div"));
});
afterEach(() => act(() => root.unmount()));

// Finding 5: an Ante's chat read its models once, so a change made on the desktop never showed.
it("reads an Ante's models again once the desktop made a change, and shows what that list says", async () => {
  desktop.listModels.mockResolvedValueOnce(catalog("a", "auto")).mockResolvedValueOnce(catalog("c", "auto"));
  await act(async () => root.render(<Probe />));
  expect(shown).toMatchObject({ model: "A", access: "auto" });
  act(() => choice.pickModel({ harness: "claude", model: "b", modelSettings: {} }, "B"));
  expect(shown.model).toBe("B");
  await act(() => settleChanges("ante-desktop", anteConversationId("x")));
  await act(async () => {});
  // Changed again on the desktop before that list was asked for.
  expect(desktop.listModels).toHaveBeenCalledTimes(2);
  expect(shown).toMatchObject({ model: "C", access: "auto" });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

// Precheck 3, finding 7: each screen kept its own list, so the chat showed the old model once its own read failed.
it("shows an Ante's newest list on every screen that reads it, though the chat's own read failed", async () => {
  let picker: ModelCatalog | null = null;
  // As the model picker reads them (ModelPicker.tsx).
  function Picker() {
    const { chosen } = useSessionChoice(undefined, anteConversationId("x"));
    picker = useModelCatalog(anteConversationId("x"), anteConversationId("x"), catalogVersion(chosen, undefined)).catalog;
    return null;
  }
  const chatRead = deferred<ModelCatalog>();
  const pickerRead = deferred<ModelCatalog>();
  desktop.listModels.mockReset();
  desktop.listModels.mockResolvedValueOnce(catalog("a", "auto")).mockReturnValueOnce(chatRead.promise)
    .mockReturnValueOnce(pickerRead.promise).mockResolvedValue(catalog("b", "auto"));
  await act(async () => root.render(<Probe />));
  act(() => choice.pickModel({ harness: "claude", model: "b", modelSettings: {} }, "B"));
  await act(() => settleChanges("ante-desktop", anteConversationId("x")));
  await act(async () => root.render(<><Probe /><Picker /></>));
  await act(async () => pickerRead.resolve(catalog("b", "auto")));
  await act(async () => chatRead.reject(new Error("Lost reply")));
  expect(choice.chosen).toBeNull();
  expect(shown.model).toBe("B");
  expect(picker!.current.model).toBe("b");
});

it("keeps the newest-asked list when an older one answers after it", async () => {
  const older = deferred<ModelCatalog>();
  desktop.listModels.mockReset();
  desktop.listModels.mockReturnValueOnce(older.promise).mockResolvedValue(catalog("c", "auto"));
  function Other() {
    useModelCatalog(anteConversationId("x"), anteConversationId("x"), "other");
    return null;
  }
  await act(async () => root.render(<><Probe /><Other /></>));
  expect(shown.model).toBe("C");
  await act(async () => older.resolve(catalog("a", "auto")));
  expect(shown.model).toBe("C");
});

// Precheck 4, finding 7: a change made on the desktop didn't show while the chat stayed open.
it("reads an Ante's models again once the desktop says it runs with something else", async () => {
  desktop.listModels.mockReset();
  desktop.listModels.mockResolvedValueOnce(catalog("a", "auto")).mockResolvedValue(catalog("c", "supervised"));
  await act(async () => root.render(<Probe key="1" />));
  expect(shown).toMatchObject({ model: "A", access: "auto" });
  ante = { ...ante, model: "c", runtimeMode: "supervised" };
  await act(async () => root.render(<Probe key="1" />));
  await act(async () => {});
  expect(shown).toMatchObject({ model: "C", access: "supervised" });
});

import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Synthetic desktops and settings only.
const A = "a".repeat(64);
const B = "b".repeat(64);

const mocks = vi.hoisted(() => ({
  kv: new Map<string, string>(),
  pairing: { value: null as null | { desktop: { fingerprint: string } } },
  rendered: [] as string[],
  prepared: [] as string[],
  /** prepareImage waits for this, when set. */
  prepareGate: null as null | Promise<void>,
  picked: false,
  /** Files deleted through expo-file-system's File. */
  deleted: [] as string[],
  /** renderDither for this host waits for `until`. */
  renderGate: null as null | { host: string; until: Promise<void> },
}));

vi.mock("expo-sqlite/kv-store", () => ({
  default: {
    getItemSync: (name: string) => mocks.kv.get(name) ?? null,
    setItem: async (name: string, value: string) => void mocks.kv.set(name, value),
  },
}));
vi.mock("expo-file-system", () => ({
  Paths: { cache: { uri: "file:///app/Library/Caches/" } },
  File: class {
    uri: string;
    exists: boolean;
    constructor(directory: { uri: string } | string, name?: string) {
      this.uri = typeof directory === "string" ? directory : `${directory.uri}/${name}`;
      // Only the picker's cache copy and prepared photos exist in this synthetic file system.
      this.exists = this.uri.startsWith("file:///app/Library/Caches/ImagePicker/") || mocks.prepared.includes(this.uri);
    }
    delete() {
      mocks.deleted.push(this.uri);
    }
  },
}));
vi.mock("expo-image-picker", () => ({
  launchImageLibraryAsync: async () =>
    mocks.picked
      ? { canceled: false, assets: [{ uri: "file:///app/Library/Caches/ImagePicker/QA-synthetic-copy.jpg" }] }
      : { canceled: true },
}));
vi.mock("@/features/background/render", () => ({
  hostBackgrounds: (fingerprint: string) => ({ uri: `documents/backgrounds/${fingerprint}` }),
  hostRenders: (fingerprint: string) => ({ uri: `caches/background-dither/${fingerprint}` }),
  forgetRenders: () => {},
  prepareImage: async (_uri: string, destination: { uri: string }) => {
    if (mocks.prepareGate) await mocks.prepareGate;
    mocks.prepared.push(destination.uri);
  },
  renderDither: async (source: string, key: string, directory: { uri: string }) => {
    const gate = mocks.renderGate;
    if (gate && directory.uri.endsWith(gate.host)) await gate.until;
    mocks.rendered.push(`${source} -> ${directory.uri}/${key}`);
    return `${directory.uri}/${key}.clear.png`;
  },
}));
vi.mock("@/features/connection/ConnectionProvider", () => ({
  useConnection: () => ({ pairing: mocks.pairing.value }),
}));

import { useEmptyBackground } from "@/features/background/useEmptyBackground";
import { LEGACY_BACKGROUND_PREFIX, backgroundKey } from "@/features/connection/forgetDesktop";
import { closeHost, resetHostLeasesForTests } from "@/features/connection/hostWrites";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let shown: ReturnType<typeof useEmptyBackground>;
function Probe({ projectId }: { projectId: string }) {
  shown = useEmptyBackground(projectId);
  return null;
}
let root: ReturnType<typeof createRoot>;
async function render(projectId = "same-id") {
  await act(async () => root.render(<Probe projectId={projectId} />));
  await act(async () => new Promise((resolve) => setTimeout(resolve, 30)));
}

beforeEach(() => {
  resetHostLeasesForTests();
  mocks.kv.clear();
  mocks.rendered.length = 0;
  mocks.prepared.length = 0;
  mocks.prepareGate = null;
  mocks.picked = false;
  mocks.deleted.length = 0;
  mocks.renderGate = null;
  mocks.kv.set(backgroundKey(A, "same-id"), JSON.stringify({ image: "same-id-1.jpg", opacity: 0.3 }));
  mocks.kv.set(backgroundKey(B, "same-id"), JSON.stringify({ image: "same-id-2.jpg", opacity: 0.6 }));
  mocks.kv.set(`${LEGACY_BACKGROUND_PREFIX}same-id`, JSON.stringify({ image: "same-id-0.jpg", opacity: 0.1 }));
  root = createRoot(document.createElement("div"));
});
afterEach(() => act(() => root.unmount()));

describe("project backgrounds are kept per desktop", () => {
  it("shows only the paired desktop's photo for a project id another desktop also uses, never the older unscoped one", async () => {
    mocks.pairing.value = { desktop: { fingerprint: A } };
    await render();
    expect(shown.settings).toEqual({ image: "same-id-1.jpg", opacity: 0.3 });
    expect(mocks.rendered).toEqual([
      `documents/backgrounds/${A}/same-id-1.jpg -> caches/background-dither/${A}/same-id.same-id-1.jpg`,
    ]);

    mocks.pairing.value = { desktop: { fingerprint: B } };
    await render();
    expect(shown.settings).toEqual({ image: "same-id-2.jpg", opacity: 0.6 });
    expect(mocks.rendered.at(-1)).toContain(`backgrounds/${B}/same-id-2.jpg`);
  });

  it("writes changes under the paired desktop only", async () => {
    mocks.pairing.value = { desktop: { fingerprint: A } };
    await render();
    await act(async () => shown.setOpacity(0.5));
    expect(JSON.parse(mocks.kv.get(backgroundKey(A, "same-id"))!).opacity).toBe(0.5);
    expect(JSON.parse(mocks.kv.get(backgroundKey(B, "same-id"))!).opacity).toBe(0.6);
    expect(JSON.parse(mocks.kv.get(`${LEGACY_BACKGROUND_PREFIX}same-id`)!).opacity).toBe(0.1);
  });

  it("without a paired desktop reads and keeps nothing", async () => {
    mocks.pairing.value = null;
    await render();
    expect(shown.settings).toEqual({ image: null, opacity: 0.45 });
    const before = new Map(mocks.kv);
    await act(async () => shown.setOpacity(0.2));
    expect(mocks.kv).toEqual(before);
    expect(await shown.pickImage()).toBe(false);
  });

  it("a photo being prepared when the desktop is forgotten is waited for, and its setting is never saved", async () => {
    mocks.pairing.value = { desktop: { fingerprint: A } };
    mocks.kv.delete(backgroundKey(A, "same-id"));
    await render();
    let release!: () => void;
    mocks.prepareGate = new Promise<void>((resolve) => (release = resolve));
    mocks.picked = true;
    let picking!: Promise<boolean>;
    act(() => {
      picking = shown.pickImage();
    });
    await act(async () => new Promise((resolve) => setTimeout(resolve, 5)));
    let closed = false;
    const closing = closeHost(A).then(() => (closed = true));
    await act(async () => new Promise((resolve) => setTimeout(resolve, 5)));
    expect(closed).toBe(false);
    release();
    await act(async () => {
      await picking;
      await closing;
    });
    expect(closed).toBe(true);
    // The photo landed in A's folder before the close finished (so the erase that follows removes it),
    // and the setting pointing at it was refused.
    expect(mocks.prepared).toHaveLength(1);
    expect(mocks.prepared[0]).toContain(`documents/backgrounds/${A}/`);
    expect(mocks.kv.has(backgroundKey(A, "same-id"))).toBe(false);
  });

  it("deletes the picker's cache copy once the photo is prepared, and never touches anything outside the app cache", async () => {
    mocks.pairing.value = { desktop: { fingerprint: A } };
    await render();
    mocks.picked = true;
    await act(async () => {
      expect(await shown.pickImage()).toBe(true);
    });
    expect(mocks.deleted).toContain("file:///app/Library/Caches/ImagePicker/QA-synthetic-copy.jpg");
    expect(mocks.deleted.every((uri) => uri.startsWith("file:///app/") || uri.startsWith("documents/"))).toBe(true);
  });

  it("the picker copy is deleted when the desktop was closed while the picker was open", async () => {
    mocks.pairing.value = { desktop: { fingerprint: A } };
    await render();
    mocks.picked = true;
    await closeHost(A); // Forget started while the user was choosing a photo
    await act(async () => {
      expect(await shown.pickImage()).toBe(false);
    });
    expect(mocks.prepared).toEqual([]);
    expect(mocks.deleted).toContain("file:///app/Library/Caches/ImagePicker/QA-synthetic-copy.jpg");
    expect(mocks.kv.has(backgroundKey(A, "same-id"))).toBe(true); // the earlier setting is untouched here
  });

  it("the picker copy is deleted even when preparing fails", async () => {
    mocks.pairing.value = { desktop: { fingerprint: A } };
    await render();
    mocks.picked = true;
    mocks.prepareGate = Promise.reject(new Error("synthetic: manipulate failed"));
    mocks.prepareGate.catch(() => {});
    await act(async () => {
      await expect(shown.pickImage()).rejects.toThrow(/manipulate failed/);
    });
    expect(mocks.deleted).toContain("file:///app/Library/Caches/ImagePicker/QA-synthetic-copy.jpg");
  });

  it("a view kept mounted across desktops never shows the other desktop's render for the same photo name", async () => {
    mocks.kv.set(backgroundKey(B, "same-id"), JSON.stringify({ image: "same-id-1.jpg", opacity: 0.6 }));
    mocks.pairing.value = { desktop: { fingerprint: A } };
    await render();
    expect(shown.background?.source).toEqual({ uri: `caches/background-dither/${A}/same-id.same-id-1.jpg.clear.png` });
    let release!: () => void;
    mocks.renderGate = { host: B, until: new Promise<void>((resolve) => (release = resolve)) };
    mocks.pairing.value = { desktop: { fingerprint: B } };
    await render();
    expect(shown.background).toBeNull(); // A's render is not shown for B while B's is drawn
    release();
    await act(async () => new Promise((resolve) => setTimeout(resolve, 30)));
    expect(shown.background?.source).toEqual({ uri: `caches/background-dither/${B}/same-id.same-id-1.jpg.clear.png` });
  });

  it("after the desktop is closed, no render is written into its folder", async () => {
    await closeHost(A);
    mocks.pairing.value = { desktop: { fingerprint: A } };
    await render();
    expect(mocks.rendered).toEqual([]);
  });

  it("a removal made while a new photo is prepared stands, and the new photo is deleted", async () => {
    mocks.pairing.value = { desktop: { fingerprint: A } };
    await render();
    let release!: () => void;
    mocks.prepareGate = new Promise<void>((resolve) => (release = resolve));
    mocks.picked = true;
    let picking!: Promise<boolean>;
    act(() => {
      picking = shown.pickImage();
    });
    await act(async () => new Promise((resolve) => setTimeout(resolve, 5)));
    act(() => shown.removeImage());
    release();
    await act(async () => {
      expect(await picking).toBe(false);
    });
    await act(async () => new Promise((resolve) => setTimeout(resolve, 5)));
    expect(shown.settings.image).toBeNull();
    expect(JSON.parse(mocks.kv.get(backgroundKey(A, "same-id"))!).image).toBeNull();
    expect(mocks.deleted).toContain(mocks.prepared[0]);
  });

  it("a photo picked for one project lands on that project after the screen switched to another", async () => {
    mocks.pairing.value = { desktop: { fingerprint: A } };
    await render();
    let release!: () => void;
    mocks.prepareGate = new Promise<void>((resolve) => (release = resolve));
    mocks.picked = true;
    let picking!: Promise<boolean>;
    act(() => {
      picking = shown.pickImage();
    });
    await act(async () => new Promise((resolve) => setTimeout(resolve, 5)));
    await render("other-id");
    release();
    await act(async () => {
      expect(await picking).toBe(true);
    });
    await act(async () => new Promise((resolve) => setTimeout(resolve, 5)));
    expect(shown.settings).toEqual({ image: null, opacity: 0.45 });
    expect(mocks.kv.has(backgroundKey(A, "other-id"))).toBe(false);
    const saved = JSON.parse(mocks.kv.get(backgroundKey(A, "same-id"))!);
    expect(saved.opacity).toBe(0.3);
    expect(saved.image).toMatch(/^same-id-\d+\.jpg$/);
    expect(saved.image).not.toBe("same-id-1.jpg");
  });

  it("a photo that comes back from the picker as the sheet closes is still saved", async () => {
    mocks.pairing.value = { desktop: { fingerprint: A } };
    await render();
    let release!: () => void;
    mocks.prepareGate = new Promise<void>((resolve) => (release = resolve));
    mocks.picked = true;
    let picking!: Promise<boolean>;
    await act(async () => {
      picking = shown.pickImage();
      // The photo is back and being prepared; the sheet goes before it has drawn the spinner.
      for (let tick = 0; tick < 5; tick++) await Promise.resolve();
      root.unmount();
    });
    release();
    expect(await picking).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 5));
    const saved = JSON.parse(mocks.kv.get(backgroundKey(A, "same-id"))!);
    expect(saved.image).toBe(mocks.prepared[0].split("/").at(-1));
    expect(saved.opacity).toBe(0.3);
    root = createRoot(document.createElement("div"));
  });

  it("changes made faster than they are written each keep the ones before", async () => {
    mocks.pairing.value = { desktop: { fingerprint: A } };
    await render();
    act(() => {
      shown.setOpacity(0.5);
      shown.removeImage();
    });
    await act(async () => new Promise((resolve) => setTimeout(resolve, 5)));
    expect(shown.settings).toEqual({ image: null, opacity: 0.5 });
    expect(JSON.parse(mocks.kv.get(backgroundKey(A, "same-id"))!)).toEqual({ image: null, opacity: 0.5 });
  });
});

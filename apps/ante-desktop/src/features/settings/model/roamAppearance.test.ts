// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { subscribeStored } from "../../../shared/lib/storedChange";
import {
  readRoamSnapshot,
  roamChanges,
  ROAM_DEFAULTS,
  ROAM_HISTORY_LIMIT,
  saveRoamAppearance,
  type RoamAppearance,
} from "./roamAppearance";

const key = "ante-desktop.roamAppearance";
const wide: RoamAppearance = {
  ...ROAM_DEFAULTS,
  width: "wide",
  spacing: "roomy",
};
const work: RoamAppearance = {
  ...wide,
  sidebar: "right",
  text: "large",
  tabs: "compact",
  composer: "tall",
  pin: "files",
};

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

describe("Roam layout snapshots", () => {
  it("starts with no versions and never saves a no-op", () => {
    expect(readRoamSnapshot()).toEqual({
      raw: null,
      layout: ROAM_DEFAULTS,
      history: [],
    });
    expect(saveRoamAppearance(ROAM_DEFAULTS, null)).toBe("unchanged");
    expect(localStorage.length).toBe(0);
  });

  it.each([
    ["reading-compact", "reading", "compact"],
    ["reading-roomy", "reading", "roomy"],
    ["wide-compact", "wide", "compact"],
    ["wide-roomy", "wide", "roomy"],
  ])(
    "reads %s without rewriting it and keeps it as the first undo point",
    (raw, width, spacing) => {
      localStorage.setItem(key, raw);
      const original = readRoamSnapshot();
      expect(original.layout).toEqual({ ...ROAM_DEFAULTS, width, spacing });
      expect(original.history).toEqual([]);
      expect(saveRoamAppearance(original.layout, original.raw)).toBe(
        "unchanged",
      );
      expect(localStorage.getItem(key)).toBe(raw);
      expect(saveRoamAppearance(work, original.raw)).toBe("saved");
      const migrated = readRoamSnapshot();
      expect(migrated.history.map((entry) => entry.layout)).toEqual([
        original.layout,
      ]);
      expect(migrated.layout).toEqual(work);
    },
  );

  it("shows just the changed fields in a stable order with app labels", () => {
    const next: RoamAppearance = { ...wide, pin: "files", width: "full" };
    expect(roamChanges(wide, next)).toEqual([
      {
        key: "width",
        label: "Chat width",
        before: "Wide",
        after: "Full width",
      },
      {
        key: "pin",
        label: "Pinned shortcut",
        before: "None",
        after: "Go to file",
      },
    ]);
    expect(roamChanges(next, { ...next })).toEqual([]);
  });

  it("saves complete layouts, so a revert can itself be undone after reopening", () => {
    expect(saveRoamAppearance(wide)).toBe("saved");
    expect(saveRoamAppearance(work)).toBe("saved");
    const saved = readRoamSnapshot();
    expect(JSON.parse(saved.raw!)).toEqual({
      version: 1,
      layout: work,
      history: [
        { at: expect.any(Number), layout: wide },
        { at: expect.any(Number), layout: ROAM_DEFAULTS },
      ],
    });
    expect(saveRoamAppearance(saved.history[0].layout, saved.raw)).toBe(
      "saved",
    );
    const reverted = readRoamSnapshot();
    expect(reverted.layout).toEqual(wide);
    expect(reverted.history[0].layout).toEqual(work);
    expect(saveRoamAppearance(reverted.history[0].layout, reverted.raw)).toBe(
      "saved",
    );
    expect(readRoamSnapshot().layout).toEqual(work);
  });

  it("keeps the newest 20 versions and does not count repeated saves", () => {
    const clock = vi.spyOn(Date, "now");
    const expected: number[] = [];
    for (let i = 1; i <= ROAM_HISTORY_LIMIT + 3; i++) {
      clock.mockReturnValue(i);
      const next = i % 2 ? work : wide;
      expect(saveRoamAppearance(next)).toBe("saved");
      expect(saveRoamAppearance({ ...next })).toBe("unchanged");
      expected.unshift(i);
    }
    expect(ROAM_HISTORY_LIMIT).toBe(20);
    expect(readRoamSnapshot().history.map((h) => h.at)).toEqual(
      expected.slice(0, 20),
    );
  });

  it("keeps good history entries when a time or layout is malformed", () => {
    localStorage.setItem(
      key,
      JSON.stringify({
        version: 1,
        layout: work,
        history: [
          null,
          { at: 1, layout: { width: "wide" } },
          { at: -1, layout: wide },
          { at: 2, layout: { ...wide, sidebar: "above" } },
          { at: 3, layout: wide },
          { at: 9e15, layout: ROAM_DEFAULTS },
        ],
      }),
    );
    expect(readRoamSnapshot()).toMatchObject({
      layout: work,
      history: [{ at: 3, layout: wide }],
    });
  });

  it.each(["garbled", "[]", '{"version":1,"layout":{"text":"large"}}'])(
    "defaults on an invalid layout without changing the stored value",
    (raw) => {
      localStorage.setItem(key, raw);
      expect(readRoamSnapshot()).toMatchObject({
        raw,
        layout: ROAM_DEFAULTS,
        history: [],
      });
      expect(localStorage.getItem(key)).toBe(raw);
    },
  );

  it.each([JSON.stringify({ version: 2, layout: work }), " ".repeat(16_001)])(
    "protects a newer or oversized snapshot from replacement",
    (raw) => {
      localStorage.setItem(key, raw);
      expect(readRoamSnapshot().newer).toBe(true);
      expect(saveRoamAppearance(wide, raw)).toBe("failed");
      expect(localStorage.getItem(key)).toBe(raw);
    },
  );

  it("refuses incomplete or unsupported layouts at the save boundary", () => {
    const incomplete = { width: "wide" } as RoamAppearance;
    const extra = { ...work, request: "private text" };
    expect(saveRoamAppearance(incomplete)).toBe("failed");
    expect(saveRoamAppearance(extra)).toBe("failed");
    expect(localStorage.getItem(key)).toBeNull();
  });

  it("rejects an old preview even when the layout looks the same again", () => {
    const empty = readRoamSnapshot();
    saveRoamAppearance(wide);
    const before = readRoamSnapshot();
    expect(saveRoamAppearance(work, empty.raw)).toBe("stale");
    saveRoamAppearance(work);
    saveRoamAppearance(wide);
    const after = readRoamSnapshot();
    expect(after.layout).toEqual(before.layout);
    expect(saveRoamAppearance(ROAM_DEFAULTS, before.raw)).toBe("stale");
    expect(readRoamSnapshot()).toEqual(after);
    localStorage.removeItem(key);
    expect(saveRoamAppearance(work, after.raw)).toBe("stale");
    expect(localStorage.getItem(key)).toBeNull();
  });

  it("leaves the snapshot and history untouched when storage cannot be read", () => {
    saveRoamAppearance(wide);
    const before = readRoamSnapshot();
    const get = vi.spyOn(localStorage, "getItem").mockImplementation(() => {
      throw new Error("Unavailable");
    });
    expect(readRoamSnapshot().layout).toEqual(ROAM_DEFAULTS);
    expect(saveRoamAppearance(work, before.raw)).toBe("failed");
    get.mockRestore();
    expect(readRoamSnapshot()).toEqual(before);
  });

  it("announces a change only after a successful retry of a failed save", () => {
    saveRoamAppearance(wide);
    const before = readRoamSnapshot();
    const changed = vi.fn();
    const stop = subscribeStored(key, changed);
    try {
      vi.spyOn(localStorage, "setItem").mockImplementationOnce(() => {
        throw new Error("Storage full");
      });
      expect(saveRoamAppearance(work, before.raw)).toBe("failed");
      expect(changed).not.toHaveBeenCalled();
      expect(readRoamSnapshot()).toEqual(before);
      expect(saveRoamAppearance(work, before.raw)).toBe("saved");
      expect(changed).toHaveBeenCalledOnce();
      expect(readRoamSnapshot().history.map((h) => h.layout)).toEqual([
        wide,
        ROAM_DEFAULTS,
      ]);
    } finally {
      stop();
    }
  });
});

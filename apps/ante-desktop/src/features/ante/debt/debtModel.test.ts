import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  addDebt,
  applyDebtMutation,
  nextDebtId,
  parseDebt,
  serializeDebt,
  setDebtStatus,
  sortDebt,
  unresolvedCount,
} from "./debtModel";

const NOW = new Date(2026, 10, 12);

describe("debt model", () => {
  it("treats empty text as an empty log and rejects bad versions", () => {
    expect(parseDebt("")).toEqual({ version: 1, items: [] });
    expect(parseDebt(null).items).toEqual([]);
    expect(() => parseDebt('{"version":2,"items":[]}')).toThrow(/version/);
    expect(() => parseDebt("[]")).toThrow();
    expect(() => parseDebt("{")).toThrow();
  });

  it("drops invalid and duplicate items and defaults status", () => {
    const log = parseDebt(
      JSON.stringify({
        version: 1,
        items: [
          { id: "D-001", title: "a", status: "bogus" },
          { id: "D-001", title: "dup" },
          { id: "D-002" },
          null,
        ],
      }),
    );
    expect(log.items).toHaveLength(1);
    expect(log.items[0].status).toBe("open");
  });

  it("round-trips with 2-space JSON", () => {
    const log = addDebt({ version: 1, items: [] }, { title: "x" }, NOW);
    const text = serializeDebt(log);
    expect(text).toContain('\n  "items": [');
    expect(parseDebt(text)).toEqual(log);
  });

  it("assigns the next D-00N id", () => {
    expect(nextDebtId([])).toBe("D-001");
    const log = addDebt(
      addDebt({ version: 1, items: [] }, { title: "a" }, NOW),
      { title: "b", area: "runner" },
      NOW,
    );
    expect(log.items.map((i) => i.id)).toEqual(["D-001", "D-002"]);
    expect(log.items[1].createdAt).toBe("2026-11-12");
    expect(() => addDebt(log, { title: "  " })).toThrow();
  });

  it("sets status, resolution and updatedAt", () => {
    const base = addDebt({ version: 1, items: [] }, { title: "a" }, new Date(2026, 10, 1));
    const done = setDebtStatus(base, "D-001", "resolved", " fixed ", NOW);
    expect(done.items[0]).toMatchObject({
      status: "resolved",
      resolution: "fixed",
      updatedAt: "2026-11-12",
      createdAt: "2026-11-01",
    });
    expect(setDebtStatus(done, "D-001", "open", undefined, NOW).items[0].resolution).toBe("");
  });

  it("sorts unresolved first and counts them", () => {
    const items = parseDebt(
      JSON.stringify({
        version: 1,
        items: [
          { id: "D-001", title: "a", status: "resolved" },
          { id: "D-002", title: "b", status: "pending" },
          { id: "D-003", title: "c", status: "open" },
        ],
      }),
    ).items;
    expect(sortDebt(items).map((i) => i.id)).toEqual(["D-002", "D-003", "D-001"]);
    expect(unresolvedCount(items)).toBe(2);
  });

  // .ante/debt.json is the maintainers' working debt log. It is not part of the
  // public source snapshot, so the check runs only where the file exists.
  it.skipIf(!existsSync(".ante/debt.json"))("the seeded .ante/debt.json parses", () => {
    const log = parseDebt(readFileSync(".ante/debt.json", "utf8"));
    // The log is live project data: check it stays valid, not its contents.
    const ids = log.items.map((i) => i.id);
    expect(ids.length).toBeGreaterThan(0);
    expect(new Set(ids).size).toBe(ids.length);
    for (const item of log.items) {
      expect(item.id).toMatch(/^D-\d{3,}$/);
      expect(["open", "pending", "resolved"]).toContain(item.status);
      expect(item.title.trim()).not.toBe("");
    }
  });
});

describe("applyDebtMutation", () => {
  const stale = addDebt({ version: 1, items: [] }, { title: "a" }, NOW);
  // An agent appended D-002 after the panel loaded `stale`.
  const fresh = addDebt(stale, { title: "agent item", source: "agent" }, NOW);

  it("adds with the next id computed from the fresh content", () => {
    const next = applyDebtMutation(
      fresh,
      { type: "add", input: { title: "mine" } },
      NOW,
    );
    expect(next.items.map((i) => i.id)).toEqual(["D-001", "D-002", "D-003"]);
    expect(next.items[1].title).toBe("agent item");
  });

  it("changes status by id and keeps items the panel never saw", () => {
    const next = applyDebtMutation(
      fresh,
      { type: "status", id: "D-001", status: "resolved", resolution: "done" },
      NOW,
    );
    expect(next.items).toHaveLength(2);
    expect(next.items[0]).toMatchObject({ status: "resolved", resolution: "done" });
    expect(next.items[1]).toEqual(fresh.items[1]);
  });

  it("ignores a status change for an id that vanished", () => {
    const next = applyDebtMutation(
      fresh,
      { type: "status", id: "D-999", status: "pending" },
      NOW,
    );
    expect(next).toEqual(fresh);
  });
});

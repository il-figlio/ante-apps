import { describe, expect, it } from "vitest";
import { reproduce, trials, type CaseId } from "../src/features/practice/reproduce";

const before: Record<CaseId, readonly boolean[]> = {
  retry: [false, true, false],
  views: [false, false, true],
  search: [false, false, false],
};

for (const id of Object.keys(before) as CaseId[]) {
  describe(id, () => {
    trials[id].scenarios.forEach((name, index) => {
      it(name, async () => {
        const old = await reproduce(id, false, index, "");
        const next = await reproduce(id, true, index, trials[id].sample);
        expect(old.ok).toBe(before[id][index]);
        expect(next.ok).toBe(true);
        if (old.ok) expect(old).toEqual(next);
        else expect(old.heading).not.toBe(next.heading);
      });
    });

    it("falls back to the first example and its sample for blank input", async () => {
      expect(await reproduce(id, true, -1, "  ")).toEqual(await reproduce(id, true, 0, trials[id].sample));
    });
  });
}

it("the lost reply happens after the save, before the second send", async () => {
  const before = await reproduce("retry", false, 0, "  Ready for QA 🧭  ");
  const after = await reproduce("retry", true, 0, "Ready for QA 🧭");
  expect(before.trace).toEqual([
    "#418 · “Ready for QA 🧭”", "R1 · Saved comment 1", "Reply lost after saving",
    "R2 · Saved comment 2", "Returned comment 2 · 2 saved",
  ]);
  expect(after.trace.slice(-2)).toEqual(["R1 · Reused comment 1", "Returned comment 1 · 1 saved"]);
});

it("two deliberate posts with identical text use separate IDs", async () => {
  const result = await reproduce("retry", true, 1, "Looks good");
  expect(result.trace.slice(1, 3)).toEqual(["R1 · Saved comment 1", "R2 · Saved comment 2"]);
});

it("offline retries can create one row and still violate the request ID contract", async () => {
  const old = await reproduce("retry", false, 2, "Ready");
  const next = await reproduce("retry", true, 2, "Ready");
  expect(old.trace.slice(1, 4).map(row => row.slice(0, 2))).toEqual(["R1", "R2", "R3"]);
  expect(next.trace.slice(1, 4).map(row => row.slice(0, 2))).toEqual(["R1", "R1", "R1"]);
  expect(old.trace.at(-1)).toBe(next.trace.at(-1));
  expect(old.ok).toBe(false);
});

it("treats query expressions and Unicode as text, preserving both labels", async () => {
  const query = "status:closed & label=C++ / 你好";
  const { ok, trace } = await reproduce("views", true, 0, query);
  const url = new URL(trace[1]);
  expect(ok).toBe(true);
  expect(url.searchParams.get("q")).toBe(query);
  expect(url.searchParams.get("assignee")).toBe("mira");
  expect(url.searchParams.getAll("label")).toEqual(["good first issue", "C++"]);
  expect(url.searchParams.has("status")).toBe(false);
  expect(url.searchParams.has("cursor")).toBe(false);
  expect(url.hash).toBe("");
  expect(trace).toContain("Opened open · @mira");
});

it("a cleared view drops all stale parameters", async () => {
  const old = await reproduce("views", false, 1, "status:open");
  const next = await reproduce("views", true, 1, "status:open");
  expect(new URL(old.trace[1]).searchParams.get("status")).toBe("closed");
  expect(next.trace[1]).toBe("https://relay.example/team/issues");
});

it("identical query text still produces two independent requests", async () => {
  const [old, next] = await Promise.all([false, true].map(fixed => reproduce("search", fixed, 0, "🦊")));
  expect(next.trace.slice(0, 4)).toEqual(["R1 · “🦊”", "R2 · “🦊”", "R2 returned #427", "R1 returned #431"]);
  expect(old.trace.at(-1)).toBe("Showing #431 for “🦊”");
  expect(next.trace.at(-1)).toBe("Showing #427 for “🦊”");
  expect(old.ok).toBe(false);
  expect(next.ok).toBe(true);
});

it("checks the loading state even if the same correct row eventually appears", async () => {
  const old = await reproduce("search", false, 1, "inbox");
  const next = await reproduce("search", true, 1, "inbox");
  expect(old.trace).toContain("Error shown · spinner stopped");
  expect(next.trace).toContain("R2 still loading");
  expect(old.trace.at(-1)).toBe(next.trace.at(-1));
  expect(old.ok).toBe(false);
});

it("both pending replies arrive after the field is cleared", async () => {
  const { trace } = await reproduce("search", true, 2, "inbox");
  expect(trace.slice(2)).toEqual(["Search cleared", "R2 returned #427", "R1 returned #431", "No rows shown"]);
});

it("trims before limiting input and preserves the last complete Unicode character", async () => {
  const text = "a".repeat(159) + "🧭";
  const { trace } = await reproduce("retry", true, 0, "  " + text + "extra");
  expect(trace[0]).toBe(`#418 · “${text}”`);
});

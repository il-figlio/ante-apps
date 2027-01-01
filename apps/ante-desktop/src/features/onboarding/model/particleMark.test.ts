import { describe, expect, it } from "vitest";
import {
  MARK_BOX,
  MARK_PATHS,
  SPLASH_TIMING,
  buildCells,
  cellFrame,
  drawSplashFrame,
  flattenPath,
  insidePolygons,
  layoutFor,
  rng,
  solidAlpha,
  type SplashContext,
} from "./particleMark";

const layout = layoutFor(1280, 800);

describe("rng", () => {
  it("is deterministic and in [0,1)", () => {
    const a = rng(7);
    const b = rng(7);
    const xs = Array.from({ length: 50 }, () => a());
    expect(xs).toEqual(Array.from({ length: 50 }, () => b()));
    expect(xs.every((x) => x >= 0 && x < 1)).toBe(true);
    expect(rng(8)()).not.toBe(xs[0]);
  });
});

describe("flattenPath / insidePolygons", () => {
  it("fills a square and not outside it", () => {
    const sq = flattenPath("M0 0H10V10H0Z");
    expect(insidePolygons(sq, 5, 5)).toBe(true);
    expect(insidePolygons(sq, 11, 5)).toBe(false);
    expect(insidePolygons(sq, 5, -1)).toBe(false);
  });

  it("flattens curves", () => {
    const poly = flattenPath("M0 0C0 10 10 10 10 0Z");
    expect(poly[0].length).toBeGreaterThan(10);
  });

  it("rejects unsupported commands", () => {
    expect(() => flattenPath("M0 0a1 1 0 0 1 2 0")).toThrow();
  });

  it("parses both mark paths and covers the peak, not the corners", () => {
    const polys = MARK_PATHS.map((d) => flattenPath(d));
    const inMark = (x: number, y: number) => polys.some((p) => insidePolygons(p, x, y));
    expect(inMark(14.1, 12)).toBe(true); // body of the peak
    expect(inMark(14.1, 29)).toBe(true); // stem
    expect(inMark(1, 1)).toBe(false);
    expect(inMark(27, 2)).toBe(false);
    expect(inMark(14.1, 22.5)).toBe(false); // gap between peak and stem
  });
});

describe("layoutFor", () => {
  it("centers the mark at the mark's aspect ratio", () => {
    const l = layoutFor(1000, 600);
    expect(l.logo.x + l.logo.w / 2).toBeCloseTo(500);
    expect(l.logo.y + l.logo.h / 2).toBeCloseTo(300);
    expect(l.logo.w / l.logo.h).toBeCloseTo(MARK_BOX.w / MARK_BOX.h);
  });
});

describe("buildCells", () => {
  const cells = buildCells(layout);

  it("is deterministic", () => {
    expect(buildCells(layout)).toEqual(cells);
  });

  it("keeps every target inside the mark's box", () => {
    expect(cells.length).toBeGreaterThan(300);
    for (const c of cells) {
      expect(c.tx).toBeGreaterThan(layout.logo.x);
      expect(c.tx).toBeLessThan(layout.logo.x + layout.logo.w);
      expect(c.ty).toBeGreaterThan(layout.logo.y);
      expect(c.ty).toBeLessThan(layout.logo.y + layout.logo.h);
    }
  });

  it("makes about 18% of cells cream", () => {
    const share = cells.filter((c) => c.cream).length / cells.length;
    expect(share).toBeGreaterThan(0.1);
    expect(share).toBeLessThan(0.26);
  });
});

describe("timing", () => {
  const cells = buildCells(layout);

  it("totals about 2.4s and finishes gathering before the solid mark", () => {
    expect(SPLASH_TIMING.total).toBe(2.4);
    const lastGather = SPLASH_TIMING.gatherAt + SPLASH_TIMING.spread + SPLASH_TIMING.gather;
    expect(lastGather).toBeLessThanOrEqual(SPLASH_TIMING.cardAt);
    expect(SPLASH_TIMING.cardAt + SPLASH_TIMING.solidFade).toBeLessThanOrEqual(SPLASH_TIMING.total);
  });

  it("starts empty and ends on the solid mark only", () => {
    expect(cells.every((c) => c.born === 0 || cellFrame(c, 0, layout) === null)).toBe(true);
    expect(solidAlpha(SPLASH_TIMING.cardAt - 0.01)).toBe(0);
    expect(solidAlpha(SPLASH_TIMING.total)).toBe(1);
    for (const c of cells) {
      const f = cellFrame(c, SPLASH_TIMING.total, layout);
      expect(f === null || f.alpha === 0).toBe(true);
    }
  });

  it("has every cell on its target before the solid mark appears", () => {
    for (const c of cells) {
      const f = cellFrame(c, SPLASH_TIMING.cardAt, layout)!;
      expect(f.x).toBeCloseTo(c.tx, 5);
      expect(f.y).toBeCloseTo(c.ty, 5);
      expect(f.fill).toBe("#ea5518");
    }
  });

  it("scatters cells away from the mark mid-flight", () => {
    const moved = cells.filter((c) => {
      const f = cellFrame(c, 0.6, layout);
      return f && Math.hypot(f.x - c.tx, f.y - c.ty) > 20;
    });
    expect(moved.length).toBeGreaterThan(cells.length / 2);
  });
});

describe("drawSplashFrame", () => {
  function fake() {
    const calls: string[] = [];
    const ctx: SplashContext = {
      clearRect: () => calls.push("clear"),
      save: () => calls.push("save"),
      restore: () => calls.push("restore"),
      translate: () => {},
      scale: () => {},
      beginPath: () => calls.push("begin"),
      fill: (p) => calls.push(p ? "fillPath" : "fill"),
      rect: () => calls.push("rect"),
      roundRect: () => calls.push("round"),
      globalAlpha: 1,
      fillStyle: "",
    };
    return { ctx, calls };
  }

  it("draws particles mid-flight and no solid mark yet", () => {
    const cells = buildCells(layout);
    const { ctx, calls } = fake();
    drawSplashFrame(ctx, cells, layout, 1.0, [{}, {}]);
    expect(calls[0]).toBe("clear");
    expect(calls.filter((c) => c === "round").length).toBeGreaterThan(100);
    expect(calls).not.toContain("fillPath");
    expect(ctx.globalAlpha).toBe(1);
  });

  it("draws only the solid mark at the end", () => {
    const { ctx, calls } = fake();
    drawSplashFrame(ctx, buildCells(layout), layout, SPLASH_TIMING.total, [{}, {}]);
    expect(calls.filter((c) => c === "fillPath")).toHaveLength(2);
    expect(calls).not.toContain("round");
  });
});

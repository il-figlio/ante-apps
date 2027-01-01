import {
  IDENTITY_GRID,
  quantiseLevel,
  recordButtonFrameCount,
  recordButtonFrameMs,
  recordButtonRects,
  waveformRects,
  type RecordButtonState,
} from "./index";

const STATES: RecordButtonState[] = ["idle", "listening", "processing", "error", "permission"];
const sig = (state: RecordButtonState, frame = 0) => JSON.stringify(recordButtonRects(state, { frame }));

describe("record button", () => {
  it("draws inside the 16-unit grid (error shakes by half a cell)", () => {
    for (const state of STATES)
      for (let frame = 0; frame < recordButtonFrameCount(state); frame++) {
        const rects = recordButtonRects(state, { frame });
        expect(rects.length).toBeGreaterThan(0);
        for (const { x, y, w, h } of rects) {
          expect(w).toBeGreaterThan(0);
          expect(h).toBeGreaterThan(0);
          expect(x).toBeGreaterThanOrEqual(0);
          expect(y).toBeGreaterThanOrEqual(0);
          expect(x + w).toBeLessThanOrEqual(IDENTITY_GRID + 0.2);
          expect(y + h).toBeLessThanOrEqual(IDENTITY_GRID + 0.2);
        }
      }
  });

  it("is deterministic and every state looks different", () => {
    expect(sig("listening", 1)).toBe(sig("listening", 1));
    expect(new Set(STATES.map((s) => sig(s))).size).toBe(STATES.length);
  });

  it("loops animated states over 2 to 4 frames, wrapping, and holds still ones", () => {
    for (const state of ["listening", "processing", "error"] as const) {
      const n = recordButtonFrameCount(state);
      expect(n).toBeGreaterThanOrEqual(2);
      expect(n).toBeLessThanOrEqual(4);
      expect(recordButtonFrameMs(state)).toBeGreaterThan(0);
      expect(sig(state, n)).toBe(sig(state, 0));
      expect(sig(state, -n)).toBe(sig(state, 0));
      const frames = new Set(Array.from({ length: n }, (_, f) => sig(state, f)));
      expect(frames.size).toBe(state === "processing" ? 3 : n); // dots 1, 2, 3, 2
    }
    for (const state of ["idle", "permission"] as const) {
      expect(recordButtonFrameCount(state)).toBe(1);
      expect(sig(state, 3)).toBe(sig(state, 0));
    }
  });

  it("uses the shading style: lit top and left edges and a darker extrusion", () => {
    const rects = recordButtonRects("idle", { frame: 0 });
    expect(rects.some((p) => p.fill === "rgba(255,255,237,0.24)")).toBe(true);
    expect(rects.some((p) => p.fill === "rgba(255,255,237,0.13)")).toBe(true);
  });

  it("marks permission with the red bang and processing with filling dots", () => {
    expect(recordButtonRects("permission", { frame: 0 }).some((p) => p.fill === "#e5484d")).toBe(true);
    const dots = (f: number) => recordButtonRects("processing", { frame: f }).filter((p) => p.fill === "#8a8f98").length;
    expect([0, 1, 2, 3].map(dots)).toEqual([1, 2, 3, 2]);
  });
});

describe("quantiseLevel", () => {
  it("steps to 0, 2, 4, 6 or 8 and tolerates bad input", () => {
    expect([0, 0.1, 0.2, 0.4, 0.6, 0.8, 1].map(quantiseLevel)).toEqual([0, 0, 2, 4, 4, 6, 8]);
    expect(quantiseLevel(-1)).toBe(0);
    expect(quantiseLevel(5)).toBe(8);
    expect(quantiseLevel(NaN)).toBe(0);
  });
});

describe("waveform", () => {
  const opts = { width: 60, height: 24, color: "hsl(211 92% 62%)" };

  it("is deterministic and empty when nothing fits", () => {
    expect(waveformRects([0.5], opts)).toEqual(waveformRects([0.5], opts));
    expect(waveformRects([0.5], { ...opts, width: 0 })).toEqual([]);
    expect(waveformRects([0.5], { ...opts, height: 0 })).toEqual([]);
  });

  it("snaps cells to whole pixels and fits the box", () => {
    const rects = waveformRects([1, 1, 1], { ...opts, height: 26 });
    for (const p of rects) {
      expect(p.x).toBeGreaterThanOrEqual(0);
      expect(p.y).toBeGreaterThanOrEqual(0);
      expect(p.x + p.w).toBeLessThanOrEqual(60 + 1);
      expect(p.y + p.h).toBeLessThanOrEqual(26 + 1);
    }
    // 26 / 8 floors to a 3 px cell: the face of a full bar is 24 px tall.
    expect(rects.some((p) => p.h === 24 && p.w === 3)).toBe(true);
    expect(rects.every((p) => p.w === 3 || p.w < 1 || p.w === 3)).toBe(true);
  });

  it("makes one column per 2 cells, newest at the right, at most 4 rects each", () => {
    const columns = Math.floor((60 + 3) / 6);
    const full = waveformRects(Array(40).fill(1), opts);
    expect(full.length).toBeLessThanOrEqual(columns * 4);
    // Only the newest `columns` levels are drawn: an old loud bar falls off.
    const levels = [...Array(30).fill(0), ...Array(5).fill(1)];
    const all = waveformRects(levels, opts);
    // Four rects per loud bar (extrusion, face, two lit edges); quiet ones are one.
    const faces = all.filter((p) => p.h === 24 && /^hsl\(\d+ \d+% \d+%\)$/.test(p.fill) && p.x === Math.round(p.x));
    expect(faces).toHaveLength(5);
    // The newest bar is the rightmost and ends at the right edge.
    expect(Math.max(...faces.map((p) => p.x)) + 3).toBe(60);
  });

  it("mirrors bars about the centre line and quantises their height", () => {
    const cell = 3;
    for (const [level, cells] of [[0.5, 4], [0.25, 2], [0.75, 6], [1, 8]] as const) {
      const bar = waveformRects([level], { ...opts, width: 3 });
      const face = bar[1];
      expect(face).toMatchObject({ w: cell, h: cells * cell });
      expect(face.y + face.h / 2).toBe(12);
    }
  });

  it("draws level 0 as a single dim centre cell", () => {
    const rects = waveformRects([0], { ...opts, width: 3 });
    expect(rects).toHaveLength(1);
    expect(rects[0]).toMatchObject({ w: 3, h: 3 });
    expect(rects[0].fill).toContain("/ 0.35");
    expect(rects[0].y + 1.5).toBe(12);
  });

  it("lightens peaks one tone step and shades each bar", () => {
    const body = (level: number) => waveformRects([level], { ...opts, width: 3 })[1].fill;
    const lightness = (fill: string) => Number(fill.match(/(\d+)%\)$/)![1]);
    expect(lightness(body(1))).toBeGreaterThan(lightness(body(0.75)));
    const bar = waveformRects([0.5], { ...opts, width: 3 });
    expect(bar).toHaveLength(4);
  });

  it("accepts hex colours", () => {
    expect(waveformRects([1], { ...opts, color: "#4c9ef5" })[1].fill).toMatch(/^hsl\(2\d\d /);
  });
});

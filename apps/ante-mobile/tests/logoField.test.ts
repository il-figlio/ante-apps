import { describe, expect, it } from "vitest";

import { LOGO_FIELD, fieldGrid, scatterTarget, springStep, waveLevel } from "@/features/background/logoField";

describe("logo field touch math", () => {
  it("pushes a logo straight away from the finger", () => {
    const right = scatterTarget(20, 0);
    expect(right.x).toBeGreaterThan(0);
    expect(right.y).toBeCloseTo(0);
    const up = scatterTarget(0, -20);
    expect(up.y).toBeLessThan(0);
    const diagonal = scatterTarget(-15, 15);
    expect(diagonal.x).toBeLessThan(0);
    expect(diagonal.y).toBeGreaterThan(0);
    expect(Math.abs(diagonal.x)).toBeCloseTo(Math.abs(diagonal.y));
  });

  it("pushes harder the closer it is, and not at all past the radius", () => {
    const near = Math.hypot(...Object.values(scatterTarget(8, 0)));
    const far = Math.hypot(...Object.values(scatterTarget(48, 0)));
    expect(near).toBeGreaterThan(far);
    expect(far).toBeGreaterThan(0);
    expect(scatterTarget(LOGO_FIELD.radius, 0)).toEqual({ x: 0, y: 0 });
    expect(scatterTarget(0, LOGO_FIELD.radius + 50)).toEqual({ x: 0, y: 0 });
    // Never beyond `push`.
    expect(Math.hypot(...Object.values(scatterTarget(0.001, 0)))).toBeLessThanOrEqual(LOGO_FIELD.push + 1e-9);
  });

  it("sends a logo exactly under the finger somewhere, not nowhere", () => {
    const t = scatterTarget(0, 0);
    expect(Math.hypot(t.x, t.y)).toBeCloseTo(LOGO_FIELD.push);
  });

  it("springs out to the push and settles back to rest after the finger lifts", () => {
    const dt = 1 / 60;
    let s = { x: 0, y: 0, vx: 0, vy: 0 };
    const target = scatterTarget(20, 0);
    let peak = 0;
    for (let i = 0; i < 60; i++) {
      s = springStep(s, target, dt);
      peak = Math.max(peak, s.x);
    }
    expect(peak).toBeGreaterThan(target.x * 0.8);
    // Finger lifted: target is rest.
    for (let i = 0; i < 240; i++) s = springStep(s, { x: 0, y: 0 }, dt);
    expect(Math.abs(s.x)).toBeLessThan(0.05);
    expect(Math.abs(s.vx)).toBeLessThan(0.05);
  });

  it("lays out about as many logos as the field's reach needs", () => {
    const { cols, rows } = fieldGrid(390, 844);
    expect(cols).toBe(Math.ceil(390 / LOGO_FIELD.cellWidth));
    expect(rows).toBe(Math.ceil((844 * LOGO_FIELD.reach) / LOGO_FIELD.cellHeight));
    expect(cols * rows).toBeLessThan(1500);
  });

  it("fades out down the field and stays within 0…1", () => {
    const { rows, cols } = fieldGrid(390, 844);
    for (let y = 0; y < rows; y += 5)
      for (let x = 0; x < cols; x += 7) {
        const { level } = waveLevel(x, y, rows, cols, 3.2);
        expect(level).toBeGreaterThanOrEqual(0);
        expect(level).toBeLessThanOrEqual(1);
      }
    expect(waveLevel(10, rows - 1, rows, cols, 1).level).toBeLessThan(0.05);
  });
});

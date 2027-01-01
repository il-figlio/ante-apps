import {
  ANTE_PALETTE,
  BACKGROUNDS,
  BODIES,
  BRAND_PALETTE,
  LEGACY_PALETTE,
  MASCOT_CHEER,
  MASCOT_COLS,
  MASCOT_NEUTRAL,
  MASCOT_WAIT,
  MASCOT_WALKING,
  EMOTES,
  EYES,
  GLASSES,
  IDENTITY_VERSION,
  MOODS,
  defaultIdentity,
  identityRects,
  moodFor,
  moodForIdentity,
  moodFrameCount,
  randomIdentity,
  resolveIdentity,
  validateIdentity,
  type AnteIdentity,
  type AnteMood,
} from "./index";

const base = defaultIdentity("mono-a");
const sig = (identity: AnteIdentity, mood?: AnteMood, frame = 0) =>
  JSON.stringify(identityRects(identity, { mood, frame }));

describe("validator", () => {
  it("accepts a default and a random identity", () => {
    expect(validateIdentity(base).ok).toBe(true);
    // The value is rebuilt: unknown keys on the input do not travel on.
    const padded = validateIdentity({ ...base, extra: "x".repeat(10_000), nested: { a: 1 } });
    expect(padded.ok).toBe(true);
    if (padded.ok) {
      expect(padded.value).toEqual(base);
      expect(padded.value).not.toBe(base);
      expect(Object.keys(padded.value).sort()).toEqual(Object.keys(base).sort());
    }
    let n = 1;
    expect(validateIdentity(randomIdentity(() => (n = (n * 16807) % 2147483647) / 2147483647)).ok).toBe(true);
  });

  it("names every bad field", () => {
    const check = validateIdentity({ version: 2, body: "x", color: "red", eyes: 1, glasses: "", blush: "y", restingMood: "working", emote: "no", background: 3 });
    expect(check.ok).toBe(false);
    if (!check.ok) expect(check.errors).toHaveLength(9);
  });

  it("rejects non-objects", () => {
    for (const v of [null, undefined, 4, "a", []]) expect(validateIdentity(v).ok).toBe(false);
  });

  it("resolves partial or damaged data field by field", () => {
    const got = resolveIdentity({ version: 1, eyes: "heart", color: "pink", blush: true }, "mono-a");
    expect(got.eyes).toBe("heart");
    expect(got.blush).toBe(true);
    expect(got.color).toBe(defaultIdentity("mono-a").color);
    expect(validateIdentity(got).ok).toBe(true);
  });

  it("falls back whole for junk or a newer version", () => {
    expect(resolveIdentity(undefined, "z")).toEqual(defaultIdentity("z"));
    expect(resolveIdentity("nope", "z")).toEqual(defaultIdentity("z"));
    expect(resolveIdentity({ ...base, version: 9 }, "z")).toEqual(defaultIdentity("z"));
  });
});

describe("defaults", () => {
  it("are deterministic per id, valid, and vary across ids", () => {
    expect(defaultIdentity("abc")).toEqual(defaultIdentity("abc"));
    const seen = new Set<string>();
    for (let i = 0; i < 40; i++) {
      const identity = defaultIdentity(`mono-${i}`);
      expect(validateIdentity(identity).ok).toBe(true);
      expect(identity.version).toBe(IDENTITY_VERSION);
      seen.add(JSON.stringify(identity));
    }
    expect(seen.size).toBeGreaterThan(10);
  });

  it("is always the brand orange mascot, whatever the Ante's own colour", () => {
    expect(defaultIdentity("a").color).toBe("#EA5518");
    expect(defaultIdentity("a", { color: LEGACY_PALETTE[4] }).color).toBe("#EA5518");
    for (let i = 0; i < 20; i++) expect(defaultIdentity(`x${i}`).body).toBe("ante-mascot");
  });

  it("keeps a saved colour, legacy ones included, and reads the old mark body as the mascot", () => {
    for (const color of LEGACY_PALETTE) {
      const saved = { ...defaultIdentity("a"), color };
      expect(validateIdentity(saved).ok).toBe(true);
      expect(resolveIdentity(saved, "a").color).toBe(color);
    }
    const old = { ...defaultIdentity("a"), body: "ante-mark" };
    const check = validateIdentity(old);
    expect(check.ok && check.value.body).toBe("ante-mascot");
    expect(resolveIdentity(old, "a").body).toBe("ante-mascot");
  });

  it("offers the brand palette first, accent leading, then the legacy colours", () => {
    expect([...ANTE_PALETTE].slice(0, BRAND_PALETTE.length)).toEqual([...BRAND_PALETTE]);
    expect(BRAND_PALETTE[0]).toBe("#EA5518");
    expect(BRAND_PALETTE.slice(0, 3)).toEqual(["#EA5518", "#F28A3C", "#B33E0E"]);
    expect([...ANTE_PALETTE]).toContain(LEGACY_PALETTE[0]);
  });
});

/** The brand artwork (mascot-neutral.svg), verbatim. */
const NEUTRAL_PATH =
  "M40 10L50 10L50 0L40 0L40 10ZM70 20L60 20L60 30L50 30L50 20L40 20L40 30L30 30L30 40L30 50L20 50L20 40L10 40L5 40L5 60L10 60L20 60L20 80L30 80L30 100L40 100L40 110L50 110L50 120L60 120L70 120L70 110L80 110L90 110L100 110L110 110L110 120L120 120L130 120L130 110L140 110L140 100L150 100L150 80L160 80L160 60L170 60L175 60L175 40L170 40L160 40L160 50L150 50L150 40L150 30L140 30L140 20L130 20L130 30L120 30L120 20L110 20L110 10L100 10L100 0L90 0L80 0L80 10L70 10L70 20ZM60 80L55 80L55 60L60 60L70 60L70 80L60 80ZM125 60L125 80L120 80L110 80L110 60L120 60L125 60ZM130 10L140 10L140 0L130 0L130 10Z";

/** Even-odd fill of the path's rows at the 5-unit half-pixel grid, sampled at each cell's centre. */
function rasterise(d: string): string[] {
  const polys = d
    .split("Z")
    .map((s) => [...s.matchAll(/[ML](-?[\d.]+) (-?[\d.]+)/g)].map((m) => [Number(m[1]), Number(m[2])]))
    .filter((p) => p.length);
  const rows: string[] = [];
  for (let row = 0; row < 24; row++) {
    let line = "";
    for (let col = 0; col < 36; col++) {
      const x = col * 5 + 2.5;
      const y = row * 5 + 2.5;
      let inside = false;
      for (const p of polys)
        for (let i = 0, j = p.length - 1; i < p.length; j = i++) {
          const [xi, yi] = p[i];
          const [xj, yj] = p[j];
          if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
        }
      line += inside ? "#" : ".";
    }
    rows.push(line);
  }
  return rows;
}

describe("brand mascot", () => {
  it("is the exact grid of the brand SVG path, eye holes and antennas included", () => {
    expect(MASCOT_NEUTRAL).toEqual(rasterise(NEUTRAL_PATH));
    // 18 x 12 brand pixels: two half-pixels each, arms and eye holes on the half.
    expect(MASCOT_COLS).toBe(36);
    expect(MASCOT_NEUTRAL).toHaveLength(24);
    for (const rows of [MASCOT_NEUTRAL, MASCOT_CHEER, MASCOT_WAIT, MASCOT_WALKING]) {
      expect(rows).toHaveLength(24);
      for (const row of rows) expect(row).toMatch(/^[.#]{36}$/);
    }
  });

  it("is what the renderer draws, in the brand orange, for the neutral pose", () => {
    const identity = { ...base, eyes: "open" as const, glasses: "none" as const, background: "none" as const, emote: "none" as const };
    const rects = identityRects(identity, { mood: "idle", frame: 0 });
    const drawn = Array.from({ length: 24 }, () => Array<string>(36).fill("."));
    const unit = 0.4;
    const ox = (16 - 36 * unit) / 2;
    for (const rect of rects) {
      if (rect.fill !== "#EA5518") continue;
      const row = Math.round((rect.y - 4.8) / unit);
      const col = Math.round((rect.x - ox) / unit);
      for (let i = 0; i < Math.round(rect.w / unit); i++) drawn[row][col + i] = "#";
    }
    expect(drawn.map((r) => r.join(""))).toEqual([...MASCOT_NEUTRAL]);
    // Shaded with the brand's own accent-ink edge and accent-2 light.
    const fills = new Set(rects.map((r) => r.fill));
    expect(fills.has("#B33E0E")).toBe(true);
    expect(fills.has("#F28A3C")).toBe(true);
  });

  it("plays the cheer, wait and walking poses for the moods", () => {
    const body = (mood: AnteMood, frame = 0) => sig({ ...base, eyes: "open" }, mood, frame);
    expect(new Set([body("happy"), body("needs-you"), body("working"), body("idle")]).size).toBe(4);
    expect(MASCOT_CHEER).not.toEqual(MASCOT_NEUTRAL);
    expect(MASCOT_WAIT).not.toEqual(MASCOT_NEUTRAL);
    expect(MASCOT_WALKING).not.toEqual(MASCOT_NEUTRAL);
  });
});

describe("renderer", () => {
  it("stays inside the 16-unit grid for every body, mood and frame", () => {
    const bad: string[] = [];
    for (const body of BODIES)
      for (const mood of MOODS)
        for (const emote of EMOTES)
          for (const glasses of GLASSES)
            for (const background of BACKGROUNDS)
              for (let frame = 0; frame < moodFrameCount(mood); frame++) {
                const rects = identityRects({ ...base, body, emote, glasses, background, blush: true }, { mood, frame });
                if (rects.length <= 10) bad.push("too few rects");
                for (const { x, y, w, h } of rects) {
                  if (x < 0 || y < 0 || w <= 0 || h <= 0 || x + w > 16.0001 || y + h > 16.0001)
                    bad.push(`${body} ${mood} ${frame} ${emote} ${glasses} ${background}: ${x},${y},${w},${h}`);
                }
              }
    expect(bad).toEqual([]);
  });

  it("differs for each eye, glasses, emote, body, background and blush", () => {
    const distinct = (variants: AnteIdentity[]) => expect(new Set(variants.map((v) => sig(v))).size).toBe(variants.length);
    distinct(EYES.map((eyes) => ({ ...base, eyes })));
    distinct(GLASSES.map((glasses) => ({ ...base, glasses })));
    distinct(EMOTES.map((emote) => ({ ...base, emote })));
    distinct(BODIES.map((body) => ({ ...base, body })));
    distinct(BACKGROUNDS.map((background) => ({ ...base, background })));
    distinct([{ ...base, blush: false }, { ...base, blush: true }]);
  });

  it("plays 2 to 4 frames per mood, and each mood looks different", () => {
    for (const mood of MOODS) {
      const count = moodFrameCount(mood);
      expect(count).toBeGreaterThanOrEqual(2);
      expect(count).toBeLessThanOrEqual(4);
      const frames = new Set(Array.from({ length: count }, (_, f) => sig(base, mood, f)));
      expect(frames.size).toBeGreaterThan(1);
    }
    expect(new Set(MOODS.map((m) => sig(base, m))).size).toBe(MOODS.length);
  });

  it("wraps frames and is deterministic", () => {
    expect(sig(base, "happy", 0)).toBe(sig(base, "happy", moodFrameCount("happy")));
    expect(sig(base, "idle", 2)).toBe(sig(base, "idle", 2));
    expect(sig(base)).toBe(sig(base, base.restingMood, 0));
  });

  it("paints the body in the palette colour itself", () => {
    for (const color of ANTE_PALETTE) {
      const rects = identityRects({ ...base, color, emote: "none" }, { mood: "idle" });
      expect(rects.filter((r) => r.fill === color).length).toBeGreaterThan(5);
    }
  });
});

describe("moodFor", () => {
  it("covers every live status", () => {
    expect(moodFor("idle")).toBe("idle");
    expect(moodFor("working")).toBe("working");
    expect(moodFor("needs-you")).toBe("needs-you");
    expect(moodFor("finished")).toBe("happy");
    expect(moodFor("error")).toBe("error");
    expect(moodFor("offline")).toBe("sleepy");
  });

  it("treats anything unknown as idle", () => {
    expect(moodFor(undefined)).toBe("idle");
    expect(moodFor("???")).toBe("idle");
  });

  it("lets an idle Ante rest in its own mood", () => {
    expect(moodForIdentity({ restingMood: "sleepy" }, "idle")).toBe("sleepy");
    expect(moodForIdentity({ restingMood: "sleepy" }, "working")).toBe("working");
  });
});

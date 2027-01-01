// The dictation shortcut (VOICE_SPEC 2.4): a tap toggles, a hold is push-to-talk. Handled only while the
// composer is focused; nothing is registered globally and no Accessibility permission is asked.

export const DEFAULT_SHORTCUT = "Alt+Space";
export const HOLD_MS = 300;

const MODS = ["Ctrl", "Alt", "Shift", "Meta"] as const;

/** `Alt+Space`, `Ctrl+Shift+KeyD`: modifiers in a fixed order, then a `KeyboardEvent.code`. */
export function parseShortcut(spec: string): { mods: string[]; code: string } | null {
  const parts = spec.split("+").map((p) => p.trim()).filter(Boolean);
  const code = parts.pop();
  if (!code || MODS.includes(code as (typeof MODS)[number])) return null;
  const mods = parts.filter((p) => MODS.includes(p as (typeof MODS)[number]));
  if (mods.length !== parts.length || new Set(mods).size !== mods.length) return null;
  return { mods: MODS.filter((m) => mods.includes(m)), code };
}

type KeyLike = Pick<KeyboardEvent, "code" | "altKey" | "ctrlKey" | "shiftKey" | "metaKey">;

export function matchesShortcut(event: KeyLike, spec: string): boolean {
  const s = parseShortcut(spec);
  if (!s || event.code !== s.code) return false;
  const have = [event.ctrlKey && "Ctrl", event.altKey && "Alt", event.shiftKey && "Shift", event.metaKey && "Meta"].filter(Boolean);
  return have.length === s.mods.length && s.mods.every((m) => have.includes(m));
}

/** The shortcut a key press records, or null for a bare modifier or a key with no modifier (it would eat typing). */
export function recordShortcut(event: KeyLike): string | null {
  if (/^(Alt|Control|Shift|Meta)(Left|Right)$/.test(event.code)) return null;
  const mods = [event.ctrlKey && "Ctrl", event.altKey && "Alt", event.shiftKey && "Shift", event.metaKey && "Meta"].filter(Boolean) as string[];
  if (!mods.length || !event.code) return null;
  return [...MODS.filter((m) => mods.includes(m)), event.code].join("+");
}

export function shortcutLabel(spec: string): string {
  const s = parseShortcut(spec);
  if (!s) return spec;
  const sym: Record<string, string> = { Ctrl: "⌃", Alt: "⌥", Shift: "⇧", Meta: "⌘" };
  const key = s.code === "Space" ? "Space" : s.code.replace(/^Key/, "").replace(/^Digit/, "");
  return `${s.mods.map((m) => sym[m]).join("")}${key}`;
}

/**
 * Tap versus hold. `down` when the key or button goes down, `up` when it comes back.
 *   - down while listening: finish at once (a tap while recording stops it).
 *   - down while idle: start. If it is then held longer than HOLD_MS, the release finishes (push-to-talk);
 *     a short tap leaves it listening (toggle).
 */
export class Gesture {
  private isDownNow = false;
  private startedAt: number | null = null;

  down(now: number, listening: boolean): "press" | null {
    if (this.isDownNow) return null; // key repeat
    this.isDownNow = true;
    this.startedAt = listening ? null : now;
    return "press";
  }

  up(now: number): "finish" | null {
    if (!this.isDownNow) return null;
    this.isDownNow = false;
    const began = this.startedAt;
    this.startedAt = null;
    return began !== null && now - began > HOLD_MS ? "finish" : null;
  }

  get isDown(): boolean {
    return this.isDownNow;
  }
}

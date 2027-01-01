export const IS_MAC =
  typeof navigator !== "undefined" &&
  /Mac|iPhone|iPad/.test(navigator.platform);

export const IS_WIN =
  typeof navigator !== "undefined" && /Win/i.test(navigator.platform);

export const IS_LINUX =
  typeof navigator !== "undefined" && /Linux/i.test(navigator.platform);

/** Native desktop blur on macOS/Windows; transparency-only glass on Linux. */
export const HAS_NATIVE_GLASS = IS_MAC || IS_WIN || IS_LINUX;

export const MOD = IS_MAC ? "⌘" : "Ctrl+";
export const ALT = IS_MAC ? "⌥" : "Alt+";
export const SHIFT = IS_MAC ? "⇧" : "Shift+";

/**
 * Whether the platform's primary shortcut modifier is held: Cmd on macOS,
 * Ctrl elsewhere. On macOS Ctrl must pass through to terminals and inputs
 * (readline chords like ^B ^P ^D ^W), so it never counts as the primary key.
 */
export function primaryMod(
  e: Pick<KeyboardEvent, "metaKey" | "ctrlKey">,
  isMac: boolean = IS_MAC,
): boolean {
  return isMac ? e.metaKey : e.ctrlKey;
}

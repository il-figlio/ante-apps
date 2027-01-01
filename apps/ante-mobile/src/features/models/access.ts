import type { IconName } from "@/ui/Icon";

import type { RuntimeMode } from "./types";

/**
 * The desktop's permission modes (RUNTIME_MODES with their labels and hints
 * in src/features/sessions/model/session.ts), with the AccessPicker's icons. The hints also say what
 * Codex runs without asking (codexProtocol.ts: "untrusted" and "on-request").
 */
const ALL_MODES: {
  id: RuntimeMode;
  label: string;
  hint: string;
  icon: IconName;
}[] = [
  {
    id: "supervised",
    label: "Supervised",
    hint: "Ask before commands and file changes. Codex runs commands it knows to be safe without asking. Agents it starts can have an access of their own, and Ante doesn't ask about that.",
    icon: "lock",
  },
  {
    id: "auto-accept-edits",
    label: "Auto-accept edits",
    hint: "Auto-approve edits, ask before other actions. Codex runs commands inside its sandbox without asking. Agents it starts can have an access of their own, and Ante doesn't ask about that.",
    icon: "edit",
  },
  {
    id: "auto",
    label: "Auto",
    hint: "Runs most actions without asking you. With some agents an AI reviewer checks them. Ante also runs sub-agents and connected tools without asking.",
    icon: "sparkle",
  },
  {
    id: "full-access",
    label: "Full access",
    hint: "Allow commands, edits, and supported MCP confirmations in non-plan turns without prompts.",
    icon: "shield",
  },
];

/**
 * The modes the phone may start or switch a session to: up to `auto` (owner
 * decision, round 4). `full-access` stays on the desktop, which refuses it from
 * a phone anyway; the desktop also holds a session to its own `phoneCap` (an
 * Ante or chief chat, or a folder outside the listed projects, stays supervised).
 */
export const PHONE_MODES: readonly RuntimeMode[] = ["supervised", "auto-accept-edits", "auto"];

export const ACCESS_MODES = ALL_MODES.filter((mode) => PHONE_MODES.includes(mode.id));

/** The ones this host takes: a Box runs only Supervised. A host that doesn't say takes them all. */
export function offeredModes(modes: readonly { id: string }[] | undefined) {
  const taken = ACCESS_MODES.filter(({ id }) => modes?.some((mode) => mode.id === id));
  return taken.length ? taken : ACCESS_MODES;
}

const RANK: Record<RuntimeMode, number> = {
  supervised: 0,
  "auto-accept-edits": 1,
  auto: 2,
  "full-access": 3,
};

/** The lower of `mode` and `auto`; undefined stays undefined. */
export function capMode(mode: RuntimeMode | undefined | null): RuntimeMode | undefined {
  if (!mode) return undefined;
  return RANK[mode] > RANK.auto ? "auto" : mode;
}

export const DEFAULT_ACCESS: RuntimeMode = "supervised";

export function accessMode(id: RuntimeMode | undefined) {
  return ALL_MODES.find((mode) => mode.id === id) ?? ALL_MODES[0];
}

/** Whatever asked, a mode above auto never leaves the phone. */
export function capChoice<T extends object>(choice: T | undefined): T | undefined {
  const mode = (choice as { runtimeMode?: RuntimeMode } | undefined)?.runtimeMode;
  if (!choice || !mode) return choice;
  return { ...choice, runtimeMode: capMode(mode) };
}

/**
 * The mode a new session starts with: the pick, else the phone's default, else
 * the project's, never above auto. Always a value, so the desktop
 * never falls back to a mode of its own.
 */
export function startMode(
  picked: RuntimeMode | null | undefined,
  phoneDefault: RuntimeMode | null | undefined,
  projectDefault: RuntimeMode | undefined,
): RuntimeMode {
  return capMode(picked ?? phoneDefault ?? projectDefault) ?? DEFAULT_ACCESS;
}

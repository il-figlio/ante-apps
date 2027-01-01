/** What the phone does in v1 (plan 1.2); the desktop enforces it as well. */
export const PHONE_CAN = [
  "Read sessions, transcripts, changes, diffs and files.",
  "Answer questions an agent asks.",
  "Steer: send a message, start a session, stop a turn, rename and archive.",
  "Start sessions in Supervised, Auto-accept edits or Auto, where your desktop or Box offers them.",
] as const;

/** The desktop's hard limits, which no setting on the phone lifts. */
export const PHONE_NEVER = [
  "Full access mode: it is never offered, and the desktop refuses it.",
  "Git push, pull request and sync: do these on the desktop.",
  "Deleting a session: archive only.",
  "Editing Ante profiles, habits, memory or soul.",
] as const;

export const LATER: Partial<Record<string, string>> = {
  approvals: "Approve or deny from the phone, once at a time.",
  push: "Push notifications from the desktop.",
  scopes: "Per-phone permissions set on the desktop.",
  journal: "Journal on the phone.",
  focus: "Focus timers on the phone.",
  stats: "Stats on the phone.",
};

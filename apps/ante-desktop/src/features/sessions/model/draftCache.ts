/**
 * In-memory composer drafts, keyed by session id.
 *
 * SessionPane keeps the text you are typing in a React ref so retyping while
 * the pane stays mounted does not re-render on every keystroke. A plain ref
 * only lives as long as that one component instance though: closing a
 * session's pane (or moving it to another split) unmounts SessionPane, and
 * the ref - and whatever you had typed - is gone with no warning the moment
 * it remounts.
 *
 * This module-level map survives that, because it lives outside the React
 * tree for as long as the app process is running: the draft comes back when
 * the pane for that session opens again.
 *
 * It does not survive an app restart or a full reload - that needs the
 * draft written into the session's persisted record on disk, which is a
 * separate, larger change (touches the Rust-side session_upsert schema
 * too).
 */
import type { McpTag } from "./mcpPicker";
import type { FleetMode } from "../../parallel/model/fleetMode";
import type { Attachment } from "./session";

const drafts = new Map<string, string>();
const mcpTags = new Map<string, McpTag[]>();

export function getComposerDraft(sessionId: string): string | undefined {
  return drafts.get(sessionId);
}

export function setComposerDraft(sessionId: string, text: string): void {
  if (text) {
    drafts.set(sessionId, text);
  } else {
    drafts.delete(sessionId);
    mcpTags.delete(sessionId);
  }
}

export function getComposerMcpTags(sessionId: string): McpTag[] {
  return mcpTags.get(sessionId) ?? [];
}

export function setComposerMcpTags(sessionId: string, tags: McpTag[]): void {
  if (tags.length > 0) {
    mcpTags.set(sessionId, tags);
  } else {
    mcpTags.delete(sessionId);
  }
}

export function clearComposerDraft(sessionId: string): void {
  drafts.delete(sessionId);
  mcpTags.delete(sessionId);
}

const attached = new Map<string, () => Attachment[]>();
const attaching = new Map<string, () => boolean>();
const handedOver = new Map<string, Attachment[]>();

/** A composer says what is attached in it, and whether a file is still being read, for as long as it is on the screen. */
export function offerAttachments(sessionId: string, get: () => Attachment[], reading: () => boolean = () => false): () => void {
  handedOver.delete(sessionId);
  attached.set(sessionId, get);
  attaching.set(sessionId, reading);
  return () => {
    if (attached.get(sessionId) !== get) return;
    const files = withoutPreviews(get());
    if (files.length) handedOver.set(sessionId, files);
    attached.delete(sessionId);
    attaching.delete(sessionId);
  };
}

const holdsItems = (fleet: FleetMode | undefined) => fleet?.kind === "swarm" && !!fleet.items.trim();

/** Whether anything is typed or attached in a chat and not sent. */
export function composerHolds(sessionId: string): boolean {
  return (
    !!getComposerDraft(sessionId) ||
    handedOver.has(sessionId) ||
    !!attached.get(sessionId)?.().length ||
    !!attaching.get(sessionId)?.() ||
    holdsItems(modes.get(sessionId)?.fleet)
  );
}

/** What is typed and attached in every chat and not sent, by chat, for comparing. Spaces alone are nothing. */
export function composerContents(): Map<string, string> {
  const found = new Map<string, string>();
  for (const id of new Set([...drafts.keys(), ...handedOver.keys(), ...attached.keys(), ...modes.keys()])) {
    const text = (getComposerDraft(id) ?? "").trim();
    const files = (handedOver.get(id) ?? attached.get(id)?.() ?? []).map((file) => file.id);
    const reading = !!attaching.get(id)?.();
    const fleet = modes.get(id)?.fleet;
    const items = fleet?.kind === "swarm" ? fleet.items.trim() : "";
    if (text || files.length || reading || items) found.set(id, JSON.stringify([text, files, reading, items]));
  }
  return found;
}

/** The preview goes with the composer that made it. Without one the picture itself is shown. */
const withoutPreviews = (files: Attachment[]) => files.map(({ previewUrl: _preview, ...file }) => file);

/**
 * What the composer of a chat starts with: handed over from another chat, or left by the composer that this chat had
 * before, which may still be there while the new one is made.
 */
export function handedOverAttachments(sessionId: string): Attachment[] {
  return handedOver.get(sessionId) ?? withoutPreviews(attached.get(sessionId)?.() ?? []);
}

/** How the next message of a chat is sent, chosen in its composer and not in the text. */
export type ComposerMode = { plan: boolean; operator: boolean; delegate: boolean; workers: number; fleet: FleetMode };
const modes = new Map<string, ComposerMode>();

export const getComposerMode = (sessionId: string | undefined): ComposerMode | undefined =>
  sessionId ? modes.get(sessionId) : undefined;

export function setComposerMode(sessionId: string, mode: ComposerMode): void {
  if (mode.plan || mode.operator || mode.delegate || mode.fleet.kind !== "single") modes.set(sessionId, mode);
  else modes.delete(sessionId);
}

/** Puts what is typed and attached in one chat, and not sent, into the composer of another. The first keeps it too. */
export function handOverDraft(from: string, to: string): void {
  const text = getComposerDraft(from);
  if (text) {
    setComposerDraft(to, text);
    setComposerMcpTags(to, getComposerMcpTags(from));
  }
  const files = handedOverAttachments(from);
  if (files.length) handedOver.set(to, files);
  const mode = modes.get(from);
  if (mode) modes.set(to, mode);
}

import { holdsMessage, type Attachment, type Block, type QueuedMessage, type Session } from "./session";

/**
 * Chats that another window saved or deleted while this one still had something of its own. Nothing of this window's
 * is saved under their id any more. It goes into a chat of its own, the copy, until the chat is opened here anew.
 */
export type RefusedChat = {
  readonly copyId: string;
  /** Its title, once it is saved. Before that nothing was found that the saved chat lacks, or it is still to be saved. */
  readonly copyTitle?: string;
};

const refused = new Map<string, RefusedChat>();
/** What of each was last put into a copy. Once that copy goes its own way, only more than this makes another one. */
const copied = new Map<string, Content>();
export const copiedOf = (id: string): Content | undefined => copied.get(id);
export const noteCopied = (id: string, content: Content): void => void copied.set(id, content);
/** The copy with it was discarded: it is not kept anywhere any more. */
export const forgetCopied = (id: string): void => void copied.delete(id);
const listeners = new Set<() => void>();

export function refusedChat(id: string): RefusedChat | undefined {
  return refused.get(id);
}

export function onRefusedChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

export function setRefused(id: string, chat: RefusedChat | undefined): void {
  if (!chat) forgetCopied(id);
  if (chat) refused.set(id, chat);
  else if (!refused.delete(id)) return;
  for (const listener of [...listeners]) listener();
}

/** The chats whose copy `copyId` is. */
export function refusedInto(copyId: string): string[] {
  return [...refused].filter(([, chat]) => chat.copyId === copyId).map(([id]) => id);
}

const ANTE_COPY = /-antecopy-[0-9a-f]{8}$/;

/**
 * The id says whose copy it is, the way a session started by another one does (`session_owners.rs`): it belongs to
 * the same Ante as the chat, and to an unknown one, which is held to every limit, once nothing says so any more.
 */
export function copyIdOf(id: string, ofAnte: boolean): string {
  return `app-${id}-${ofAnte ? "antecopy" : "copy"}-${crypto.randomUUID().slice(0, 8)}`;
}

/** A copy of an Ante's own conversation: a phone may do no more in it than in that. */
export function isAnteCopy(id: string): boolean {
  return id.startsWith("app-") && ANTE_COPY.test(id);
}

export const copyTitle = (title: string): string => `${title || "Untitled"} (copy from another window)`;

/** What this window has of `chat`, as a chat of its own. Each message keeps where it came from and who wrote it. */
export function copyOfChat(chat: Session, copyId: string): Session {
  const older = chat.anteTranscript?.before != null;
  const output = chat.blocks.some((block) => block.tool?.detailOmitted);
  const missing = [
    older ? "Only the last part of this conversation is in this copy: the earlier messages were not loaded in that window." : "",
    output ? "Some long tool output is not in this copy either." : "",
  ].filter(Boolean);
  const note: Block[] = missing.length ? [{ id: "copy-note", role: "system", text: missing.join(" ").replace(/^Some long tool output is not in this copy either/, "Some long tool output is not in this copy") }] : [];
  return {
    ...chat,
    id: copyId,
    title: copyTitle(chat.title),
    // A worker is told by its messages too, and is not listed.
    blocks: [...note, ...chat.blocks.map(({ orchestrationLeadId: _lead, ...block }) => block)],
    busy: false,
    turnReady: undefined,
    ...(chat.queuedMessages?.length ? { queueStatus: "paused" as const } : {}),
    // Two windows would otherwise drive one conversation of the provider.
    providerSessionId: undefined,
    context: undefined,
    pendingSwitch: undefined,
    anteTranscript: undefined,
    orchestrationLeadId: undefined,
    sidebarHidden: undefined,
    automationId: undefined,
  };
}

type Content = { blocks: Block[]; queuedMessages?: Session["queuedMessages"]; anteTranscript?: Session["anteTranscript"] };

/** What a person wrote or chose for a waiting message, in one form whatever the order of its fields. */
function chosen({ text, openEdit, noteCard, handoffCard, intent, delegate, shownMode }: QueuedMessage): string {
  return JSON.stringify([text, openEdit, noteCard, handoffCard, intent, delegate, shownMode], (_key, value) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)))
      : value,
  );
}

const lacksFile = (mine: { attachments?: Attachment[] }, other: { attachments?: Attachment[] }) =>
  (mine.attachments ?? []).some(({ id }) => !other.attachments?.some((file) => file.id === id));

/** Whether a side question has a message that `other` lacks. */
const lacksSideQuestion = (mine: Block, other: Block) =>
  (mine.btwThreads ?? []).some(({ id, messages }) => {
    const there = other.btwThreads?.find((thread) => thread.id === id)?.messages;
    return messages.some((message) => !there?.some((each) => each.id === message.id));
  });

/**
 * Whether `mine` has a message, a file, a side question or a queued message that `saved` lacks, or another text or choice
 * in one. A title or a status is not enough. Queued messages are given as they are when read again: an open edit is the text.
 */
export function holdsMore(mine: Content, saved: Content | null): boolean {
  if (!saved) return mine.blocks.length > 0 || holdsMessage(mine);
  const there = new Map(saved.blocks.map((block) => [block.id, block]));
  const queued = new Map((saved.queuedMessages ?? []).map((message) => [message.id, message]));
  // Only the end of an Ante's conversation was read: what comes before it is there too.
  const from = saved.anteTranscript?.before != null ? Math.max(0, mine.blocks.findIndex((block) => there.has(block.id))) : 0;
  return (
    mine.blocks.slice(from).some((block) => {
      const other = there.get(block.id);
      return (
        !other ||
        // A reply may have gone on there.
        !other.text.startsWith(block.text) ||
        lacksFile(block, other) ||
        lacksSideQuestion(block, other) ||
        block.image?.path !== other.image?.path ||
        (!!block.tool?.detail && !other.tool?.detail && !other.tool?.detailOmitted)
      );
    }) ||
    (mine.queuedMessages ?? []).some((message) => {
      const sent = there.get(message.blockId ?? message.id);
      const waiting = queued.get(message.id);
      const other = waiting ?? sent;
      return (
        !other ||
        (waiting ? chosen(waiting) !== chosen(message) : (message.openEdit ?? message.text) !== other.text) ||
        lacksFile(message, other)
      );
    })
  );
}

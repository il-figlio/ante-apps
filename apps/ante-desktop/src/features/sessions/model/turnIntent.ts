import { CONTINUE_PROMPT, lastTurn } from "./cutShort";
import type { Attachment, Block, ComposerTurnOptions, DelegateOptions, QueuedMessage, SecondOpinionMeta, Session, TurnIntent } from "./session";
import type { NoteComposerCard } from "../../notes/notes";
import type { HandoffComposerCard } from "./handoff";
import type { OrchestrationProposal } from "../../orchestration/model/orchestrationPlan";
import { consumeOperatorCommand } from "./operatorCommand";
import { secondOpinionPrompt } from "./secondOpinion";

/**
 * What the chat's last turn was asked for: a plan, a proposal to delegate, a build, or ordinary work. It is kept on the
 * message that started the turn. A Continue saved without it (0.17.7 and before) goes on with the turn before.
 *
 * `sure` is false when an older version may have sent a plan message again as an ordinary one: nobody can tell from the
 * chat which of both the agent was doing, so nothing goes on by itself, and what is sent stays a plan.
 */
export function lastTurnIntent(session: Session): { intent: TurnIntent; sure: boolean; delegate?: DelegateOptions } {
  let end = session.blocks.length;
  let recorded = true;
  for (;;) {
    const start = lastTurn(session, end);
    if (start < 0) return { intent: "default", sure: true };
    const block = session.blocks[start];
    if (block.intent) {
      const delegate = block.delegate ?? proposalOptions(session.blocks.slice(start, end).find((entry) => entry.orchestration)?.orchestration);
      return { intent: block.intent, sure: recorded || !readsOnly(block.intent), ...(delegate ? { delegate } : {}) };
    }
    recorded = false;
    if (!block.continues && block.text.trim() !== CONTINUE_PROMPT) {
      const before = session.blocks[lastTurn(session, start)];
      return before?.text === block.text && readsOnly(before.intent)
        ? { intent: before.intent!, sure: false }
        : { intent: "default", sure: true };
    }
    end = start;
  }
}

/** The task of the Delegate turn that a "Continue" goes on with, however often it was continued. */
export function continuedTask(session: Session): string | undefined {
  let end = session.blocks.length;
  for (;;) {
    const start = lastTurn(session, end);
    if (start < 0) return undefined;
    const block = session.blocks[start];
    const goesOnWith = block.continues || block.text.trim() === CONTINUE_PROMPT;
    const request = session.blocks.slice(start, end).find((entry) => entry.orchestration)?.orchestration?.request;
    if (request && !(goesOnWith && request.trim() === CONTINUE_PROMPT)) return request;
    if (!goesOnWith) return block.text;
    end = start;
  }
}

/** The Delegate options as the card has them. */
function proposalOptions(proposal: OrchestrationProposal | undefined): DelegateOptions | undefined {
  if (!proposal) return undefined;
  const { maxWorkers, defaultWorker, routingRules } = proposal.settings;
  return { workerBudget: maxWorkers, ...(defaultWorker ? { delegateWorker: defaultWorker } : {}), ...(routingRules ? { delegateRules: routingRules } : {}) };
}

const readsOnly = (intent: TurnIntent | undefined) => intent === "plan" || intent === "orchestrate";

/** The intent of the app's own "Continue". One for a build goes on with it, and does not send the plan again. */
export function continueIntent(session: Session): TurnIntent {
  const { intent } = lastTurnIntent(session);
  return readsOnly(intent) ? intent : "default";
}

/**
 * The one rule for the intent a submission runs with: its own, that of the queued message or the draft it is, or, when it only goes on
 * with the turn before, that turn's. A plan never becomes work because a caller forgot to say so.
 */
export function submissionIntent(
  session: Session,
  options?: SubmissionSource,
): TurnIntent {
  const kept = options?.intent ?? keptMessage(session, options)?.intent;
  return kept ?? (goesOn(session, options) ? continueIntent(session) : "default");
}

type SubmissionSource = Pick<ComposerTurnOptions, "intent" | "draftBlockId" | keyof DelegateOptions> & { continues?: boolean; queuedMessageId?: string };

/** The queued message or the saved draft that a submission sends. */
function keptMessage(session: Session, options: SubmissionSource | undefined): QueuedMessage | Block | undefined {
  if (options?.queuedMessageId) return session.queuedMessages?.find((message) => message.id === options.queuedMessageId);
  return options?.draftBlockId ? session.blocks.find((block) => block.id === options.draftBlockId && block.draft) : undefined;
}

const goesOn = (session: Session, options: SubmissionSource | undefined) => !!(options?.continues || keptMessage(session, options)?.continues);

/** The Delegate options of a submission, by the same rule. Nothing for any other intent. */
export function submissionDelegate(session: Session, options?: SubmissionSource): DelegateOptions | undefined {
  if (submissionIntent(session, options) !== "orchestrate") return undefined;
  const { workerBudget, delegateWorker, delegateRules } = options ?? {};
  if (workerBudget !== undefined || delegateWorker || delegateRules)
    return {
      ...(workerBudget !== undefined ? { workerBudget } : {}),
      ...(delegateWorker ? { delegateWorker } : {}),
      ...(delegateRules ? { delegateRules } : {}),
    };
  return keptMessage(session, options)?.delegate ?? (goesOn(session, options) ? lastTurnIntent(session).delegate : undefined) ?? {};
}

/** A message as it is sent again: with everything the first try had that its text does not show. */
export type Resend = DelegateOptions & {
  text: string;
  attachments: Attachment[];
  intent: TurnIntent;
  planBlockId?: string;
  /** Always there, so that a card waiting in the message box for the next message is not taken. */
  noteCard: NoteComposerCard | undefined;
  handoffCard: HandoffComposerCard | undefined;
  secondOpinion?: SecondOpinionMeta;
  /** The instructions and evidence of a CI repair. */
  ciContext?: string;
  verbatim?: boolean;
  continues?: true;
  /** What the first try had and nobody can restore, in words. The person decides whether it is sent without. */
  missing?: string[];
};

const DELEGATE_OPTIONS = "the Delegate options (number of workers, worker model and routing rules)";
const noteText = (note: { title: string }) => `the text of the note “${note.title}”`;

/** `user`: the message that started the session's last turn. */
export function resendOf(session: Session, user: Block): Resend {
  const { intent, delegate } = lastTurnIntent(session);
  const again = user.continues ? continueIntent(session) : intent;
  const plan = again === "build" && session.blocks.some((block) => block.id === user.planBlockId && block.role === "plan" && block.text.trim());
  const note = user.noteCard;
  const opinion = user.secondOpinion?.kind === "handoff" ? undefined : user.secondOpinion;
  const missing = [
    ...(note && note.body === undefined ? [noteText(note)] : []),
    ...(user.secondOpinion?.kind === "handoff" && !user.handoffCard ? ["the summary of the chat it was handed over from"] : []),
    ...(opinion && !opinion.prompt ? ["the work that the second opinion was about"] : []),
    ...(again === "build" && !plan ? ["the plan to build"] : []),
    ...(again === "orchestrate" && !delegate ? [DELEGATE_OPTIONS] : []),
  ];
  // A /operator turn keeps its command, so that it has the same app access.
  const text = opinion?.prompt
    ? secondOpinionPrompt(opinion.prompt, user.ciContext)
    : user.operatorAccess && !consumeOperatorCommand(user.text).matched
      ? `/operator ${user.text}`
      : user.text;
  return {
    text,
    attachments: user.attachments ?? [],
    // Without its plan it goes out as it reads, once the person agreed.
    intent: again === "build" && !plan ? "default" : again,
    ...(plan ? { planBlockId: user.planBlockId } : {}),
    ...(again === "orchestrate" ? delegate : {}),
    noteCard: note?.body === undefined ? undefined : { ...note, body: note.body },
    handoffCard: user.handoffCard,
    ...(opinion ? { secondOpinion: opinion } : {}),
    ...(user.ciContext ? { ciContext: user.ciContext } : {}),
    ...(user.verbatim ? { verbatim: true } : {}),
    ...(user.continues ? { continues: true as const } : {}),
    ...(missing.length > 0 ? { missing } : {}),
  };
}

/**
 * What Retry on a Delegate card sends: the message the card answers, with its files and cards, and the number of workers
 * and the models that the card shows now.
 */
export function proposalResend(session: Session, blockId: string, proposal: OrchestrationProposal): Resend {
  const at = session.blocks.findIndex((block) => block.id === blockId);
  const asked = session.blocks[lastTurn(session, at)];
  // The number of workers can be changed on the card.
  const delegate = { ...proposalOptions(proposal), ...asked?.delegate, workerBudget: proposal.settings.maxWorkers };
  const { missing: lost, ...resend } = asked ? resendOf({ ...session, blocks: session.blocks.slice(0, at) }, asked) : { missing: undefined };
  // The card has the options, and its request has the text of the note in it.
  const missing = lost?.filter((part) => part !== DELEGATE_OPTIONS && !(asked?.noteCard && part === noteText(asked.noteCard)));
  const without = missing?.length ? { missing } : {};
  if (!asked || !("text" in resend) || asked.continues || asked.internal || (asked.noteCard && asked.noteCard.body === undefined))
    return { text: proposal.request, attachments: asked?.attachments ?? [], intent: "orchestrate", ...delegate, noteCard: undefined, handoffCard: asked?.handoffCard, ...without };
  return { ...resend, intent: "orchestrate", ...delegate, ...without };
}

/** The question before a message is sent again without what cannot be restored. */
export function missingText(missing: readonly string[]): string {
  return `This message cannot be sent again as it was. This was not saved with the chat: ${missing.join("; ")}.`;
}

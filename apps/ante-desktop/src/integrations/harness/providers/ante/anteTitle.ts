import {
  buildThreadTitlePrompt,
  parseGeneratedSessionTitle,
  type GeneratedSessionTitle,
} from "../../../../features/sessions/model/sessionTitle";
import {
  killChild,
  resolveAnteBinary,
  spawnChild,
  unwatchChild,
  watchChild,
} from "../../core/child";
import type { TitleInput } from "../../core/registry";
import { anteTargetFor } from "./anteProtocol";

const TITLE_TIMEOUT_MS = 45_000;

/**
 * One headless `ante` run that only answers: no tools, no skills, no saved
 * session, and approvals denied. The prompt goes in as `--prompt=` so a
 * message that starts with a dash stays text. It runs on the session's own
 * provider and model, so it uses the account the chat already uses.
 */
export function anteTitleArgs(message: string, model?: string): string[] {
  const target = model ? anteTargetFor(model) : {};
  return [
    `--prompt=${buildThreadTitlePrompt(message)}`,
    "--output-format",
    "json",
    "--no-session-save",
    "--min-prompt",
    "--no-skills",
    "--permission-mode",
    "strict",
    "--tools",
    "",
    ...(target.provider ? ["--provider", target.provider] : []),
    ...(target.model ? ["--model", target.model] : []),
  ];
}

/** The last reply in `--output-format json` event lines; other lines are ignored. */
export function anteReplyFromEvents(lines: readonly string[]): string {
  let reply = "";
  for (const line of lines) {
    try {
      const message = (JSON.parse(line) as { event?: { AgentMessage?: unknown } })
        .event?.AgentMessage;
      if (typeof message === "string") reply = message;
    } catch {
      // Banners and partial lines are not events.
    }
  }
  return reply;
}

let runs = 0;

export async function generateAnteSessionTitle(
  input: TitleInput,
): Promise<GeneratedSessionTitle | null> {
  const childId = `ante-title-${input.sessionId}-${++runs}`;
  const lines: string[] = [];
  try {
    const { path } = await resolveAnteBinary();
    const exited = new Promise<void>((resolve) => {
      watchChild(childId, (line) => lines.push(line), () => resolve());
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, TITLE_TIMEOUT_MS);
    });
    await spawnChild(
      childId,
      path,
      anteTitleArgs(input.message, input.model),
      input.cwd,
      undefined,
      "ante",
    );
    await Promise.race([exited, timedOut]);
    clearTimeout(timer);
    return parseGeneratedSessionTitle(anteReplyFromEvents(lines), input.message);
  } catch (error) {
    console.debug("[ante] session title", error);
    return null;
  } finally {
    unwatchChild(childId);
    await killChild(childId).catch(() => undefined);
  }
}

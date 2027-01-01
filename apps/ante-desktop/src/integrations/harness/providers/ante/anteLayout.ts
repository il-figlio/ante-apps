import { parseEnvelope } from "@antigma/ante-sdk";
import { homeDir } from "../../../../platform/tauri/fs";
import {
  acquireHarnessBridge,
  killChild,
  resolveAnteBinary,
  spawnChild,
  watchChild,
  writeChild,
} from "../../core/child";
import { withTextHelper } from "../../core/registry";
import { anteOpLine, anteSessionInfo, anteUserInput } from "./anteProtocol";

const TIMEOUT_MS = 45_000;
const SYSTEM_PROMPT =
  "Propose a layout for Ante Desktop. Reply with only one JSON object in the requested format. " +
  "Use only the listed settings and allowed values. Never use tools or claim to have applied a change.";

function completion<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function layoutStart(cwd: string) {
  return anteOpLine({
    StartSession: {
      cwd,
      permission_mode: "strict",
      tools: [],
      include_tools: [],
      no_skills: true,
      enable_auto_memory: false,
      save_session: false,
      unattended: true,
      max_steps_per_turn: 1,
      system_prompt: SYSTEM_PROMPT,
    },
  });
}

/**
 * A separate, one-turn Ante default session for a user-entered layout request.
 * The host keeps stdin open, so use the stdio protocol instead of a prompt
 * that waits for EOF. No chat, project, account override or app actions.
 */
export async function runAnteLayoutPrompt({
  prompt,
  signal,
}: {
  prompt: string;
  signal: AbortSignal;
}): Promise<string> {
  const cancelled = () =>
    new DOMException("Layout request cancelled.", "AbortError");
  if (signal.aborted) throw cancelled();

  const id = "ante-ante-text-" + crypto.randomUUID();
  let releaseBridge: (() => void) | undefined;
  let closed = false;
  let timedOut = false;
  let stop!: () => void;
  const stopped = new Promise<never>((_, reject) => {
    stop = () => {
      closed = true;
      reject(new Error("Layout request stopped."));
    };
  });
  const timer = setTimeout(() => {
    timedOut = true;
    stop();
  }, TIMEOUT_MS);
  signal.addEventListener("abort", stop, { once: true });

  function waitFor<T>(work: Promise<T>) {
    return Promise.race([work, stopped]);
  }

  const request = async () => {
    if (closed) return stopped;
    const [{ path }, cwd] = await waitFor(
      Promise.all([resolveAnteBinary(), homeDir()]),
    );
    if (closed) return stopped;
    // Desktop starts installing listeners asynchronously. Do not miss the
    // first session event, and release a lease that arrives after cancellation.
    await waitFor(
      acquireHarnessBridge().then((release) => {
        if (closed) release();
        else releaseBridge = release;
      }),
    );
    if (closed) return stopped;

    const ready = completion<void>();
    const answer = completion<string>();
    let started = false;
    let sent = false;
    let turnId: string | undefined;
    let text: string | undefined;
    watchChild(
      id,
      (line) => {
        if (closed) return;
        const event = parseEnvelope(line)?.event;
        if (!event || typeof event !== "object") return;
        if (
          "Error" in event ||
          "ToolStart" in event ||
          "ToolEnd" in event ||
          "TurnPause" in event
        )
          return stop();
        if ("SessionStart" in event) {
          const info = anteSessionInfo(event.SessionStart);
          if (started || info?.permissionMode !== "strict") return stop();
          started = true;
          ready.resolve();
        } else if ("TurnStart" in event) {
          const next = (event.TurnStart as { turn_id?: unknown } | null)
            ?.turn_id;
          if (!sent || turnId || typeof next !== "string" || !next)
            return stop();
          turnId = next;
        } else if ("AgentMessage" in event) {
          if (
            !turnId ||
            text !== undefined ||
            typeof event.AgentMessage !== "string"
          )
            return stop();
          text = event.AgentMessage;
        } else if ("TurnEnd" in event) {
          const end = event.TurnEnd as {
            turn_id?: unknown;
            status?: unknown;
            steps?: unknown;
          } | null;
          if (
            !turnId ||
            end?.turn_id !== turnId ||
            end.status !== "Completed" ||
            (end.steps !== undefined && end.steps !== 1) ||
            !text
          )
            return stop();
          answer.resolve(text);
        }
      },
      stop,
    );

    const cleanup = () => void killChild(id).catch(() => undefined);
    try {
      const starting = spawnChild(
        id,
        path,
        ["serve", "--stdio"],
        cwd,
        undefined,
        "ante",
      ).then(() => {
        // Cancellation may have reached the host before the child existed.
        if (closed) cleanup();
      });
      await waitFor(starting);
      if (closed) return stopped;
      await waitFor(writeChild(id, layoutStart(cwd)));
      await waitFor(ready.promise);
      // A stop and a session announcement can arrive in one event batch.
      if (closed) return stopped;
      sent = true;
      await waitFor(writeChild(id, anteOpLine(anteUserInput(prompt))));
      return await waitFor(answer.promise);
    } finally {
      closed = true;
      cleanup();
    }
  };

  try {
    // Also cover a delayed helper grant. A late grant goes straight to end.
    return await waitFor(withTextHelper("ante", null, request));
  } catch {
    if (signal.aborted) throw cancelled();
    if (timedOut) throw new Error("Ante took too long to suggest a layout.");
    throw new Error("Ante couldn’t suggest a layout.");
  } finally {
    closed = true;
    clearTimeout(timer);
    signal.removeEventListener("abort", stop);
    releaseBridge?.();
  }
}

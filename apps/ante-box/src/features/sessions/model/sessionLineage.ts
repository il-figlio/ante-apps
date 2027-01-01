import { isEditTool } from "../../../integrations/harness/core/preview";
import { resolveWorkspacePath } from "../../../shared/lib/paths";
import { artifactCards, type ArtifactCard } from "../../artifacts/artifacts";
import {
  sessionPreview,
  type SessionPreview,
} from "../../preview/model/agentPreviewOutputs";
import { sessionWorkCwd, type Block, type Session } from "./session";

/**
 * Who started a session. Sessions started through the app CLI are named
 * `app-<caller id>-<request id>`; a Delegate worker carries its lead's id.
 */
export type SessionLauncher =
  | { kind: "ante"; sessionId: string; anteId: string; name: string }
  | { kind: "session"; sessionId: string }
  | { kind: "lead"; sessionId: string };

/** The parts of an Ante the lineage needs (its conversation and name). */
export type LineageAnte = { id: string; sessionId?: string; name: string };

/**
 * The launcher of `id`, or undefined when it has none or it is gone. Same
 * prefix rule as the sidebar's `startedSessionCaller`: the longest known
 * prefix, since session and request IDs both use hyphens. An Ante's chat is
 * never listed, so its conversation ids are checked as well.
 */
export function launcherOf(
  id: string,
  sessionIds: ReadonlySet<string> | readonly string[],
  antes: readonly LineageAnte[],
  orchestrationLeadId?: string,
): SessionLauncher | undefined {
  const ids: ReadonlySet<string> =
    sessionIds instanceof Set ? sessionIds : new Set(sessionIds as string[]);
  if (id.startsWith("app-")) {
    const rest = id.slice("app-".length);
    for (let index = rest.lastIndexOf("-"); index > 0; ) {
      const candidate = rest.slice(0, index);
      if (candidate !== id) {
        const ante = antes.find((entry) => entry.sessionId === candidate);
        if (ante)
          return {
            kind: "ante",
            sessionId: candidate,
            anteId: ante.id,
            name: ante.name,
          };
        if (ids.has(candidate)) return { kind: "session", sessionId: candidate };
      }
      index = rest.lastIndexOf("-", index - 1);
    }
  }
  if (orchestrationLeadId && orchestrationLeadId !== id && ids.has(orchestrationLeadId))
    return { kind: "lead", sessionId: orchestrationLeadId };
  return undefined;
}

export type SessionOutputFile = {
  /** Absolute, resolved against the session's working folder. */
  path: string;
  kind: "image" | "html" | "other";
};

export type SessionOutputs = {
  artifacts: ArtifactCard[];
  files: SessionOutputFile[];
  /** Where the session works: its worktree, or its project. */
  workCwd: string;
  preview?: SessionPreview;
};

export const SESSION_OUTPUT_FILES_MAX = 20;

const IMAGE = /\.(?:png|jpe?g|gif|webp|avif|bmp|ico|svg)$/i;
const HTML = /\.html?$/i;

export function outputFileKind(path: string): SessionOutputFile["kind"] {
  return IMAGE.test(path) ? "image" : HTML.test(path) ? "html" : "other";
}

/** The last prose reply: what the session says it made. */
function lastReply(blocks: readonly Block[]): string {
  for (let index = blocks.length - 1; index >= 0; index--) {
    const block = blocks[index];
    if (block.role === "user" && !block.draft) return "";
    if (
      block.role === "assistant" &&
      !block.tool &&
      !block.internal &&
      block.text.trim()
    )
      return block.text;
  }
  return "";
}

// Markdown links and images, and code spans that look like file paths.
const LINK = /!?\[[^\]\n]*\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"\n]*")?\s*\)/g;
const CODE = /`([^`\s]+)`/g;

/** File references in a reply, in order: links first, then code spans. */
export function replyFileReferences(text: string): string[] {
  const found: string[] = [];
  for (const match of text.matchAll(LINK)) found.push(match[1]);
  for (const match of text.matchAll(CODE)) {
    const value = match[1];
    // A code span is only a file when it is a path with an extension.
    if (value.includes("/") && /\.[A-Za-z][A-Za-z0-9]{0,7}$/.test(value))
      found.push(value);
  }
  return found;
}

/** Successful edits anywhere in the conversation, newest first. */
function editedPaths(blocks: readonly Block[]): string[] {
  const paths: string[] = [];
  for (let index = blocks.length - 1; index >= 0; index--) {
    const tool = blocks[index].role === "tool" ? blocks[index].tool : undefined;
    if (
      !tool ||
      !["completed", "success"].includes(tool.status ?? "") ||
      !isEditTool(tool.kind, tool.title, tool.preview)
    )
      continue;
    if (tool.preview?.path) paths.push(tool.preview.path);
    for (const path of tool.paths ?? []) if (path) paths.push(path);
  }
  return paths;
}

type StaticOutputs = Omit<SessionOutputs, "preview">;
const cache = new WeakMap<readonly Block[], { workCwd: string; value: StaticOutputs }>();

function staticOutputs(blocks: readonly Block[], workCwd: string): StaticOutputs {
  const cached = cache.get(blocks);
  if (cached && cached.workCwd === workCwd) return cached.value;
  const seen = new Set<string>();
  const files: SessionOutputFile[] = [];
  // What the reply hands over comes first, then what it edited.
  for (const reference of [
    ...replyFileReferences(lastReply(blocks)),
    ...editedPaths(blocks),
  ]) {
    if (files.length >= SESSION_OUTPUT_FILES_MAX) break;
    const path = resolveWorkspacePath(reference, workCwd);
    if (!path || seen.has(path)) continue;
    seen.add(path);
    files.push({ path, kind: outputFileKind(path) });
  }
  const value = { artifacts: artifactCards(blocks), files, workCwd };
  cache.set(blocks, { workCwd, value });
  return value;
}

const withPreview = new WeakMap<StaticOutputs, SessionOutputs>();

/**
 * What a session produced: the artifacts it wrote, files it edited or linked
 * in its last reply (absolute, at most 20), where it works, and the page it
 * last opened in the preview. Derived from the session, never copied (J-D6);
 * memoized per blocks array, so it is cheap to call on every render.
 */
export function sessionOutputs(
  session: Pick<Session, "id" | "cwd" | "worktreeCwd" | "blocks">,
): SessionOutputs {
  const base = staticOutputs(session.blocks, sessionWorkCwd(session));
  const preview = sessionPreview(session.id);
  const previous = withPreview.get(base);
  if (previous && previous.preview === preview) return previous;
  const value = preview ? { ...base, preview } : { ...base };
  withPreview.set(base, value);
  return value;
}

export function hasSessionOutputs(outputs: SessionOutputs | undefined): boolean {
  return (
    !!outputs &&
    (outputs.artifacts.length > 0 || outputs.files.length > 0 || !!outputs.preview)
  );
}

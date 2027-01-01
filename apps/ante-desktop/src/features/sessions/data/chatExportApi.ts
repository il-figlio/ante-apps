import { invoke } from "@tauri-apps/api/core";
import { chatToMarkdown } from "../model/chatExport";
import type { Session } from "../model/session";
import { loadToolDetail, loadWholeChat } from "./sessionStore";

/** Reads of stored output that run at the same time. */
const DETAIL_READS = 8;

/** Where a subagent step's output is in `details`; a block's own is at its id. */
export function stepDetailKey(blockId: string, stepId: string): string {
  return `${blockId}\0${stepId}`;
}

/** Output that a loaded chat left in storage. What cannot be read is left out. */
async function omittedDetails(session: Session): Promise<Map<string, string>> {
  const wanted = session.blocks.flatMap((block) => [
    ...(block.tool?.detailOmitted && !block.tool.detail
      ? [{ key: block.id, blockId: block.id, stepId: undefined }]
      : []),
    ...(block.agentRun?.steps ?? [])
      .filter((step) => step.detailOmitted && !step.detail)
      .map((step) => ({
        key: stepDetailKey(block.id, step.id),
        blockId: block.id,
        stepId: step.id,
      })),
  ]);
  const details = new Map<string, string>();
  for (let start = 0; start < wanted.length; start += DETAIL_READS) {
    const batch = wanted.slice(start, start + DETAIL_READS);
    const read = await Promise.all(
      batch.map(({ blockId, stepId }) =>
        loadToolDetail(session.id, blockId, stepId).catch(() => null),
      ),
    );
    read.forEach((detail, index) => {
      if (detail) details.set(batch[index].key, detail);
    });
  }
  return details;
}

/**
 * Saves a chat where the person says in the system's save dialog, which the
 * app opens itself, with the older messages of an Ante's chat that are not in
 * memory. Null when they close it. The app also hides passwords and
 * keys in the whole text before it is written.
 */
export async function exportChatAsMarkdown(
  session: Session,
  opts: { toolOutput: boolean },
): Promise<{ path: string; bytes: number } | null> {
  const whole = await loadWholeChat(session);
  const markdown = chatToMarkdown(whole, {
    toolOutput: opts.toolOutput,
    ...(opts.toolOutput ? { details: await omittedDetails(whole) } : {}),
  });
  return invoke("chat_export_markdown", {
    suggestedName: session.title,
    markdown,
  });
}

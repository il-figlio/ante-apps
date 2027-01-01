import { shownValue, visible } from "../../mobile/model/phoneToolApprovals";
import type { ApprovalToolRequest } from "./session";

/** What a small card can show whole. Anything longer is read in the conversation first. */
const CARD_ROWS = 9;
const CARD_COLUMNS = 40;

/**
 * The call as the owner reads it before allowing it: every argument, never shortened, with
 * characters that would hide or reorder text written out. A transcript title is not enough:
 * it keeps only the first line of a command ("Read a.txt" for a script that also deletes).
 */
export function approvalRequestText(request: ApprovalToolRequest, compact = false): string {
  const args = Object.entries(request.args).filter(([, value]) => value !== undefined);
  if (args.length === 1 && args[0][0] === "command") return shownValue(args[0][1], compact).text;
  // Later lines of a value are set in, so none of them reads as an argument of its own.
  return args
    .map(([name, value]) => {
      const { text, note } = shownValue(value, compact);
      return `${visible(name)}${note ? ` (${note})` : ""}: ${text}`.replace(/\n/g, "\n  ");
    })
    .join("\n");
}

/** Whether a small card may offer Allow: only when it can show the whole call. */
export function approvalFitsCard(request: ApprovalToolRequest | undefined): request is ApprovalToolRequest {
  if (!request?.tool.trim()) return false;
  const rows = `${request.tool}\n${approvalRequestText(request, true)}`
    .split("\n")
    .reduce((sum, line) => sum + Math.max(1, Math.ceil(line.length / CARD_COLUMNS)), 0);
  return rows <= CARD_ROWS + 1;
}

/**
 * The conversation is the last place a request can be answered, so it keeps an Allow for a call
 * the agent did not state in full. The button says so: this is allowing something unseen.
 */
export function allowLabel(request: ApprovalToolRequest | undefined): string {
  return request ? "Allow" : "Allow anyway";
}

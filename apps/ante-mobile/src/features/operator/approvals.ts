import type { ApprovalHost } from "./approvalHost";
import type { Approval } from "./operatorClient";

export const MAC_ONLY = "Decide this on your Mac";

/** Oldest first: a new request goes below the others and does not move one from under the finger. */
export const pending = (items: readonly Approval[]) =>
  items.filter((item) => item.status === "pending").sort((a, b) => a.requestedAt - b.requestedAt);

/** A shell call's command, as the phone shows it. */
function shellCommand({ workflow, content }: Pick<Approval, "content" | "workflow">) {
  const [tool, ...rows] = content?.rows ?? [];
  if (workflow !== "tool" || tool?.label !== "Tool" || tool.text !== "Bash") return null;
  // The agent chooses the names of arguments: only the exact one counts, not a "Command" beside it.
  const row = rows.find(({ label }) => /^command( \(1 of \d+\))?$/.test(label));
  return row?.text.trim() ? { text: row.text, part: row.label.slice("command".length) } : null;
}

/**
 * The reason iOS is given for the check. Its Face ID prompt doesn't show it (seen on iOS 27.2), so the request
 * itself on the card is what the person decides by; this is for the prompts that do. The desktop's summary names only a command's program ("Bash: git"), so a shell command is taken from what the phone
 * shows. A long one keeps its end too, where two that start alike differ.
 */
const asks = (verb: string, approval: Pick<Approval, "summary" | "content" | "workflow">) => {
  const command = shellCommand(approval);
  const words = (command?.text ?? approval.summary).replace(/\s+/g, " ").trim();
  const shown = [...words];
  const line = shown.length > 80 ? `${shown.slice(0, 49).join("")}…${shown.slice(-30).join("")}` : words;
  // "(1 of 3)": the command goes on in the rows after it.
  return words ? `${verb}: ${line}${command?.part ?? ""}` : `${verb} this request`;
};

/**
 * Approve and Deny show only for a pending approval the desktop lets the phone
 * decide, and whose content fits here: one marked "review on desktop" was too
 * large to show whole, so only the desktop decides it.
 */
export const showsDecideButtons = (approval: Approval) =>
  approval.status === "pending" &&
  approval.phoneMayDecide === true &&
  approval.content?.reviewOnDesktop !== true &&
  // A tool approval without its digest cannot name what it answers: decide it on the Mac.
  (approval.workflow !== "tool" || !!approval.digest);

/**
 * An older host leaves inputs out of any kind of request, an app action as much as a tool. So does what is
 * known of a host only from a saved copy: it may be an older one by now.
 */
const mayBeShortened = (host: ApprovalHost) => host.needsUpdate || !!host.checking;

/** Approve needs more than Deny: refusing a request that is not shown whole is safe, allowing it is not. */
export const showsApprove = (approval: Approval, host: ApprovalHost) =>
  showsDecideButtons(approval) && !approval.cut && !mayBeShortened(host);

const SHORTENED_ON_MAC = "This version of Ante Desktop can leave out part of a request, here and on the Mac.";

/** What stands where a button is missing: a short line and why. */
export function approvalNotice(approval: Approval, host: ApprovalHost): { title: string; reason: string } | null {
  if (showsApprove(approval, host)) return null;
  if (showsDecideButtons(approval)) {
    if (host.checking && mayBeShortened(host))
      return {
        title: host.box ? "Checking this Box" : "Checking Ante Desktop",
        reason: "The phone waits to hear from it before you can approve. You can still deny the request.",
      };
    // An older host's own notice comes first: updating it is what helps.
    if (approval.cut && !mayBeShortened(host))
      return {
        title: "This phone can’t show the whole request",
        reason: host.box
          ? "Part of it was left out here, so the phone won’t approve it. You can still deny it."
          : "Part of it was left out here, so the phone won’t approve it. Decide it on your Mac, or deny it here.",
      };
  }
  if (!host.box)
    return showsDecideButtons(approval)
      ? {
          title: "Update Ante Desktop to approve here",
          reason: `${SHORTENED_ON_MAC} Update it first, or deny the request here. If you decide on your Mac, check what it will do there first.`,
        }
      : { title: MAC_ONLY, reason: macOnlyReason(approval, mayBeShortened(host)) };
  if (host.needsUpdate)
    return {
      title: "Update this Box to approve here",
      reason: showsDecideButtons(approval)
        ? "This version of Ante Box can leave out part of a request, so the phone won’t approve it. You can still deny it."
        : "This version of Ante Box can leave out part of a request, so the phone won’t approve it. You can stop the turn in its conversation.",
    };
  return {
    title: "This phone can’t decide this",
    reason: "The Box doesn’t let this phone decide it. You can stop the turn in its conversation.",
  };
}

/** Whether a pending approval has passed its expiry on the desktop's clock (the phone's may differ). */
export const isExpired = (approval: Approval, now: number) =>
  approval.expiresAt !== undefined && now > approval.expiresAt;

/** Why the desktop sent only part of a request: it is too long, holds a secret, or could not be described. */
function incompleteReason(approval: Approval, shortened: boolean): string {
  // The desktop's mark for what it hid: "«redacted 40 chars»".
  const hidden = approval.content?.rows.some((row) => row.text.includes("«redacted "));
  const why = hidden
    ? "Part of it looks like a password or key, so it isn’t shown here."
    : "The phone wasn’t sent all of it.";
  if (shortened) return `${why} ${SHORTENED_ON_MAC} Update it first.`;
  return approval.workflow === "tool"
    ? `${why} Open its conversation on your Mac to read it in full and decide.`
    : `${why} Decide it on your Mac, in Ante’s Settings > Connections.`;
}

/** Why a pending approval is Mac-only. Hard limits are the usual reason. */
export function macOnlyReason(approval: Approval, shortened = false): string {
  // The desktop also withdraws `phoneMayDecide` from these, so what is missing is told first.
  const incomplete = approval.content?.reviewOnDesktop === true;
  if (approval.workflow === "tool" && incomplete) return incompleteReason(approval, shortened);
  if (approval.workflow === "tool" && !approval.phoneMayDecide)
    return "Tool requests here are decided on your Mac. The turn wasn’t started from a phone, the conversation has supervised access, a delegated agent is asking, or the phone that started it is no longer paired.";
  const action = approval.action.toLowerCase();
  if (/habit|soul|antes\.(create|update)/.test(action)) return "Souls and habits are changed on the desktop.";
  if (/automation|worktree/.test(action)) return "Running automations and habits happens on the desktop.";
  if (/full-?access|runtime|mode/.test(action)) return "Full access can only be granted on the desktop.";
  if (/push|pull-?request|\bpr\b|sync/.test(action)) return "Pushing, pull requests and sync happen on the desktop.";
  if (/delete|remove/.test(action)) return "Deleting happens on the desktop.";
  if (incomplete) return incompleteReason(approval, shortened);
  return "The desktop does not let the phone decide this.";
}

/** What to say when the host refuses a decision. A turn belongs to the phone that started it, whoever wrote last. */
export function decideErrorMessage(reason: unknown): string {
  const message = reason instanceof Error ? reason.message : String(reason);
  return /belongs to another device/i.test(message)
    ? "This request belongs to another paired phone, the one that started this work. Decide it there or on your Mac."
    : message;
}

export type Decision = "approve" | "deny";
export type DecideDeps = {
  /** Fails closed: anything but "passed" stops the decision. */
  authenticate: (reason: string) => Promise<"passed" | "cancelled" | "unavailable">;
  /** Asks the host what it is now: it may have changed since the request was shown. */
  checkHost: () => Promise<ApprovalHost>;
  decide: (id: string, decision: Decision, digest?: string) => Promise<unknown>;
};

/**
 * Decides an approval after Face ID. Returns "cancelled" when the person did
 * not pass (nothing is sent), "unavailable" when the phone has no biometrics
 * or passcode to check (nothing is sent: decide on the Mac), "refused" when
 * the phone may not decide it that way, else "done". A failed check of the host, or a failed send, throws.
 */
export async function decideWithAuth(
  approval: Approval,
  decision: Decision,
  host: ApprovalHost,
  deps: DecideDeps,
): Promise<"done" | "cancelled" | "refused" | "unavailable"> {
  if (!(decision === "deny" ? showsDecideButtons(approval) : showsApprove(approval, host))) return "refused";
  const verb = decision === "approve" ? "Approve" : "Deny";
  const outcome = await deps.authenticate(asks(verb, approval));
  if (outcome === "unavailable") return "unavailable";
  if (outcome !== "passed") return "cancelled";
  if (decision === "approve" && !showsApprove(approval, await deps.checkHost())) return "refused";
  // A tool approval names the exact request it answers; the desktop refuses a decision that does not match.
  if (approval.digest) await deps.decide(approval.id, decision, approval.digest);
  else await deps.decide(approval.id, decision);
  return "done";
}

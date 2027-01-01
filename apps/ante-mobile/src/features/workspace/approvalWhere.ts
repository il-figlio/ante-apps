// Pure, so lists and tests can use it without loading the app's native config.
export type ApprovalWhere = { route: "phone" | "desktop"; reason?: string };

/**
 * Who decides an approval a session raises. Either answer can say the desktop: the stage's own,
 * while it waits, and the workspace list's. The stage is worked out on the desktop from the
 * session's delegation, cap and pairing only, so it can say "phone" when the connection itself
 * (LAN, or the Operator link off) means the Mac decides; the list's answer knows the connection.
 * So the desktop wins whenever either says it, with the list's reason first, as it names the
 * cause, then the stage's.
 */
export function approvalWhere(session: {
  stage?: { name?: string; approval?: ApprovalWhere } | null;
  approvals?: ApprovalWhere;
  waiting?: string;
}): ApprovalWhere | undefined {
  const known = [session.approvals, session.stage?.approval].filter(
    (answer): answer is ApprovalWhere => !!answer && (answer.route === "phone" || answer.route === "desktop"),
  );
  if (known.length === 0) return undefined;
  const desktop = known.filter((answer) => answer.route === "desktop");
  const from = desktop.length > 0 ? desktop : known;
  const reason = from.find((answer) => typeof answer.reason === "string")?.reason;
  return { route: from[0].route, ...(reason !== undefined ? { reason } : {}) };
}

/**
 * An approval is waiting on the user now, as the desktop's catalog or the stage says. The desktop
 * gives the stage name `waiting_approval` to a plain question as well, which the phone can answer;
 * but it reports `waiting: "question"` only when no approval is pending, so that value rules it out.
 */
export function approvalPending(session: Parameters<typeof approvalWhere>[0]): boolean {
  if (session.waiting === "question") return false;
  return session.waiting === "approval" || session.stage?.name === "waiting_approval";
}

/**
 * The line that says an approval is waiting for the Mac and what to do about it: null unless one is
 * pending now and the phone cannot decide it. The reason is the desktop's, which names what is missing.
 */
export function desktopApprovalNote(session: Parameters<typeof approvalWhere>[0]): string | null {
  if (!approvalPending(session)) return null;
  const where = approvalWhere(session);
  return where?.route === "desktop" ? (where.reason ?? "Needs approval on the desktop") : null;
}

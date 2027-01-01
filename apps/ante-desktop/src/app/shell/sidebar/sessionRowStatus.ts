import {
  waitingLabel,
  type WaitingFor,
} from "../../../features/sessions/model/waitingFor";

/**
 * How a waiting chat's row says so. Without a known reason, as for a chat on
 * another machine, it says only that input is needed.
 */
export function waitingRow(waiting: WaitingFor | undefined): {
  label: string;
  text: string | undefined;
  /** Label and text in one, for tooltips and screen readers. */
  spoken: string;
} {
  const label = waitingLabel(waiting);
  const text = waiting?.text;
  return { label, text, spoken: text ? `${label}: ${text}` : label };
}

/** Whether a reply is still to come from every one of these chats. */
export function everyChatWorking(
  sessionIds: readonly string[],
  busyIds: ReadonlySet<string>,
  needsInputIds: ReadonlySet<string>,
): boolean {
  return (
    sessionIds.length > 0 &&
    sessionIds.every((id) => busyIds.has(id) && !needsInputIds.has(id))
  );
}

/** Pure model for `.ante/debt.json` (version 1). */

export type DebtStatus = "open" | "pending" | "resolved";

export type DebtItem = {
  id: string;
  title: string;
  detail: string;
  status: DebtStatus;
  area: string;
  source: string;
  createdAt: string;
  updatedAt: string;
  resolution: string;
};

export type DebtLog = { version: 1; items: DebtItem[] };

export const DEBT_PATH = ".ante/debt.json";
export const EMPTY_DEBT: DebtLog = { version: 1, items: [] };

const STATUSES: DebtStatus[] = ["open", "pending", "resolved"];
const str = (v: unknown): string => (typeof v === "string" ? v : "");

export function todayIso(now: Date = new Date()): string {
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${now.getFullYear()}-${m}-${d}`;
}

/** Parses file text. Empty or missing text is an empty log; bad JSON throws. */
export function parseDebt(text: string | null | undefined): DebtLog {
  if (!text || !text.trim()) return { version: 1, items: [] };
  const raw: unknown = JSON.parse(text);
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    throw new Error("debt.json must be an object.");
  const record = raw as Record<string, unknown>;
  if (record.version !== 1)
    throw new Error(`Unsupported debt.json version: ${String(record.version)}`);
  if (!Array.isArray(record.items))
    throw new Error("debt.json needs an items array.");
  const seen = new Set<string>();
  const items: DebtItem[] = [];
  for (const entry of record.items) {
    if (!entry || typeof entry !== "object") continue;
    const e = entry as Record<string, unknown>;
    const id = str(e.id).trim();
    const title = str(e.title).trim();
    if (!id || !title || seen.has(id)) continue;
    seen.add(id);
    items.push({
      id,
      title,
      detail: str(e.detail),
      status: STATUSES.includes(e.status as DebtStatus)
        ? (e.status as DebtStatus)
        : "open",
      area: str(e.area),
      source: str(e.source),
      createdAt: str(e.createdAt),
      updatedAt: str(e.updatedAt),
      resolution: str(e.resolution),
    });
  }
  return { version: 1, items };
}

export function serializeDebt(log: DebtLog): string {
  return `${JSON.stringify(log, null, 2)}\n`;
}

export function nextDebtId(items: readonly DebtItem[]): string {
  let max = 0;
  for (const item of items) {
    const match = /^D-(\d+)$/.exec(item.id);
    if (match) max = Math.max(max, Number(match[1]));
  }
  return `D-${String(max + 1).padStart(3, "0")}`;
}

export function addDebt(
  log: DebtLog,
  input: {
    title: string;
    detail?: string;
    area?: string;
    source?: string;
  },
  now: Date = new Date(),
): DebtLog {
  const title = input.title.trim();
  if (!title) throw new Error("Debt needs a title.");
  const date = todayIso(now);
  const item: DebtItem = {
    id: nextDebtId(log.items),
    title,
    detail: input.detail?.trim() ?? "",
    status: "open",
    area: input.area?.trim() ?? "",
    source: input.source?.trim() ?? "",
    createdAt: date,
    updatedAt: date,
    resolution: "",
  };
  return { version: 1, items: [...log.items, item] };
}

export function setDebtStatus(
  log: DebtLog,
  id: string,
  status: DebtStatus,
  resolution?: string,
  now: Date = new Date(),
): DebtLog {
  return {
    version: 1,
    items: log.items.map((item) =>
      item.id === id
        ? {
            ...item,
            status,
            resolution:
              status === "open"
                ? ""
                : resolution !== undefined
                  ? resolution.trim()
                  : item.resolution,
            updatedAt: todayIso(now),
          }
        : item,
    ),
  };
}

/** Open and pending first, resolved last; stable by id within a group. */
export function sortDebt(items: readonly DebtItem[]): DebtItem[] {
  const rank = (s: DebtStatus) => (s === "resolved" ? 1 : 0);
  return [...items].sort(
    (a, b) => rank(a.status) - rank(b.status) || a.id.localeCompare(b.id),
  );
}

export function unresolvedCount(items: readonly DebtItem[]): number {
  return items.filter((i) => i.status !== "resolved").length;
}

export type DebtMutation =
  | {
      type: "add";
      input: { title: string; detail?: string; area?: string; source?: string };
    }
  | { type: "status"; id: string; status: DebtStatus; resolution?: string };

/**
 * Applies one user change to the log as it is on disk right now. Items are
 * matched by id and a new item takes the next id of the fresh content, so
 * entries an agent added since the panel loaded survive the write.
 */
export function applyDebtMutation(
  fresh: DebtLog,
  mutation: DebtMutation,
  now: Date = new Date(),
): DebtLog {
  if (mutation.type === "add") return addDebt(fresh, mutation.input, now);
  return setDebtStatus(
    fresh,
    mutation.id,
    mutation.status,
    mutation.resolution,
    now,
  );
}

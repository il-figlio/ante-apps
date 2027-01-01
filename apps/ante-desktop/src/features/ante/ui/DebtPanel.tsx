import { keptDraft, useKeptDraft } from "../../../shared/lib/keptDraft";
import { useCallback, useEffect, useRef, useState } from "react";
import { loadDebt, mutateDebt } from "../debt/debtStore";
import {
  sortDebt,
  unresolvedCount,
  EMPTY_DEBT,
  type DebtLog,
  type DebtMutation,
  type DebtStatus,
} from "../debt/debtModel";
import { inputClass, MicroLabel, Pill, SmallButton } from "./primitives";

const DEBT_CHANGED = "ante-debt-changed";

/** Debt log for the open project, backed by `.ante/debt.json`. */
export function useDebtLog(root: string | undefined) {
  const [log, setLog] = useState<DebtLog>(EMPTY_DEBT);
  const [readError, setReadError] = useState<string | null>(null);
  const [writeError, setWriteError] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);

  const reload = useCallback(async () => {
    if (!root) return;
    try {
      setLog(await loadDebt(root));
      setReadError(null);
    } catch (e) {
      setReadError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoaded(true);
    }
  }, [root]);

  useEffect(() => {
    setLoaded(false);
    setLog(EMPTY_DEBT);
    setWriteError(null);
    void reload();
  }, [reload]);

  useEffect(() => {
    const onChanged = (event: Event) => {
      if ((event as CustomEvent<string>).detail === root) void reload();
    };
    window.addEventListener(DEBT_CHANGED, onChanged);
    return () => window.removeEventListener(DEBT_CHANGED, onChanged);
  }, [root, reload]);

  // A failed read means the file may hold content we could not parse, so
  // every write is blocked until a read succeeds.
  const blocked = readError !== null;
  const error = readError ?? writeError;

  const update = useCallback(
    /** False when it was not written. */
    async (mutation: DebtMutation): Promise<boolean> => {
      if (!root || blocked) return false;
      try {
        // Re-read, apply to the fresh content, write: keeps agent additions.
        setLog(await mutateDebt(root, mutation));
        window.dispatchEvent(new CustomEvent(DEBT_CHANGED, { detail: root }));
        setWriteError(null);
        return true;
      } catch (e) {
        setWriteError(e instanceof Error ? e.message : String(e));
        void reload();
        return false;
      }
    },
    [root, blocked, reload],
  );

  return { log, error, blocked, loaded, reload, update };
}

/** The tab label with its count: "Debt 4". */
export function debtTabLabel(log: DebtLog): string {
  const n = unresolvedCount(log.items);
  return n ? `Debt ${n}` : "Debt";
}

export function DebtTabLabel({ root }: { root: string | undefined }) {
  const { log } = useDebtLog(root);
  return (
    <span className="block truncate leading-label">{debtTabLabel(log)}</span>
  );
}

const NO_RESOLUTIONS: Record<string, string> = {};
const EMPTY_ENTRY = { title: "", detail: "", area: "" };

export function DebtPanel({ root }: { root: string | undefined }) {
  const { log, error, blocked, loaded, update } = useDebtLog(root);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [resolving, setResolving] = useState<string | null>(null);
  // By item: what is written for one is not the answer to another.
  const [resolutions, setResolutions] = useKeptDraft(`debt-resolution:${root ?? ""}`, NO_RESOLUTIONS);
  // Kept when the panel closes, and cleared once it is in the log.
  const [draft, setDraft] = useKeptDraft(`debt:${root ?? ""}`, EMPTY_ENTRY);
  const [logging, setLogging] = useState(draft !== EMPTY_ENTRY);

  const rootNow = useRef(root);
  rootNow.current = root;

  if (!root)
    return (
      <p className="px-3 py-2 text-[12px] text-content/50">No project folder</p>
    );

  const items = sortDebt(log.items);
  const submit = () => {
    if (!draft.title.trim()) return;
    if (blocked) return;
    void update({ type: "add", input: { ...draft, source: "manual" } }).then((added) => {
      if (!added) return;
      // What was typed while it was being written is another entry, and its form stays.
      const now = keptDraft(`debt:${root}`);
      setDraft((current) => (current === draft ? EMPTY_ENTRY : current));
      if ((!now || now === draft) && rootNow.current === root) setLogging(false);
    });
  };
  const setStatus = (id: string, status: DebtStatus, note?: string) => {
    if (blocked) return;
    void update({ type: "status", id, status, resolution: note }).then((written) => {
      if (!written) return;
      if (note === undefined) return;
      const now = keptDraft<Record<string, string>>(`debt-resolution:${root}`)?.[id];
      if (!now || now === note) setResolving((current) => (current === id ? null : current));
      setResolutions((current) => (current[id] === note ? { ...current, [id]: "" } : current));
    });
  };

  return (
    <div
      role="tabpanel"
      aria-label="Debt"
      className="flex min-h-0 flex-1 flex-col overflow-y-auto"
    >
      <div className="flex items-center justify-between px-3 py-2">
        <MicroLabel>
          Debt log · {unresolvedCount(log.items)} unresolved
        </MicroLabel>
        <SmallButton disabled={blocked} onClick={() => setLogging((v) => !v)}>
          Log debt
        </SmallButton>
      </div>
      {error ? (
        <p className="px-3 pb-2 text-[12px] text-content/60">{error}</p>
      ) : null}
      {logging ? (
        <div className="flex flex-col gap-2 border-y border-stroke px-3 py-3">
          <input
            className={inputClass}
            placeholder="What is the debt?"
            aria-label="Title"
            value={draft.title}
            onChange={(e) => setDraft({ ...draft, title: e.target.value })}
          />
          <textarea
            className={inputClass}
            rows={3}
            placeholder="Detail (optional)"
            aria-label="Detail"
            value={draft.detail}
            onChange={(e) => setDraft({ ...draft, detail: e.target.value })}
          />
          <input
            className={inputClass}
            placeholder="Area, e.g. runner"
            aria-label="Area"
            value={draft.area}
            onChange={(e) => setDraft({ ...draft, area: e.target.value })}
          />
          <div className="flex gap-2">
            <SmallButton
              onClick={submit}
              disabled={blocked || !draft.title.trim()}
            >
              Add
            </SmallButton>
            <SmallButton
              onClick={() => {
                setDraft(EMPTY_ENTRY);
                setLogging(false);
              }}
            >
              Cancel
            </SmallButton>
          </div>
        </div>
      ) : null}
      {loaded && items.length === 0 && !error ? (
        <p className="px-3 py-6 text-center text-[12px] text-content/55">
          No debt logged for this project.
        </p>
      ) : null}
      <ul>
        {items.map((item) => {
          const open = expanded === item.id;
          return (
            <li key={item.id} className="border-t border-stroke">
              <button
                type="button"
                aria-expanded={open}
                onClick={() => setExpanded(open ? null : item.id)}
                className={`flex w-full flex-col gap-1 px-3 py-2.5 text-left hover:bg-content/5 ${
                  item.status === "resolved" ? "opacity-55" : ""
                }`}
              >
                <span className="flex items-center gap-2">
                  <span className="font-mono text-[11px] text-content/45">
                    {item.id}
                  </span>
                  <Pill>{item.status}</Pill>
                </span>
                <span className="text-[12px] leading-4.5 text-content">
                  {item.title}
                </span>
                {item.area || item.source ? (
                  <span className="flex gap-2 text-[11px] text-content/40">
                    {item.area ? <span>{item.area}</span> : null}
                    {item.source ? (
                      <span className="truncate">{item.source}</span>
                    ) : null}
                  </span>
                ) : null}
              </button>
              {open ? (
                <div className="flex flex-col gap-2 px-3 pb-3 text-[12px] leading-4.5 text-content/70">
                  {item.detail ? <p>{item.detail}</p> : null}
                  {item.resolution ? (
                    <p>
                      <MicroLabel>Resolution</MicroLabel>
                      <br />
                      {item.resolution}
                    </p>
                  ) : null}
                  <p className="text-[11px] text-content/40">
                    Logged {item.createdAt} · updated {item.updatedAt}
                  </p>
                  {resolving === item.id ? (
                    <div className="flex gap-2">
                      <input
                        className={inputClass}
                        autoFocus
                        placeholder="How was it resolved?"
                        aria-label="Resolution"
                        value={resolutions[item.id] ?? ""}
                        onChange={(e) => setResolutions((current) => ({ ...current, [item.id]: e.target.value }))}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" && resolutions[item.id]?.trim())
                            setStatus(item.id, "resolved", resolutions[item.id]);
                        }}
                      />
                      <SmallButton
                        disabled={blocked || !resolutions[item.id]?.trim()}
                        onClick={() =>
                          setStatus(item.id, "resolved", resolutions[item.id])
                        }
                      >
                        Resolve
                      </SmallButton>
                    </div>
                  ) : (
                    <div className="flex gap-2">
                      {item.status !== "pending" &&
                      item.status !== "resolved" ? (
                        <SmallButton
                          disabled={blocked}
                          onClick={() => setStatus(item.id, "pending")}
                        >
                          Mark pending
                        </SmallButton>
                      ) : null}
                      {item.status !== "resolved" ? (
                        <SmallButton
                          disabled={blocked}
                          onClick={() => setResolving(item.id)}
                        >
                          Mark resolved
                        </SmallButton>
                      ) : null}
                      {item.status !== "open" ? (
                        <SmallButton
                          disabled={blocked}
                          onClick={() => setStatus(item.id, "open")}
                        >
                          Reopen
                        </SmallButton>
                      ) : null}
                    </div>
                  )}
                </div>
              ) : null}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

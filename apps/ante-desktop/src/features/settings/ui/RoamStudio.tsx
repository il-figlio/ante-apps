import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  Check,
  Clock,
  Sparkles,
  Undo2,
  X,
  type IconComponent,
} from "../../../shared/ui/icons";
import { looksLikeProject } from "../../projects/model/recents";
import { runAnteLayoutPrompt } from "../../../integrations/harness";
import {
  readRoamSnapshot,
  roamChanges,
  ROAM_DEFAULTS,
  saveRoamAppearance,
  useRoamSnapshot,
  validRoamPatch,
  type RoamAppearance,
  type RoamSnapshot,
} from "../model/roamAppearance";
import type { RoamEntry } from "../model/roamEntry";
import { matchRoamRequest } from "../model/roamPhrases";
import {
  layoutPrompt,
  MAX_ROAM_REQUEST,
  parseRoamProposal,
  roamGuidance,
  ROAM_EXAMPLES,
} from "../model/roamProposal";

type View =
  | { kind: "ask"; request: string }
  | { kind: "history" }
  | {
      kind: "preview";
      next: RoamAppearance;
      request?: string;
      original?: boolean;
    }
  | { kind: "saved"; reverted: boolean };

type Panel = { view: View; base: RoamSnapshot["raw"]; project: string };

/** The saved values are always the fallback. A different window, project
 * or workspace layout invalidates any unapproved preview before paint. */
export function useRoamStudio(enabled: boolean, project: string) {
  const saved = useRoamSnapshot(enabled);
  const [panel, setPanel] = useState<Panel | null>(null);
  const [error, setError] = useState("");
  const [focus, setFocus] = useState(0);
  const returnTo = useRef<HTMLElement | null>(null);
  const current = enabled && panel?.project === project;
  const stale = current && panel.base !== saved.raw;
  const view = current && !stale ? panel.view : null;

  const close = useCallback(() => {
    setPanel(null);
    setError("");
    returnTo.current = null;
  }, []);
  useEffect(() => {
    if (!enabled || (panel && !current)) close();
  }, [enabled, current, close, panel]);

  const dismiss = useCallback(() => {
    const target = returnTo.current;
    close();
    if (target?.isConnected) target.focus({ preventScroll: true });
  }, [close]);

  const show = useCallback(
    (view: View, base = saved.raw) => {
      if (
        document.activeElement instanceof HTMLElement &&
        !document.activeElement.closest(".roam-studio")
      ) {
        returnTo.current = document.activeElement;
      }
      setError("");
      setPanel({ view, base, project });
      setFocus((n) => n + 1);
    },
    [saved.raw, project],
  );
  const entry = useMemo<RoamEntry | null>(
    () =>
      enabled
        ? {
            fromChat: (request) => {
              const command = request.trim().toLowerCase();
              if (command === "history") return show({ kind: "history" });
              if (command === "reset")
                return show({ kind: "preview", next: ROAM_DEFAULTS });
              if (command === "undo" || command === "revert") {
                const previous = saved.history[0];
                return show(
                  previous
                    ? { kind: "preview", next: previous.layout }
                    : { kind: "history" },
                );
              }
              const patch = matchRoamRequest(request, saved.layout);
              show(
                patch
                  ? {
                      kind: "preview",
                      next: { ...saved.layout, ...patch },
                      request,
                    }
                  : { kind: "ask", request },
              );
            },
            ask: (request = "") => show({ kind: "ask", request }),
            history: () => show({ kind: "history" }),
            preview: (next) => show({ kind: "preview", next }),
          }
        : null,
    [enabled, show, saved],
  );

  const commit = (next: RoamAppearance, reverted = false) => {
    if (!panel || !current || stale) return;
    const result = saveRoamAppearance(next, panel.base);
    if (result === "saved")
      show({ kind: "saved", reverted }, readRoamSnapshot().raw);
    else if (result === "unchanged") close();
    else
      setError(
        result === "stale"
          ? "The layout changed. Review it again."
          : "Couldn’t save. Try again or discard.",
      );
  };
  const layout =
    view?.kind === "preview" && !view.original ? view.next : saved.layout;
  const bar =
    entry && panel && current ? (
      <ReviewBar
        project={project}
        view={view}
        saved={saved}
        focus={focus}
        close={dismiss}
        entry={entry}
        error={error}
        commit={commit}
        preview={(next, request) =>
          setPanel((latest) =>
            latest === panel
              ? { ...panel, view: { kind: "preview", next, request } }
              : latest,
          )
        }
        compare={() =>
          setPanel((old) =>
            old?.view.kind === "preview"
              ? { ...old, view: { ...old.view, original: !old.view.original } }
              : old,
          )
        }
      />
    ) : null;
  return { layout, entry, bar };
}

function Heading({
  icon: Icon = Sparkles,
  children,
}: {
  icon?: IconComponent;
  children: React.ReactNode;
}) {
  return (
    <strong className="roam-studio-heading">
      <Icon aria-hidden />
      {children}
    </strong>
  );
}

type ReviewProps = {
  project: string;
  view: View | null;
  saved: RoamSnapshot;
  focus: number;
  entry: RoamEntry;
  close: () => void;
  preview: (next: RoamAppearance, request?: string) => void;
  compare: () => void;
  commit: (next: RoamAppearance, reverted?: boolean) => void;
  error: string;
};

function ReviewBar({
  project,
  view,
  saved,
  focus,
  entry,
  close,
  preview,
  compare,
  commit,
  error,
}: ReviewProps) {
  const host = useRef<HTMLElement>(null);
  const lastFocus = useRef<number | undefined>(undefined);

  // The collapsed sidebar is a portal on the body. Keep its top edge below
  // the review controls, including when a long list of changes wraps.
  useLayoutEffect(() => {
    const bar = host.current;
    if (!bar) return;
    const style = bar.ownerDocument.body.style;
    const position = () => {
      style.setProperty(
        "--roam-review-bottom",
        Math.ceil(bar.getBoundingClientRect().bottom) + 6 + "px",
      );
    };
    position();
    const observer = new ResizeObserver(position);
    observer.observe(bar);
    return () => {
      observer.disconnect();
      style.removeProperty("--roam-review-bottom");
    };
  }, []);
  useLayoutEffect(() => {
    // A suggestion may arrive while the user is typing elsewhere. Only
    // explicit navigation can pull focus away from the chat or editor.
    const bar = host.current;
    if (!bar) return;
    const doc = bar.ownerDocument;
    const requested = lastFocus.current !== focus;
    lastFocus.current = focus;
    if (
      !requested &&
      doc.activeElement !== doc.body &&
      !bar.contains(doc.activeElement)
    )
      return;
    const target = bar.querySelector<HTMLElement>("input,[data-initial]");
    target?.focus({ preventScroll: true });
  }, [focus, view?.kind]);
  const changes =
    view?.kind === "preview" ? roamChanges(saved.layout, view.next) : [];
  return (
    <section
      className="roam-studio"
      data-step={view?.kind ?? "stale"}
      aria-label="Roam layout"
      ref={host}
      onClickCapture={(event) => {
        if (event.target instanceof Element)
          event.target.closest("button")?.focus({ preventScroll: true });
      }}
      onKeyDown={(event) => {
        if (
          event.key !== "Escape" ||
          event.nativeEvent.isComposing ||
          event.defaultPrevented
        )
          return;
        event.preventDefault();
        event.stopPropagation();
        close();
      }}
    >
      {!view ? (
        <>
          <Heading>Layout changed elsewhere</Heading>
          <span role="status">The previous review expired.</span>
          <button type="button" data-initial onClick={() => entry.ask()}>
            Start again
          </button>
        </>
      ) : view.kind === "ask" ? (
        <Request
          key={focus}
          initial={view.request}
          current={saved.layout}
          preview={preview}
        />
      ) : view.kind === "history" ? (
        <History saved={saved} onPreview={entry.preview} />
      ) : view.kind === "preview" ? (
        <>
          <Heading>{view.original ? "Original" : "Preview"}</Heading>
          <div className="roam-diffs" role="status">
            {changes.map((diff) => (
              <span key={diff.key}>
                {diff.label} <s>{diff.before}</s> → <b>{diff.after}</b>
              </span>
            ))}
            {changes.some((diff) => diff.key === "pin") &&
              view.next.pin === "files" &&
              !looksLikeProject(project) && (
                <span>Go to file appears in a project.</span>
              )}
            {!changes.length && <span>Already using this layout.</span>}
          </div>
          <div className="roam-studio-actions">
            {view.request !== undefined ? (
              <button type="button" onClick={() => entry.ask(view.request)}>
                Edit
              </button>
            ) : (
              saved.history.length > 0 && (
                <button type="button" onClick={entry.history}>
                  History
                </button>
              )
            )}
            {!!changes.length && (
              <button
                type="button"
                aria-pressed={!!view.original}
                onClick={compare}
              >
                {view.original ? "Show preview" : "Compare"}
              </button>
            )}
            <button type="button" data-initial onClick={close}>
              Discard
            </button>
            {!!changes.length && (
              <button
                type="button"
                className="roam-keep"
                disabled={view.original}
                onClick={() => commit(view.next)}
              >
                Keep
              </button>
            )}
          </div>
        </>
      ) : (
        <>
          <Heading icon={Check}>
            {view.reverted ? "Layout reverted" : "Layout saved"}
          </Heading>
          <span role="status">Roam on this Mac</span>
          <div className="roam-studio-actions">
            <button type="button" onClick={entry.history}>
              History
            </button>
            {saved.history[0] && (
              <button
                type="button"
                onClick={() => commit(saved.history[0].layout, !view.reverted)}
              >
                <Undo2 aria-hidden />
                {view.reverted ? "Redo" : "Revert"}
              </button>
            )}
          </div>
        </>
      )}
      {view?.kind !== "preview" && (
        <button
          type="button"
          className="roam-close"
          aria-label="Close layout editor"
          data-initial
          onClick={close}
        >
          <X aria-hidden />
        </button>
      )}
      {error && <span role="alert">{error}</span>}
    </section>
  );
}

function Request({
  initial,
  current,
  preview,
}: {
  initial: string;
  current: RoamAppearance;
  preview: ReviewProps["preview"];
}) {
  const [text, setText] = useState(() => initial.replace(/[\r\n]+/g, " "));
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const whenActive = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => whenActive.current?.abort(), []);
  const request = text.trim();
  const local = matchRoamRequest(request, current);
  const long = request.length > MAX_ROAM_REQUEST;
  const guidance = long || local ? null : roamGuidance(request);
  const examples = guidance
    ? ["Reading layout", "Code review layout", "Writing layout"]
    : ROAM_EXAMPLES;
  const propose = (patch: Partial<RoamAppearance> | null, words: string) => {
    if (!validRoamPatch(patch)) {
      setError("Try a layout change such as larger text or a wider chat.");
      return;
    }
    const next = { ...current, ...patch };
    if (!roamChanges(current, next).length) {
      setError("You’re already using those settings.");
      return;
    }
    preview(next, words);
  };
  const ask = async () => {
    if (!request || long || guidance || whenActive.current) return;
    if (local) {
      propose(local, request);
      return;
    }
    const ac = new AbortController();
    whenActive.current = ac;
    input.current?.focus({ preventScroll: true });
    setBusy(true);
    setError("");
    try {
      const reply = await runAnteLayoutPrompt({
        prompt: layoutPrompt(request, current),
        signal: ac.signal,
      });
      if (!ac.signal.aborted) propose(parseRoamProposal(reply), request);
    } catch {
      if (!ac.signal.aborted)
        setError("Ante couldn’t suggest a layout. Try an offline example.");
    } finally {
      if (!ac.signal.aborted) {
        whenActive.current = null;
        setBusy(false);
      }
    }
  };
  return (
    <form
      className="roam-request"
      onSubmit={(event) => {
        event.preventDefault();
        void ask();
      }}
    >
      <Heading>Customize Roam</Heading>
      <input
        ref={input}
        aria-label="Describe your layout"
        value={text}
        readOnly={busy}
        autoComplete="off"
        onChange={(event) => {
          setText(event.target.value);
          setError("");
        }}
        placeholder="What would you change?"
      />
      <button
        type="submit"
        className="roam-keep"
        disabled={busy || !request || long || !!guidance}
      >
        {busy ? "Asking…" : local ? "Preview" : "Ask Ante"}
      </button>
      <div className="roam-guidance">
        {long ? (
          <span role="alert">
            Limit your request to {MAX_ROAM_REQUEST} characters.
          </span>
        ) : error ? (
          <span role="alert">{error}</span>
        ) : guidance ? (
          <span role="status">{guidance}</span>
        ) : request ? (
          <span role="status">
            {local
              ? "On this Mac · No model needed"
              : "Ante default · Sends this request and the current layout"}
          </span>
        ) : null}
        {(!request || !!error || !!guidance) && (
          <div className="roam-examples" aria-label="Offline examples">
            {examples.map((example) => (
              <button
                key={example}
                type="button"
                onClick={() => {
                  setText(example);
                  setError("");
                  propose(matchRoamRequest(example, current), example);
                }}
              >
                {example}
              </button>
            ))}
          </div>
        )}
      </div>
    </form>
  );
}

function History({
  saved,
  onPreview,
}: {
  saved: RoamSnapshot;
  onPreview: (next: RoamAppearance) => void;
}) {
  return (
    <div className="roam-versions">
      <Heading icon={Clock}>Layout history</Heading>
      <div
        className="roam-history-list"
        role="list"
        aria-label="Previous layouts"
      >
        {saved.history.map(({ at, layout }, i) => {
          const changes = roamChanges(saved.layout, layout);
          const same = changes.length === 0;
          return (
            <div key={i} role="listitem">
              <span>
                {i === 0
                  ? "Previous"
                  : new Date(at).toLocaleString(undefined, {
                      month: "short",
                      day: "numeric",
                      hour: "numeric",
                      minute: "2-digit",
                    })}
              </span>
              <span>
                {same
                  ? "Matches the current layout"
                  : changes
                      .map((diff) => diff.label + " · " + diff.after)
                      .join(", ")}
              </span>
              <button
                type="button"
                disabled={same}
                onClick={() => onPreview(layout)}
              >
                {same ? "Current" : "Preview"}
              </button>
            </div>
          );
        })}
        {!saved.history.length && <span>No previous layouts yet.</span>}
      </div>
      <button
        type="button"
        disabled={!roamChanges(saved.layout, ROAM_DEFAULTS).length}
        onClick={() => onPreview(ROAM_DEFAULTS)}
      >
        Preview defaults
      </button>
    </div>
  );
}

import type { ReactNode } from "react";
import { projectName } from "../../../shared/lib/paths";
import {
  Chatting,
  CheckCircle,
  CircleAlert,
  CircleDashed,
  CircleX,
  Clock,
  ExternalLink,
  File,
  Globe,
  Loader,
} from "../../../shared/ui/icons";
import { ArtifactIcon } from "../../artifacts/ui/ArtifactCard";
import type { SessionOutputs } from "../../sessions/model/sessionLineage";
import {
  sessionDisplayTitle,
  type AnteSpawnedSession,
} from "../../sessions/model/session";
import { HarnessIcon } from "../../sessions/ui/HarnessIcon";
import type {
  LaunchedSessionState,
  LaunchedSessionView,
} from "../model/anteSpawnedSessions";

const STATUS: Record<LaunchedSessionState, { label: string; icon: ReactNode }> =
  {
    working: {
      label: "Working",
      icon: (
        <Loader
          className="size-4 shrink-0 animate-spin text-content/55 motion-reduce:animate-none"
          strokeWidth={1.75}
        />
      ),
    },
    input: {
      label: "Needs input",
      icon: (
        <Clock className="size-4 shrink-0 text-amber-400" strokeWidth={1.75} />
      ),
    },
    draft: {
      label: "Draft",
      icon: (
        <CircleDashed
          className="size-4 shrink-0 text-content/45"
          strokeWidth={1.75}
        />
      ),
    },
    failed: {
      label: "Failed",
      icon: (
        <CircleAlert
          className="size-4 shrink-0 text-red-400"
          strokeWidth={1.75}
        />
      ),
    },
    stopped: {
      label: "Stopped",
      icon: (
        <CircleX
          className="size-4 shrink-0 text-content/45"
          strokeWidth={1.75}
        />
      ),
    },
    done: {
      label: "Done",
      icon: (
        <CheckCircle
          className="size-4 shrink-0 text-emerald-400/90"
          strokeWidth={1.75}
        />
      ),
    },
  };

/** Files shown on the card before "+N". */
export const CARD_FILES_SHOWN = 3;

const CHIP =
  "flex min-w-0 max-w-[12rem] items-center gap-1 rounded-full border border-content/10 bg-content/5 px-2 py-0.5 text-[12px] text-content/70 transition-colors hover:border-content/20 hover:bg-content/10 hover:text-content focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent disabled:opacity-60";

function baseName(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() ?? path;
}

/**
 * A session the Ante started, as a line under its reply like an artifact:
 * a spinner while it works, a check once it is done, and the project it runs
 * in. Without `view` (a window that does not track sessions) it shows no
 * status. Below it, what the session produced: its artifacts, its preview,
 * up to three files and a way into the session itself. Each is its own
 * button, never nested in the card's.
 */
export function LaunchedSessionCard({
  launch,
  view,
  open = false,
  onOpen,
  onOpenArtifact,
  onOpenFile,
  onOpenPreview,
  onOpenInWorkspace,
}: {
  launch: AnteSpawnedSession;
  view?: LaunchedSessionView;
  /** Shown in the sidebar right now. */
  open?: boolean;
  onOpen?: () => void;
  onOpenArtifact?: (id: string) => void;
  onOpenFile?: (path: string) => void;
  onOpenPreview?: (url: string) => void;
  /** "Open session": leaves the agent view for the session in the workspace. */
  onOpenInWorkspace?: () => void;
}) {
  const title = sessionDisplayTitle(
    view?.title ?? launch.title,
    launch.harness,
  );
  const status = view ? STATUS[view.state] : undefined;
  const card = (
    <button
      type="button"
      data-launched-session={launch.sessionId}
      data-state={view?.state}
      aria-label={`Open session ${title}${status ? `, ${status.label.toLowerCase()}` : ""}`}
      aria-pressed={open}
      title={status?.label}
      onClick={onOpen}
      disabled={!onOpen}
      className={`flex w-fit max-w-[min(24rem,100%)] min-w-0 items-center gap-2.5 rounded-xl border py-1.5 pr-1.5 pl-3 text-left font-sans transition-colors hover:border-content/20 hover:bg-content/5 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent disabled:opacity-60 ${open ? "border-content/20 bg-content/5" : "border-content/10"}`}
    >
      {status?.icon ?? (
        <Chatting
          className="size-4 shrink-0 text-content/45"
          strokeWidth={1.75}
        />
      )}
      <span className="min-w-0 truncate text-[13px] text-content">{title}</span>
      {/* Squeezed, the title gives way first and the project after it. */}
      <span
        className="flex min-w-0 max-w-[45%] shrink-0 items-center gap-1 rounded-full border border-content/10 bg-content/5 px-2 py-0.5 text-[12px] text-content/65"
        title={launch.cwd}
      >
        <HarnessIcon harness={launch.harness} className="size-3.5 shrink-0" />
        <span className="min-w-0 truncate">{projectName(launch.cwd)}</span>
      </span>
    </button>
  );
  const outputs = view?.outputs;
  const row = outputsRow({
    outputs,
    title,
    onOpenArtifact,
    onOpenFile,
    onOpenPreview,
    onOpenInWorkspace,
  });
  if (!row) return card;
  return (
    <div
      data-launched-session-card={launch.sessionId}
      className="flex w-fit max-w-[min(24rem,100%)] min-w-0 flex-col gap-1.5"
    >
      {card}
      {row}
    </div>
  );
}

function outputsRow({
  outputs,
  title,
  onOpenArtifact,
  onOpenFile,
  onOpenPreview,
  onOpenInWorkspace,
}: {
  outputs?: SessionOutputs;
  title: string;
  onOpenArtifact?: (id: string) => void;
  onOpenFile?: (path: string) => void;
  onOpenPreview?: (url: string) => void;
  onOpenInWorkspace?: () => void;
}): ReactNode {
  const artifacts = outputs?.artifacts ?? [];
  const files = outputs?.files ?? [];
  const preview = outputs?.preview;
  if (!artifacts.length && !files.length && !preview && !onOpenInWorkspace)
    return null;
  const shown = files.slice(0, CARD_FILES_SHOWN);
  const more = files.length - shown.length;
  return (
    <div
      data-launched-outputs
      role="group"
      aria-label={`What ${title} produced`}
      className="flex min-w-0 flex-wrap items-center gap-1.5 pl-1 font-sans"
    >
      {artifacts.map((artifact) => (
        <button
          key={artifact.id}
          type="button"
          data-output-artifact={artifact.id}
          className={CHIP}
          title={artifact.title}
          aria-label={`Open ${artifact.title}`}
          disabled={!onOpenArtifact}
          onClick={() => onOpenArtifact?.(artifact.id)}
        >
          <ArtifactIcon kind={artifact.kind} className="size-3.5 shrink-0" />
          <span className="min-w-0 truncate">{artifact.title}</span>
        </button>
      ))}
      {preview ? (
        <button
          type="button"
          data-output-preview={preview.url}
          className={CHIP}
          title={preview.url}
          aria-label={`Open preview ${preview.url}`}
          disabled={!onOpenPreview}
          onClick={() => onOpenPreview?.(preview.url)}
        >
          <Globe className="size-3.5 shrink-0" strokeWidth={1.75} />
          <span>Preview</span>
        </button>
      ) : null}
      {shown.map((file) => (
        <button
          key={file.path}
          type="button"
          data-output-file={file.path}
          data-kind={file.kind}
          className={CHIP}
          title={file.path}
          aria-label={`Open ${file.path}`}
          disabled={!onOpenFile}
          onClick={() => onOpenFile?.(file.path)}
        >
          <File className="size-3.5 shrink-0" strokeWidth={1.75} />
          <span className="min-w-0 truncate">{baseName(file.path)}</span>
        </button>
      ))}
      {more > 0 ? (
        <span
          data-output-more
          className="text-[12px] text-content/50"
          title={files
            .slice(CARD_FILES_SHOWN)
            .map((file) => file.path)
            .join("\n")}
        >
          +{more}
        </span>
      ) : null}
      {onOpenInWorkspace ? (
        <button
          type="button"
          data-output-open-session
          className={CHIP}
          aria-label={`Open session ${title} in the workspace`}
          onClick={onOpenInWorkspace}
        >
          <ExternalLink className="size-3.5 shrink-0" strokeWidth={1.75} />
          <span>Open session</span>
        </button>
      ) : null}
    </div>
  );
}

import { useEffect, useRef, useState, type ReactNode } from "react";
import { isLocalProject } from "../../../features/projects/model/recents";
import {
  ROAM_DEFAULTS,
  saveRoamAppearance,
  useRoamSnapshot,
  roamChanges,
} from "../../../features/settings/model/roamAppearance";
import { useRoamEntry } from "../../../features/settings/model/roamEntry";
import { MOD } from "../../../platform/tauri/platform";
import { joinPath } from "../../../shared/lib/paths";
import {
  Archive,
  Clock,
  Sparkles,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Code,
  File,
  FolderOpen,
  FolderTree,
  MessageSquarePlus,
  Plus,
  Search,
  Settings,
  SlidersHorizontal,
} from "../../../shared/ui/icons";
import { RailAction } from "../rail/RailAction";
import { findRoamSource, roamDraft, ROAM_PLUGIN_DRAFT } from "./roamSource";
import {
  DESKTOP_SOURCE,
  roamFiles,
  type RoamSurface,
} from "../../../features/agent-app/model/desktopSource";

export function RoamActions({
  onNew,
  onSearch,
  searching,
  activeTool,
  onGoToFile,
  pinFiles,
  pinnedInbox,
  unread,
  children,
}: {
  onNew?: () => void;
  onSearch?: () => void;
  searching?: boolean;
  activeTool?: boolean;
  onGoToFile?: () => void;
  pinFiles?: boolean;
  pinnedInbox?: ReactNode;
  unread?: boolean;
  children: ReactNode;
}) {
  const [expanded, setExpanded] = useState(false);
  const files = onGoToFile && (
    <RailAction
      label="Go to file"
      icon={File}
      shortcut={MOD + "P"}
      onClick={onGoToFile}
    />
  );
  return (
    <div className="roam-actions">
      <nav aria-label="Chats">
        {onNew && (
          <RailAction
            label="New chat"
            icon={Plus}
            shortcut={MOD + "T"}
            onClick={onNew}
          />
        )}
        {onSearch && (
          <RailAction
            label="Search"
            icon={Search}
            shortcut={MOD + "K"}
            active={searching}
            onClick={onSearch}
          />
        )}
        {pinFiles && files}
        {pinnedInbox}
        <button
          type="button"
          className="roam-row"
          aria-expanded={expanded}
          aria-label={unread ? "Project tools, new items" : "Project tools"}
          data-active={activeTool || undefined}
          onClick={() => setExpanded((open) => !open)}
        >
          <FolderTree />
          <span>Project tools</span>
          {unread && !expanded && (
            <i aria-hidden className="size-1.5 rounded-full bg-accent" />
          )}
          {expanded ? <ChevronDown /> : <ChevronRight />}
        </button>
      </nav>
      {expanded && (
        <div className="roam-tools">
          {!pinFiles && files}
          {children}
        </div>
      )}
    </div>
  );
}

export function RoamFooter({
  archived,
  onArchive,
  customizing,
  onCustomize,
  customizeButton,
  onSettings,
}: {
  archived: boolean;
  onArchive: () => void;
  customizing: boolean;
  onCustomize: () => void;
  customizeButton: React.Ref<HTMLButtonElement>;
  onSettings?: () => void;
}) {
  return (
    <div className="roam-footer">
      <button
        type="button"
        className="roam-row"
        onClick={onArchive}
        aria-pressed={archived}
      >
        <Archive />
        <span>{archived ? "Back to chats" : "Archive"}</span>
        {archived ? <ChevronLeft /> : <ChevronRight />}
      </button>
      <div className="flex items-center gap-1">
        <button
          type="button"
          className="roam-row"
          ref={customizeButton}
          onClick={onCustomize}
          aria-label="Customize Roam"
          aria-pressed={customizing}
        >
          <SlidersHorizontal />
          <span>Customize</span>
        </button>
        {onSettings && (
          <button
            type="button"
            className="roam-icon"
            title={"Settings (" + MOD + ",)"}
            aria-label="Settings"
            onClick={onSettings}
          >
            <Settings />
          </button>
        )}
      </div>
    </div>
  );
}

const surfaces = Object.keys(DESKTOP_SOURCE.roam) as RoamSurface[];

export function RoamCustomize({
  cwd,
  onBack,
  onDraft,
  onOpenFile,
  onOpenProject,
}: {
  cwd: string;
  onBack: () => void;
  onDraft: (text: string) => void;
  onOpenFile: (file: string) => void;
  onOpenProject?: () => void;
}) {
  const { layout: appearance, history, raw } = useRoamSnapshot();
  const entry = useRoamEntry();
  const [saveError, setSaveError] = useState(false);
  const change = (layout: typeof appearance) => {
    const status = saveRoamAppearance(layout, raw);
    setSaveError(status === "failed" || status === "stale");
  };
  const [part, setPart] = useState<RoamSurface | null>(null);
  const back = useRef<HTMLButtonElement>(null);
  const goBack = () => (part ? setPart(null) : onBack());
  useEffect(() => {
    back.current?.focus({ preventScroll: true });
  }, [part]);
  return (
    <section
      className="roam-customize"
      aria-label="Customize Roam"
      // WebKit does not focus a button on pointer activation. Keep Escape
      // in this panel until the user moves to another part of the window.
      onClickCapture={(event) => {
        if (event.target instanceof Element) {
          event.target.closest("button")?.focus({ preventScroll: true });
        }
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          goBack();
        }
      }}
    >
      <div className="roam-heading">
        <button
          type="button"
          ref={back}
          className="roam-icon"
          onClick={goBack}
          aria-label={part ? "Back to customization" : "Back to conversations"}
        >
          <ChevronLeft />
        </button>
        <h2>{part ?? "Customize"}</h2>
        {!part && (
          <button
            type="button"
            className="roam-reset"
            onClick={() => change(ROAM_DEFAULTS)}
            disabled={!roamChanges(appearance, ROAM_DEFAULTS).length}
          >
            Reset
          </button>
        )}
      </div>
      {part ? (
        <SourceFiles
          key={part}
          part={part}
          cwd={cwd}
          onOpenProject={onOpenProject}
          onOpenFile={onOpenFile}
          onDraft={(file) => onDraft(roamDraft(part, file, appearance))}
        />
      ) : (
        <>
          {entry && (
            <div className="roam-live-links">
              <button
                type="button"
                className="roam-row"
                onClick={() => {
                  onBack();
                  entry.ask();
                }}
              >
                <Sparkles />
                <span>Ask Ante</span>
                <ChevronRight />
              </button>
              {history.length > 0 && (
                <button
                  type="button"
                  className="roam-row"
                  onClick={() => {
                    onBack();
                    entry.history();
                  }}
                >
                  <Clock />
                  <span>Layout history</span>
                  <ChevronRight />
                </button>
              )}
            </div>
          )}
          {saveError && <p role="alert">Couldn’t save this layout.</p>}
          <div className="roam-controls">
            <Choice
              label="Chat width"
              values={["reading", "wide", "full"]}
              selected={appearance.width}
              onSelect={(width) => change({ ...appearance, width })}
            />
            <Choice
              label="Spacing"
              values={["compact", "roomy"]}
              selected={appearance.spacing}
              onSelect={(spacing) => change({ ...appearance, spacing })}
            />
            <details className="roam-more">
              <summary>
                <ChevronRight aria-hidden />
                More options
              </summary>
              <Choice
                label="Sidebar"
                values={["left", "right"]}
                selected={appearance.sidebar}
                onSelect={(sidebar) => change({ ...appearance, sidebar })}
              />
              <Choice
                label="Chat text"
                values={["standard", "large"]}
                selected={appearance.text}
                onSelect={(text) => change({ ...appearance, text })}
              />
              <Choice
                label="Tabs"
                values={["standard", "compact"]}
                selected={appearance.tabs}
                onSelect={(tabs) => change({ ...appearance, tabs })}
              />
              <Choice
                label="Composer"
                values={["standard", "tall"]}
                selected={appearance.composer}
                onSelect={(composer) => change({ ...appearance, composer })}
              />
              <Choice
                label="Pin"
                values={["none", "files", "inbox"]}
                selected={appearance.pin}
                onSelect={(pin) => change({ ...appearance, pin })}
              />
            </details>
          </div>
          <h3>Desktop source</h3>
          {surfaces.map((surface) => (
            <button
              key={surface}
              type="button"
              className="roam-row"
              onClick={() => setPart(surface)}
            >
              <span>{surface}</span>
              <ChevronRight />
            </button>
          ))}
          {isLocalProject(cwd) && (
            <>
              <h3>Project plugin</h3>
              <button
                type="button"
                className="roam-row"
                onClick={() => onDraft(ROAM_PLUGIN_DRAFT)}
              >
                <MessageSquarePlus />
                <span>Draft a panel</span>
              </button>
            </>
          )}
        </>
      )}
    </section>
  );
}

function Choice<T extends string>({
  label,
  values,
  selected,
  onSelect,
}: {
  label: string;
  values: readonly T[];
  selected: T;
  onSelect: (value: T) => void;
}) {
  return (
    <div role="group" aria-label={label}>
      <h3>{label}</h3>
      <div className="roam-choice">
        {values.map((value) => (
          <button
            type="button"
            key={value}
            aria-pressed={selected === value}
            onClick={() => onSelect(value)}
          >
            {value[0].toUpperCase() + value.slice(1)}
          </button>
        ))}
      </div>
    </div>
  );
}

function SourceFiles({
  cwd,
  part,
  onDraft,
  onOpenFile,
  onOpenProject,
}: {
  cwd: string;
  part: RoamSurface;
  onDraft: (file: string) => void;
  onOpenFile: (path: string) => void;
  onOpenProject?: () => void;
}) {
  const [files, setFiles] = useState<string[] | null>();
  const [chosen, setChosen] = useState<string>();
  // The draft follows the file picked here, even for shared styles.
  const target = files?.find((file) => file === chosen) ?? files?.[0];
  useEffect(() => {
    // A project switch or leaving this view must discard a late response.
    let active = true;
    findRoamSource(cwd, part).then(
      (paths) => {
        if (active) setFiles(paths);
      },
      () => {
        if (active) setFiles(null);
      },
    );
    return () => {
      active = false;
    };
  }, [cwd, part]);

  return (
    <>
      <h3>Source files</h3>
      {(files ?? roamFiles(part)).map((file) => (
        <button
          key={file}
          type="button"
          className="roam-row roam-file"
          title={file}
          disabled={!files}
          aria-current={chosen === file ? "true" : undefined}
          onClick={() => {
            setChosen(file);
            onOpenFile(joinPath(cwd, file));
          }}
        >
          <Code />
          <span>{file.split("/").pop()}</span>
        </button>
      ))}
      <div role="status" className="roam-source-status">
        {files === undefined
          ? "Checking this project…"
          : files
            ? "Core edits take effect after a rebuild."
            : "Open the Ante Desktop source folder to edit this view."}
      </div>
      {target ? (
        <button
          type="button"
          className="roam-row roam-draft"
          title={"Start in " + target}
          onClick={() => onDraft(target)}
        >
          <MessageSquarePlus />
          <span>Draft in chat</span>
        </button>
      ) : files === null && onOpenProject ? (
        <button
          type="button"
          className="roam-row roam-draft"
          onClick={onOpenProject}
        >
          <FolderOpen />
          <span>Open folder…</span>
        </button>
      ) : null}
    </>
  );
}

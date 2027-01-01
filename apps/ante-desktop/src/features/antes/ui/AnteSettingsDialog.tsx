import {
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type ReactNode,
} from "react";
import { isImeComposition } from "../../../shared/lib/keyboard";
import { useLockOverscroll } from "../../../shared/hooks/useLockOverscroll";
import { Modal } from "../../../shared/ui/Modal";
import { Popover } from "../../../shared/ui/Popover";
import { Settings, Sparkles, StickyNote } from "../../../shared/ui/icons";
import type { HarnessId, RuntimeMode } from "../../sessions/model/session";
import { AccessPicker } from "../../sessions/ui/AccessPicker";
import { chooseAnother, isRetiredHarness } from "../../sessions/model/retiredHarnesses";
import { ModelPicker, ModelSettingRows } from "../../sessions/ui/ModelPicker";
import { AnteAvatar } from "./AnteAvatar";
import { AnteIdentityCustomizer } from "./AnteIdentityCustomizer";
import {
  findAnte,
  nameOnClear,
  saveAnteName,
  subscribeAntes,
  updateAnte,
  type AnteLook,
  type AnteState,
} from "../model/ante";
import { ConfirmReset } from "./ConfirmReset";
import { MemoryPage, SoulPage, useAnteFiles } from "./AnteFilePages";
import { AnteProjects } from "./AnteProjects";
import { SwitchRow } from "./antePanelParts";

export type AnteSettingsSection = "general" | "soul" | "memory";

const SECTIONS: {
  id: AnteSettingsSection;
  label: string;
  icon: typeof Settings;
}[] = [
  { id: "general", label: "General", icon: Settings },
  { id: "soul", label: "Soul", icon: Sparkles },
  { id: "memory", label: "Memory", icon: StickyNote },
];

type Props = {
  anteId: string;
  agent: AnteLook;
  /** Its soul and memory reload when a turn ends. */
  status: AnteState["status"];
  /** Its conversation's folder, which the model picker reads settings from. */
  cwd: string;
  harness: HarnessId;
  model: string;
  modelSettings: Record<string, string>;
  runtimeMode: RuntimeMode;
  busy?: boolean;
  initialSection?: AnteSettingsSection;
  onModelChange: (harness: HarnessId, model: string) => void;
  onModelSettingsChange: (settings: Record<string, string>) => void;
  onRuntimeModeChange: (mode: RuntimeMode) => void;
  onReset?: () => Promise<void>;
  onClose: () => void;
};

/**
 * Who the Ante is and how it works, in a dialog of its own: its name, face,
 * model and projects under General, then its soul and memory.
 */
export function AnteSettingsDialog({
  anteId,
  agent,
  status,
  initialSection = "general",
  onClose,
  ...general
}: Props) {
  const [section, setSection] = useState(initialSection);
  const files = useAnteFiles(anteId, status);
  return (
    <Modal
      title={`${agent.name} settings`}
      size="lg"
      minimalHeader
      fitViewport
      onClose={onClose}
      // Centre the close button in the section header's 40px row.
      className="h-[min(680px,calc(100dvh-32px))] [&>.modal-panel>header]:top-1.5"
    >
      <div
        className="flex h-full min-h-0 font-sans"
        // Section headers leave room for the dialog's close button.
        style={{ "--ante-window-controls-width": "2rem" } as CSSProperties}
        data-ante-settings
      >
        <nav
          aria-label="Settings sections"
          className="flex w-48 shrink-0 flex-col gap-px border-r border-stroke p-2 max-sm:w-32"
        >
          <p className="px-2.5 pb-2 pt-1.5 text-[11px] text-content/45">
            Settings
          </p>
          {SECTIONS.map(({ id, label, icon: Icon }) => (
            <button
              key={id}
              type="button"
              aria-current={section === id ? "page" : undefined}
              onClick={() => setSection(id)}
              className={`flex items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-[13px] ${
                section === id
                  ? "bg-content/8 text-content"
                  : "text-content/65 hover:bg-content/5 hover:text-content"
              }`}
            >
              <Icon className="size-3.5 shrink-0" strokeWidth={1.75} />
              {label}
            </button>
          ))}
        </nav>
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          {section === "general" ? (
            <GeneralSection anteId={anteId} agent={agent} {...general} />
          ) : section === "soul" ? (
            <SoulPage anteId={anteId} agent={agent} files={files} />
          ) : (
            <MemoryPage anteId={anteId} files={files} />
          )}
        </div>
      </div>
    </Modal>
  );
}

function GeneralSection({
  anteId,
  agent,
  cwd,
  harness,
  model,
  modelSettings,
  runtimeMode,
  busy = false,
  onModelChange,
  onModelSettingsChange,
  onRuntimeModeChange,
  onReset,
}: Omit<Props, "status" | "initialSection" | "onClose">) {
  const lock = useLockOverscroll<HTMLDivElement>();
  const shown = useSyncExternalStore(
    subscribeAntes,
    () => findAnte(anteId)?.showStartedSessionsInSidebar === true,
  );
  const folders = useSyncExternalStore(
    subscribeAntes,
    () => findAnte(anteId)?.useSidebarFolders === true,
  );
  return (
    <div
      ref={lock}
      className="min-h-0 flex-1 overflow-y-auto overscroll-none px-8 pb-8 pt-6 max-sm:px-3"
    >
      <h3 className="text-[14px] font-medium text-content">General</h3>

      <div className="flex flex-col items-center pb-6 pt-4">
        <LookButton anteId={anteId} agent={agent} />
        <NameField key={anteId} anteId={anteId} currentName={agent.name} />
      </div>

      <SettingGroup>
        <SettingRow label="Model">
          <ModelPicker
            harness={harness}
            model={model}
            values={modelSettings}
            project={cwd}
            hideSettings
            labelClassName="min-w-0 max-w-none truncate"
            side="bottom"
            variant="plain"
            onChange={onModelChange}
            onSettingsChange={onModelSettingsChange}
          />
        </SettingRow>
        <ModelSettingRows
          harness={harness}
          model={model}
          values={modelSettings}
          side="bottom"
          onSettingsChange={onModelSettingsChange}
          row={({ label, control }) => (
            <SettingRow label={label}>{control}</SettingRow>
          )}
        />
        <SettingRow
          label="Permissions"
          description={isRetiredHarness(harness) ? chooseAnother(harness) : "What it may do without asking."}
        >
          <AccessPicker
            value={runtimeMode}
            onChange={onRuntimeModeChange}
            busy={busy}
            side="bottom"
            variant="plain"
          />
        </SettingRow>
      </SettingGroup>

      <GroupHeading
        title="Projects"
        description="This agent can see all sessions, notes and folders here."
      />
      <SettingGroup>
        <AnteProjects anteId={anteId} projects={agent.projects} />
      </SettingGroup>

      <GroupHeading title="Sessions" />
      <SettingGroup>
        <SwitchRow
          label="Show new sessions in sidebar"
          description="Hidden sessions stay in the agent’s overview."
          on={shown}
          onChange={(on) =>
            updateAnte(anteId, (ante) => ({
              ...ante,
              showStartedSessionsInSidebar: on,
            }))
          }
        />
        {/* Hidden sessions have no sidebar folder to go in. */}
        <SwitchRow
          label="Group in a folder"
          description="Use the agent’s name for the folder."
          on={shown && folders}
          disabled={!shown}
          onChange={(on) =>
            updateAnte(anteId, ({ useSidebarFolders: _, ...ante }) =>
              on ? { ...ante, useSidebarFolders: true } : ante,
            )
          }
        />
      </SettingGroup>

      {onReset ? (
        <>
          <GroupHeading title="Conversation" />
          <ConfirmReset
            label="Reset conversation"
            title={`Reset ${agent.name}'s conversation?`}
            body="All messages in this Ante agent's conversation will be deleted and any active reply will be stopped. This can't be undone."
            kept="Its soul, memory and habits will be kept."
            failure="Could not reset the conversation."
            onConfirm={onReset}
          >
            {(open, ref) => (
              <SettingGroup>
                <SettingRow
                  label="Reset conversation"
                  description="Clear all messages and start fresh. Its soul, memory and habits stay."
                >
                  <button
                    ref={ref}
                    type="button"
                    onClick={open}
                    className="rounded-md border border-stroke px-3 py-1.5 text-[12px] text-red-400 hover:bg-red-500/10"
                  >
                    Reset
                  </button>
                </SettingRow>
              </SettingGroup>
            )}
          </ConfirmReset>
        </>
      ) : null}
    </div>
  );
}

/** A titled group of settings, with what it covers under the title. */
function GroupHeading({
  title,
  description,
}: {
  title: string;
  description?: string;
}) {
  return (
    <div className="px-1 pb-2 pt-7">
      <h4 className="text-[12px] font-medium text-content/70">{title}</h4>
      {description ? (
        <p className="text-[12px] leading-5 text-content/40">{description}</p>
      ) : null}
    </div>
  );
}

/** Settings that belong together, in one card with a line between rows. */
function SettingGroup({ children }: { children: ReactNode }) {
  return (
    <div className="flex flex-col divide-y divide-stroke rounded-xl border border-stroke bg-content/[0.02]">
      {children}
    </div>
  );
}

/**
 * A setting's name and what it does on the left, its control on the right.
 * Let long model and account names use the space beside a short label.
 */
function SettingRow({
  label,
  description,
  children,
}: {
  label: string;
  description?: string;
  children: ReactNode;
}) {
  return (
    <div className="flex min-h-12 items-center gap-4 px-3 py-2 max-sm:flex-col max-sm:items-stretch max-sm:gap-1">
      <div className="flex min-w-min flex-1 flex-col">
        <span className="text-[13px] leading-5 text-content/90">{label}</span>
        {description ? (
          <span className="text-[12px] leading-5 text-content/40">
            {description}
          </span>
        ) : null}
      </div>
      <div className="flex min-w-0 items-center justify-end pr-1.5 text-[12px] text-content/85 max-sm:justify-start [&>button]:min-w-0 [&>button]:shrink">
        {children}
      </div>
    </div>
  );
}

/** The Ante's face, which opens its mascots and colors in a popover. */
function LookButton({ anteId, agent }: { anteId: string; agent: AnteLook }) {
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLButtonElement>(null);
  return (
    <>
      <button
        ref={anchor}
        type="button"
        aria-label="Change mascot and color"
        aria-haspopup="dialog"
        aria-expanded={open}
        title="Change mascot and color"
        onClick={() => setOpen((value) => !value)}
        className="grid size-20 shrink-0 place-items-center rounded-2xl hover:bg-content/5 focus-visible:ring-2 focus-visible:ring-accent"
      >
        <AnteAvatar
          anteId={anteId}
          color={agent.color}
          className="size-12 shrink-0"
        />
      </button>
      {open ? (
        <Popover
          anchor={anchor}
          side="bottom"
          align="center"
          width={364}
          constrainHeight={true}
          onDismiss={() => setOpen(false)}
          role="dialog"
          aria-label="Mascot and color"
          className="flex flex-col gap-3 p-3"
        >
          <AnteIdentityCustomizer
            anteId={anteId}
            color={agent.color}
            onColor={(color) =>
              updateAnte(anteId, (ante) => ({ ...ante, color }))
            }
          />
        </Popover>
      ) : null}
    </>
  );
}

/** The Ante's name, edited in place. An untouched legacy name stays as it was. */
function NameField({ anteId, currentName }: { anteId: string; currentName: string }) {
  const saved = () => findAnte(anteId)?.name ?? "";
  const [draft, setDraft] = useState(saved);
  const editing = useRef(false);
  const field = useRef<HTMLInputElement>(null);
  // A click beside the dialog takes the field away before it can lose the focus.
  useEffect(() => {
    const leave = (event: MouseEvent) => {
      if (editing.current && event.target !== field.current) field.current?.blur();
    };
    window.addEventListener("mousedown", leave, true);
    return () => window.removeEventListener("mousedown", leave, true);
  }, []);
  // A reset clears the name while this dialog is open.
  useEffect(
    () =>
      subscribeAntes(() => {
        if (!editing.current) setDraft(saved());
      }),
    [anteId],
  );
  const placeholder = useSyncExternalStore(subscribeAntes, () => {
    const agent = findAnte(anteId);
    return agent?.name ? nameOnClear(agent) : currentName;
  });
  const save = () => {
    const name = draft.trim().slice(0, 40);
    if (name !== saved()) saveAnteName(anteId, name);
    setDraft(name || saved());
  };
  return (
    <label className="mt-2 flex w-full max-w-64 flex-col gap-1 text-center text-[12px] text-content/65">
      Name
      <input
        ref={field}
        aria-label="Name"
        value={draft}
        placeholder={placeholder}
        maxLength={40}
        onChange={(event) => setDraft(event.target.value)}
        onFocus={() => (editing.current = true)}
        onBlur={() => {
          if (!editing.current) return;
          editing.current = false;
          save();
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter" && !isImeComposition(event.nativeEvent)) {
            event.currentTarget.blur();
          }
          if (event.key === "Escape" && !isImeComposition(event.nativeEvent)) {
            event.stopPropagation();
            editing.current = false;
            setDraft(saved());
            event.currentTarget.blur();
          }
        }}
        className="h-8 w-full rounded-md border border-stroke bg-content/[0.02] px-2 text-center text-[15px] font-medium text-content outline-none placeholder:text-content/60 hover:bg-content/5 focus:ring-2 focus:ring-accent/50"
      />
    </label>
  );
}

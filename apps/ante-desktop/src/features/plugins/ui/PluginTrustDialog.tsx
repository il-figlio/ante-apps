import { useEffect, useRef, useState } from "react";
import { revealPath } from "../../../platform/tauri/fs";
import { Modal } from "../../../shared/ui/Modal";
import {
  ChevronRight,
  Check,
  Clock,
  Code,
  Copy,
  FolderOpen,
  ExternalLink,
  Internet,
  PanelRight,
  Pencil,
  Terminal,
  Trash2,
  Wrench,
  type IconComponent,
} from "../../../shared/ui/icons";
import { visible } from "../../mobile/model/phoneToolApprovals";
import type { PluginInfo } from "../model/plugins";
import {
  capabilityRows,
  friendlyCommands,
  pluginSummary,
  shortHash,
  sourceLabel,
  type CapabilityIcon,
  type CapabilityItem,
} from "../model/pluginView";
import { PluginNavIcon } from "./PluginNavIcon";

const CAPABILITY_ICONS: Record<CapabilityIcon, IconComponent> = {
  programs: Terminal,
  server: Internet,
  edit: Pencil,
  delete: Trash2,
  panel: PanelRight,
  schedule: Clock,
  network: ExternalLink,
  tools: Wrench,
};

const FOR_AGENTS = new Set(["programs", "instructions", "skills"]);

function Items({ items }: { items: CapabilityItem[] }) {
  return (
    <dl className="mt-1 space-y-1.5 text-[11.5px] leading-snug select-text">
      {items.map((item, index) => (
        <div key={index}>
          <dt className="font-medium break-all text-content/75">{item.label}</dt>
          <dd className="font-mono break-all whitespace-pre-wrap text-content/65">
            {item.text}
          </dd>
        </div>
      ))}
    </dl>
  );
}

type Props = {
  /** The snapshot the user is reviewing: its hash is what gets trusted. */
  plugin: PluginInfo;
  busy: boolean;
  /** Set when the plugin changed while the dialog was open. */
  notice?: string | null;
  error?: string | null;
  onTrust: () => void;
  onCancel: () => void;
};

/**
 * The trust prompt for project plugins and edited bundled plugins: what the
 * plugin is, what it can do in plain words with every program, address and
 * prompt whole, and the technical details one click away. Enter trusts, unless
 * something starts by itself or for agents: then the person has to press Trust.
 * Escape cancels. The hash sent back to Rust is the
 * one in `plugin` (the one shown); Rust refuses it if the folder changed.
 */
export function PluginTrustDialog({
  plugin,
  busy,
  notice,
  error,
  onTrust,
  onCancel,
}: Props) {
  const [details, setDetails] = useState(false);
  const [copied, setCopied] = useState(false);
  const [revealError, setRevealError] = useState<string | null>(null);
  const trustRef = useRef<HTMLButtonElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const rows = capabilityRows(plugin);
  const commands = friendlyCommands(plugin);
  const panelIcon = plugin.panels.find((p) => p.icon)?.icon;
  // Also what is behind "Show all", when agents go by it or run it.
  const toRead = rows.some((row) => row.items && (!row.folded || FOR_AGENTS.has(row.id)));
  const cutSkills = plugin.review?.skills.filter((skill) => skill.cut || !skill.text).map((skill) => visible(skill.name)) ?? [];
  // Only what is shown whole can be trusted.
  const unread = !plugin.review && !plugin.error;
  const canTrust = !busy && !!plugin.hash && !plugin.error && !unread;

  useEffect(() => {
    // Without scrolling past what there is to read.
    (toRead ? cancelRef : trustRef).current?.focus({ preventScroll: true });
  }, [plugin.hash, toRead]);

  // Enter trusts unless it belongs to a control (a button, the disclosure).
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Enter" || event.defaultPrevented || !canTrust || toRead) return;
      const target = event.target;
      if (
        target instanceof Element &&
        target.closest("button, a, input, textarea, select, summary")
      )
        return;
      event.preventDefault();
      onTrust();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [canTrust, onTrust, toRead]);

  const copyHash = () => {
    if (!plugin.hash) return;
    void navigator.clipboard
      .writeText(plugin.hash)
      .then(() => {
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1500);
      })
      .catch(() => undefined);
  };

  return (
    <Modal
      onClose={onCancel}
      title={`Trust ${visible(plugin.name)}?`}
      size="md"
      minimalHeader
      hideClose
      fitViewport
    >
      <div className="px-5 pt-5 pb-4" data-plugin-trust-dialog={plugin.id}>
        <div className="flex items-start gap-3">
          <div className="grid size-10 shrink-0 place-items-center rounded-xl bg-content/6 text-content/80">
            <PluginNavIcon icon={panelIcon} className="size-5" />
          </div>
          <div className="min-w-0">
            <h3 className="text-[15px] leading-tight font-semibold text-content">
              Trust {visible(plugin.name)}?
            </h3>
            <p className="mt-1 text-[13px] leading-snug text-content/65">
              {visible(pluginSummary(plugin))}
            </p>
            <p className="mt-1 text-[11.5px] text-content/45">
              {sourceLabel(plugin)}
            </p>
          </div>
        </div>

        {plugin.reviewAgain ? (
          <p role="status" className="mt-3 text-[12px] leading-snug text-content/65">
            You trusted this plugin before, and its files are the same. Ante now
            shows all that it starts, so it asks you once more.
          </p>
        ) : null}

        {unread ? (
          <p role="status" className="mt-3 text-[12px] leading-snug text-amber-500">
            Its files changed while they were being read. Close this, press
            Reload and look at it again.
          </p>
        ) : null}

        {cutSkills.length ? (
          <p role="status" className="mt-3 text-[12px] leading-snug break-words text-amber-500">
            Not all that agents read is shown here. Look in the plugin's folder
            for the rest of: {cutSkills.join(", ")}.
          </p>
        ) : null}

        {notice ? (
          <div
            role="status"
            className="mt-3 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-[12px] text-amber-500"
          >
            {notice}
          </div>
        ) : null}

        {rows.length ? (
          <ul className="mt-4 space-y-0.5" aria-label="What this plugin can do">
            {rows.map((row) => {
              const Icon = CAPABILITY_ICONS[row.icon];
              return (
                <li
                  key={row.id}
                  data-capability={row.id}
                  className="flex items-start gap-3 rounded-lg px-2 py-1.5"
                >
                  <Icon
                    className="mt-0.5 size-4 shrink-0 text-content/55"
                    strokeWidth={1.75}
                    aria-hidden
                  />
                  <div className="min-w-0">
                    <div className="text-[13px] leading-snug text-content">
                      {row.text}
                    </div>
                    {row.detail ? (
                      <div className="text-[11.5px] leading-snug break-words text-content/45">
                        {row.detail}
                      </div>
                    ) : null}
                    {row.items && row.folded ? (
                      <details className="mt-0.5 text-[11.5px] text-content/55">
                        <summary className="cursor-pointer">Show all</summary>
                        <Items items={row.items} />
                      </details>
                    ) : row.items ? (
                      <Items items={row.items} />
                    ) : null}
                  </div>
                </li>
              );
            })}
          </ul>
        ) : null}

        <p className="mt-3 px-2 text-[11.5px] leading-snug text-content/45">
          Trust covers every file in the plugin folder. If any of them change,
          Ante asks again.
        </p>

        <button
          type="button"
          aria-expanded={details}
          onClick={() => setDetails((open) => !open)}
          className="mt-3 flex items-center gap-1 rounded-md px-1.5 py-1 text-[12px] text-content/55 hover:bg-content/5 hover:text-content focus-visible:outline-2 focus-visible:outline-accent"
        >
          <ChevronRight
            className={`size-3 transition-transform ${details ? "rotate-90" : ""}`}
            strokeWidth={2}
            aria-hidden
          />
          Technical details
        </button>
        {details ? (
          <div
            data-plugin-trust-details=""
            className="mt-1 space-y-3 rounded-lg border border-content/8 bg-content/3 p-3 text-[12px]"
          >
            <dl className="grid grid-cols-[4.5rem_minmax(0,1fr)] items-center gap-x-3 gap-y-2">
              <dt className="text-content/45">Folder</dt>
              <dd className="flex min-w-0 items-center gap-1.5">
                <code
                  className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-content/75 select-text"
                  title={visible(plugin.dir)}
                >
                  {visible(plugin.dir)}
                </code>
                <button
                  type="button"
                  title="Reveal in Finder"
                  aria-label="Reveal in Finder"
                  onClick={() =>
                    void revealPath(plugin.dir).catch((reason) =>
                      setRevealError(String(reason)),
                    )
                  }
                  className="grid size-6 shrink-0 place-items-center rounded-md text-content/50 hover:bg-content/8 hover:text-content"
                >
                  <FolderOpen className="size-3.5" strokeWidth={1.75} />
                </button>
              </dd>
              {plugin.description ? (
                <>
                  <dt className="self-start text-content/45">About</dt>
                  <dd className="min-w-0 break-words whitespace-pre-wrap text-content/75 select-text">
                    {visible(plugin.description)}
                  </dd>
                </>
              ) : null}
              <dt className="text-content/45">Hash</dt>
              <dd className="flex min-w-0 items-center gap-1.5">
                <code
                  className="font-mono text-[11.5px] text-content/75 select-text"
                  title={plugin.hash ?? undefined}
                >
                  {shortHash(plugin.hash)}
                </code>
                <button
                  type="button"
                  title="Copy full hash"
                  aria-label="Copy full hash"
                  onClick={copyHash}
                  className="grid size-6 shrink-0 place-items-center rounded-md text-content/50 hover:bg-content/8 hover:text-content"
                >
                  {copied ? (
                    <Check className="size-3.5" strokeWidth={1.75} />
                  ) : (
                    <Copy className="size-3.5" strokeWidth={1.75} />
                  )}
                </button>
              </dd>
              {plugin.services?.length ? (
                <>
                  <dt className="text-content/45">Runs</dt>
                  <dd className="min-w-0 space-y-0.5">
                    {plugin.services.map((service) => (
                      <div key={service.id} className="break-all">
                        <code className="font-mono text-[11.5px] text-content/75">
                          {visible(service.run)}
                        </code>{" "}
                        <span className="text-content/45">
                          as server {visible(service.id)}
                        </span>
                      </div>
                    ))}
                  </dd>
                </>
              ) : null}
            </dl>
            {revealError ? (
              <div role="alert" className="text-red-400">
                {revealError}
              </div>
            ) : null}
            {commands.length ? (
              <div>
                <div className="mb-1 flex items-center gap-1.5 text-content/45">
                  <Code className="size-3.5" strokeWidth={1.75} aria-hidden />
                  Commands ({commands.length})
                </div>
                <ul className="space-y-1">
                  {commands.map((command) => (
                    <li
                      key={command.name}
                      className="flex items-start gap-2 leading-snug"
                    >
                      <code className="shrink-0 font-mono text-[11.5px] text-content/80">
                        {visible(command.name)}
                      </code>
                      <span className="min-w-0 flex-1 text-content/55">
                        {visible(command.description)}
                      </span>
                      {command.edits ? (
                        <span
                          className={`shrink-0 rounded px-1.5 py-px text-[10.5px] font-medium ${
                            command.destructive
                              ? "bg-red-500/12 text-red-400"
                              : "bg-amber-500/12 text-amber-500"
                          }`}
                        >
                          {command.destructive ? "destructive" : "edits files"}
                        </span>
                      ) : null}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
          </div>
        ) : null}

        {error ? (
          <div
            role="alert"
            className="mt-3 rounded-lg border border-red-500/30 bg-red-500/10 px-3 py-2 text-[12px] text-red-400"
          >
            {error}
          </div>
        ) : null}

        <div className="mt-5 flex items-center justify-end gap-2">
          <button
            ref={cancelRef}
            type="button"
            onClick={onCancel}
            disabled={busy}
            className="rounded-lg px-3 py-1.5 text-[13px] text-content/70 hover:bg-content/8 hover:text-content focus-visible:outline-2 focus-visible:outline-accent disabled:opacity-50"
          >
            Not now
          </button>
          <button
            ref={trustRef}
            type="button"
            onClick={onTrust}
            disabled={!canTrust}
            className="rounded-lg bg-accent px-3.5 py-1.5 text-[13px] font-medium text-white hover:brightness-110 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:opacity-50"
          >
            {busy ? "Trusting…" : "Trust & enable"}
          </button>
        </div>
      </div>
    </Modal>
  );
}

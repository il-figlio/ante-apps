import { useRef, useState } from "react";
import { MoreHorizontal, ChevronRight } from "../../../shared/ui/icons";
import { Popover } from "../../../shared/ui/Popover";
import type { PluginInfo, PluginServiceStatus } from "../model/plugins";
import {
  firstSentence,
  friendlyCommands,
  overflowItems,
  primaryAction,
  serviceDot,
  sourceLabel,
  statusPill,
  type OverflowItem,
  type PillTone,
  type PrimaryAction,
} from "../model/pluginView";
import { PluginNavIcon } from "./PluginNavIcon";

const PILL: Record<PillTone, string> = {
  good: "bg-green-500/12 text-green-500",
  info: "bg-accent/15 text-accent",
  warn: "bg-amber-500/12 text-amber-500",
  bad: "bg-red-500/12 text-red-400",
  muted: "bg-content/8 text-content/55",
};

const DOT: Record<string, string> = {
  running: "bg-green-500",
  starting: "bg-amber-500 animate-pulse",
  error: "bg-red-400",
  stopped: "bg-content/25",
};

type Props = {
  plugin: PluginInfo;
  services: PluginServiceStatus[];
  busy: boolean;
  logs: string | null;
  onPrimary: (action: PrimaryAction) => void;
  onMenu: (item: OverflowItem["id"]) => void;
};

/** One plugin in Settings › Plugins: who it is, its state, one action. */
export function PluginCard({
  plugin,
  services,
  busy,
  logs,
  onPrimary,
  onMenu,
}: Props) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [open, setOpen] = useState(false);
  const menuButton = useRef<HTMLButtonElement>(null);
  const pill = statusPill(plugin);
  const dot = serviceDot(plugin, services);
  const primary = primaryAction(plugin);
  const commands = friendlyCommands(plugin);
  const live = services.find(
    (s) => s.pluginId === plugin.id && s.state !== "exited",
  );
  const items = overflowItems(plugin, { serviceRunning: !!live });
  const failed = services.find(
    (s) => s.pluginId === plugin.id && s.state === "exited" && s.error,
  );
  const listed = commands.length + plugin.schedules.length;
  const icon = plugin.panels.find((p) => p.icon)?.icon;

  return (
    <li
      data-plugin-id={plugin.id}
      className="rounded-xl border border-stroke px-3.5 py-3"
    >
      <div className="flex items-start gap-3">
        <div className="grid size-9 shrink-0 place-items-center rounded-lg bg-content/6 text-content/75">
          <PluginNavIcon icon={icon} className="size-4.5" />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="text-[13.5px] font-medium text-content">
              {plugin.name}
            </span>
            <span
              data-plugin-status={pill.label}
              className={`rounded-full px-2 py-px text-[10.5px] font-medium ${PILL[pill.tone]}`}
            >
              {pill.label}
            </span>
            {dot ? (
              <span
                data-plugin-service-state={dot.state}
                className="flex items-center gap-1.5 text-[11.5px] text-content/50"
              >
                <span className={`size-1.5 rounded-full ${DOT[dot.state]}`} />
                {dot.label}
              </span>
            ) : null}
          </div>
          {plugin.description ? (
            <p className="mt-1 text-[12px] leading-relaxed text-content/55">
              {firstSentence(plugin.description, 160)}
            </p>
          ) : null}
          <p className="mt-0.5 text-[11px] text-content/35">
            {sourceLabel(plugin)}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {primary ? (
            <button
              type="button"
              disabled={busy}
              onClick={() => onPrimary(primary)}
              className={`rounded-lg px-3 py-1.5 text-[12px] font-medium focus-visible:outline-2 focus-visible:outline-accent disabled:opacity-50 ${
                primary.kind === "trust"
                  ? "bg-accent text-white hover:brightness-110"
                  : "border border-content/12 text-content hover:bg-content/6"
              }`}
            >
              {primary.label}
            </button>
          ) : null}
          <button
            ref={menuButton}
            type="button"
            title="More actions"
            aria-label={`${plugin.name} actions`}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            onClick={() => setMenuOpen((value) => !value)}
            className={`grid size-7 place-items-center rounded-md ${
              menuOpen
                ? "bg-selection text-content"
                : "text-content/50 hover:bg-content/6 hover:text-content"
            }`}
          >
            <MoreHorizontal className="size-4" strokeWidth={1.75} />
          </button>
          {menuOpen ? (
            <Popover
              anchor={menuButton}
              side="bottom"
              align="end"
              gap={4}
              width={190}
              constrainHeight={false}
              role="menu"
              aria-label={`${plugin.name} actions`}
              onDismiss={() => setMenuOpen(false)}
              className="p-1"
            >
              {items.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  role="menuitem"
                  disabled={busy && item.id !== "folder" && item.id !== "logs"}
                  onClick={() => {
                    setMenuOpen(false);
                    onMenu(item.id);
                  }}
                  className={`flex h-8 w-full items-center rounded-lg px-2.5 text-left text-[13px] disabled:opacity-50 ${
                    item.danger
                      ? "text-red-300/90 hover:bg-red-500/15"
                      : "text-content/85 hover:bg-content/8"
                  }`}
                >
                  {item.label}
                </button>
              ))}
            </Popover>
          ) : null}
        </div>
      </div>

      {plugin.error ? (
        <div className="mt-2.5 rounded-lg border border-red-500/30 bg-red-500/10 p-2 font-mono text-[11px] text-red-400">
          {plugin.error}
        </div>
      ) : null}
      {plugin.staleError ? (
        <div
          role="alert"
          className="mt-2.5 rounded-lg border border-amber-500/30 bg-amber-500/10 p-2 text-[11.5px] text-amber-500"
        >
          Running the last good version. Fix ante-plugin.json to apply your
          edit: <span className="font-mono">{plugin.staleError}</span>
        </div>
      ) : null}
      {failed?.error ? (
        <pre className="mt-2.5 max-h-40 overflow-auto rounded-lg bg-content/5 p-2 font-mono text-[11px] whitespace-pre-wrap text-content/65">
          {failed.error}
        </pre>
      ) : null}

      {listed ? (
        <div className="mt-2.5">
          <button
            type="button"
            aria-expanded={open}
            onClick={() => setOpen((value) => !value)}
            className="-ml-1.5 flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[12px] text-content/55 hover:bg-content/5 hover:text-content"
          >
            <ChevronRight
              className={`size-3 transition-transform ${open ? "rotate-90" : ""}`}
              strokeWidth={2}
              aria-hidden
            />
            What agents can do
            <span className="text-content/35">{listed}</span>
          </button>
          {open ? (
            <ul
              data-plugin-capabilities=""
              className="mt-1 space-y-1.5 pl-3.5 text-[12px]"
            >
              {commands.map((command) => (
                <li
                  key={command.name}
                  className="flex items-baseline gap-2 leading-snug"
                >
                  <span className="shrink-0 font-medium text-content/85">
                    {command.title}
                  </span>
                  <span className="min-w-0 flex-1 text-content/50">
                    {command.description}
                  </span>
                  {command.edits ? (
                    <span className="shrink-0 rounded px-1.5 py-px text-[10px] text-content/45 ring-1 ring-content/12">
                      edits files
                    </span>
                  ) : null}
                </li>
              ))}
              {plugin.schedules.map((schedule, index) => (
                <li
                  key={`s${index}`}
                  className="flex items-baseline gap-2 leading-snug"
                >
                  <span className="shrink-0 font-medium text-content/85">
                    Scheduled
                  </span>
                  <span className="min-w-0 flex-1 text-content/50">
                    <code>{schedule.cron}</code> runs{" "}
                    {schedule.command ?? "an agent prompt"}
                  </span>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}

      {logs !== null ? (
        <pre className="mt-2.5 max-h-64 overflow-auto rounded-lg bg-content/5 p-2 font-mono text-[11px] whitespace-pre-wrap text-content/75">
          {logs}
        </pre>
      ) : null}
    </li>
  );
}

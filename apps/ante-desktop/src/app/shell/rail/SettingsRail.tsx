import { ProjectSettingsNotice } from "../../../features/agent-app/ui/ProjectSettingsNotice";
import { useVoiceBuilt } from "../../../features/voice/model/voiceBuilt";
import {
  Archive,
  ArrowLeft,
  ChartCandlestick,
  Bot,
  Inbox,
  FolderTree,
  Ante,
  Globe,
  Internet,
  Keyboard,
  Mic,
  MessageSquare,
  PanelTop,
  Palette,
  SlidersHorizontal,
  Sparkles,
  Star,
  UserAccount,
  Wrench,
  type IconComponent,
} from "../../../shared/ui/icons";
import type { ReactNode } from "react";
import { useLockOverscroll } from "../../../shared/hooks/useLockOverscroll";
import { PixelNewBadge } from "../../../features/whats-new/ui/PixelNewBadge";
import { useWhatsNewBadge } from "../../../features/whats-new/model/whatsNew";
import { useMarketsAvailable } from "../../../features/plugins/model/extensions";
import {
  MARKETS_SETTINGS,
  settingsSectionsByGroup,
  type SettingsSectionId,
} from "../../../features/settings/model/settings";

const SECTION_ICONS: Record<SettingsSectionId, IconComponent> = {
  general: SlidersHorizontal,
  connections: Internet,
  appearance: Palette,
  keybindings: Keyboard,
  voice: Mic,
  menubar: PanelTop,
  chat: MessageSquare,
  providers: Bot,
  ante: UserAccount,
  mcp: Globe,
  skills: Sparkles,
  plugins: Wrench,
  antes: Ante,
  inbox: Inbox,
  markets: ChartCandlestick,
  worktrees: FolderTree,
  archive: Archive,
  "whats-new": Star,
};

type Props = {
  section: SettingsSectionId;
  onSelect: (section: SettingsSectionId) => void;
  onClose: () => void;
};

/** Body of the project rail while settings are open. */
export function SettingsNav({ section, onSelect, onClose }: Props) {
  const lockOverscroll = useLockOverscroll<HTMLDivElement>();
  const whatsNew = useWhatsNewBadge();
  const markets = useMarketsAvailable();
  useVoiceBuilt();

  return (
    <>
      <div
        ref={lockOverscroll}
        aria-label="Settings"
        className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto overscroll-none px-2 py-3"
      >
        {settingsSectionsByGroup(markets ? undefined : MARKETS_SETTINGS).map((group) => (
          <div key={group.id} className="flex flex-col gap-px">
            <div className="px-2 pb-1 text-xs font-semibold text-content/35">
              {group.label}
            </div>
            {group.sections.map((item) => (
              <NavRow
                key={item.id}
                label={item.label}
                icon={SECTION_ICONS[item.id]}
                active={item.id === section}
                badge={item.id === "whats-new" && whatsNew.show ? <PixelNewBadge /> : undefined}
                onClick={() => onSelect(item.id)}
              />
            ))}
          </div>
        ))}
      </div>
      <div className="flex shrink-0 flex-col gap-px p-2">
        <ProjectSettingsNotice />
        <NavRow label="Back" icon={ArrowLeft} onClick={onClose} />
      </div>
    </>
  );
}

function NavRow({
  label,
  icon: Icon,
  active = false,
  badge,
  onClick,
}: {
  label: string;
  icon: IconComponent;
  active?: boolean;
  badge?: ReactNode;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-current={active ? "true" : undefined}
      className={`flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left ${
        active
          ? "bg-selection text-content"
          : "text-content/50 hover:bg-content/5 hover:text-content"
      }`}
    >
      <Icon className="size-4 shrink-0 opacity-70" strokeWidth={1.75} />
      <span className="min-w-0 flex-1 truncate text-sm font-medium leading-tight">
        {label}
      </span>
      {badge}
    </button>
  );
}

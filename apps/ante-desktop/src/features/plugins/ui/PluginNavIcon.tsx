import {
  Book,
  ChartBreakoutSquare,
  Code,
  DashboardSquare,
  File,
  Folder,
  Globe,
  Palette,
  Puzzle,
  Slides,
  Sparkles,
  Table,
  Terminal,
  Wrench,
  type IconComponent,
} from "../../../shared/ui/icons";
import type { PluginPanelIcon } from "../model/plugins";

const ICONS: Record<PluginPanelIcon, IconComponent> = {
  puzzle: Puzzle,
  slides: Slides,
  chart: ChartBreakoutSquare,
  table: Table,
  code: Code,
  globe: Globe,
  terminal: Terminal,
  file: File,
  folder: Folder,
  palette: Palette,
  sparkles: Sparkles,
  dashboard: DashboardSquare,
  wrench: Wrench,
  book: Book,
};

/** The icon component for a plugin panel's `icon` (unknown: puzzle), for
 * `RailAction` / `CompactRailAction` / `IconButton` children. */
export function pluginNavIcon(icon: string | undefined): IconComponent {
  return ICONS[icon as PluginPanelIcon] ?? Puzzle;
}

/** A plugin nav entry's glyph. */
export function PluginNavIcon({
  icon,
  className = "size-3.5",
  strokeWidth = 1.75,
}: {
  icon: string | undefined;
  className?: string;
  strokeWidth?: number;
}) {
  const Icon = pluginNavIcon(icon);
  return <Icon className={className} strokeWidth={strokeWidth} aria-hidden />;
}

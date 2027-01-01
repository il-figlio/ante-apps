import { ROAM_CHOICES } from "../../settings/model/roamSchema";

// Both the agent catalog and the sidebar use the same relative paths.
// Never include local folders, file contents, or session state here.
export const DESKTOP_SOURCE = {
  root: "apps/ante-desktop",
  guide: "docs/roam.md",
  liveLayout: {
    workspace: "Roam",
    command: "/customize",
    choices: ROAM_CHOICES,
    history: "/customize history",
    undo: "/customize undo",
    example: "/customize move the sidebar right and pin files",
    instructions:
      "Suggest a request the user can type in Desktop. Only the user can preview it and choose Keep. No checkout or rebuild required.",
  },
  usage:
    "For source edits, resolve paths under apps/ante-desktop or the Desktop folder itself. Core edits need a rebuild. For a project panel see ante-desktop app guide plugins.",
  roam: {
    Sidebar: [
      "src/app/shell/sidebar/RoamSidebar.tsx",
      "src/app/shell/sidebar/Sidebar.tsx",
    ],
    Conversation: [
      "src/features/sessions/ui/AgentTranscript.tsx",
      "src/features/sessions/ui/SessionPane.tsx",
    ],
    Composer: [
      "src/features/sessions/ui/Composer.tsx",
      "src/features/sessions/ui/EmptySession.tsx",
    ],
    Tabs: ["src/app/shell/titlebar/TitleBar.tsx", "src/app/App.tsx"],
    Appearance: [
      "src/features/settings/model/roamAppearance.ts",
      "src/features/settings/ui/SettingsView.tsx",
    ],
  },
  stylesheet: "src/styles/roam.css",
} as const;

export type RoamSurface = keyof typeof DESKTOP_SOURCE.roam;

export function roamFiles(surface: RoamSurface) {
  return [...DESKTOP_SOURCE.roam[surface], DESKTOP_SOURCE.stylesheet];
}

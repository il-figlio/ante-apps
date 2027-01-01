# src/app

The desktop app shell. This folder holds what is app-wide. Code for one feature lives in `src/features/<feature>/`.

| Path | What it holds |
|---|---|
| `App.tsx` | The root component, which owns workspace state, sessions and windows. |
| `phone/` | The handler for commands from the phone (`createPhoneCommandHandler`) and its lint tests. `App.tsx` passes its state in through a getter, so the handler reads state at the moment a command arrives. |
| `hooks/` | App-wide React hooks: navigation, floating Ante, idle detach and habits. |
| `model/` | App-wide logic without UI: lifecycle, boot, window transfer, release notes and submission. |
| `shell/sidebar/` | The sidebar, the project rail and project menus. |
| `shell/rail/` | Rail items, the Ante rail section, the settings rail and the update card. |
| `shell/titlebar/` | The title bar, menu bar, window controls and backdrop. |
| `shell/usage/` | The usage footer, provider chips and Pi usage. |
| `shell/notices/` | One-off prompts and dialogs, such as What's New and the GitHub star prompt. |
| `submitPaths.*` | The registry of every submit call site, and the lint test that enforces it. |

Test helpers shared across `src/` are in `tests/support/`. See the [walkthrough guide](../../../web/README.md) for browser checks.

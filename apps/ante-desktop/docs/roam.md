# Roam in Ante Desktop

Roam is experimental. The [Desktop source](../README.md) includes it. No public Mac installer ships it yet.

Choose **Settings → Appearance → Layout → Roam**. Your chats, tabs, projects, providers and tool approvals stay in the same workspace.

## Ask for a change

Type this in a blank chat input and press Enter.

```text
/customize move the sidebar right and use code review mode
```

From the default layout, this moves the sidebar right, widens chat, makes tabs compact and pins **Go to file**. The change starts as a preview. **Compare** shows the original. **Show preview** brings the proposal back. **Edit** lets you adjust the request. **Keep** saves the displayed change on this Mac. **Discard** or Escape in the review bar returns to the saved layout. An unfinished preview ends when the window closes, the project changes, or you open Settings.

For a draft you want to keep, use **Customize → Ask Ante** in the sidebar. Some phrases in chat also offer **Open in Customize**. That button copies your words into the editor and leaves the draft alone. Chat replies, source files and tool results cannot activate a layout.

## What can change

| Setting | Choices |
| --- | --- |
| Chat width | Reading, Wide, Full |
| Spacing | Compact, Roomy |
| Sidebar | Left, Right |
| Chat text | Standard, Large |
| Tabs | Standard, Compact |
| Composer | Standard, Tall |
| Pinned shortcut | None, Go to file, Inbox |

Try `/customize reading layout`, `/customize code review layout` or `/customize writing layout`. Those and common requests such as “larger text and roomy spacing” run locally. Manual controls under **Customize** and **More options** save immediately. **Reset** in that panel restores all seven defaults. Each manual change also enters history.

An open-ended request can use **Ask Ante**. Check the request before submitting. Desktop asks the model provider configured in Ante for a single suggestion. It supplies the request, the current layout and the allowed choices. It attaches no chat messages, project files or history. This turn has no tools, skills, automatic memory or saved Ante session. The provider may charge for inference. An unavailable provider or invalid response leaves the saved layout intact. Offline examples and manual controls remain available.

The preview accepts only a flat selection of listed values. It cannot execute source, load stylesheets, install plugins, grant permissions or change accounts. Only the desktop user can keep a proposal.

## Restore a layout

- After **Keep**, use **Revert** or **Redo** to switch back immediately.
- Later, type `/customize undo` to preview the preceding layout or `/customize history` to browse earlier versions. You can also open **Customize → Layout history**.
- Choose **Preview** beside an entry and then **Keep**. A restore creates its own undo point. Use `/customize reset` to preview the defaults first.

History stores the previous 20 layouts and timestamps on this device. It omits prompts, provider responses, paths and project names. Another change made during review invalidates the old proposal. A failed save can be retried.

## Project tools and source

**Project tools** expands file navigation and the available tools. **Archive** shows archived conversations. **Back to chats** returns to the list.

For a project-specific panel, use **Draft a panel** in a local project. Try “Show the last test failure for each branch and let me open its log.” Review the draft before you send it. Project plugins require trust, including after edits.

For deeper interface changes, open a checkout containing this layout. Either the repository root or its `apps/ante-desktop` folder works. In **Customize → Desktop source**, choose Sidebar, Conversation, Composer, Tabs or Appearance. Desktop checks only the listed files in this project. Open a component or stylesheet. **Draft in chat** points to the last file you selected in that section, or to the first component by default. Review the diff, run the tests and rebuild your development copy for core source edits. Live layout preferences need no checkout or rebuild.

## For developers

An authorized Desktop session can request `app.catalog` with an empty object. Its `desktopSource.liveLayout` describes the supported options and the local user commands. The catalog exposes neither the current layout nor a command to accept a proposal. Its source map contains relative paths. Resolve them against a Desktop checkout.

```sh
ante-desktop app app.catalog --json '{}'
ante-desktop app guide plugins
```

The sidebar and catalog use [one file map](../src/features/agent-app/model/desktopSource.ts). Live proposals and the catalog use [one set of choices](../src/features/settings/model/roamSchema.ts). The [review bar](../src/features/settings/ui/RoamStudio.tsx) lives outside the sidebar and conversation. The [layout styles](../src/styles/roam.css) apply only in Roam.

From the Desktop folder with dependencies installed, run the focused tests and build the frontend.

```sh
node_modules/.bin/vitest run \
  src/features/settings/model/roam \
  src/features/settings/ui/RoamStudio.test.tsx \
  src/app/shell/sidebar/RoamSidebar.test.tsx \
  src/app/roam.mount.test.ts \
  src/features/agent-app/model/agentAppCatalog.test.ts \
  src/integrations/harness/providers/ante/anteLayout.test.ts
npm run build
```

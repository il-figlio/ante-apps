# Changelog

This file covers Ante Desktop.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.17.11] - 2026-12-31

### Added

- Choose Roam in Settings → Appearance → Layout for a simpler workspace. Your current layout stays selected until you switch.
- In Roam, type `/customize move the sidebar right and pin files` to try a change. Compare it with your current layout, then choose Keep or Discard.
- Restore any of your last 20 layouts with `/customize history`. Use `/customize undo` to preview the previous one.

## [0.17.10] - 2026-12-29

### Fixed

- If a phone message times out and the Mac confirms it later, checking the original request can recover that confirmation even after you change permissions.
- A missing reply stays visible when a task finishes without an answer.
- Model names, account controls and permission choices fit better in smaller windows.

### Changed

- Review project settings when you need them. Opening the app no longer brings up a list of project rules.
- New chats use one agent. You can still open earlier group sessions and recover saved drafts. Group runs and live steering remain in preview.

## [0.17.9] - 2026-12-27

### Security

- An update is installed only when the app in it has the version you were offered and is newer than the one you run. The signature was always checked, but it does not cover the version number that is announced with it. This also holds for an update that installs when you quit. It applies to updates that 0.17.9 installs, not to the update to 0.17.9.
- Not in the notes of 0.17.8: **Ante Desktop does not run Pi, OMP and fx any more, since 0.17.8.** They did not ask you before they ran commands and changed files, whatever access mode was shown. You can still read, search and export your chats with them, and go on in the same chat with another agent. Automations and Antes set to one of the three do not run until you choose another agent for them.
- Not in the notes of 0.17.8 either: a project can bring agent settings, Git settings and hooks of its own that allow commands, start programs or send your work somewhere else. Since 0.17.8 Ante Desktop shows them to you and asks before an agent or Git follows them, and again when they change. Projects that use husky, git-crypt, nbstripout or their own hooks may ask once.
- In a project that a turn from the phone has worked in, or any opened project while phone pairing is on, Ante Desktop runs Git with limits, because such a turn could have prepared files that Git acts on. A push sends only the branch you see. **A separate repository inside such a project folder can still be looked at and committed to, but Ante Desktop does not fetch, pull, push, sign commits or work with the pull request of its branch there.** The Inbox still shows the issues and pull requests of the GitHub repository that it names, and you can act on them there. It says so; use a terminal for that. The project itself, its worktrees and its ordinary submodules are not affected. What you see in the history of such a project is what a push sends, also where Git replacements (`git replace`) are set. A turn from the phone can only start in a project that you opened on the desktop; until now, a chat without a project could make every folder in your home folder count as opened. A worktree that Ante Desktop made before this version, and in which nothing was done on the desktop yet, has to be opened there once before the phone can start in it. If you remove a separate repository inside a used project yourself, Ante Desktop does not sync from that one folder until you start it again. With phone pairing on, this also means: if you open a folder that holds many repositories, such as `~/projects`, none of them syncs in Ante Desktop, even before a phone has worked there. That stays so after you remove the folder from your projects, so open the repositories themselves and not the folder around them.
- Ante Desktop no longer looks for Pi, OMP and fx on your Mac, reads Pi’s usage or offers updates for Pi. Your chats with them stay as they were.

### Added

- In builds with phone access, **Pair phone** shows when access is off and guides iPhone and iPad users to Ante Mobile. Pairing is experimental.
- Chats that wait for you stand at the top of the sidebar under “Needs you”, with those that are working below, from all your projects on this Mac and from all windows. A second line says what a chat needs: an approval, an answer or a look at its plan. You can turn the groups off in the sidebar’s filter menu, with “Needs you and Working first”.
- A reminder can wait for a chat instead of a time: “When it replies or needs me”.
- Export a chat as a Markdown file from its menu in the sidebar, with or without what the tools printed.
- Searching in the model picker looks through the models of all your agents at once. Favorites and recent choices come first.

### Changed

- In the model menu, Quick Composer and default model settings, identify the provider and account beside the model. OpenAI and Anthropic subscription and API choices have distinct names.
- Chats that finished while you were not looking stay marked after a restart and in every window.
- Long tool output keeps its beginning and its end in the chat, because the end is where a failed command says why. Before, only the beginning was kept.
- When memory runs low, Ante Desktop stops one idle agent and says which. It starts again when you send a message.
- Deleting several chats names those that are still running, and those with text you never sent. Deleting one chat names unsent text too.
- Deleting a worktree names the files with changes in it, and asks again if one more file changed while you were deciding.
- Deleting an automation or a habit asks again if it changed meanwhile, in another window or by an agent.
- A chat on another machine shows within about two seconds that it needs you, even while it is not on screen.

### Fixed

- Accounts counts usable model providers, including API keys. A saved sign-in without an assigned model stays visible. Setup now remembers which provider you selected for a key.
- When an upgrade runs out of space, saved agents stay visible. Renaming or removing one while the copy is pending carries through to the next start. Retrying keeps a previously cleared list empty.
- If your settings could not be carried over to 0.17.8 at the first start, because there was no room for a second copy, the next start could leave your Antes out of the list and keep default settings. They are now carried over at the next start with room, and Antes you made meanwhile stay in the list. Chats, notes and the files of your Antes were not affected.

## [0.17.8] - 2026-12-24

This update improves how Ante Desktop saves your work, handles approvals and recovers interrupted conversations.

### Changed

- Review the full command or edit before you allow it. If a request is too long for its card, open the conversation to see the details.
- When a request changes, Ante asks again. Each approval applies to a single request.
- In Supervised, Auto-accept edits and Plan modes, Ante keeps subagents and connected MCP tools off. You can still use them in Auto and Full access.
- Ante Desktop requires macOS 13.5 or later on a Mac with Apple silicon.

### Fixed

- Opening a chat from history keeps the draft and attachments in your current tab.
- A picture you paste stays with your saved draft or retried message after a restart.
- Notes keeps checklist edits and tags when a save fails. Edits to different parts of a note in two windows are merged.
- Deleting a note keeps pictures that another note, chat, artifact or automation still uses.
- Opening a second window leaves pending approvals in the first window intact.
- Removing a project asks about unsaved files before removing worktrees. Cleanup checks for new changes before it deletes a worktree.
- The installer checks the copy of Ante Desktop in the destination folder. A copy on a mounted backup no longer makes the installer ask it to quit.

## [0.17.7] - 2026-12-22

### Security

- Phone approval requests now follow the device that delivered the active message, not a queued message waiting to run.
- Desktop rechecks current permissions before returning a previous command result to a phone. Revoking a phone also closes an idle connection immediately after pairing.

## [0.17.6] - 2026-12-22

### Security

- Applied macOS TCC responsibility disclaim to `gh auth status` and `gh auth token` probes (`fs.rs`, `inbox_media.rs`) and expanded disclaim regression guards.
- Restricted sandboxed phone-turn child processes to an explicit minimal allowlisted environment via `disclaim::apply_cleared`.
- Redacted web-search provider credentials before clipping error messages across all key lengths, and pinned `/usr/bin/security` and `/bin/ps` on macOS.
- Ante Mobile accepts both `ante-mobile://pair` invitations and links generated by earlier versions.

### Fixed

- Bounded `ante` harness stdin writes so stalled writes cannot block turn watchdogs or shutdown termination.
- Added `ui-harness` worker exit draining, moved worker startup outside the global registry lock with RPC-deadline writes, and closed a plugin-service shutdown registration race.
- Added a pre-mount bootstrap failure fallback and wrapped floating chat in `<ErrorBoundary>`.
- Hardened upgrade migrations: ownership-checked MCP server migration with `disabled_mcp_servers` carry-over, symlink-safe bundled skill installs, transient vs. permanent Keychain error handling, `.DS_Store`-tolerant data migration, and exact managed shell PATH line matching.
- Surfaced Git subprocess exit codes/signals in checkpoint tests and isolated pasteboard URL-policy tests from the live macOS clipboard.
- Made remote browser and mobile settings polling visibility-aware and single-flight, and retained attempt-numbered release-gate failure logs.

### Changed

- Improved dark-theme secondary/placeholder contrast to WCAG AA, added visible 2px focus rings on API-key inputs, and gave Antix a distinct provider mark.
- Added upstream VS Code Material Icon Theme MIT attribution in `NOTICE`/`PROVENANCE.md`, gated the voice helper's MPL source notice on actual MPL packages, and replaced live parity fixture IDs with synthetic IDs.

## [0.17.5] - 2026-12-21

### Fixed

- Disclaimed TCC responsibility for the `ui-harness` MCP worker and `--version` probe so browser-use subprocesses never inherit Ante Desktop's permissions (R1).

### Changed

- Renamed the runtime MCP server (`ante-desktop`), tool prefix (`ante_desktop__*`), bundled skill (`ante-desktop`), app guide, prompt brief, and shell PATH marker (`# ante-desktop:path`), migrating previous MCP entries and PATH lines automatically.

## [0.17.4] - 2026-12-15

### Fixed

- Floating chat explains paused messages and lets you send the queue or retry an interrupted prompt first. Turns without a reply show their outcome and link to their activity.
- Failed approval and question responses stay actionable. New decisions no longer rewrite earlier approval history.
- Desktop restores missing agents and model preferences after the rename. You can import the previous Claude phone token from Settings › Connections on request.
- About now identifies the build and source revision. Update checks explain when they cannot distinguish builds of the same version.
- A failed or empty second naming pass is no longer asked again after every finished turn, which spent tokens each time.
  It now runs at most once per session until the app restarts.
- Git commands the app runs for its own bookkeeping — checking ignore rules, reading the index, validating a branch
  name, cloning — now run as their own process rather than under the app's name. On a Mac where `git` is the owner's
  own wrapper script, those commands could previously reach files through permission the owner had granted the app.
- macOS bundles now carry the licence notices for the open-source app Ante Desktop is built on, for Parrot and for their dependencies, including the source for the two MPL-2.0 libraries. The voice helper keeps its own copy when installed outside the main app.
- Release packaging rejects missing, changed or stale notices and checks the ZIP, DMG and updater archive before recording a release.
- Settings > About opens the bundled licenses instead of claiming optional Sheets source ships in the base app.

### Added

- **Agents can search the web and read pages.** The new `web.search`, `web.fetch` and `web.providers` app actions go
  through Parallel, Exa or Firecrawl, using your own API key from Settings › Ante agents › Web search. Keys stay in
  the login keychain. With no key, agents use Parallel's and Exa's free, rate-limited search. Any agent with app access can use them, over the `app` CLI or MCP. See
  [web search](docs/web-search.md).
- **Agents can use your Chrome and Mac apps, if you allow it.** The `browse.*` app actions run browser-use's
  ui-harness for each agent session. Settings › Ante agents › Browse with ui-harness has one switch for this app and
  four shared with Ante Spotlight: Chrome, Mac apps, Passwords and Passkeys, all off at first. See
  [browsing with ui-harness](docs/browse.md).

### Changed

- **Notifications say which agent, which session and what happened.** The banner title names the agent and the state
  ("AnteShades finished", "Claude Code needs approval", "Ante has a question"), the subtitle names the session and its
  project, and the body is still the reply, the approval or the question. An Ante shows under its own name and without a
  project label, since it works across projects. Clicking a banner still opens that exact session.
- **Sessions another session launched share its banner.** A worker of a lead, a session an Ante started or one started
  through the app CLI no longer announces itself separately while its launcher is still working. When the launcher
  finishes, its banner says how many launched sessions finished. If the launcher is idle or gone, the banner says who
  launched the session. Approvals and questions are never folded, because someone has to answer them.
- **Sessions get better automatic names.** A session opened with "hi", "continue" or a pasted code block is no longer named
  after it: greetings, filler, code fences and markdown markers are skipped, and a long first line is cut at a word. A
  session that has no title yet is named by what it was asked instead of "New session".
- If the model's naming pass is missing or fails, it runs once more after the first reply, using the first prompt and the
  first reply, and replaces the title only if nothing changed it meanwhile. A title you typed is never touched.
- **Ante Desktop by Antigma** uses a new macOS identifier. Quit the previous version before opening the new app.
  If the new data folder is empty, the app copies the old data except logs and the voice helper. The old folder
  stays in place. Check your projects and connections before removing the old app. Use only one version at a time.
- **macOS asks for the microphone once more.** The voice helper has its own identity, which moved with the app, so
  the permission you granted the previous helper does not carry over. Dictation prompts on first use and then works
  as before.

### Experimental

- **Swarms.** Choose Swarm in the composer, enter one item per line and set how many agents can run at once.
  Follow their progress together. In builds with remote machines enabled, use the same machine picker for a
  single session or a swarm. If the host can't open the project, the draft stays in the composer for retry.
- **Run agents in an exe.dev sandbox.** In Settings > Connections, choose Add machine > Sandbox. Each sandbox appears
  alongside your other machines. Removing the connection does not stop billing. Delete the VM on exe.dev, even if
  setup fails. Sandboxes are experimental and still need end-to-end testing. They require a build with remote machines enabled.

## [0.17.2] - 2026-12-11

### Changed

- **The mascot picker offers the Ante, not a zoo.** A project's mascot used to be dealt from nine arcade creatures —
  an invader, a robot, a crab, a mushroom — or the Ante. The picker now offers the Ante and three of its looks:
  plain, cheer, shades and wink. A project or group you had already given a creature draws the Ante instead; your
  choice is still stored, so if the creature ever comes back, so does it.
- **Antes are named after how they look.** An Ante you never named went by whichever arcade creature it was dealt, so
  you ended up talking to AnteRobot and AnteCrab. It now goes by its look's most distinctive trait — AnteShades,
  AnteWink, AnteClassic — numbered when another Ante has the same name, and renamed when you change its look. The
  number comes from the Ante itself, so reordering the rail never shuffles names.
  A name you typed is kept, unless it is exactly the name that Ante would have been given automatically, which is
  indistinguishable from never having named it. Those Antes get a real name on this build.
- **The Ante customizer fits on screen.** It ran off the bottom of the window and the lower half could not be reached.
  Each field is now one compact row, the preview sits beside its mood chips, the Body row is gone because it offered
  one option, and Blush folded into the Glasses row. About half its old height.

### Added

- **Settings > Chat > Ante looks** decides how every Ante is drawn: the plain brand Ante, a variation generated per
  Ante, or the look each one has saved. A generated look stays put until you press Shuffle, varies only the traits
  you tick, and uses brand colours only. It never edits the look an Ante has saved, and the customizer always edits
  that saved look.

## [0.17.1] - 2026-12-10

### Fixed

- **A project's icon is the Ante.** The sprite beside a project name was dealt from a roster of arcade creatures by
  hashing the project's path, so most projects showed something that is not the product's mascot — most often a Space
  Invaders alien, and before that a ghost left over from an earlier design. Every project now shows the Ante, drawn from the
  brand artwork, unless you pick another mascot for it from the project menu.
- **The pane for creating an Ante scrolls.** Its mascot and colour customizer is taller than the popover it opens in,
  and the popover clipped it, so the lower half could not be reached at all.
- **The Ante that runs along the composer, and the idle game on an empty session, are back.** Both were switched off
  unless "Show other harnesses" was on, which is off by default and says nothing about mascots. Their switches, in
  Settings > Chat > Extras, were hidden behind that same setting and are now always there.

### Changed

- **A new app icon.** The Antigma mark on its own, in brand orange on a flat charcoal tile. The window frame that
  used to sit behind the mark is gone, and so is the relief: the tile is flat, and the mark is the whole icon. The
  menu bar mark, the Dock and Liquid Glass icons and the favicon all follow it.
- **The owner update channel has a new signing key.** The key published for it carried no private half on the release
  machine, so no owner build could be signed for that channel. If you run an owner build of 0.16.0 or 0.17.0, it will
  not accept 0.17.1 as an update: install this one from the disk image by hand. Builds on the stable channel are
  unaffected and keep updating as before.

## [0.17.0] - 2026-12-10

Ante Desktop brings Ante agents into one workspace. This first release builds on an open-source
desktop app for coding agents.

### Added

- **Updates inside the app.** Signed builds check for updates quietly at launch and every few hours, and show a
  non-blocking banner with the new version's notes and "Install and relaunch". Nothing installs without your click, or
  until you quit if you turn on "Install on quit". Settings > About > Updates shows the channel and last check, has
  "Check now", and a switch for automatic checks. External releases update from the `stable` channel and your own
  builds (including phone-pairing builds) from the `owner` channel; a build only ever takes updates for its own
  channel. Every update is verified against the app's signing key before it is installed.
- **Signed and notarized.** Releases are Developer ID signed, notarized and shipped as a DMG: drag to Applications and
  open, with no "Open Anyway" step. The app's JIT entitlements were removed.
- **It heals itself.** If Ante exits mid-turn it restarts and reconnects, and the turn shows "Reconnected" with a Retry
  button (prompts are never resent on their own). Slides and Sheets services restart after a crash or when they stop
  answering, a panel that won't start shows the error and a Retry, and a frozen window relaunches itself.
- **Markets stays inside its rate limits.** Requests are shared and cached, and a rate limit pauses every Markets feed
  together for a short, growing interval instead of surfacing an error in each view.
- **Export diagnostics.** Help > Export Diagnostics… (also in Settings > General > About) writes a zip of the app's logs and
  crash reports, with secrets and your home path scrubbed, after showing exactly what goes in.
- **Health at a glance.** A dot in the sidebar turns amber or red when a service, Markets or the window needs attention,
  with Retry, Open logs and Export diagnostics.
- **Onboarding polish.** Account links work during setup, a second window waits for the first, the last step checks the
  engine, Node, Slides, Sheets and Markets, and Settings can run onboarding again.
- **You approve what agents persist.** An agent changing its memory, soul or habits, toggling automations, or acting on
  sessions in another project asks you first.

- **Ante is the built-in engine.** Sessions run on `ante`, with a picker grouped by account and only the models you can
  actually use. Sign in and manage accounts from Settings > Accounts. The inherited Claude and Codex engines stay available where installed.
- **First launch sets everything up.** A short splash, then onboarding: it installs the bundled `ante` (verified before it
  runs, never over an existing install), picks a workspace folder (default `~/Ante`), and offers an opt-in PATH entry.
  If `ante` is already installed you skip straight to the app.
- **Agents that can use the app.** The "App tools" setting lets an agent open sessions, notes, boards, automations, previews
  and plugin panels through the app, with an access policy you control. Images you paste or drag are passed to the agent.
- **Parallel runs, Delegate and Council.** Run several agents on one task in separate worktrees, hand a task to a helper
  agent, or ask a Council of agents and get one synthesis saved as a note. Per-role models and effort are configurable.
- **Notes, boards and automations.** Project notes are plain markdown files under `.ante/notes/`, with boards, KaTeX math,
  an outline and checkable tasks. Automations and reminders run from the app, and right-click quick actions start them.
- **A preview pane.** Open a local dev server, a file or a web link beside the conversation, with screenshots and a console
  the agent can read.
- **Plugins.** Bundled and local plugins add panels, sidebar entries, menu-bar items, commands and schedules. Every plugin
  must be trusted by you before it runs. Two ship in the box:
  - **Slides** (based on the MIT-licensed open-slide): create and edit slide decks in a panel, by hand or by asking the agent.
  - **Sheets** (preview): a spreadsheet app you can open in a panel or drive from the agent. It is licensed AGPL-3.0 and runs
    as a separate program; its license and full source ship inside the app.
- **Markets.** A live Hyperliquid view with a list, detail pages, candlestick charts with indicators (moving averages, RSI,
  MACD and more), an order book, per-project watchlists, a ticker strip, alerts, and a "signals" view for grid and strategy
  observations. These are observations, not trading advice. Optional menu-bar ticker.
- **Menu bar and tray.** An optional second status item with a ticker, built-in items and plugin entries.
- **Launch from anywhere.** Press Option-I then Space to bring Ante Desktop forward, even when it is closed.
- **A new look.** Ante and Antigma branding, a new app icon, and a pixel Ante mascot in the empty state.
- **Build from source without release keys.** `npm run build:app` builds an ad-hoc signed copy of the app
  with no update feed (add `-- --voice` for dictation). See `docs/building.md`; how the signed, experimental releases
  are made and checked is in `docs/releasing.md`.

### Changed

- The macOS bundle identifier changed on 2026-11-23. Earlier builds used `ai.antigma.ante-desktop`.
- A turn now times out after 20 minutes without any activity from Ante, rather than after 30 minutes of wall-clock time.
  Time spent waiting on your approval or an answer does not count.
- Plugin MCP servers get only an allowlisted environment plus their manifest `env`: the basic plugin variables, proxy
  and CA-certificate settings, and `SSH_AUTH_SOCK`. App tokens and other variables from the app's environment are not
  passed on. See SECURITY.md.
- **ante is installed from ante.run, not bundled.** The app no longer ships the `ante` CLI. On first run it installs
  Antigma's current stable release from `download.ante.run` (the release `curl -fsSL https://ante.run/install.sh | bash`
  installs), after checking the published SHA-256, Antigma's Developer ID signature and the reported version, or you
  run that command yourself and press "Check again". An existing `ante` is still used as it is, and a newer release is
  offered as an upgrade. The app is about 30 MB smaller, and Settings > What's new links to ante's own release notes.
- **Ante files are never signed at launch.** An Ante folder without a signed manifest, such as one copied from Ante
  Desktop, now waits for you to review it once and Accept. Before, the first launch signed such a folder without
  asking, which would also have accepted an edit made outside Ante with the manifest and signed copies deleted.

### Fixed

- Council synthesis no longer fails to start, and a failed synthesis offers Retry.
- The agent no longer stops responding after you keep a plugin preview open (a preview-state deadlock), and the app keeps a
  structured log of its own events (ids, sizes and durations only) for diagnosing problems.
- Replies that ended with a late "thinking" record no longer fold the answer into the work trail.
- Markets no longer shows a transient "HTTPS" error when Hyperliquid answers HTTP 429; requests back off and pause briefly.

### Known limitations

- **Apple silicon only.** There is no Intel build.
- **Not notarized.** The app is ad-hoc signed, so macOS asks you to approve it once ("Open Anyway"). Check the published
  SHA-256 before you open it. See `docs/ante/DISTRIBUTION.md`.
- **No automatic updates.** Update by downloading the new zip.
- **Sheets is a preview** and has had the least use.
- The first version has been exercised mainly by its authors; expect rough edges and use Export diagnostics (when present)
  or the log in the app's Application Support folder when reporting one.

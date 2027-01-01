# The `.ante/` workspace folder

Every project can carry a `.ante/` folder at its root. It is plain files, so you
(and agents) can edit it with normal tools. Ante Desktop also keeps a few files
of the same kind in its app data directory, which apply to every project.

| Path | What it is |
| --- | --- |
| `.ante/AGENTS.md` | Standing rules for this project, appended to every session's rules. |
| `<app data>/AGENTS.md` | Standing rules for every project. Applied before the project file. |
| `.ante/worktree-setup` | Executable script run once in each new worktree. |
| `.ante/skills/<name>/SKILL.md` | Project skills. Ante loads them natively; Ante Desktop indexes them for the other harnesses. |
| `.ante/notes/**.md` | The project's notes, as files. Edits sync with the Notes view (conflicts are kept in `.ante/notes/.conflicts/`). |
| `.ante/previews/` | Screenshots from `preview.screenshot`. Git-ignored automatically. |
| `.ante/settings.json` | Ante's project settings, including `mcp_servers`. |
| `.ante/plugins/<id>/` | Project plugins (`ante-plugin.json`). A project plugin stays disabled until you trust it once. |

## AGENTS.md rules

- Both files are optional. Empty or whitespace-only means absent.
- Each file is read up to 32 KB; longer files are cut with a `[truncated]` marker.
- A project file that is a symlink resolving outside the project is ignored.
- Order in the rules: app data file first, then the project file.
- Rules reach every harness. Ante receives them as the system prompt when a
  session starts. Other harnesses get them in the first turn of a native session.
- After you edit a file, new sessions use it immediately and a running session
  is sent the new version once, on its next turn.
- Keep them short and imperative: conventions, commands to run, things to avoid.

## worktree-setup

When Ante Desktop creates a worktree (the worktree picker, Parallel, Delegate
workers), it runs `<project>/.ante/worktree-setup` once if the file exists and is
executable (`chmod +x`) and you have approved it.

- Approval: the first time (and whenever the script changes), the notice says
  the project has a setup script and offers **Review and run**, which shows the
  script's path and whole text (scripts over 256 KiB are refused); approving
  runs it for that worktree and remembers the approval for that project and
  that exact script (SHA-256).
  Approvals are stored with plugin trust in `<app data>/plugins/state.json`.

- Working directory: the new worktree.
- Environment: `ANTE_PROJECT_ROOT` (the main checkout) and `ANTE_WORKTREE` (the new worktree).
- Limit: 10 minutes, after which the script's process group is killed.
- It runs in the background; the worktree is usable immediately.
- Output goes to `ante-worktree-setup.log` inside the worktree's git directory
  (`git rev-parse --absolute-git-dir` in the worktree). A notice shows running,
  done or failed, with a View log button.
- A failure or timeout never deletes the worktree; it is reported only.
- A non-executable script is skipped with a notice telling you to `chmod +x`.
- The script is not run again for the same worktree. Make it idempotent anyway.
- Windows: project hooks are not run yet. The script is read only through
  directory handles that refuse links out of the project, which exists on macOS
  and Linux only, so on Windows a project with a hook gets a "not supported"
  notice and worktrees without one are unaffected.

Typical script:

```sh
#!/bin/sh
set -e
cp "$ANTE_PROJECT_ROOT/.env" .env 2>/dev/null || true
npm ci
```

## Skills, notes, previews, settings, plugins

- Skills: a folder with a `SKILL.md` (front matter `name`, `description`). Agents
  load one when its description matches the task.
- Notes: Markdown files. Create or edit them directly; the Notes view picks them up.
- Previews: do not commit; they are excluded through `.git/info/exclude`.
- Settings: `.ante/settings.json` overrides Ante's user settings for the project.
- Plugins: see the plugin authoring skill; `plugins.new` scaffolds one.

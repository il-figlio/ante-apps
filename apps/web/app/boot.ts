// Runs before any Ante Desktop module loads: the Tauri bridge, the app's saved settings and
// the native commands it calls, answered with synthetic data. Imported first by main.tsx.
import type { Session } from "@desktop/features/sessions/model/session";
import { ACTIVE, ANTE_AUTH, ANTE_CATALOG, NOTES, PROJECTS, ROOT } from "./script";

export const demo: { sessions: Session[] } = { sessions: [] };
export const params = new URLSearchParams(location.search);
export const scene = Number(params.get("scene") ?? 0);
export const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
// Each scene gets a fresh iframe. Keep Desktop's settings out of the host site's storage.
const settings = new Map<string, string>();
Object.defineProperty(window, "localStorage", {
  value: {
    get length() { return settings.size; },
    key: (index: number) => Array.from(settings.keys())[index] ?? null,
    getItem: (key: string) => settings.get(key) ?? null,
    setItem: (key: string, value: string) => { settings.set(key, String(value)); },
    removeItem: (key: string) => { settings.delete(key); },
    clear: () => settings.clear(),
  } satisfies Storage,
});
localStorage.setItem("ante-desktop.insetLayout", "0");
localStorage.setItem("ante-desktop.pacedReveal", "0");
localStorage.setItem("ante-desktop.newLayoutPromptDismissed", "1");
localStorage.setItem("ante-desktop.recentProjects", JSON.stringify(PROJECTS.map((p) => ({ path: `${ROOT}/${p}`, openedAt: Date.now() }))));

export const log = (...a: unknown[]) => console.info("[demo]", ...a);

// ---------- native bridge ----------
export const missing = new Set<string>();
const empty = new Set(["item_folders_list", "plugins_catalog", "list_external_editors", "plugins_take_scheduled_prompts", "automations_list", "automation_runs_list", "automation_runs_recover", "reminder_list", "list_skills", "list_project_files",
  "linear_list_teams", "linear_list_issues", "jira_list_projects", "jira_list_issues",
  "gitlab_list_work_items", "gitlab_list_todos", "azure_devops_list_work_items", "azure_devops_list_todos",
  "git_github_repositories", "git_github_work_items", "github_ante_star_status"]);
// Connector statuses the Inbox polls. None are connected in this demo, so the
// provider pills show their signed-out state instead of surfacing bridge errors.
const statuses: Record<string, unknown> = {
  linear_status: { connected: false },
  jira_status: { connected: false, site: "", email: "" },
  gitlab_status: { connected: false, url: "" },
  azure_devops_status: { connected: false, url: "", organization: "" },
  git_github_status: { connected: false, installed: false, authenticated: false },
  cleanup_local: { defaultBranch: "main", mergedBranches: [], goneBranches: [] },
};
const quiet = new Set(["workspace_set_snapshot", "workspace_set_open_sessions", "plugin:event|emit", "set_dock_badge", "set_traffic_lights_visible", "schedule_configure", "quick_composer_prepare", "quick_composer_set_enabled", "launch_hotkey_set_enabled", "mobile_window_ready", "phone_pin_project", "app_tools_mcp_set", "plugin:event|unlisten", "plugin:window|set_title", "set_window_background_blur", "reminder_configure", "reminder_register_window", "autosave_set_enabled", "keybindings_set_overrides", "control_save"]);
// Tauri events: listeners register a callback id; the demo emits to them like the backend would.
const callbacks = new Map<number, (e: unknown) => void>();
const listeners = new Map<string, number[]>();
let nextCallback = 1;
const transformCallback = (cb: (e: unknown) => void) => { const id = nextCallback++; callbacks.set(id, cb); return id; };
export function emitEvent(event: string, payload: unknown) {
  for (const id of listeners.get(event) ?? []) callbacks.get(id)?.({ event, id, payload });
}
export const replies = new Map<string, (r: unknown) => void>();
const project = ROOT + "/Relay";
let defaultModel: { provider: unknown; model: unknown } = {
  provider: "anthropic-subscription", model: "claude-opus-5-6",
};
const answers = new Map<string, unknown>();
const branch="fix/comment-retry";
const deltas=[{relative:"src/comments.js",additions:2,deletions:1},{relative:"test/comments.test.js",additions:26,deletions:0}].map(f=>({...f,path:project+"/"+f.relative,status:"modified",staged:false,unstaged:true}));
answers.set("git_branches",{current:branch,detached:false,branches:[{name:branch,current:true,remote:null},{name:"main",current:false,remote:null}]});
answers.set("git_diff_index",{branch,head:"sample",files:deltas,additions:28,deletions:1,remote:null,upstream:null,defaultBranch:"main",ahead:0,behind:0,aheadOfDefault:0,headPushed:false});
answers.set("git_diff_stats",{files:2,additions:28,deletions:1});
answers.set("git_diff_files",answers.get("git_diff_index"));
answers.set("git_history",{head:"8846ad2",commits:[
  {sha:"8846ad2",shortSha:"8846ad2",parents:["73d02e1"],author:"Relay",timestamp:Math.floor(Date.now()/1000)-8200,subject:"Queue comments while offline",refs:[{name:branch,kind:"local"}],head:true},
  {sha:"73d02e1",shortSha:"73d02e1",parents:[],author:"Relay",timestamp:Math.floor(Date.now()/1000)-256000,subject:"Add the issue composer",refs:[{name:"main",kind:"local"}],head:false}
]});
answers.set("git_settings_pending",false);
answers.set("git_pr_status",null);
answers.set("stat_files",[]);
const changes = {"src/comments.js": {"original": "export function createCommentOutbox({ postComment, nextRequestId }) {\n  function enqueue({ issueId, body }) {\n    return {\n      issueId,\n      body,\n      status: 'queued',\n      comment: null,\n    };\n  }\n\n  // Both Post and Retry send the same outbox item.\n  async function send(item) {\n    if (item.status !== 'queued' && item.status !== 'failed') {\n      throw new Error(`Comment is already ${item.status}`);\n    }\n\n    item.status = 'sending';\n    try {\n      item.comment = await postComment({\n        issueId: item.issueId,\n        body: item.body,\n        clientRequestId: nextRequestId(),\n      });\n      item.status = 'sent';\n      return item.comment;\n    } catch (error) {\n      item.status = 'failed';\n      throw error;\n    }\n  }\n\n  return { enqueue, send };\n}\n", "current": "export function createCommentOutbox({ postComment, nextRequestId }) {\n  function enqueue({ issueId, body }) {\n    return {\n      issueId,\n      body,\n      clientRequestId: nextRequestId(),\n      status: 'queued',\n      comment: null,\n    };\n  }\n\n  // Both Post and Retry send the same outbox item.\n  async function send(item) {\n    if (item.status !== 'queued' && item.status !== 'failed') {\n      throw new Error(`Comment is already ${item.status}`);\n    }\n\n    item.status = 'sending';\n    try {\n      item.comment = await postComment({\n        issueId: item.issueId,\n        body: item.body,\n        clientRequestId: item.clientRequestId,\n      });\n      item.status = 'sent';\n      return item.comment;\n    } catch (error) {\n      item.status = 'failed';\n      throw error;\n    }\n  }\n\n  return { enqueue, send };\n}\n"}, "test/comments.test.js": {"original": "import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport { createCommentOutbox } from '../src/comments.js';\n\nconst draft = { issueId: 418, body: 'Reproduced on the train between Wi-Fi networks.' };\n\nfunction setup(...failures) {\n  const requests = [];\n  const saved = new Map();\n  let sequence = 0;\n  const outbox = createCommentOutbox({\n    nextRequestId: () => `req-${++sequence}`,\n    async postComment(request) {\n      requests.push(request);\n      const failure = failures.shift();\n      if (failure === 'offline') throw new Error('No connection');\n\n      // Relay returns the original row when a request is delivered twice.\n      const { issueId, body, clientRequestId } = request;\n      if (!saved.has(clientRequestId)) {\n        saved.set(clientRequestId, { id: saved.size + 1, issueId, body });\n      }\n      if (failure === 'lost-reply') throw new Error('Connection reset');\n      return saved.get(clientRequestId);\n    },\n  });\n  return { outbox, requests, saved };\n}\n\ntest('posting replaces the pending comment with the saved row', async () => {\n  const { outbox } = setup();\n  const item = outbox.enqueue(draft);\n  const pending = outbox.send(item);\n  assert.equal(item.status, 'sending');\n  assert.deepEqual(await pending, { id: 1, ...draft });\n  assert.equal(item.status, 'sent');\n  assert.equal(item.comment.id, 1);\n});\n\ntest('two intentional posts with identical text create two comments', async () => {\n  const { outbox, saved } = setup();\n  const first = await outbox.send(outbox.enqueue(draft));\n  const second = await outbox.send(outbox.enqueue(draft));\n  assert.notEqual(first.id, second.id);\n  assert.equal(saved.size, 2);\n});\n", "current": "import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport { createCommentOutbox } from '../src/comments.js';\n\nconst draft = { issueId: 418, body: 'Reproduced on the train between Wi-Fi networks.' };\n\nfunction setup(...failures) {\n  const requests = [];\n  const saved = new Map();\n  let sequence = 0;\n  const outbox = createCommentOutbox({\n    nextRequestId: () => `req-${++sequence}`,\n    async postComment(request) {\n      requests.push(request);\n      const failure = failures.shift();\n      if (failure === 'offline') throw new Error('No connection');\n\n      // Relay returns the original row when a request is delivered twice.\n      const { issueId, body, clientRequestId } = request;\n      if (!saved.has(clientRequestId)) {\n        saved.set(clientRequestId, { id: saved.size + 1, issueId, body });\n      }\n      if (failure === 'lost-reply') throw new Error('Connection reset');\n      return saved.get(clientRequestId);\n    },\n  });\n  return { outbox, requests, saved };\n}\n\ntest('posting replaces the pending comment with the saved row', async () => {\n  const { outbox } = setup();\n  const item = outbox.enqueue(draft);\n  const pending = outbox.send(item);\n  assert.equal(item.status, 'sending');\n  assert.deepEqual(await pending, { id: 1, ...draft });\n  assert.equal(item.status, 'sent');\n  assert.equal(item.comment.id, 1);\n});\n\ntest('two intentional posts with identical text create two comments', async () => {\n  const { outbox, saved } = setup();\n  const first = await outbox.send(outbox.enqueue(draft));\n  const second = await outbox.send(outbox.enqueue(draft));\n  assert.notEqual(first.id, second.id);\n  assert.equal(saved.size, 2);\n});\n\ntest('retry after a lost reply returns the comment already saved', async () => {\n  const { outbox, saved } = setup('lost-reply');\n  const item = outbox.enqueue(draft);\n  await assert.rejects(outbox.send(item), /Connection reset/);\n  assert.equal(item.status, 'failed');\n  assert.equal(saved.size, 1);\n\n  const result = await outbox.send(item);\n  assert.equal(saved.size, 1);\n  assert.equal(result.id, 1);\n  assert.equal(item.status, 'sent');\n});\n\ntest('an offline retry keeps the same request ID until delivery', async () => {\n  const { outbox, requests, saved } = setup('offline', 'offline');\n  const item = outbox.enqueue(draft);\n  await assert.rejects(outbox.send(item), /No connection/);\n  await assert.rejects(outbox.send(item), /No connection/);\n  assert.equal(saved.size, 0);\n  assert.equal(item.status, 'failed');\n\n  await outbox.send(item);\n  assert.equal(saved.size, 1);\n  assert.deepEqual(requests.map(r => r.clientRequestId), ['req-1', 'req-1', 'req-1']);\n});\n"}};
answers.set("git_worktrees",{defaultRoot:project,worktrees:[{path:project,branch,head:"sample",isMain:true,locked:false,prunable:false,missing:false,dirty:true,sessionIds:[],unpushed:0}]});

const notes = new Map(NOTES.map(note => [note.id, note]));
async function invoke(command: string, args: Record<string, unknown> = {}) {
  if (command === "plugin:event|listen") {
    const id = args.handler as number;
    listeners.set(String(args.event), [...(listeners.get(String(args.event)) ?? []), id]);
    return id;
  }
  if (command === "control_reply") { replies.get(String(args.id))?.(args.response); replies.delete(String(args.id)); return; }
  if (!ACTIVE) {
    if (command === "git_branch") return args.cwd === project ? branch : "main";
    if (command === "git_worktrees" && args.cwd && args.cwd !== project) {
      return {defaultRoot: args.cwd, worktrees: [{path:args.cwd,branch:"main",head:"source",isMain:true,locked:false,prunable:false,missing:false,dirty:false,sessionIds:[],unpushed:0}]};
    }
    if ((command === "git_diff_index" || command === "git_diff_files") && args.cwd && args.cwd !== project) {
      return {branch:"main",head:"source",files:[],additions:0,deletions:0,remote:null,upstream:null,defaultBranch:"main",ahead:0,behind:0,aheadOfDefault:0,headPushed:false};
    }
  if(command==="read_text_file")return changes[deltas.find(d=>d.path===args.path)?.relative]?.current??"";
  if(command==="git_diff_stats"&&args.cwd!==project) return {files:0,additions:0,deletions:0};
  if(command==="git_file_diff") {
    const delta=deltas.find(d=>d.path===args.path || d.relative===args.path || d.relative===args.relative)||deltas[0];
    return {...delta,...changes[delta.relative],binary:false,tooLarge:false};
  }
  if(command==="list_dir"){
    const path=String(args.path);
    return (path.endsWith("/src")?["comments.js"]:path.endsWith("/test")?["comments.test.js"]:["src","test","package.json","README.md"]).map(name=>({path:path+"/"+name,name,isDir:name==="src"||name==="test",ignored:false}));
  }

    if (answers.has(command)) return answers.get(command);
  }
  if (command === "plugin:app|version") return "0.17.9";
  if (command === "plugin:window|is_fullscreen" || command === "voice_built" || command === "markets_feature") return false;
  if (quiet.has(command)) return;
  if (empty.has(command)) return [];
  if (command in statuses) return statuses[command];
  if (command === "notes_list") return [...notes.values()];
  if (command === "notes_get") return notes.get(String(args.id)) ?? null;
  if (command === "notes_delete") { notes.delete(String(args.id)); return; }
  if (command === "notes_upsert") {
    const input = args.note as typeof NOTES[number];
    const id = input.id || crypto.randomUUID();
    const saved = { createdAt: Date.now(), ...notes.get(id), ...input, id, updatedAt: Date.now() };
    notes.set(id, saved);
    return saved;
  }
  if (command === "session_list_by_project")
    return demo.sessions.filter((s) => s.cwd === args.cwd).map((s, i) => ({
      id: s.id, cwd: s.cwd, harness: s.harness, model: s.model, runtimeMode: s.runtimeMode, title: s.title,
      createdAt: Date.now() - i * 60_000, updatedAt: Date.now() - i * 60_000,
    }));
  if (command === "harness_exec") {
    const a = (args.args as string[]).join(" ");
    if (a === "auth list --json") return JSON.stringify(ANTE_AUTH);
    if (a === "catalog") return JSON.stringify(ANTE_CATALOG);
  }
  if (command === "ante_credential_pool_get") return { references: ANTE_CATALOG.providers.find((p) => p.id === args.provider)?.credential ?? null };
  if (command === "ante_credential_pool_set") return { backupPath: "" };
  if (command === "ante_default_model_get") return defaultModel;
  if (command === "ante_default_model_set") {
    defaultModel = { provider: args.provider ?? null, model: args.model ?? null };
    return;
  }
  // The fixture presents only Ante.
  if (/^harness_resolve_ante$/.test(command)) return { path: `/usr/local/bin/${command.split("_").pop()}` };
  if (command === "resolve_project_location") return { path: String(args.path), identity: String(args.identity ?? args.path) };
  if (command === "home_dir") return ROOT;
  if (command === "ante_verify") return { ok: true, manifest: "valid", changes: [] };
  if (command === "ante_read") return { text: null, hash: "" };
  if (command === "ante_load") return { id: "ante", dir: `${ROOT}/.ante`, soul: ACTIVE ? `You run the ${ACTIVE.projects.join(", ")} projects.` : "You run the Daybreak and Relay projects.", soulHash: "s", memory: "", memoryHash: "m", memoryPath: `${ROOT}/.ante/MEMORY.md`, topics: [] };
  if (command === "session_get" || command === "ante_session_get") return null;
  if (command === "app_cli_path") return "/usr/local/bin/ante-desktop";
  if (command === "workspace_rules") return null;
  if (command === "ante_session_upsert" || command === "session_upsert") {
    const { blocks: _b, ...summary } = args.session as Record<string, unknown>;
    return summary;
  }
  if (["phone_turn_boundary", "session_set_in_flight", "voice_history_set"].includes(command)) return;
  if (command.startsWith("session_checkpoint_") && command !== "session_checkpoint_status") return null;
  if (command === "mobile_status") return { enabled: false };
  if (command === "resource_usage") return { cpuPercent: 12, memoryPressure: 1 };
  if (command === "session_checkpoint_status") return { files: [] };
  if (command === "git_branch") return "main";
  if (command === "git_diff_stats") return { files: 0, additions: 0, deletions: 0 };
  if (command === "git_diff_index" || command === "git_diff_files")
    return { branch: "main", head: "demo", files: [], additions: 0, deletions: 0, ahead: 0, behind: 0, aheadOfDefault: 0, headPushed: true, remote: null, upstream: null, defaultBranch: "main" };
  if (["control_load", "reminder_take_open", "quick_composer_take", "read_text_file"].includes(command)) return null;
  missing.add(command);
  throw new Error(`Not available in this demo: ${command} ${JSON.stringify(args).slice(0, 0)}`);
}
Object.assign(window, {
  __demoMissing: missing,
  __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => {} },
  __TAURI_INTERNALS__: { metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } }, transformCallback, invoke },
});

// Production Desktop React components mounted on fictional data. No host or inference.
import { demo, emitEvent, log, params, reduced, replies, scene } from "./boot";
import { createRoot } from "react-dom/client";
import "./styles.css";
import { newSession, type Block } from "@desktop/features/sessions/model/session";
import { newTab } from "@desktop/features/workspace/model/layout";
import App from "@desktop/app/App";
import { registerHarness } from "@desktop/integrations/harness/core/registry";
import * as antes from "@desktop/features/antes/model/ante";
import { ACTIVE, FALLBACK, HOME, PROJECTS, PROMPTS, ROOT, SCRIPTS, SESSIONS, type Step } from "./script";


// ---------- sessions ----------
const sessions = SESSIONS.map((s, i) => ({
  ...newSession(s.harness as "ante", `${ROOT}/${s.project}`),
  id: `demo-${i}`,
  title: s.title,
  blocks: s.history.map((text, j): Block => ({ id: `h${i}-${j}`, role: j % 2 ? "assistant" : "user", text })),
}));
demo.sessions = sessions;
const tabs = sessions.filter((s) => s.cwd.endsWith(`/${HOME}`)).slice(0, 3).map((s) => newTab(s.id));

// ---------- scripted agents ----------
const wait = (ms: number) => new Promise((r) => setTimeout(r, reduced ? 0 : ms));
const approvals = new Map<number, (d: string) => void>();
let call = 0, request = 0;

async function play(steps: Step[], emit: (e: any) => void, sessionId = "") {
  for (const step of steps) {
    const callId = `c${++call}`;
    if ("say" in step) {
      for (const word of step.say.match(/\S+\s*|\s+/g) ?? []) { emit({ type: "message.delta", text: word }); await wait(28); }
      emit({ type: "message.completed" });
    } else if ("read" in step) {
      for (const path of step.read) {
        const id = `c${++call}`;
        emit({ type: "tool.started", callId: id, title: `Read ${path}`, kind: "read", status: "in_progress", preview: { kind: "read", path: `${ROOT}/${path}`, fileName: path.split("/").pop() } });
        await wait(450);
        emit({ type: "tool.updated", callId: id, status: "completed" });
      }
    } else if ("launch" in step) {
      // The same request `app sessions.start` sends from an agent's shell.
      const { project, harness, prompt } = step.launch;
      const input = { project: `${ROOT}/${project}`, harness, prompt };
      emit({ type: "tool.started", callId, title: `app sessions.start ${project}`, kind: "execute", status: "in_progress", preview: { kind: "shell", title: `app sessions.start --project ${project} --harness ${harness}` } });
      const id = `r${callId}`;
      const done = new Promise((r) => replies.set(id, r));
      emitEvent("ante-control-request", { id, namespace: "app", sessionId, requestId: callId, action: "sessions.start", input });
      const response = await done as { ok: boolean; error?: string };
      if (!response.ok) log("launch failed", response.error);
      await wait(600);
      emit({ type: "tool.updated", callId, status: response.ok ? "completed" : "failed" });
    } else if ("edit" in step) {
      const lines = step.lines;
      const preview = (n: number) => ({ kind: "write", path: step.edit, fileName: step.edit.split("/").pop(),
        additions: lines.slice(0, n).filter((l) => l.kind === "add").length, deletions: lines.slice(0, n).filter((l) => l.kind === "del").length, lines: lines.slice(0, n) });
      emit({ type: "tool.started", callId, title: `Edit ${step.edit}`, kind: "edit", status: "in_progress", preview: preview(1), paths: [step.edit] });
      for (let n = 2; n <= lines.length; n++) { await wait(lines[n - 1].kind === "context" ? 140 : 420); emit({ type: "tool.updated", callId, preview: preview(n), status: "in_progress" }); }
      emit({ type: "tool.updated", callId, status: "completed", preview: preview(lines.length) });
    } else {
      const preview = { kind: "shell", title: step.shell };
      emit({ type: "tool.started", callId, title: step.shell, kind: "execute", status: "pending", preview });
      if (step.approve) {
        const requestId = ++request;
        emit({ type: "approval.requested", requestId, title: step.shell, kind: "execute", callId, preview, request: { tool: "shell", args: { command: step.shell } } });
        const decision = await new Promise<string>((r) => approvals.set(requestId, r));
        emit({ type: "approval.resolved", requestId, decision });
        if (decision !== "allow") {
          emit({ type: "tool.updated", callId, status: "failed" });
          await play([{ say: "Okay, I didn't run the tests. The change is ready for your review." }], emit);
          return;
        }
      }
      emit({ type: "tool.updated", callId, status: "in_progress" });
      await wait(900);
      emit({ type: "tool.updated", callId, status: "completed", preview: { ...preview, output: step.output }, detail: step.output });
    }
    await wait(250);
  }
}

function adapter(id: string) {
  const noop = async () => {};
  return {
    id, live: true, canSteer: false,
    async sendTurn(input: { text: string; sessionId: string; onEvent: (e: any) => void; onAccepted?: () => void }) {
      input.onAccepted?.();
      input.onEvent({ type: "turn.started", providerTurnId: `t${++call}` });
      await wait(500);
      await play(SCRIPTS.find((s) => input.text.includes(s.match))?.steps ?? FALLBACK, input.onEvent, input.sessionId);
    },
    steerTurn: noop, cancelTurn: noop, stopSession: noop, forgetSession: noop, bindSession() {},
    respondApproval(_s: string, requestId: number, decision: string) { approvals.get(requestId)?.(decision); approvals.delete(requestId); },
  };
}

registerHarness(adapter("ante") as never);
// The built-in Ante agent sees the whole workspace. A use case adds its own one or two agents.
antes.ensureWorkspaceAgent();
antes.updateAnte(antes.WORKSPACE_AGENT_ID, (a) => ({ ...a,
  projects: (ACTIVE ? PROJECTS : ["Relay", "Daybreak"]).map((p) => `${ROOT}/${p}`) }));
for (const spec of ACTIVE?.agents ?? []) {
  const agent = antes.createAnte(spec.projects.map((p) => `${ROOT}/${p}`));
  antes.updateAnte(agent.id, (a) => ({ ...a, name: spec.name }));
}

createRoot(document.getElementById("root")!).render(
  <App resumed={{ sessions, tabs, activeTabId: tabs[0].id, projectCwd: `${ROOT}/${HOME}` }} />,
);

// ---------- guided scenes ----------
// Each scene loads fresh. The guide drives the real UI with DOM input; any click or key from
// the visitor stops it and leaves the app in their hands.
const exploring = params.has("explore") || params.has("free") || params.has("case");
let guided = true;
const stop = () => {
  if (guided && !exploring) parent.postMessage({ demo: "manual", scene }, location.origin);
  guided = false;
};
addEventListener("message", (e) => {
  if (e.source === parent && e.origin === location.origin && e.data?.demo === "stop") stop();
});
addEventListener("pointerdown", (e) => e.isTrusted && stop(), true);
addEventListener("keydown", (e) => e.isTrusted && stop(), true);
const step = async (ms: number) => { await wait(exploring ? 0 : ms); if (!guided) throw "stop"; };
const until = async (test: () => unknown) => {
  const deadline = performance.now() + 15000;
  while (!test()) {
    if (!guided || performance.now() > deadline) throw "stop";
    await new Promise(r => setTimeout(r, 50));
  }
  if (!guided) throw "stop";
};
const buttons = () => [...document.querySelectorAll<HTMLElement>("button,[role=button],[role=tab],[role=menuitem]")].filter((b) => b.checkVisibility());
const find = (label: string | RegExp) => buttons().find((b) => {
  const name = b.getAttribute("aria-label") ?? b.textContent ?? "";
  return typeof label === "string" ? name.trim() === label : label.test(name);
});
const click = async (label: string | RegExp) => { await until(() => find(label)); find(label)?.click(); await step(500); };
// Every open tab keeps its own composer mounted; use the one on screen.
const composer = () => [...document.querySelectorAll<HTMLTextAreaElement>(
  '[data-composer-box] textarea.composer-field, textarea[aria-label^="Message "]',
)].find((t) => !t.disabled && t.checkVisibility() && t.getClientRects().length > 0);
async function send(text: string) {
  await until(composer); if (exploring) { await wait(180); await until(composer); }
  const box = composer()!, set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
  box.focus();
  if (exploring) {
    set.call(box, text);
    box.dispatchEvent(new Event("input", { bubbles: true }));
    return;
  }
  for (let i = 1; i <= text.length; i++) { set.call(box, text.slice(0, i)); box.dispatchEvent(new Event("input", { bubbles: true })); await step(22); }
  await step(300);
  box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true, cancelable: true }));
  await step(600);
}
// Sidebar session cards carry data-session-select; their click bubbles to the card's onClick.
const row = (title: string) => [...document.querySelectorAll<HTMLElement>("[data-session-select]")]
  .find((b) => [...b.querySelectorAll("span")].some((s) => s.childElementCount === 0 && s.textContent?.trim() === title));
const session = (title: string) => async () => { await until(() => row(title)); row(title)?.click(); await until(() => row(title)?.getAttribute("aria-current") === "true"); await step(700); };

// Project rail buttons add the state to their label while busy, e.g. "Daybreak, working".
const project = (name: string) => click(new RegExp(`^${name}(,|$)`));

const escape = () => document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));

// The sample has no account operations. Keep provider and model choices
// browsable and explain the boundary before displaying any entry form.
const explain = () => parent.postMessage({ demo: "sampleAccounts", scene }, location.origin);
addEventListener("click", event => {
  const target = event.target instanceof Element && event.target.closest("button,[role=button],[role=menuitem]");
  if (!target) return;
  const label = (target.getAttribute("aria-label") || target.textContent || "").trim();
  if (!/^(?:Add (?:an? )?(?:Anthropic|OpenAI|Antix).*account|More actions for (?:OpenAI|Anthropic|Antix)|Sign (?:out|in)|Add key|Add an API key|Reconnect|Remove account|Log in)/i.test(label)) return;
  event.preventDefault();
  event.stopImmediatePropagation();
  explain();
}, true);

// The dock drives the product's own buttons and composer.
const changes = async () => {
  await click(/^Changes(?:$|[ ,])/);
  const file = () => [...document.querySelectorAll<HTMLElement>("button,[role=button],span")]
    .find(el => el.checkVisibility() && el.textContent?.trim() === "comments.js");
  await until(file);
  file()?.click();
  await step(2400);
};
const board = async () => {
  await click(/^Notes$/);
  await click(/^Board$/);
  await step(2300);
};
const TASKS = [
  async () => { await send(PROMPTS.tests); },
  async () => { await session("Review issue search")(); await send(PROMPTS.search); },
  async () => { await click(/^Supervised$/); await step(2200); },
  async () => {
    await click(/^Settings/);
    await click("Accounts");
    await until(() => document.body.innerText.includes("Ready providers"));
    await step(4400);
  },
  changes,
  board,
];
const SCENES = [
  async () => { await TASKS[0](); await until(() => find("Allow")); await step(1800); await click("Allow"); await step(3900); },
  async () => { await TASKS[1](); await step(4900); },
  ...TASKS.slice(2),
];

void (async () => {
  await until(() => composer() || find(/^Notes$/));
  parent.postMessage({ demo: "ready", scene }, location.origin);
  if (params.has("free")) return;
  if (ACTIVE) {
    // The workspace opens on its home project; open the first prompt's session and leave it as a draft.
    await session(ACTIVE.prompts[0].session)();
    return send(ACTIVE.prompts[0].text);
  }
  if (exploring) return TASKS[scene]?.();
  await SCENES[scene]?.();
  if (guided) parent.postMessage({ demo: "done", scene }, location.origin);
})().catch((e) => {
  if (!guided) return;
  parent.postMessage({demo:"unavailable",scene}, location.origin);
});

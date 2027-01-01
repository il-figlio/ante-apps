import versionOne from "../compatibility/protocol-v1.json";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

import { SHARES_WITH_AI, sharesWithAi } from "@/features/connection/aiConsent";

// Every RPC method string the phone can send must be one the desktop serves
// (plan M-2 lane A). The desktop's list is read from its source at test time.

const SRC = join(__dirname, "..", "src");
const RUST = join(__dirname, "..", "..", "ante-desktop", "src-tauri", "src", "mobile_access.rs");

/**
 * Every method the phone sends, found by grepping call sites. Keep it sorted:
 * adding a call means adding it here, and the test below then checks it
 * against the desktop.
 */
const PHONE_METHODS = [
  "boxAuth.list", "boxAuth.begin", "boxAuth.finish", "boxAuth.cancel", "boxAuth.select", "boxAuth.addKey",
  "accounts.usage",
  "approvals.decide",
  "approvals.list",
  "attention.ack",
  "attention.list",
  "audit.list",
  "chief.info",
  "command.status",
  "conversation.older",
  "conversation.read",
  "conversation.send",
  "conversation.watch",
  "device.enroll",
  "device.leave",
  "models.list",
  "project.changes",
  "project.file",
  "project.fileHighlight",
  "project.git",
  "project.gitAction",
  "project.search",
  "project.files",
  "project.worktrees",
  "session.answerQuestion",
  "session.archive",
  "session.cancel",
  "session.configure",
  "session.keepQuestionOpen",
  "session.rename",
  "session.resumeUsage",
  "session.resumeUsageAtReset",
  "session.start",
  "sessions.list",
  "workspace.list",
].sort();

/**
 * Methods that pass nothing on to an AI provider. A new method must go here or in `SHARES_WITH_AI`: one
 * that carries the owner's words or files to a model may not go out before they agreed to that.
 */
const NOT_SHARED = PHONE_METHODS.filter((method) =>
  /^(boxAuth|accounts|attention|audit|chief|command|device|models|sessions|workspace)\./.test(method) ||
  ["approvals.list", "conversation.older", "conversation.read", "conversation.watch", "project.changes", "project.file",
    "project.fileHighlight", "project.git", "project.search", "project.files", "project.worktrees", "session.archive",
    "session.cancel", "session.configure", "session.keepQuestionOpen", "session.rename"].includes(method));

/** Methods the desktop serves only to a phone whose capability is listed. */
const GATED: Record<string, string> = {
  "boxAuth.list": "boxAuth",
  "boxAuth.addKey": "boxApiKeys",
  "boxAuth.begin": "boxAuth",
  "boxAuth.finish": "boxAuth",
  "boxAuth.cancel": "boxAuth",
  "boxAuth.select": "boxAuth",
  "chief.info": "chief",
  "attention.list": "attention",
  "attention.ack": "attention",
  "approvals.list": "operatorApprovals",
  "approvals.decide": "operatorApprovals",
  "audit.list": "operatorApprovals",
};

const NAMESPACES = `boxAuth|chief|command|attention|approvals|audit|workspace|sessions?|conversation|models|accounts|project|${versionOne.rpcNamespace}|habits?|device|automations?`;
const METHOD = new RegExp(`"((?:${NAMESPACES})\\.[a-z][A-Za-z]*)"`, "g");
// `session.toolApproval` is the action of an approval the desktop sends, not a call.
const NOT_METHODS = new Set(["session.tsx", "session.ts", "project.json", "session.toolApproval"]);

/** The method strings in a piece of source. */
export function methodsIn(source: string): string[] {
  return [...source.matchAll(METHOD)].map((m) => m[1]).filter((m) => !NOT_METHODS.has(m));
}

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return files(path);
    return /\.(ts|tsx)$/.test(name) ? [path] : [];
  });
}

/** What the desktop's `handle` lets through: its allowlist and the methods it answers before it. */
export function desktopMethods(rust: string): Set<string> {
  // The routed methods are a named constant (ROUTED_METHODS); older sources had the array inline.
  const list =
    rust.match(/ROUTED_METHODS:\s*&\[&str\]\s*=\s*&\[([^\]]*)\]/) ?? rust.match(/if !\[([^\]]*)\]\s*\.contains\(&method\)/);
  if (!list) throw new Error("mobile_access.rs: allowlist not found");
  const methods = new Set([...list[1].matchAll(/"([a-zA-Z.]+)"/g)].map((m) => m[1]));
  for (const m of rust.matchAll(/method == "([a-zA-Z.]+)"/g)) methods.add(m[1]);
  for (const m of rust.matchAll(/\["method"\]\s*!=\s*"([a-zA-Z.]+)"/g)) methods.add(m[1]);
  return methods;
}

const found = new Map<string, string[]>();
for (const file of files(SRC))
  for (const method of methodsIn(readFileSync(file, "utf8")))
    found.set(method, [...(found.get(method) ?? []), relative(SRC, file)]);

/** Methods that are neither served nor behind a capability. */
export function unlisted(methods: Iterable<string>, served: Set<string>) {
  return [...methods].filter((method) => !served.has(method) && !(method in GATED));
}

describe("the phone only sends methods the desktop serves", () => {
  const served = desktopMethods(readFileSync(RUST, "utf8"));

  it("reads a plausible allowlist from the desktop source", () => {
    for (const method of ["session.start", "conversation.send", "workspace.list", "conversation.watch"])
      expect(served.has(method), method).toBe(true);
  });

  it("matches the list kept beside this test", () => {
    expect([...found.keys()].sort()).toEqual(PHONE_METHODS);
  });

  it("sends nothing the desktop does not list", () => {
    expect(unlisted(found.keys(), served)).toEqual([]);
  });

  it("never sends a method the desktop refuses outright", () => {
    expect(found.has("session.delete")).toBe(false);
    for (const operation of ["profile", "create", "update", "reset", "delete", "file", "saveFile", "document"]) {
      const method = `${versionOne.rpcNamespace}.${operation}`;
      expect(found.has(method), method).toBe(false);
    }
  });

  it("calls a capability-gated method only from code that checks the capability", () => {
    for (const [method, capability] of Object.entries(GATED)) {
      // The consent list names methods; it calls none.
      for (const file of (found.get(method) ?? []).filter((name) => !name.endsWith("aiConsent.ts"))) {
        const source = readFileSync(join(SRC, file), "utf8");
        expect(source, `${file} sends ${method}`).toMatch(new RegExp(`hasCapability\\([^)]*"${capability}"\\)`));
      }
    }
  });

  it("says of every method whether it shares with an AI provider", () => {
    expect([...NOT_SHARED, ...Object.keys(SHARES_WITH_AI)].sort()).toEqual(PHONE_METHODS);
  });

  it("holds back only the parts of a method that share", () => {
    expect(sharesWithAi("conversation.send", {})).toBe(true);
    expect(sharesWithAi("approvals.decide", { decision: "approve" })).toBe(true);
    expect(sharesWithAi("approvals.decide", { decision: "deny" })).toBe(false);
    expect(sharesWithAi("project.gitAction", { action: "generate" })).toBe(true);
    expect(sharesWithAi("project.gitAction", { action: "commit" })).toBe(false);
    expect(sharesWithAi("session.resumeUsageAtReset", { enabled: true })).toBe(true);
    expect(sharesWithAi("session.resumeUsageAtReset", { enabled: false })).toBe(false);
    expect(sharesWithAi("session.cancel", {})).toBe(false);
  });

  it("catches a method the desktop does not list", () => {
    const fake = methodsIn('await command("session.fakeThing", {})');
    expect(fake).toEqual(["session.fakeThing"]);
    expect(unlisted(fake, served)).toEqual(["session.fakeThing"]);
    expect(unlisted(methodsIn('mutate("session.delete", {})'), new Set(["session.archive"]))).toEqual(["session.delete"]);
  });
});

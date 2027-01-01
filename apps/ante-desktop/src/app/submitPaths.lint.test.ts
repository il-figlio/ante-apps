import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DESKTOP_LITERAL_SITES, SUBMIT_PATHS, type SubmitPath } from "./submitPaths.registry";

const ORIGIN_IN_CALL =
  /\borigin\s*:|\{\s*origin\s*\}|\.\.\.\(origin\b|\.origin\b|resumeOrigin\(|managedAuthority\(|submissionAuthority\(|\.\.\.(?:authority|joined)\b|withOrigin\(|launchOrigin\b|\borigin\s*===|phoneTriggered|"desktop"\s*,?\s*\)\s*$/;

/**
 * Lint-like guard for the origin root cause (RELEASE_GATE.md 2.2): every call
 * that submits, continues, resumes or steers a turn must be registered with the
 * rule by which it carries origin. A new call site fails here until someone
 * decides, in the registry, how its authority is set.
 */
const CALLEES = [
  "submitSession",
  "submitSessionRef\\.current",
  "submitAfterProjectSyncRef\\.current",
  "onSubmit",
  "launchQuickSession",
  "launchQuickSessionRef\\.current",
  "launchAutomation",
  "launchAutomationRef\\.current",
  "sendHarnessTurn",
  "steerHarnessTurn",
  "rewindHarnessLastTurn",
  "appendSteerUser",
  "enqueueAnteMessage",
  "enqueueAnteSessionCompletion",
  "resumeAnteUsageLimit",
  "switchAnteUsageLimitAccount",
  // Answers and approvals decide what a running turn does next; compaction is a harness turn.
  "respondHarnessQuestion",
  "respondHarnessApproval",
  "remoteSessionActions\\([^()]*\\)\\??\\.(?:answer|approve|submit)",
  "orchestrator\\.handle",
  "host\\.answerQuestion",
  "compactHarnessContext",
];
const ROOT = process.cwd();
/** Every non-test source file under src/: the lint scans all of it, so a new site anywhere is caught. */
function sourceFiles(dir = "src"): string[] {
  return readdirSync(join(ROOT, dir)).flatMap((name) => {
    const path = `${dir}/${name}`;
    if (statSync(join(ROOT, path)).isDirectory()) return sourceFiles(path);
    return /\.(ts|tsx)$/.test(name) && !/\.(test|spec)\./.test(name) && !name.endsWith(".d.ts") ? [path] : [];
  });
}
const SCANNED_FILES = sourceFiles().filter((file) => !file.endsWith("submitPaths.registry.ts"));
type Site = { file: string; line: number; callee: string; text: string; around: string };

function sitesIn(file: string): Site[] {
  const source = readFileSync(join(ROOT, file), "utf8");
  const found: Site[] = [];
  // Both the session client and the swarm bridge dispatch via generic RPC wrappers.
  for (const match of source.matchAll(/(?<=[,(]\s*)["'`]commands\.dispatch["'`]\s*,\s*[^)]*\)/g)) {
    found.push({
      file,
      line: source.slice(0, match.index).split("\n").length,
      callee: "commands.dispatch",
      text: match[0].replace(/\s+/g, " "),
      around: "",
    });
  }
  const pattern = new RegExp(`(?<![\\w.])(${CALLEES.join("|")})\\(`, "g");
  for (let m = pattern.exec(source); m; m = pattern.exec(source)) {
    const before = source.slice(Math.max(0, m.index - 80), m.index);
    // A declaration, not a call.
    if (/(function|const|let|async)\s+$/.test(before)) continue;
    let depth = 1;
    let i = m.index + m[0].length;
    for (; depth && i < source.length; i++) depth += (source[i] === "(" ? 1 : 0) - (source[i] === ")" ? 1 : 0);
    found.push({
      file,
      line: source.slice(0, m.index).split("\n").length,
      callee: m[1].replace(/\\/g, "").replace(/^remoteSessionActions\(.*?\)\??\./, "remoteSessionActions."),
      text: source.slice(m.index, i).replace(/\s+/g, " "),
      around: source.slice(Math.max(0, m.index - 4000), i + 4000),
    });
  }
  return found;
}

const sites = SCANNED_FILES.flatMap(sitesIn);
const rowsFor = (site: Site) =>
  SUBMIT_PATHS.filter((row) => row.file === site.file && row.callee === site.callee && site.text.includes(row.match));
const describeSite = (site: Site) => `${site.file}:${site.line} ${site.callee} :: ${site.text.slice(0, 160)}`;

describe("submit-path registry (origin fails closed)", () => {
  it("scans something", () => {
    expect(sites.length).toBeGreaterThan(40);
    expect(SCANNED_FILES.length).toBeGreaterThan(500);
    expect(SCANNED_FILES).toContain("src/app/App.tsx");
  });

  it("every submit, continue, resume and steer call site is registered", () => {
    expect(sites.filter((site) => rowsFor(site).length === 0).map(describeSite)).toEqual([]);
    expect(sites.filter((site) => site.callee === "commands.dispatch")).toHaveLength(2);
  });

  it("no registry row is stale", () => {
    const stale = SUBMIT_PATHS.filter((row) => !sites.some((site) => rowsFor(site).includes(row)));
    expect(stale.map((row) => `${row.file} ${row.callee} ${row.match}`)).toEqual([]);
  });

  it("each call site satisfies the rule it claims", () => {
    const failures: string[] = [];
    for (const site of sites) {
      for (const row of rowsFor(site)) {
        if (!satisfies(row, site)) failures.push(`${describeSite(site)} claims ${row.rule}`);
      }
    }
    expect(failures).toEqual([]);
  });

  it("each call that can carry a phone's origin carries the mode the phone showed, or says why not", () => {
    const missing = sites.flatMap((site) =>
      rowsFor(site)
        .filter((row) => row.rule === "origin-in-call" && !/"desktop"/.test(site.text))
        .filter((row) => !/shownMode|submissionAuthority\(|managedAuthority\(|\.\.\.(?:authority|joined)\b/.test(site.text) && !row.shown)
        .map(() => describeSite(site)),
    );
    expect(missing).toEqual([]);
  });

  it("a desktop-gesture row names the UI action it relies on, and no call hard-codes a phone origin outside the router", () => {
    for (const row of SUBMIT_PATHS.filter((r) => r.rule === "desktop-gesture"))
      expect(row.handler?.length, `${row.callee} ${row.match}`).toBeGreaterThan(5);
    const phoneLiterals = sites.filter((site) => /origin: "phone"/.test(site.text));
    expect(phoneLiterals.map((site) => site.line).length).toBe(2);
    for (const site of phoneLiterals) expect(site.text).toMatch(/commandId/);
  });

  it("nothing on the web side reads an origin from the phone's params", () => {
    const offenders = SCANNED_FILES.filter((path) => /params\.origin\b/.test(readFileSync(join(ROOT, path), "utf8")));
    expect(offenders).toEqual([]);
  });

  it("onSubmit takes an explicit origin: it never defaults one, and the desktop literals are exactly the pinned set", () => {
    const app = readFileSync(join(ROOT, "src/app/App.tsx"), "utf8");
    const start = app.indexOf("const onSubmit = useCallback(");
    const body = app.slice(start, app.indexOf("[submitSession, persistSession]", start));
    expect(start).toBeGreaterThan(0);
    expect(body).not.toMatch(/origin: "desktop"/);
    // Every site that produces the owner's origin, pinned by file, text and context (see the registry).
    const found: { file: string; text: string; before: string }[] = [];
    for (const file of SCANNED_FILES) {
      const lines = readFileSync(join(ROOT, file), "utf8").split("\n");
      lines.forEach((line, index) => {
        if (/^\s*(\/\/|\*|\/\*)/.test(line)) return;
        const produces =
          /origin: "desktop"/.test(line) ||
          /^\s*"desktop",?\s*$/.test(line) ||
          /,\s*"desktop"\s*\)/.test(line) ||
          /(?<![=!]==\s)[?:]\s*\(?"desktop"/.test(line);
        if (produces) found.push({ file, text: line.trim(), before: lines.slice(Math.max(0, index - 8), index + 1).join("\n") });
      });
    }
    const unmatched = [...DESKTOP_LITERAL_SITES];
    const unpinned: string[] = [];
    for (const site of found) {
      const at = unmatched.findIndex((pin) => pin.file === site.file && pin.text === site.text && site.before.includes(pin.context));
      if (at < 0) unpinned.push(`${site.file}: ${site.text}`);
      else unmatched.splice(at, 1);
    }
    expect(unpinned).toEqual([]);
    expect(unmatched.map((pin) => `${pin.file}: ${pin.text} [${pin.context}]`)).toEqual([]);
    // Two pins with the same text are told apart by their context.
    const keys = DESKTOP_LITERAL_SITES.map((pin) => `${pin.file}|${pin.text}|${pin.context}`);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("the lint rules reject what they used to wave through", () => {
    // origin-in-call: the word "origin" alone (a comment, an unrelated identifier) is not enough.
    expect(ORIGIN_IN_CALL.test("onSubmit(id, text, [], { intent: 'x' }) /* origin */")).toBe(false);
    expect(ORIGIN_IN_CALL.test("submitSession(originalId, text)")).toBe(false);
    expect(ORIGIN_IN_CALL.test('submitSession(id, text, [], { origin: "desktop" })')).toBe(true);
    expect(ORIGIN_IN_CALL.test('launchQuickSession(launch, id, undefined, undefined, undefined, "desktop")')).toBe(true);
    // fixed-low is judged on the call's own text.
    const fixed = SUBMIT_PATHS.filter((row) => row.rule === "fixed-low");
    expect(fixed.length).toBeGreaterThan(0);
    expect(satisfies(fixed[0], { file: fixed[0].file, line: 1, callee: "sendHarnessTurn", text: "sendHarnessTurn({ runtimeMode: 'auto' })", around: 'runtimeMode: "supervised"' })).toBe(false);
    // tagged-message (always true) is gone.
    expect(SUBMIT_PATHS.some((row) => (row.rule as string) === "tagged-message")).toBe(false);
  });

  it("no authority decision reads the transcript: turnOriginOf is display and fallback only", () => {
    // Authority comes from the turn's grant (TurnGrants). turnOriginOf may be called only inside
    // turnOrigin.ts (the grant's own fallback); any other caller is a decision made from the transcript.
    const callers = SCANNED_FILES.filter(
      (file) => file !== "src/features/antes/model/turnOrigin.ts" && /(?<![\w.])turnOriginOf\(/.test(readFileSync(join(ROOT, file), "utf8")),
    );
    expect(callers).toEqual([]);
  });

  it("a turn's mode is the session's only for the owner's own turn", () => {
    const app = readFileSync(join(ROOT, "src/app/App.tsx"), "utf8");
    // Every harness send and rewind in App.tsx takes its mode from turnRuntimeMode.
    expect(app.match(/runtimeMode: turnRuntimeMode\(current, turnOrigin, phoneCtx\)/g)?.length).toBe(2);
    expect(app).toContain("submissionAuthority(current, options)");
  });
});

function satisfies(row: SubmitPath, site: Site): boolean {
  switch (row.rule) {
    case "origin-in-call":
      // The call names an origin as a property (`origin:`, `{ origin }`, `...(origin ?`), a helper that
      // computes one, or a pinned positional "desktop" (pinned again in DESKTOP_LITERAL_SITES).
      return ORIGIN_IN_CALL.test(site.text);
    case "carry-queued":
      return site.text.includes("queuedMessageId");
    case "mode-clamp":
      return site.text.includes("turnRuntimeMode(");
    case "steer-granted":
      return site.around.includes("turnGrants.current.steer(");
    case "lead-gated": {
      const orchestration = readFileSync(join(ROOT, "src/features/orchestration/model/orchestration.ts"), "utf8");
      return /PHONE_LEAD_REFUSED[^;]*"steer"/s.test(orchestration);
    }
    case "fixed-low":
      // At the call site itself, not anywhere in the file: a send names the supervised mode; a
      // harness approval or question is answered with a fixed denial.
      return site.callee === "sendHarnessTurn"
        ? site.text.includes('runtimeMode: "supervised"')
        : /"deny"|skipped/.test(site.text);
    case "desktop-gesture":
      return !/origin: "phone"/.test(site.text) && !!row.handler;
    case "pass-through":
      if (site.callee === "commands.dispatch") return /^["'`]commands\.dispatch["'`], command,?\s*\)$/.test(site.text);
      return /\boptions\b|\btagged\b|\(\.\.\.args\)/.test(site.text);
    case "completion-origin":
      return /\.watch\(\s*\{[^}]*origin: reportOrigin/s.test(readFileSync(join(ROOT, site.file), "utf8"));
    case "not-a-turn":
      return !!row.handler;
  }
}

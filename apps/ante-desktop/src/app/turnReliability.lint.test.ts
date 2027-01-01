import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/** App.tsx has no render test, so its use of the tested pieces is pinned here. */
const app = readFileSync(join(process.cwd(), "src/app/App.tsx"), "utf8");

function between(start: string, end: string): string {
  const from = app.indexOf(start);
  expect(from, start).toBeGreaterThan(0);
  const to = app.indexOf(end, from);
  expect(to, end).toBeGreaterThan(from);
  return app.slice(from, to);
}

describe("turn wiring in App.tsx", () => {
  it("whoever asks who began a turn also gives the messages that wait, or a phone's queued one counts as the owner's", () => {
    const asked = app.match(/turnGrants\.current\.originOf\((?:[^()]|\([^()]*\))*\)/g) ?? [];
    expect(asked).toHaveLength(5);
    for (const call of asked) expect(call).toMatch(/\.queuedMessages,?\s*\)$/);
  });

  it("a renamed project takes every path of its tabs and docks along", () => {
    const moved = between("const onFileMoved = useCallback(", "setProjectTerminals(");
    expect(moved).toContain("editorPanes: tab.editorPanes.map((pane) => rebasePane(pane, from, to))");
    expect(moved).toContain("terminalPanes: tab.terminalPanes?.map((pane) => rebasePane(pane, from, to))");
    expect(moved).toContain("pane: rebasePane(dock.pane, from, to)");
  });

  it("whatever is sent again goes as it was the first time, or the person is asked", () => {
    const submit = between("const submitSession = useCallback(", "sendHarnessTurn(");
    expect(submit).toContain("submissionIntent(storedCurrent, options)");
    expect(submit).toContain("submissionDelegate(storedCurrent, options)");
    // Each Continue says that it is one: only then does the rule above look at the turn before.
    const continues = [...app.matchAll(/(?:onSubmit|submitSession)\(\w+, CONTINUE_PROMPT, \[\], \{[\s\S]*?\}\)/g)].map(([call]) => call);
    expect(continues).toHaveLength(3);
    for (const call of continues) expect(call).toContain("continues: true");
    const retry = between("const onRetryInterrupted = useCallback(", "onSubmit(sessionId, text, attachments");
    expect(retry).toContain("asked.missing && !(await sendsWithoutMissing(asked))");
    const saved = between("const continueSessionFromSaved = useCallback(", "forgetHarnessSession(");
    expect(saved).toContain("if (missing && phoneCommandId)");
    expect(saved).toContain("if (missing && !(await sendsWithoutMissing({ missing }))) return false;");
    expect(app).toContain("proposalResend(session, blockId, proposal)");
  });

  it("Cancel after a reload that could not save ends the turns whose agents are gone", () => {
    expect(app).toContain("(sessionId) => void stopSessionRef.current(sessionId),");
  });

  it("Retry is offered with the notice it is about, in both transcripts", () => {
    for (const file of ["src/features/sessions/ui/SessionPane.tsx", "src/features/antes/ui/FloatingAnteChat.tsx"])
      expect(readFileSync(join(process.cwd(), file), "utf8"), file).toMatch(/interruptedRetryPrompt\(session\)[\s\S]*retryNoticeId=\{retry/);
  });

  it("checks for a Stop before it rewinds, forgets or prompts the provider session", () => {
    const turn = between("const throwIfStopped = () => {", "let sendText =");
    expect(turn.indexOf("throwIfStopped();\n          if (editedResend")).toBeGreaterThan(0);
    expect(turn).toMatch(/=> \{\s*throwIfStopped\(\);\s*return sendHarnessTurn\(/);
    expect(app).toMatch(
      /throwIfStopped\(\);\s*await forgetHarnessSession\(current\.harness, sessionId\);\s*const fresh/,
    );
  });

  it("a chat that another window has sends nothing more to its provider once its turn is over", () => {
    const submit = between("const submitSession = useCallback(", "const turnPrompt = proposalDraft");
    const refusal = submit.indexOf("const refused = refusedReason(sessionId, storedCurrent.busy);\n      if (refused) return reject(refused);");
    expect(refusal).toBeGreaterThan(0);
    expect(submit.slice(0, refusal)).not.toMatch(/steerHarnessTurn\(|sendHarnessTurn\(|rewindHarnessLastTurn\(/);
    expect(app).toContain("if (refusedReason(session.id, session.busy)) continue;");
    expect(app).toContain("current.worktreeRemoved || refusedReason(sessionId)) return false;");
    // And none of its controls ends the agent, which the other window may run.
    for (const [start, end] of [
      ["const onBranchChange = useCallback(", "forgetHarnessSession("],
      ["const onWorktreeChange = useCallback(", "forgetHarnessSession("],
      ["const plan = planComposerSwitch(current, harness);", "forgetHarnessSession("],
      ["const continueSessionFromSaved = useCallback(", "forgetHarnessSession("],
    ])
      expect(between(start, end), start).toContain("refusedReason(sessionId)");
  });

  it("a message waits in the saved queue until its turn has it, and leaves it in the same change", () => {
    const wait = between("const onSubmit = useCallback(", "const onSubmitFromDesktopUi");
    const added = wait.indexOf("addWaiting(session, row(session), resend)");
    expect(added).toBeGreaterThan(wait.indexOf("if (refused || result === false) return false;"));
    expect(added).toBeLessThan(wait.indexOf("result.then("));
    const submit = between("const submitSession = useCallback(", "const launchTitleGeneration");
    expect(submit).toContain("found && withoutWaiting(found, options?.waitingId)");
    // Ante's queue, the queue, a steer, a new turn.
    expect(submit.match(/withoutWaiting\((session|s|entry), options\?\.waitingId\)/g)).toHaveLength(4);
  });

  it("what is changed while a chat is locked is saved: the worktree switch, the worktree's removal, the chat's removal", () => {
    expect(between("const onWorktreeChange = useCallback(", "hold.release();")).toContain("await moveWithSession(");
    // Each hold is released where it was taken, whatever happens in between.
    expect(app.match(/const hold = chatHolds\.take\(/g)).toHaveLength(5);
    expect(app.match(/finally \{[^}]*?\n\s+hold\.release\(\);/g)).toHaveLength(5);
    expect(between("const hold = chatHolds.take(mode, [sessionId]);", "!open &&")).toMatch(/^const hold[^\n]*\n\s+try \{/);
  });

  it("the queue waits until the Continue of Resume was sent, however long the project takes to be found", () => {
    expect(between('if (!session.busy && session.queueStatus === "resuming") {', "setSessions(")).toContain("if (isWaiting(session)) continue;");
  });

  it("a file that was moved to another pane while Close Others asked stays marked as unsaved", () => {
    const close = between("const onCloseOtherFiles = useCallback(", "const onClearTabSession");
    expect(close).toContain("const closed = pane.files.filter((file) => closingIds.has(file.id));");
    expect(close).toContain("for (const file of closed) next.delete(file.id);");
  });

  it("a Continue that is refused at once does not let the queue go out instead of it", () => {
    expect(between("const onResumeQueue = useCallback(", "const onUsageLimitDismiss")).toMatch(/const sent = onSubmit\(sessionId, CONTINUE_PROMPT[\s\S]*?if \(sent\) return;[\s\S]*?queueStatus: "paused"/);
  });

  it("a side chat takes no question while its chat is deleted or reset", () => {
    expect(between("const onBtwSubmit = useCallback(", "const sourceUserId")).toMatch(/const ending = chatHolds\.refusal\(sessionId\);\s*if \(ending\) \{[^}]*\}\);\s*return false;/);
  });

  it("a worker that was opened by hand while it was restored is not added a second time", () => {
    expect(between("await upsertSession(worker);", "sessionsRef.current = next;")).toMatch(/sessionsRef\.current\.some\(\(session\) => session\.id === worker\.id\)/);
  });

  it("a stopped turn is noted as cut short wherever App ends one", () => {
    expect(app.match(/stopStreaming\(s\.busy \? cutTurnShort\(s\) : s\)/g)).toHaveLength(1);
    expect(app.match(/stopStreaming\(latest\.busy \? cutTurnShort\(latest\) : latest\)/g)).toHaveLength(1);
  });

  it("an edited message that is resent waits in the chat, nothing else gets in, and one refused late is held or given back", () => {
    const wait = between("const onSubmit = useCallback(", "const onSubmitFromDesktopUi");
    expect(wait).toContain("if (resend || (typed && result !== true))");
    expect(wait).toMatch(/onResendRejected: giveBack,/);
    // Only what the submission itself takes out again waits as a resend.
    expect(wait).toMatch(/const resend =\s*!!tagged\.resendEdited &&\s*!tagged\.parallel &&\s*!\(target && remoteProjectFor\(target\.cwd\)\);/);
    expect(wait).toMatch(/onSettled: \(outcome\) => \{\s*if \(!refused\) taken\(\);/);
    expect(wait).toMatch(/onResendRejected\?\.\(recovery\) === true\) taken\(\);\s*else hold\(\);/);
    expect(between("const submitSession = useCallback(", "const verbatim =")).toMatch(/resendUnderWay\(found, options\?\.waitingId\)\)\s*return reject\(/);
    expect(between("const onSaveDraft = useCallback(", "draft: true")).toContain("resendUnderWay(current) ||");
  });

  /**
   * After an await a chat may have changed, so a whole one taken before it must not be put back: only the fields that
   * step decides. Follows the variable that is installed, and the one it is spread from, back to where they were read.
   */
  it("never puts back a whole chat that was read before an await", () => {
    const stale: string[] = [];
    const installs = [...app.matchAll(/(\w+)\.id === [\w.]+ \? (\w+)(\.session)? : \1\b/g)];
    expect(installs.length).toBeGreaterThan(8);
    for (const match of installs) {
      let name = match[2];
      let until = match.index;
      for (let hop = 0; hop < 3; hop += 1) {
        const from = Math.max(app.lastIndexOf(`const ${name} =`, until), app.lastIndexOf(`let ${name} =`, until));
        // Handed in, not read here.
        if (from < 0 || app.lastIndexOf(`(${name}) =>`, until) > from) break;
        const line = app.slice(0, match.index).split("\n").length;
        // An await in its own first statement is before the value.
        const after = app.slice(app.indexOf(";\n", from), until);
        if (/\bawait\b/.test(after)) stale.push(`App.tsx:${line} ${name}`);
        const base = /^(?:const|let) \w+ = \{\s*\.\.\.(?:\w+\()?(\w+)/.exec(app.slice(from, from + 200))?.[1];
        if (!base) break;
        name = base;
        until = from;
      }
    }
    expect(stale).toEqual([]);
  });

  it("what a step decides goes into the chat as it is by then: a title, a worker's checkout, a removed project", () => {
    expect(between("const launchTitleGeneration", "if (!live) {")).toMatch(/options\?\.refreshTitle\s*\? s\.title === titleBefore/);
    expect(app).toContain("session.id === existing.id ? { ...session, ...assigned } : session,");
    const remove = between("const onRemoveProject = useCallback(", "removeProject(path, options);");
    expect(remove.lastIndexOf("editCount() !== asked")).toBeGreaterThan(remove.indexOf("options.cleanUp()"));
  });

  it("a pane is given away only when nothing waits in its composer", () => {
    for (const [start, end] of [
      ["const onOpenTerminal = useCallback(", "forgetHarnessSession("],
      ["const replaceBlankPaneWithSession = useCallback(", "forgetHarnessSession("],
      ["const onPlaceSessionOnPane = useCallback(", "forgetHarnessSession("],
      ["const onPlaceTabOnPane = useCallback(", "forgetHarnessSession("],
    ]) {
      expect(between(start, end), start).toContain("isDisposableSession(");
      expect(between(start, end), start).not.toContain("isBlankSession(");
    }
  });

  it("asks before a changed chat goes, and reads ahead and discards by the tested rules", () => {
    expect(between("createSessionRemover({", "remover.remove(sessionId)")).toContain("...changedChatQuestion(origin, label,");
    expect(between("const onPrefetchHistorySession = useCallback(", "loadUnlessElsewhere(")).toContain("!mayReadAhead(sessionId, {");
    expect(between("dropRecord.current = (sessionId) => {", "const onRemoveDraft")).toContain("void discardRecord(sessionId, (gone) => {");
  });

  it("the limits of a phone turn hold in a copy of an Ante's conversation", () => {
    expect(app.match(/isAnte: isAnteSession\([\w.]+\) \|\| isAnteCopy\([\w.]+\)/g)?.length).toBeGreaterThanOrEqual(2);
    expect(app).not.toMatch(/isAnte: isAnteSession\([\w.]+\) \|\| !!anteForSession/);
  });

  it("a steer that fails never ends the running turn", () => {
    const steer = between("let steeredBlockId", "!options?.projectLocationReady &&");
    expect(steer).toContain("requeueUndeliveredSteer(");
    expect(steer).toContain('type: "response.failed"');
    expect(steer).not.toContain('type: "session.error"');
    // The requeued message keeps the origin it was sent with, never the steer's grant.
    expect(steer).toMatch(/intent,\s*\.\.\.\(delegate \? \{ delegate \} : \{\}\),\s*\.\.\.authority,/);
  });

  it("the mode a phone showed limits its turn, its steer and its place in every queue, and goes with what follows", () => {
    const submit = between("const submitSession = useCallback(", "const launchTitleGeneration");
    expect(submit).toContain("const authority = submissionAuthority(current, options);");
    expect(submit).toContain("const { origin: turnOrigin, shownMode } = authority;");
    expect(between("const phoneCtx: PhoneTurnContext = {", "// A phone message must not ride")).toContain("shownMode,");
    // Ante's queue, the queue, a steer that was not taken, the second pass after the project was found, a new turn's own block.
    expect(submit.match(/\.\.\.authority,/g)).toHaveLength(5);
    expect(submit.split("{ ...options, ...authority, projectLocationReady: true },")).toHaveLength(2);
    expect(submit).not.toContain("{ origin: turnOrigin }");
    // A steer, whether or not it is an Ante's. An Ante's is delivered later, so it goes by the chat as it is then.
    expect(submit.match(/steeredAuthority\(/g)).toHaveLength(2);
    expect(submit).toContain("const joined = steeredAuthority(current, steeredTo, shownMode);");
    expect(submit).toMatch(
      /const joined = steeredAuthority\(\s*sessionsRef\.current\.find\(\(s\) => s\.id === sessionId\) \?\? current,\s*steered,\s*shownMode,\s*\);/,
    );
    // A message that waits, or is held.
    expect(between("const onSubmit = useCallback(", "[submitSession, persistSession]")).toMatch(/submissionAuthority\(target, tagged\)[\s\S]*const row = [\s\S]*\.\.\.authority,/);
    expect(between("createWorker: async (run, task) => {", ": leadSession.runtimeMode;")).toContain("workerAuthority([delegated], delegated.sessionId, leadSession, \"desktop\").shownMode");
    // What is sent again: its origin from the turn before, and never above the mode shown for that turn.
    expect(between("const onRetryInterrupted = useCallback(", "const continueSessionFromSaved = useCallback(")).toContain(
      "origin: resumeOrigin(session, false, turnGrants.current),",
    );
    const saved = between("const continueSessionFromSaved = useCallback(", "const onContinueFromSaved");
    expect(saved).toContain('origin: phoneCommandId ? "phone" : resumeOrigin(latest, false, turnGrants.current),');
    expect(saved).toContain("shownMode: savedShownMode(latest, shownMode, !!prompt),");
  });

  it("a chat's pane gets what the window gives it", () => {
    const names = (text: string, pattern: RegExp) => new Set([...text.matchAll(pattern)].map((match) => match[1]));
    const tree = readFileSync("src/features/workspace/ui/PaneTree.tsx", "utf8");
    const pane = readFileSync("src/features/sessions/ui/SessionPane.tsx", "utf8");
    const given = names(between("const sessionPaneProps = {", "\n  };"), /^    (on\w+)[,:]/gm);
    const passed = names(tree.slice(tree.indexOf("<SessionPane")), /^ +(on\w+)=/gm);
    const taken = names(pane, /^  (on\w+)\??: \(/gm);
    expect(given.size).toBeGreaterThan(40);
    // Remote machines are not in this version, and changing the account at a usage limit is only offered in an Ante's chat.
    expect([...given].filter((name) => taken.has(name) && !passed.has(name))).toEqual(["onRemoteSnapshot", "onUsageLimitAccountChange"]);
  });

  it("Stop is one operation, and a send refused late is held rather than lost", () => {
    expect(between("const onStop = useCallback(", "useParallelBridge({")).toContain(
      "stopHarnessTurn(id, sessionId)",
    );
    expect(between("const onSubmit = useCallback(", "[submitSession, persistSession]")).toContain(
      "holdRejectedMessage(",
    );
  });
});

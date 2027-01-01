/**
 * Every place a turn is submitted, continued, resumed or steered (RELEASE_GATE.md
 * 1.3), and the rule it follows to carry origin. Origin fails closed: a turn is
 * the owner's ("desktop") only when a desktop UI action tagged it so, so a new
 * call site must be added here with a rule, or submitPaths.lint.test.ts fails.
 *
 * A row matches a call by file, callee and a substring of the call text (whitespace
 * collapsed). Rules (each checked against the call text by the lint test):
 *  - origin-in-call   the call names `origin`
 *  - carry-queued     the origin is the queued message's own (`queuedMessageId`)
 *  - desktop-gesture  only a desktop UI action reaches it; `handler` says which
 *  - mode-clamp       the harness mode goes through `turnRuntimeMode(`
 *  - steer-granted    a steer: `turnGrants.current.steer(` runs first, in this file
 *  - pass-through     forwards its caller's options unchanged
 *  - completion-origin the completion batch is watched with the request's origin (`reportOrigin`)
 *  - fixed-low        runs at a fixed supervised mode: a send names `runtimeMode: "supervised"` in the
 *                     call; a denial names `"deny"` or `skipped` in it
 *  - lead-gated       an orchestration steer, refused while the lead's turn is phone
 *  - not-a-turn       an unrelated callback that happens to share the name (a form's onSubmit)
 */
export type SubmitRule =
  | "origin-in-call"
  | "carry-queued"
  | "desktop-gesture"
  | "mode-clamp"
  | "steer-granted"
  | "pass-through"
  | "completion-origin"
  | "fixed-low"
  | "lead-gated"
  | "not-a-turn";

export type SubmitPath = {
  file: string;
  callee: string;
  match: string;
  rule: SubmitRule;
  /** For desktop-gesture: the UI action that reaches it. */
  handler?: string;
  /** For origin-in-call, when the call does not name `shownMode`: where the mode the phone showed comes from. */
  shown?: string;
};

const APP = "src/app/App.tsx";
/** The phone command handler, moved out of App.tsx. */
const PHONE = "src/app/phone/phoneCommandHandler.ts";
export const SUBMIT_PATHS: SubmitPath[] = [
  { file: "src/features/connections/ui/RemoteSession.tsx", callee: "commands.dispatch", match: "command,", rule: "pass-through" },
  { file: "src/features/parallel/model/remoteSwarm.ts", callee: "commands.dispatch", match: "command)", rule: "pass-through" },
  { file: APP, callee: "resumeAnteUsageLimit", match: "phoneAsked || resumeOrigin(next, false, turnGrants.current) === \"phone\", undefined, !phoneAsked)", rule: "origin-in-call", shown: "enqueues with submissionAuthority, from the turn before" },
  { file: APP, callee: "resumeAnteUsageLimit", match: "resumeOrigin(entry, false, turnGrants.current) === \"phone\", undefined, true)", rule: "origin-in-call", shown: "enqueues with submissionAuthority, from the turn before" },
  { file: APP, callee: "resumeAnteUsageLimit", match: "origin === \"phone\", appRequestId, !phoneTriggered)", rule: "origin-in-call", shown: "enqueues with submissionAuthority, from the turn before" },
  { file: APP, callee: "switchAnteUsageLimitAccount", match: "carried, resumeOrigin(entry, false, turnGrants.current)", rule: "origin-in-call", shown: "enqueues with submissionAuthority, from the turn before" },
  { file: APP, callee: "enqueueAnteMessage", match: "...authority", rule: "origin-in-call" },
  { file: APP, callee: "steerHarnessTurn", match: "cwd: initialWorkCwd", rule: "steer-granted" },
  { file: APP, callee: "steerHarnessTurn", match: "sessionId: id", rule: "lead-gated" },
  { file: APP, callee: "appendSteerUser", match: "...joined", rule: "origin-in-call" },
  { file: APP, callee: "appendSteerUser", match: "managedAuthority(id)", rule: "origin-in-call" },
  { file: APP, callee: "submitAfterProjectSyncRef.current", match: "...options, ...authority, projectLocationReady", rule: "pass-through" },
  { file: APP, callee: "rewindHarnessLastTurn", match: "providerAccountId", rule: "mode-clamp" },
  { file: APP, callee: "sendHarnessTurn", match: "providerAccountId", rule: "mode-clamp" },
  { file: APP, callee: "submitSession", match: "args[0], args[1], args[2], typed ? { ...tagged, waitingId } : resend ? { ...tagged, waitingId, onResendRejected: giveBack,", rule: "pass-through" },
  { file: APP, callee: "submitSession", match: "submitSession(...args)", rule: "pass-through" },
  { file: APP, callee: "submitSession", match: "prompt, [], { onSettled, origin: \"desktop\" }", rule: "origin-in-call" },
  { file: APP, callee: "submitSession", match: "refreshTitle: eventRun", rule: "origin-in-call" },
  { file: APP, callee: "enqueueAnteSessionCompletion", match: "session, latest", rule: "completion-origin" },
  { file: APP, callee: "submitSession", match: "appRequestId: deliveryId", rule: "origin-in-call" },
  // "Continue in a new session with the saved conversation": phone when a phone command asked, else the failed turn's own origin.
  { file: APP, callee: "submitSessionRef.current", match: "send.text, send.attachments, { ...sent, origin: phoneCommandId", rule: "origin-in-call" },
  { file: APP, callee: "submitSession", match: "...options, ...(launch.verbatim ? { verbatim: true } : {}), ...(origin ? { origin } : {})", rule: "origin-in-call" },
  { file: APP, callee: "launchQuickSession", match: "undefined, undefined, undefined, \"desktop\"", rule: "origin-in-call" },
  { file: APP, callee: "launchQuickSession", match: "plugin-", rule: "origin-in-call" },
  { file: PHONE, callee: "submitSessionRef.current", match: "origin: \"phone\", shownMode", rule: "origin-in-call", shown: "a new session: its mode is the one the phone chose in the same request" },
  { file: PHONE, callee: "submitSessionRef.current", match: "followsUp: true, origin: \"phone\"", rule: "origin-in-call" },
  { file: APP, callee: "launchAutomation", match: "item.run.prompt ?? item.automation.prompt", rule: "desktop-gesture", handler: "owner-configured automation trigger; submitSession tags desktop" },
  { file: APP, callee: "launchAutomation", match: "launchAutomation(item.automation, item.run)", rule: "desktop-gesture", handler: "owner-configured automation trigger; submitSession tags desktop" },
  { file: APP, callee: "launchAutomation", match: "item.prompt, item.linkedWorkItem", rule: "desktop-gesture", handler: "owner-configured automation trigger; submitSession tags desktop" },
  { file: APP, callee: "onSubmit", match: "\"Build approved plan\"", rule: "desktop-gesture", handler: "Build button on a plan card" },
  { file: APP, callee: "submitSession", match: "queuedMessageId: head.id", rule: "carry-queued" },
  { file: APP, callee: "onSubmit", match: "queuedMessageId: message.id", rule: "carry-queued" },
  { file: APP, callee: "onSubmit", match: "text, attachments, { ...sent, recovery", rule: "origin-in-call", shown: "it goes on with the turn before: submitShownMode takes the mode shown for that one" },
  { file: APP, callee: "onSubmit", match: "followUpBehavior: \"steer\", continues: true, origin: resumeOrigin(session, false, turnGrants.current)", rule: "origin-in-call", shown: "it goes on with the turn before: submitShownMode takes the mode shown for that one" },
  { file: APP, callee: "submitSession", match: "sessionId, CONTINUE_PROMPT", rule: "origin-in-call", shown: "it goes on with the turn before: submitShownMode takes the mode shown for that one" },
  { file: APP, callee: "onSubmit", match: "{ ...request.options, origin: \"desktop\" }", rule: "origin-in-call" },
  { file: APP, callee: "onSubmit", match: "id, CONTINUE_PROMPT", rule: "origin-in-call", shown: "it goes on with the turn before: submitShownMode takes the mode shown for that one" },
  { file: APP, callee: "submitSession", match: "{ onRejected, origin: \"desktop\" }", rule: "origin-in-call" },
  { file: APP, callee: "submitSession", match: "...managedAuthority(id)", rule: "origin-in-call" },
  { file: APP, callee: "launchQuickSessionRef.current", match: "launchOrigin", rule: "origin-in-call" },
  { file: APP, callee: "submitSessionRef.current", match: "origin: launchOrigin, shownMode, })", rule: "origin-in-call" },
  { file: APP, callee: "launchAutomationRef.current", match: "automation, run, false", rule: "desktop-gesture", handler: "chief habits.run/automations.run: desktop-only class, replay is a desktop decision" },
  { file: APP, callee: "onSubmit", match: "orchestrationRetry: proposal", rule: "desktop-gesture", handler: "orchestration proposal Retry button" },
  { file: APP, callee: "onSubmit", match: "ciRepair: request", rule: "desktop-gesture", handler: "CI repair button" },
  { file: APP, callee: "onSubmit", match: "request.prompt, [], { origin: \"desktop\" })", rule: "origin-in-call" },
  { file: APP, callee: "launchAutomation", match: "automation, run, true", rule: "desktop-gesture", handler: "Run now in the Automations UI" },
  { file: APP, callee: "onSubmit", match: "args[3]?.origin || args[3]?.queuedMessageId", rule: "desktop-gesture", handler: "onSubmitFromDesktopUi: the composer and the UI's own buttons; a queued message keeps its origin" },
  { file: APP, callee: "remoteSessionActions.submit", match: "text, attachments, options", rule: "desktop-gesture", handler: "remote project input; submitSession refuses anything but an explicit desktop origin before it" },
  { file: APP, callee: "compactHarnessContext", match: "providerAccountId", rule: "desktop-gesture", handler: "Compact context control; not reachable from the phone (no mobile method, no app action)" },
  { file: APP, callee: "respondHarnessApproval", match: "run.harness, run.id, relay.requestId", rule: "desktop-gesture", handler: "orchestration relay: the lead's approval card; a phone lead may not allow (PHONE_LEAD_REFUSED, respond allow desktop-only)" },
  { file: APP, callee: "remoteSessionActions.approve", match: "requestId, decision", rule: "desktop-gesture", handler: "approval card on a remote session's tab; no phone method reaches it (remote refused in Rust and web)" },
  { file: APP, callee: "respondHarnessApproval", match: "session.harness, sessionId, requestId, decision", rule: "desktop-gesture", handler: "onApproval: the approval card; the phone has no approve method" },
  { file: APP, callee: "remoteSessionActions.answer", match: "requestId, reply", rule: "desktop-gesture", handler: "question card on a remote session's tab; the phone's answer handler refuses remote sessions" },
  { file: APP, callee: "respondHarnessQuestion", match: "session.harness, sessionId, requestId, reply", rule: "desktop-gesture", handler: "onQuestionReply: the question card, and the phone's session.answerQuestion behind phoneMayAnswerQuestion (grant) and Rust's turnMode/turnOrigin refusal" },
  { file: APP, callee: "respondHarnessApproval", match: "session.harness, id, requestId, decision", rule: "desktop-gesture", handler: "orchestrator host approval relay for a worker; phone-led allow refused" },
  { file: APP, callee: "respondHarnessQuestion", match: "session.harness, id, requestId, reply", rule: "desktop-gesture", handler: "orchestrator host answer relay for a worker; answer is refused while the lead's turn is phone (PHONE_LEAD_REFUSED)" },
  { file: APP, callee: "orchestrator.handle", match: "payload.sessionId, payload.requestId, payload.action", rule: "lead-gated" },
  { file: "src/features/sessions/model/handoffTurn.ts", callee: "respondHarnessApproval", match: "\"deny\"", rule: "fixed-low" },
  { file: "src/features/sessions/model/handoffTurn.ts", callee: "respondHarnessQuestion", match: "skipped", rule: "fixed-low" },
  { file: "src/features/workspace/model/appViewMenuActions.ts", callee: "launchAutomation", match: "automation: Automation, run: AutomationRun", rule: "not-a-turn", handler: "a type declaration in a menu-actions interface, not a call" },
  { file: "src/features/sessions/ui/Composer.tsx", callee: "onSubmit", match: "mcpContextText(", rule: "desktop-gesture", handler: "the composer's send, bound to onSubmitFromDesktopUi" },
  { file: "src/features/sessions/ui/SessionPane.tsx", callee: "onSubmit", match: "session.id, text, attachments, options", rule: "desktop-gesture", handler: "session pane controls, bound to onSubmitFromDesktopUi" },
  { file: "src/features/sessions/ui/SessionPane.tsx", callee: "onSubmit", match: "draftBlockId: block.id", rule: "desktop-gesture", handler: "send a saved draft, bound to onSubmitFromDesktopUi" },
  { file: "src/features/sessions/ui/SessionPane.tsx", callee: "onSubmit", match: "session.id, text, attachments)", rule: "desktop-gesture", handler: "session pane controls, bound to onSubmitFromDesktopUi" },
  { file: "src/features/antes/ui/AnteComposer.tsx", callee: "onSubmit", match: "message, files", rule: "desktop-gesture", handler: "the Ante composer's send, bound to onSubmitFromDesktopUi" },
  { file: "src/features/sessions/ui/BtwSheet.tsx", callee: "onSubmit", match: "tab.turn, tab.id, messageId", rule: "not-a-turn", handler: "a side-question sheet callback, not a session turn" },
  { file: "src/features/ante/ui/AnteAccountsPanel.tsx", callee: "onSubmit", match: "label.trim()", rule: "not-a-turn", handler: "an account-label form" },
  { file: "src/features/antes/ui/NewHabitPage.tsx", callee: "onSubmit", match: "onSubmit()", rule: "not-a-turn", handler: "a habit form" },
  { file: "src/features/inbox/ui/InboxComments.tsx", callee: "onSubmit", match: "onSubmit(body)", rule: "not-a-turn", handler: "an inbox comment form" },
  { file: "src/features/markets/ui/AlertsTab.tsx", callee: "onSubmit", match: "onSubmit()", rule: "not-a-turn", handler: "an alert form" },
  { file: "src/features/antes/model/anteUsageLimit.ts", callee: "enqueueAnteMessage", match: "...submissionAuthority(session, { origin })", rule: "origin-in-call" },
  { file: "src/features/antes/model/anteUsageLimit.ts", callee: "resumeAnteUsageLimit", match: "phoneTriggered", rule: "origin-in-call", shown: "enqueues with submissionAuthority, from the turn before" },
  { file: "src/features/antes/model/anteMessaging.ts", callee: "appendSteerUser", match: "withOrigin(cards, message)", rule: "origin-in-call", shown: "withOrigin copies the mode of the message" },
  { file: "src/features/antes/model/anteMessaging.ts", callee: "enqueueAnteMessage", match: "blocks: [], queuedMessages: undefined", rule: "not-a-turn", handler: "a display preview of a legacy bubble; it is never submitted" },
  { file: "src/features/sessions/model/handoffTurn.ts", callee: "sendHarnessTurn", match: "sessionId: input.sessionId", rule: "fixed-low" },
];

/**
 * Every place the code produces the owner's origin: an `origin: "desktop"` property, a positional
 * `"desktop"` argument, or a ternary that yields it. A site is pinned by its file, its trimmed text
 * and a `context` snippet that must appear in the eight lines up to and including it, so two
 * identical lines (the four `origin: "desktop",` in App.tsx) are told apart and one cannot move to
 * another call and still pass. Each is a desktop gesture (a button, the composer, the owner's own
 * habit or automation), a pure derivation (turnOrigin.ts) or display (the catalog's idle turn).
 * Adding one is a visible edit the reviewers must name.
 */
export type DesktopSite = { file: string; text: string; context: string };
const site = (file: string, text: string, context: string): DesktopSite => ({ file, text, context });
export const DESKTOP_LITERAL_SITES: DesktopSite[] = [
  site(APP, `: { ...args[3], origin: "desktop" },`, "args[3]?.origin || args[3]?.queuedMessageId"),
  site(APP, `submit: (onSettled) => submitSession(id, prompt, [], { onSettled, origin: "desktop" }),`, "The owner's own habit"),
  site(APP, `origin: "desktop",`, "An automation the owner configured and enabled."),
  site(APP, `launchQuickSession(launch, deliveryId, undefined, undefined, undefined, "desktop"),`, "The owner's own quick composer"),
  site(APP, `"desktop",`, "A plugin the owner trusted and scheduled"),
  site(APP, `origin: "desktop",`, `onSubmit(sessionId, "Build approved plan"`),
  site(APP, `onSubmit(session.id, request.prompt, [], { ...request.options, origin: "desktop" });`, "openSessionBeside(sourceId, session, source.cwd)"),
  site(APP, `submitSession(id, text, [], { onRejected, origin: "desktop" }),`, "useParallelBridge({"),
  site(APP, `shownMode: workerAuthority([delegated], delegated.sessionId, leadSession, "desktop").shownMode,`, "mobileProjectPaths()"),
  site(APP, `onSubmit(leadId, text, attachments, { ...sent, origin: "desktop", orchestrationRetry: proposal });`, "sendsWithoutMissing(resend)"),
  site(APP, `origin: "desktop",`, "trackCiRepair(cwd, request"),
  site(APP, `onSubmit(session.id, request.prompt, [], { origin: "desktop" });`, "worktreeCwd: request.worktreePath"),
  site("src/features/antes/model/anteSessionCompletion.ts", `origin: phone ? ("phone" as const) : ("desktop" as const),`, "attachments: []"),
  site("src/features/antes/model/anteSessionCompletion.ts", `? completionMessage(id, results, batch.phone ? "phone" : "desktop", batch.shownMode)`, "batch.phone"),
  site("src/features/antes/model/turnOrigin.ts", `return tagged === "desktop" ? "desktop" : "phone";`, "export function effectiveTurnOrigin"),
  site("src/features/antes/model/turnOrigin.ts", `return origin === "desktop" ? "desktop" : "phone";`, "grants.originOf(session.id"),
  site("src/features/antes/model/turnOrigin.ts", `? "desktop"`, `approved.origin !== "phone"`),
  site("src/features/antes/model/turnOrigin.ts", `: "desktop";`, "input.grantOrigin"),
  site("src/features/antes/model/turnOrigin.ts", `return { launch: desktopApprovedStart ? "desktop" : requested, report: requested, ...(shownMode ? { shownMode } : {}) };`, "desktopApprovedStart"),
  site("src/features/antes/model/turnOrigin.ts", `return authorityOf(origin === "phone" ? "phone" : "desktop", lowestShown(shownMode, shownModeOf(session)));`, "export function steeredAuthority"),
  site("src/features/antes/model/turnOrigin.ts", `if (!delegated.length && leadOrigin !== "phone") return { origin: "desktop" };`, "export function workerAuthority"),
  // The one-time upgrade migration: legacy untagged blocks are the owner's.
  site("src/features/sessions/model/originMigration.ts", `return { ...block, origin: "desktop" as const };`, "when >= cutoff"),
  // Not a turn: the desktop's decision on an approval, and the catalog's display of an idle session.
  site("src/features/mobile/ui/OperatorApprovals.tsx", `await resolveApproval(id, decision, "desktop");`, "resolveApproval"),
  site("src/features/mobile/model/mobileWorkspace.ts", `turnOrigin: "desktop" as TurnOrigin,`, "capOf(session, true)"),
  site("src/features/mobile/model/mobileWorkspace.ts", `turnOrigin: "desktop" as TurnOrigin,`, "Not running: no turn"),
];

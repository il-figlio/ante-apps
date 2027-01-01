import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8").replace(/\s+/g, " ");
const app = read("./App.tsx");

// App.tsx cannot be mounted here, so its wiring is read: what an agent wrote is marked, and the mark
// reaches every place that would add files, notes or skills to it.
it("a prompt from an app action is sent as written, and every preparation honours it", () => {
  const send = app.slice(app.indexOf("send: async (id, prompt, requestId, notifyAnteId)"), app.indexOf("draft: async (id, prompt, requestId)"));
  expect(send.match(/submitSessionRef\.current\(/g)).toHaveLength(2);
  expect(send.match(/verbatim: true/g)).toHaveLength(2);
  expect(app.match(/\.\.\.\(launch\.verbatim \? \{ verbatim: true \} : \{\}\)/g)).toHaveLength(2);
  const prepared = app.match(/preparePrompt\(harnessText, \{[^}]*\}/g)!;
  expect(prepared).toHaveLength(3);
  for (const call of prepared) expect(call).toMatch(/\{ verbatim, fromPhone: turnOrigin === "phone", /);
  expect(read("../features/agent-app/model/agentApp.ts")).toContain("verbatim: true,");
  // Waiting in a queue, steered from it, or sent again after a failure.
  expect(app).toContain("!!options?.verbatim || !!options?.managed || !!options?.anteSessionCompletion || !!draftBlock?.verbatim ||");
  expect(app.match(/\.\.\.\(verbatim \? \{ verbatim: true \} : \{\}\)/g)).toHaveLength(4);
  expect(app.match(/\.\.\.\(tagged\.verbatim \? \{ verbatim: true \} : \{\}\)/g)).toHaveLength(1);
  expect(app).toContain("(!!options?.resendEdited && resendsAgentPrompt(storedCurrent.blocks, text));");
  // A draft an agent saved, by either way.
  expect(app).toContain("saveDraftRef.current(id, prompt, [], undefined, requestId, true)");
  expect(app).toContain("onSaveDraft(id, prompt, attachments, { intent: launch.intent }, requestId, launch.verbatim)");
  for (const from of ["head.verbatim", "message.verbatim"]) expect(app).toContain(`verbatim: ${from},`);
  // Sent again: with everything `resendOf` found on the message (`turnIntent.ts`).
  expect(app).toMatch(/onSubmit\(sessionId, text, attachments, \{\s*\.\.\.sent,\s*recovery: "interrupted"/);
  expect(app).toMatch(/send\.text, send\.attachments, \{\s*\.\.\.sent,/);
});

it("a project is archived or removed only after its unsaved files were asked about", () => {
  expect(app).toContain("onRemoveProject={onRemoveProject}");
  // The one that does not ask is called by the one that does, and nowhere else.
  expect(app.match(/\bremoveProject\(/g)).toHaveLength(1);
  const body = app.slice(app.indexOf("const onRemoveProject = useCallback("), app.indexOf("removeProject(path, options);"));
  expect(body).toContain("unsavedFiles(");
  expect(body).toContain("confirmDiscardUnsaved(");
  // Worktrees and branches go only after that question.
  expect(body.indexOf("options.cleanUp()")).toBeGreaterThan(body.indexOf("confirmDiscardUnsaved("));
  // The new message keeps the mark, whatever it was sent from, so a later Retry sends it as written too.
  expect(app).toContain("submissionRequestCards(turnOrigin, { ...options, verbatim, continues })");
  // Every follow-up into a running turn names the turn it was written for.
  expect(app.match(/steerHarnessTurn\(\{/g)).toHaveLength(3);
  expect(app.match(/isCurrentTurn: \(\) =>\s+turnGen\.current/g)).toHaveLength(4);
});

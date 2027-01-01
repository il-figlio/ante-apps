import recordings from "./relay/changes.json";
import { type CaseId, type TrialResult } from "./reproduce";

// The conversation is written for the example. The test names, outcomes and
// unified diffs come from the runnable Relay project. The phone runs the matching
// modules in this bundle, without invoking a shell or evaluating user input.
export type ThreadId = CaseId;
export const order: ThreadId[] = ["retry", "views", "search"];
export const practiceProject = "Relay";
export const sessions = {
  retry: {
    ticket: "#418", title: "Duplicate comments on retry", branch: "fix/comment-retry",
    brief: "The server saved the comment. The phone missed the reply.",
    request: "We got two copies of a comment after switching from Wi-Fi to cellular. Reproduce it first. Leave the API alone.",
    finding: "I dropped the reply after the server saved the comment. Retry sent a new request ID, so the server saved it again.",
    location: "src/comments.js:22",
    question: "I can give each draft its ID when it enters the outbox. Retry can then reuse it.",
    act: "Fix the retry", reply: "Keep one ID per queued comment. Check that I can still post identical text twice on purpose.",
    done: "Retry now returns the original comment. Two deliberate posts still get separate IDs, even with identical text.",
    limit: "The outbox is in memory. Restoring an unsent comment after quitting is a separate change.",
    check: "Drop the reply", watch: "Compare request IDs",
  },
  views: {
    ticket: "#427", title: "Share an inbox view", branch: "feat/share-view",
    brief: "Share filters with the team. Leave your page and selection behind.",
    request: "Build Copy view link for standup. My teammate should see the same filters, even with two labels and a search like “parser & docs”.",
    finding: "The toolbar copies the address bar. It misses unsaved filters and includes the selected issue. The reader also drops every label after the first.",
    location: "src/views.js:18",
    question: "I can build the link from the active filters and keep each label as a separate parameter.",
    act: "Build the link", reply: "Keep my place. Open the shared view on page one and check labels like C++.",
    done: "The link restores both labels, the assignee, search and sort. Your teammate starts on page one. Your selection stays on this device.",
    limit: "The sender and recipient use separate view objects. The example never opens the generated URL.",
    check: "Try the link", watch: "Compare the two views",
  },
  search: {
    ticket: "PR #431", title: "Review issue search", branch: "fix/stale-results",
    brief: "An older response can replace the results you just typed.",
    request: "Review PR #431 before we merge. I typed “inbox” and saw matches for “in”. Check the loading and error states too.",
    finding: "I’d request changes. The last request to finish wins. When “in” arrives late it replaces “inbox”. An older error also stops the new spinner.",
    location: "src/search.js:14",
    question: "Debouncing won’t stop an in-flight request. I can guard each update with the current request number.",
    act: "Try a local fix", reply: "Keep the fetcher as is. Cover clearing the field and typing the same query again.",
    done: "Only the latest search can update results, errors or loading. Clearing the field retires all older requests, even if you retype the same query.",
    limit: "Older requests can still finish. The change ignores their results. The pull request stays untouched.",
    check: "Replay the race", watch: "Reverse the response order",
  },
} as const;

export type Run = { input: string; scenario: number; patched: boolean; result: TrialResult };
export type Thread = {
  patched: boolean;
  scenario: number;
  input: string;
  run: Run | null;
};
export type PracticeState = Record<ThreadId, Thread>;
function thread(patched = false): Thread {
  return { patched, scenario: 0, input: "", run: null };
}
export function initialPractice(): PracticeState {
  return { retry: thread(), views: thread(true), search: thread() };
}
export function status(id: ThreadId, patched: boolean) {
  if (patched) return "Ready for review";
  return id === "retry" ? "Needs you" : id === "search" ? "Changes requested" : "Plan ready";
}
export function changeSet(id: ThreadId, patched: boolean) {
  const { code, test, check, checks } = recordings[id];
  const files = patched ? [code, test] : [test];
  const tests = checks.map(item => ({ title: item.title, ok: patched ? item.patched : item.ok }));
  const failed = tests.filter(item => !item.ok).length;
  return {
    files, check, tests, failed, passed: tests.length - failed,
    added: files.reduce((n, file) => n + file.added, 0),
    removed: files.reduce((n, file) => n + file.removed, 0),
  };
}
export type FileChange = ReturnType<typeof changeSet>["files"][number];

export function diffRows(file: FileChange) {
  let left = 0, right = 0;
  return file.lines.map(line => {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) {
      left = Number(hunk[1]);
      right = Number(hunk[2]);
      return { kind: "header", number: "", line } as const;
    }
    const kind = line.startsWith("+") ? "add" : line.startsWith("-") ? "del" : "context";
    const number = kind === "del" ? left : right;
    if (kind !== "add") left++;
    if (kind !== "del") right++;
    return { kind, number: String(number), line };
  });
}

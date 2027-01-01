import type { ChangedFile, DiffLine, SessionSummary, Turn } from "@/features/workspace/types";
import { changeSet, diffRows, order, sessions, type FileChange, type ThreadId } from "./practice";

// The compact diff rows already supply the right-hand number. Context lines
// also need their original number, which restarts at each recorded hunk.
function lines(file: FileChange): DiffLine[] {
  let left = 0;
  return diffRows(file).map<DiffLine>(({ kind, number, line }) => {
    if (kind === "header") {
      left = Number(/^@@ -(\d+)/.exec(line)![1]);
      return { kind: "hunk", text: line, oldNumber: null, newNumber: null };
    }
    const text = line.slice(1);
    if (kind === "add") return { kind, text, oldNumber: null, newNumber: Number(number) };
    if (kind === "del") return { kind, text, oldNumber: left++, newNumber: null };
    return { kind: "context", text, oldNumber: left++, newNumber: Number(number) };
  });
}

export function practiceFiles(id: ThreadId, patched: boolean): ChangedFile[] {
  return changeSet(id, patched).files.map(file => ({
    relative: file.path,
    status: "modified",
    staged: false,
    unstaged: true,
    additions: file.added,
    deletions: file.removed,
    lines: lines(file),
  }));
}

const minutesAgo = { retry: 4, views: 51, search: 240 };

export function practiceSummary(id: ThreadId, now: number): SessionSummary {
  const { title, branch } = sessions[id];
  return {
    id, projectId: "relay", title, branch,
    harness: "ante", model: "ante:default", modelName: "Ante default",
    updatedAt: now - minutesAgo[id] * 60_000,
  };
}

function turn(id: ThreadId, patched: boolean): Turn {
  const example = sessions[id];
  const { tests, passed, failed } = changeSet(id, patched);
  const key = id + (patched ? "-fix" : "-review");
  const answer = patched
    ? [example.done, example.limit]
    : [example.finding, example.question];
  return {
    id: key,
    items: [
      { type: "user", id: key + "-prompt", text: patched ? example.reply : example.request },
      {
        type: "header", id: key + "-work", harness: "ante", live: false,
        label: "Recorded · " + passed + " passed" + (failed ? " · " + failed + " failed" : ""),
        entries: [{
          type: "phase", id: key + "-tests", kind: "run", title: "Recorded tests",
          steps: tests.map(({ title, ok }, index) => ({
            id: key + "-test-" + index, label: title, failed: !ok,
          })),
        }],
      },
      { type: "text", id: key + "-reply", text: answer.join("\n\n") },
    ],
  };
}

export function practiceTurns(id: ThreadId, patched: boolean): Turn[] {
  const review = turn(id, false);
  return patched ? [review, turn(id, true)] : [review];
}

// Route only a single known topic. Typed text never becomes transcript data.
export function topicFor(text: string): ThreadId | null {
  const query = text.trim().toLowerCase();
  const tickets = new Set<string>();
  for (const match of query.matchAll(/(?:#|\b(?:issue|pr|ticket)\s+)(\d+)\b/g)) {
    tickets.add("#" + match[1]);
  }
  if (tickets.size) {
    return tickets.size === 1
      ? order.find(id => tickets.has(sessions[id].ticket.replace(/^pr /i, ""))) ?? null
      : null;
  }
  const matches: ThreadId[] = [];
  if (/\bcomments?\b/.test(query) && /\b(retr(y|ies|ied|ying)|duplicates?|twice|two copies|lost reply)\b/.test(query)) {
    matches.push("retry");
  }
  if (/\b(filters?|inbox views?|views? link|filtered inbox)\b/.test(query) && /\b(shar(e|ed|ing)|sav(e|ed|ing)|copy|link)\b/.test(query)) {
    matches.push("views");
  }
  if (/^(?:(?:review|fix) )?(?:issue )?search[.!?]?$/.test(query) ||
      (/\bsearch\b/.test(query) && /\b(stale|late|race|results?|out[ -]of[ -]order|old(er)? responses?)\b/.test(query))) {
    matches.push("search");
  }
  return matches.length === 1 ? matches[0] : null;
}

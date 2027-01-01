// Synthetic projects, sessions and agent runs. Every name, prompt, file and reply is invented.
import { CASES_A } from "./cases/a";

export const ROOT = "/Studio";
// Four use cases, each a workspace of its own. `?case=N` loads only that workspace; otherwise the
// page shows the Relay workspace the guided tour runs in.
export const CASES = CASES_A;
const caseParam = new URLSearchParams(location.search).get("case");
export const ACTIVE = caseParam === null ? undefined : CASES[Number(caseParam)];
export const PROJECTS = ACTIVE ? ACTIVE.projects : ["Relay", "Daybreak", "Alpine"];

type Line = { kind: "add" | "del" | "context"; number?: number; text: string };
export type Step =
  | { say: string }
  | { read: string[] }
  | { shell: string; output: string; approve?: boolean }
  | { edit: string; lines: Line[] }
  // An Ante agent starting a session through the app (`app sessions.start`).
  | { launch: { project: string; harness: "ante"; prompt: string } };

const ctx = (number: number, text: string): Line => ({ kind: "context", number, text });
const add = (number: number, text: string): Line => ({ kind: "add", number, text });
const del = (number: number, text: string): Line => ({ kind: "del", number, text });

const data=[
  ["Comment retry #418",
    "Wi-Fi drops after the server saves a comment. Why does Retry post it twice? Keep intentional repeats working.",
    "## The retry gets a new ID\n\nIn `src/comments.js`, the outbox creates a new `clientRequestId` on each send. The server sees a second comment.\n\nAssign the ID once when the comment enters the outbox. Reuse it on every attempt.\n\n```js\nawait postComment({\n  issueId: item.issueId,\n  body: item.body,\n  clientRequestId: item.clientRequestId,\n});\n```\n\nTwo separate posts still get two IDs, even when their text matches."],
  ["Share an inbox view", "What belongs in a shared link?", "Keep the filters and reset the page when the filters change."],
  ["Review issue search", "What happens when results arrive out of order?", "Only the most recent request should update the issue picker."],
  ["Release notes", "Summarize the outbox fix.", "Retries now reuse the original comment ID."],
];
export const SESSIONS = [
  ...data.map(([title, ...history]) => ({ title, harness: "ante" as const, project: "Relay", history })),
  { title: "Hold alerts at night", harness: "ante", project: "Daybreak", history: [
    "Where should we apply quiet hours if the user changes time zones?",
    "Use the time zone saved on the alert. Test both sides of midnight and the switch to daylight saving time."
  ] },
  { title: "Offline trail cards", harness: "ante", project: "Alpine", history: [
    "How should we keep previously opened trails usable without a connection?",
    "Cache the last successful response by trail ID. Show when it was last updated, and keep the old card if a refresh fails."
  ] },
];

export const PROMPTS = {
  tests: "Run the two retry tests. Check that separate posts still count twice.",
  search: "What if an earlier search arrives after I change the filter?",
};
export const SCRIPTS: { match: string; steps: Step[] }[] = [
  { match: "Run the two retry tests", steps: [
    { read: ["src/comments.js", "test/comments.test.js"] },
    { say: "I’ll check the dropped reply and two deliberate posts separately." },
    { shell: "node --test test/comments.test.js", approve: true, output: "Sample result\n✓ A lost reply reuses the original request ID.\n✓ Two intentional posts get different IDs." },
    { say: "The retry keeps the first ID. Two separate posts keep distinct IDs, even when their text matches." }
  ] },
  { match: "What if an earlier search", steps: [
    { read: ["src/search.js"] },
    { say: "Keep a sequence number for the most recent request. Only that request can update the visible results. Try resolving the two promises in reverse order to reproduce the bug." }
  ] },
];
export const FALLBACK: Step[] = [
  { say: "This workspace has scripted replies. Choose a task from the dock to try one. No model is connected." },
];
if (ACTIVE) SESSIONS.splice(0, SESSIONS.length, ...ACTIVE.sessions);
for (const c of CASES) SCRIPTS.push(...c.scripts);
export const HOME = ACTIVE
  ? SESSIONS.find((s) => s.title === ACTIVE.prompts[0].session)!.project
  : "Relay";
const project = `${ROOT}/Relay`;
const notes=[
 ["note","Comment delivery","The server may save a comment even if the reply is lost. Keep one request ID for the lifetime of each queued comment.\n\n## Reproduction\n\n1. Submit a comment on issue #418.\n2. Lose the response after the server saves it.\n3. Retry and count the comments.\n\nA separate post with the same text should still create a second comment."],
 ["ticket","Keep one request ID across retries","When Wi-Fi drops after a save, retrying can create duplicate comments. Preserve the request ID in the outbox.","in-progress","high"],
 ["ticket","Cover a lost response","Add a regression test for a save followed by a lost response.","todo","high"],
 ["ticket","Keep intentional duplicate posts","Separate actions should allocate two IDs even when the text matches.","todo","medium"],
 ["ticket","Restore the issue filter after refresh","Remember the filter selection when reopening the queue.","backlog","low"],
 ["ticket","Show offline state in composer","Let people know when a comment is waiting to send.","backlog","medium"],
 ["ticket","Reproduce issue #418","Simulate an interrupted request and count the saved comments.","done","high"],
 ["ticket","Debounce matching comment text","This would prevent intentional repeats.","canceled","none"],
 ["todo","Review the retry tests","Check both interruption cases."],
 ["note","Release checklist","Check the comment count and the offline queue after reconnecting."],
].map(([kind,title,body,status,priority],i)=>({
  id:"relay-"+i,slug:title.replaceAll(" ","-").toLowerCase(),title,body,kind,status,priority,tags:[i===4?"filters":i===5?"composer":"outbox"],projectPath:project,
  slugPending:false,order:i,createdAt:Date.now()-500000-i*420000,updatedAt:Date.now()-i*420000,
  ...(i===1?{assignee:"me",linkedSessionId:"demo-0",checklist:[{id:"first",text:"Reproduce the lost response",done:true},{id:"next",text:"Retry with the original ID",done:false}]}:{})
}));
export const NOTES = notes.filter(() => !ACTIVE).concat((ACTIVE?.notes ?? []).map((n, i) => ({
  id: `case-${i}`, title: n.title, body: n.body ?? "", slug: n.title.toLowerCase().replace(/[^a-z0-9]+/g, "-"), kind: n.kind,
  tags: n.kind === "note" ? [n.project.toLowerCase()] : [], projectPath: `${ROOT}/${n.project}`,
  createdAt: Date.now() - i * 60_000, updatedAt: Date.now() - i * 60_000,
  slugPending: false, ...(n.status ? { status: n.status } : {}), priority: n.priority,
})));

// `ante auth list --json` and `ante catalog`, in the shape of the app's own accounts test fixture.
// Labels and public model names from the built-in CLI catalog. No live accounts.
// The two entry points for each service intentionally list the same models.
export const ANTE_AUTH = {
  "credentials": [
    {
      "reference": "oauth:anthropic/personal",
      "kind": "oauth",
      "name": "anthropic/personal",
      "state": "valid",
      "used_by": [
        "anthropic-subscription"
      ]
    },
    {
      "reference": "oauth:anthropic/work",
      "kind": "oauth",
      "name": "anthropic/work",
      "state": "valid",
      "used_by": [
        "anthropic-subscription"
      ]
    },
    {
      "reference": "oauth:openai",
      "kind": "oauth",
      "name": "openai",
      "state": "valid",
      "used_by": [
        "openai-subscription"
      ]
    },
    {
      "reference": "oauth:antix",
      "kind": "oauth",
      "name": "antix",
      "state": "valid",
      "used_by": [
        "antix"
      ]
    },
    {
      "reference": "secret:anthropic/relay",
      "kind": "secret",
      "name": "anthropic/relay",
      "state": "valid",
      "used_by": [
        "anthropic"
      ]
    },
    {
      "reference": "secret:openai/relay",
      "kind": "secret",
      "name": "openai/relay",
      "state": "valid",
      "used_by": [
        "openai"
      ]
    }
  ]
};
export const ANTE_CATALOG = {
  "providers": [
    {
      "id": "anthropic-subscription",
      "display_name": "Anthropic Subscription",
      "credential": [
        "oauth:anthropic/personal",
        "oauth:anthropic/work"
      ],
      "preferred_models": [
        {
          "id": "claude-haiku-5-5"
        },
        {
          "id": "claude-sonnet-5-6"
        },
        {
          "id": "claude-opus-5-6"
        },
        {
          "id": "claude-fable-5-2"
        }
      ]
    },
    {
      "id": "openai-subscription",
      "display_name": "OpenAI Subscription",
      "credential": [
        "oauth:openai"
      ],
      "preferred_models": [
        {
          "id": "gpt-6.3-astra",
          "supported_efforts": [
            "low",
            "medium",
            "high",
            "xhigh",
            "max"
          ]
        },
        {
          "id": "gpt-6.2-sol",
          "supported_efforts": [
            "low",
            "medium",
            "high",
            "xhigh",
            "max"
          ]
        },
        {
          "id": "gpt-6.1-terra",
          "supported_efforts": [
            "low",
            "medium",
            "high",
            "xhigh",
            "max"
          ]
        },
        {
          "id": "gpt-6-luna",
          "supported_efforts": [
            "low",
            "medium",
            "high",
            "xhigh",
            "max"
          ]
        }
      ]
    },
    {
      "id": "anthropic",
      "display_name": "Anthropic",
      "credential": [
        "secret:anthropic/relay"
      ],
      "preferred_models": [
        {
          "id": "claude-haiku-5-5"
        },
        {
          "id": "claude-sonnet-5-6"
        },
        {
          "id": "claude-opus-5-6"
        },
        {
          "id": "claude-fable-5-2"
        }
      ]
    },
    {
      "id": "openai",
      "display_name": "OpenAI Response API",
      "credential": [
        "secret:openai/relay"
      ],
      "preferred_models": [
        {
          "id": "gpt-6.3-astra",
          "supported_efforts": [
            "low",
            "medium",
            "high",
            "xhigh",
            "max"
          ]
        },
        {
          "id": "gpt-6.2-sol",
          "supported_efforts": [
            "low",
            "medium",
            "high",
            "xhigh",
            "max"
          ]
        },
        {
          "id": "gpt-6.1-terra",
          "supported_efforts": [
            "min",
            "low",
            "medium",
            "high",
            "xhigh",
            "max"
          ]
        },
        {
          "id": "gpt-6-luna",
          "supported_efforts": [
            "min",
            "low",
            "medium",
            "high",
            "xhigh",
            "max"
          ]
        }
      ]
    },
    {
      "id": "antix",
      "display_name": "Antix",
      "credential": [
        "oauth:antix"
      ],
      "preferred_models": [
        {
          "id": "gemini-4-carbon",
          "supported_efforts": [
            "low",
            "medium",
            "high"
          ]
        },
        {
          "id": "gemini-4-neon",
          "supported_efforts": [
            "low",
            "medium",
            "high",
            "xhigh"
          ]
        },
        {
          "id": "gemini-4-hydrogen",
          "supported_efforts": [
            "low",
            "medium",
            "high",
            "xhigh"
          ]
        },
        {
          "id": "gemini-3.5-flash-lite",
          "supported_efforts": [
            "min",
            "low",
            "high"
          ]
        }
      ]
    }
  ]
};

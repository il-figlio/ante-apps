import * as oldComments from "./relay/before/comments.js";
import * as newComments from "./relay/after/comments.js";
import * as oldViews from "./relay/before/views.js";
import * as newViews from "./relay/after/views.js";
import * as oldSearch from "./relay/before/search.js";
import * as newSearch from "./relay/after/search.js";

export type CaseId = "retry" | "views" | "search";
export type TrialResult = { ok: boolean; heading: string; detail: string; trace: string[] };

export const trials: Record<CaseId, { label: string; sample: string; scenarios: readonly string[] }> = {
  retry: {
    label: "Comment", sample: "I can reproduce this on iPhone.",
    scenarios: ["Lost reply", "Post twice", "Offline"],
  },
  views: {
    label: "Search terms", sample: "parser & docs",
    scenarios: ["Shared filters", "Clear filters", "One label"],
  },
  search: {
    label: "Search query", sample: "inbox",
    scenarios: ["Late result", "Old error", "Clear search"],
  },
};

export async function reproduce(id: CaseId, patched: boolean, scenario: number, input: string): Promise<TrialResult> {
  const text = Array.from(input.trim()).slice(0, 160).join("").trimEnd() || trials[id].sample;
  const choice = scenario === 1 || scenario === 2 ? scenario : 0;
  if (id === "retry") return post(patched ? newComments : oldComments, choice, text);
  if (id === "views") return share(patched ? newViews : oldViews, choice, text);
  return search(patched ? newSearch : oldSearch, choice, text);
}

type Draft = { issueId: number; body: string };
type Comment = Draft & { id: number };

async function post(api: typeof oldComments | typeof newComments, scenario: number, body: string): Promise<TrialResult> {
  const trace = [`#418 · “${body}”`];
  const saved = new Map<string, Comment>();
  const requests: string[] = [];
  const twice = scenario === 1;
  const offline = scenario === 2;
  let sequence = 0;
  const outbox = api.createCommentOutbox({
    nextRequestId: () => `R${++sequence}`,
    async postComment({ issueId, body, clientRequestId: key }: Draft & { clientRequestId: string }) {
      requests.push(key);
      if (offline && requests.length <= 2) {
        trace.push(`${key} · Offline, nothing saved`);
        throw new Error("Offline");
      }
      const existing = saved.get(key);
      const row = existing ?? { issueId, body, id: saved.size + 1 };
      saved.set(key, row);
      trace.push(`${key} · ${existing ? "Reused" : "Saved"} comment ${row.id}`);
      if (scenario === 0 && requests.length === 1) throw new Error("Reply lost");
      return row;
    },
  });
  const item = outbox.enqueue({ issueId: 418, body });
  const failures = twice ? 0 : offline ? 2 : 1;
  for (let i = 0; i < failures; i++) {
    try {
      await outbox.send(item);
    } catch (error) {
      if (!(error instanceof Error) || error.message !== (offline ? "Offline" : "Reply lost")) throw error;
      if (!offline) trace.push("Reply lost after saving");
    }
  }
  const first = await outbox.send(item);
  const last = twice ? await outbox.send(outbox.enqueue({ issueId: 418, body })) : first;
  const ids = new Set(requests).size;
  const expected = twice ? 2 : 1;
  trace.push(`Returned comment ${last.id} · ${saved.size} saved`);
  const ok = saved.size === expected && ids === expected && item.status === "sent" &&
    first.id === 1 && last.id === expected && [...saved.values()].every(c => c.issueId === 418 && c.body === body);
  if (twice) return {
    ok, heading: ok ? "Two posts, two comments" : "A post went missing",
    detail: "Each press of Post should create its own comment, even with identical text.", trace,
  };
  if (offline) return {
    ok, heading: ok ? "One ID across three attempts" : "The request ID changed",
    detail: `Two attempts failed offline. The outbox used ${ids} request ${ids === 1 ? "ID" : "IDs"} for one comment.`, trace,
  };
  return {
    ok, heading: ok ? "One comment after retry" : "Retry posted a duplicate",
    detail: ok ? "The retry returned the comment already saved." : "The first post saved. A new request ID made the retry look like another post.", trace,
  };
}

function share(api: typeof oldViews | typeof newViews, scenario: number, q: string): TrialResult {
  const inbox = "https://relay.example/team/issues";
  const clear = scenario === 1;
  const single = scenario === 2;
  const defaults = api.readView(inbox);
  const filters = clear ? defaults : {
    ...defaults, q, assignee: "mira", labels: single ? ["C++"] : ["good first issue", "C++"],
  };
  const source = single
    ? inbox + "?" + new URLSearchParams({ assignee: "mira", q, label: "C++" })
    : inbox + "?status=closed" + (clear ? "&q=" + encodeURIComponent(q) : "") + "&page=3&cursor=a9#issue-427";
  const view = { ...filters, page: 3, cursor: "a9", selected: 427 };
  const link = api.shareView(source, view);
  const opened = api.readView(link);
  const url = new URL(link);
  const clean = !url.hash && !["page", "cursor", "selected"].some(key => url.searchParams.has(key));
  const ok = clean && opened.status === "open" && opened.q === filters.q && opened.assignee === filters.assignee &&
    opened.labels.length === filters.labels.length && filters.labels.every((label, i) => opened.labels[i] === label) &&
    opened.page === 1 && opened.cursor === null && opened.selected === null && (!clear || link === inbox);
  const trace = [
    clear ? `Cleared “${q}” and closed status` : `Share “${q}” · @mira`,
    link,
    `Opened ${opened.status} · ${opened.assignee ? "@" + opened.assignee : "any assignee"}`,
    opened.labels.length ? opened.labels.join(" · ") : "No labels",
    opened.q ? `Search “${opened.q}”` : "No search terms",
    clean ? "Page 1 · no selection" : "Link still carries page 3 and #427",
  ];
  return {
    ok,
    heading: clear ? (ok ? "Clean inbox link" : "Old filters came back")
      : ok ? (single ? "One label restored" : "Both labels restored") : "Shared filters were lost",
    detail: ok ? "The recipient opens the same filters on page one." : "The toolbar copied the old address instead of the current view.",
    trace,
  };
}

type Row = { id: number };
type SearchState = { query: string; items: Row[]; loading: boolean; error: string | null };
type Pending = { resolve: (rows: Row[]) => void; reject: (error: Error) => void };

async function search(api: typeof oldSearch | typeof newSearch, scenario: number, query: string): Promise<TrialResult> {
  const trace: string[] = [];
  const requests: Pending[] = [];
  const states: SearchState[] = [];
  const run = api.createSearch((term: string) => new Promise<Row[]>((resolve, reject) => {
    requests.push({ resolve, reject });
    trace.push(`R${requests.length} · “${term}”`);
  }), (state: SearchState) => states.push(state));
  const current = () => states[states.length - 1];
  const first = run(Array.from(query).slice(0, 2).join(""));
  const second = run(query);
  const reply = async (index: number, id: number) => {
    trace.push(`R${index + 1} returned #${id}`);
    requests[index].resolve([{ id }]);
    await (index === 0 ? first : second);
  };
  let loadingKept = true;
  if (scenario === 1) {
    requests[0].reject(new Error("Timed out"));
    await first;
    loadingKept = current().query === query && current().loading && current().error === null;
    trace.push("R1 timed out", loadingKept ? "R2 still loading" : "Error shown · spinner stopped");
    await reply(1, 427);
  } else {
    if (scenario === 2) {
      await run("");
      trace.push("Search cleared");
    }
    await reply(1, 427);
    await reply(0, 431);
  }
  const state = current();
  const clear = scenario === 2;
  const ok = loadingKept && states.length === 3 && !state.loading && state.error === null &&
    (clear ? state.query === "" && !state.items.length
      : state.query === query && state.items.length === 1 && state.items[0].id === 427);
  trace.push(state.items.length ? `Showing #${state.items[0].id} for “${state.query}”` : "No rows shown");
  const heading = clear ? (ok ? "Search stayed empty" : "Cleared results came back")
    : scenario === 1 ? (ok ? "Old error ignored" : "Old error stopped loading")
    : ok ? "Latest result kept" : "Old result replaced the new one";
  const detail = clear ? "Clearing the field should discard both pending replies."
    : scenario === 1 ? "Only the active search should stop its spinner or show an error."
    : "R2 finished first. Its issue should stay visible when R1 arrives.";
  return { ok, heading, detail, trace };
}

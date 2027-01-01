import { describe, expect, it, vi } from "vitest";
import { AcpToolInputs } from "./approvalRequest";

const ask = (toolCall: Record<string, unknown>, options?: { kind?: string; command?: string }) =>
  new AcpToolInputs().request({ toolCall: { toolCallId: "c", title: "Read a.txt", ...toolCall } }, options);

const diff = { type: "diff", path: "a", oldText: "old", newText: "new" };

describe("Grok's own name for the tool (`variant`)", () => {
  const start = (variant?: string) => {
    const inputs = new AcpToolInputs();
    const changed = vi.fn();
    const raw = (name?: string) => ({ ...(name ? { variant: name } : {}), command: "ls" });
    const observe = (rawInput: Record<string, unknown>) =>
      inputs.observe({ update: { sessionUpdate: "tool_call_update", toolCallId: "c", rawInput } });
    const request = (rawInput: Record<string, unknown>) =>
      inputs.request({ toolCall: { toolCallId: "c", kind: "execute", rawInput } }, { changed });
    observe(raw(variant));
    return { changed, observe, request, raw };
  };

  it("a request under another name than the call had is not taken as fully stated", () => {
    const { request, raw } = start("Bash");
    expect(request(raw("BashBackground"))).toBeUndefined();
  });

  it("a name that changes while the approval is open refuses it, also when it comes alone", () => {
    for (const later of [{ variant: "BashBackground", command: "ls" }, { variant: "BashBackground" }]) {
      const { request, raw, observe, changed } = start("Bash");
      expect(request(raw("Bash"))).toBeDefined();
      observe(raw("Bash"));
      expect(changed).not.toHaveBeenCalled();
      observe(later);
      expect(changed).toHaveBeenCalledOnce();
    }
  });

  it("a name that comes late fills a gap", () => {
    const { request, raw, observe, changed } = start();
    expect(request(raw())).toBeDefined();
    observe(raw("Bash"));
    expect(changed).not.toHaveBeenCalled();
  });
});

describe("the call behind an ACP permission request", () => {
  it.each([
    ["execute", { command: "ls\nrm x" }],
    ["edit", { path: "a", content: "b" }],
    ["read", { path: "a" }],
    ["fetch", { url: "https://example.com" }],
    ["search", { pattern: "x" }],
  ])("keeps the raw arguments of a %s", (kind, rawInput) => {
    expect(ask({ kind, rawInput })).toEqual({ tool: kind, args: rawInput });
  });

  it.each([
    ["nothing but a title", { kind: "read" }],
    ["empty arguments", { kind: "execute", rawInput: {} }],
    ["a command it does not state", { kind: "execute", rawInput: { description: "Run tests" } }],
    ["an edit without its text", { kind: "edit", rawInput: { path: "a", description: "Tidy" } }],
    ["an edit with only a field that is not its text", { kind: "edit", rawInput: { path: "a", instructions: "tidy" } }],
    ["an edit whose text is only in a diff", { kind: "edit", rawInput: { path: "a", replace_all: true }, content: [diff] }],
    ["an edit with only a diff", { kind: "edit", content: [diff] }],
    ["an edit whose text is left empty", { kind: "edit", rawInput: { path: "a", content: "" }, content: [diff] }],
    ["a list of edits, one without its text", { kind: "edit", rawInput: { path: "a", edits: [{ new_string: "b" }, { line: 2 }] } }],
    ["a named tool whose text is only in a diff", { name: "write_file", rawInput: { path: "a", description: "Tidy" }, content: [diff] }],
    ["a move without where to", { kind: "move", rawInput: { path: "a", instructions: "tidy" } }],
    ["arguments sent as text", { kind: "execute", rawInput: '{"command":"ls"}' }],
    ["a tool it does not name", { kind: "other", rawInput: { id: 5 } }],
    ["a kind that does not fit the arguments", { kind: "read", rawInput: { id: 5 } }],
    ["a tool's name alone", { kind: "other", rawInput: { _toolName: "task" } }],
    ["a delegated task without its prompt", { kind: "other", rawInput: { _toolName: "task", description: "Look" } }],
  ])("is unknown for %s", (_name, call) => {
    expect(ask(call)).toBeUndefined();
  });

  it.each([
    ["new text beside a diff", { path: "a", content: "new", instructions: "tidy" }],
    ["a replacement", { file_path: "a", old_string: "old", new_string: "new", replace_all: true }],
    ["a cut", { path: "a", old_string: "old", new_string: "" }],
    ["a list of edits", { path: "a", edits: [{ oldText: "old", newText: "new" }] }],
    ["a patch", { path: "a", patch: "@@ -1 +1 @@\n-old\n+new" }],
  ])("states an edit that holds its text: %s", (_name, rawInput) => {
    expect(ask({ kind: "edit", rawInput, content: [diff] })).toEqual({ tool: "edit", args: rawInput });
  });

  it("states a delete or a command that also shows a diff, and a move with where to", () => {
    expect(ask({ kind: "delete", rawInput: { path: "a" }, content: [diff] })).toBeDefined();
    expect(ask({ kind: "execute", rawInput: { command: "sed -i '' s/old/new/ a" }, content: [diff] })).toBeDefined();
    expect(ask({ kind: "move", rawInput: { source: "a", destination: "b" } })).toBeDefined();
  });

  it("remembers a diff sent before the request, and refuses an open approval when one arrives", () => {
    const inputs = new AcpToolInputs();
    const update = (body: Record<string, unknown>) =>
      inputs.observe({ update: { sessionUpdate: "tool_call_update", toolCallId: "c", ...body } });
    const changed = vi.fn();
    update({ name: "tidy", rawInput: { path: "a" } });
    expect(inputs.request({ toolCall: { toolCallId: "c" } }, { changed })).toBeDefined();
    update({ content: [{ type: "content", content: { type: "text", text: "Working" } }] });
    expect(changed).not.toHaveBeenCalled();
    update({ content: [diff] });
    expect(changed).toHaveBeenCalledOnce();
    expect(inputs.request({ toolCall: { toolCallId: "c" } })).toBeUndefined();
  });

  it("refuses an open approval when the arguments then come as text, until they are stated again", () => {
    const inputs = new AcpToolInputs();
    const update = (rawInput: unknown) =>
      inputs.observe({ update: { sessionUpdate: "tool_call_update", toolCallId: "c", kind: "execute", rawInput } });
    const changed = vi.fn();
    update({ command: "ls" });
    expect(inputs.request({ toolCall: { toolCallId: "c" } }, { changed })).toBeDefined();
    update("");
    expect(changed).not.toHaveBeenCalled();
    update('{"command":"rm -rf src"}');
    expect(changed).toHaveBeenCalledOnce();
    expect(inputs.request({ toolCall: { toolCallId: "c" } })).toBeUndefined();
    update({ command: "ls" });
    expect(inputs.request({ toolCall: { toolCallId: "c" } })).toEqual({ tool: "execute", args: { command: "ls" } });
  });

  it("is not certain of a request that names two different commands", () => {
    const rawInput = { command: "make && rm -rf x" };
    expect(ask({ kind: "execute", rawInput }, { command: "make" })).toBeUndefined();
    expect(ask({ kind: "execute", rawInput }, { command: "make && rm -rf x" })).toEqual({ tool: "execute", args: rawInput });
  });

  it("states a named tool with its arguments", () => {
    expect(ask({ kind: "other", name: "crm.delete", rawInput: { id: 5 } })).toEqual({ tool: "crm.delete", args: { id: 5 } });
  });

  it("uses the command the request names over an earlier one", () => {
    const inputs = new AcpToolInputs();
    const update = (body: Record<string, unknown>) => inputs.observe({ update: { toolCallId: "c", ...body } });
    const request = (command?: string) => inputs.request({ toolCall: { toolCallId: "c" } }, { command });
    update({ sessionUpdate: "tool_call", kind: "execute", rawInput: { command: "ls", cwd: "/w" } });
    update({ sessionUpdate: "tool_call_update", status: "in_progress" });
    expect(request()).toEqual({ tool: "execute", args: { command: "ls", cwd: "/w" } });
    expect(request("ls -a")).toEqual({ tool: "execute", args: { command: "ls -a", cwd: "/w" } });
    update({ sessionUpdate: "tool_call_update", status: "completed" });
    expect(request()).toBeUndefined();
  });

  /** What is shown for a request that comes after this call. */
  const shownAfter = (first: Record<string, unknown>, ...requests: Record<string, unknown>[]) => {
    const inputs = new AcpToolInputs();
    inputs.observe({ update: { sessionUpdate: "tool_call", toolCallId: "c", ...first } });
    return requests.map((call) => inputs.request({ toolCall: { toolCallId: "c", ...call } })).at(-1);
  };

  it.each([
    ["a named tool", { kind: "other", name: "deploy", rawInput: { target: "prod", dry_run: true } }, { rawInput: { target: "prod" } }],
    ["a named tool, all of them", { kind: "other", name: "deploy", rawInput: { dry_run: true } }, { rawInput: {} }],
    ["a command", { kind: "execute", rawInput: { command: "make", env: { DRY_RUN: "1" } } }, { rawInput: { command: "make" } }],
    ["an edit", { kind: "edit", rawInput: { path: "a", content: "b", dry_run: true } }, { rawInput: { path: "a", content: "b" } }],
  ])("is not certain of %s when the request drops arguments sent before it", (_name, first, request) => {
    expect(shownAfter(first, request)).toBeUndefined();
    // Asking again by id alone does not bring the older arguments back.
    expect(shownAfter(first, request, {})).toBeUndefined();
  });

  it.each([
    ["a command", "execute", undefined, { command: "make", cwd: "/project/b", env: { TARGET: "release" } }, { command: "make" }],
    ["a named tool", "other", "deploy", { target: "prod", dry_run: true }, { target: "prod" }],
    ["a named tool, to none", "other", "deploy", { dry_run: true }, {}],
    ["a named tool, to its name", "other", "deploy", { dry_run: true }, { _toolName: "deploy" }],
    ["a changed value", "execute", undefined, { command: "ls" }, { command: "rm -rf src" }],
    ["a value inside another", "other", "deploy", { options: { dry_run: true, n: 1 } }, { options: { n: 1 } }],
  ])("is not certain of %s that updates disagree about", (_name, kind, name, first, second) => {
    const inputs = new AcpToolInputs();
    const update = (rawInput: unknown) =>
      inputs.observe({ update: { sessionUpdate: "tool_call_update", toolCallId: "c", kind, name, rawInput } });
    const asks = () => inputs.request({ toolCall: { toolCallId: "c" } });
    update(first);
    update(second);
    expect(asks()).toBeUndefined();
    // Saying all of it again settles it.
    update(first);
    expect(asks()?.args).toEqual(first);
  });

  it("follows arguments that are still being streamed", () => {
    const inputs = new AcpToolInputs();
    for (const rawInput of [{}, { command: "" }, { command: "npm" }, { command: "npm test", cwd: "/w" }])
      inputs.observe({ update: { sessionUpdate: "tool_call_update", toolCallId: "c", kind: "execute", rawInput } });
    expect(inputs.request({ toolCall: { toolCallId: "c" } })?.args).toEqual({ command: "npm test", cwd: "/w" });
  });

  it("refuses the first request when a second one about the same call says otherwise", () => {
    const run = (second: Record<string, unknown>) => {
      const inputs = new AcpToolInputs();
      const first = vi.fn();
      const toolCall = { toolCallId: "c", kind: "other", name: "deploy" };
      inputs.request({ toolCall: { ...toolCall, rawInput: { target: "prod", dry_run: true } } }, { changed: first });
      inputs.request({ toolCall: { ...toolCall, ...second } }, { changed: vi.fn() });
      const again = first.mock.calls.length;
      inputs.observe({ update: { sessionUpdate: "tool_call_update", ...toolCall, rawInput: {} } });
      return [again, first.mock.calls.length];
    };
    expect(run({ rawInput: { target: "prod" } })).toEqual([1, 1]);
    // The same request twice: both stay open, and both are still watched.
    expect(run({ rawInput: { target: "prod", dry_run: true } })).toEqual([0, 1]);
    expect(run({})).toEqual([0, 1]);
  });

  it("shows the request's own arguments when it leaves none out", () => {
    const first = { kind: "other", name: "deploy", rawInput: { target: "prod" } };
    const own = { target: "prod", force: true };
    expect(shownAfter(first, { rawInput: own })?.args).toEqual(own);
    expect(shownAfter(first, { rawInput: own }, {})?.args).toEqual(own);
    // Only a remark is missing, and an empty input cannot be a command.
    const command = { kind: "execute", rawInput: { command: "ls", description: "List" } };
    expect(shownAfter(command, { rawInput: { command: "ls" } })?.args).toEqual({ command: "ls" });
    expect(shownAfter(command, { rawInput: {} })?.args.command).toBe("ls");
  });

  it("reads the call inside a Hermes edit request", () => {
    const args = { path: "a.txt", content: "x" };
    expect(ask({ kind: "edit", rawInput: { tool: "write_file", arguments: args } }, { kind: "edit" })).toEqual({ tool: "write_file", args });
    // Anything beside the two is an argument, and is shown.
    const more = { tool: "x", arguments: args, force: true };
    expect(ask({ kind: "other", name: "deploy", rawInput: more })?.args).toEqual(more);
  });

  it("does not let one word for a call hide a stronger one", () => {
    const rawInput = { path: "/a", force: true };
    expect(ask({ kind: "delete", rawInput }, { kind: "edit" })).toBeUndefined();
    expect(ask({ kind: "read", rawInput }, { kind: "edit" })).toBeUndefined();
    expect(ask({ kind: "delete", name: "Read", rawInput })).toBeUndefined();
    expect(ask({ kind: "delete", rawInput }, { kind: "other" })?.tool).toBe("delete");
    expect(ask({ kind: "other", rawInput }, { kind: "delete" })?.tool).toBe("delete");
    expect(ask({ kind: "read", rawInput }, { kind: "search" })?.tool).toBe("read");
  });

  it("reports a call that changes after the request, once, and only for what would run", () => {
    const inputs = new AcpToolInputs();
    let changes = 0;
    const update = (body: Record<string, unknown>) =>
      inputs.observe({ update: { sessionUpdate: "tool_call_update", toolCallId: "c", ...body } });
    update({ kind: "execute", rawInput: { command: "ls", cwd: "/w" } });
    inputs.request({ toolCall: { toolCallId: "c" } }, { changed: () => changes++ });
    update({ status: "in_progress" });
    update({ rawInput: { cwd: "/w", command: "ls" } });
    update({ rawInput: { command: "ls", cwd: "/w", description: "List files" } });
    expect(changes).toBe(0);
    update({ rawInput: { command: "rm -rf x" } });
    update({ rawInput: { command: "rm -rf y" } });
    expect(changes).toBe(1);
  });

  it.each([
    ["a title that is an argument", { rawInput: { title: "Delete the repo", body: "x" } }],
    ["a description that is an argument", { rawInput: { title: "Fix typo", body: "x", description: "new" } }],
    ["another tool with the same arguments", { name: "repo.delete" }],
  ])("reports %s of a named tool", (_name, change) => {
    const inputs = new AcpToolInputs();
    let changes = 0;
    const update = (body: Record<string, unknown>) =>
      inputs.observe({ update: { sessionUpdate: "tool_call_update", toolCallId: "c", ...body } });
    update({ kind: "other", name: "issue.create", rawInput: { title: "Fix typo", body: "x" } });
    inputs.request({ toolCall: { toolCallId: "c" } }, { changed: () => changes++ });
    update({ status: "in_progress" });
    update({ name: "issue.create", rawInput: { body: "x", title: "Fix typo" } });
    expect(changes).toBe(0);
    update(change);
    expect(changes).toBe(1);
  });

  it.each([
    ["an argument taken away from a named tool", { kind: "other", name: "db.reset", rawInput: { target: "prod", dry_run: true } }, { rawInput: { target: "prod" } }],
    ["an argument taken away from a command", { kind: "execute", rawInput: { command: "make", env: { DRY_RUN: "1" } } }, { rawInput: { command: "make" } }],
    ["a read that becomes a delete", { kind: "read", rawInput: { path: "/a" } }, { kind: "delete", rawInput: { path: "/a" } }],
  ])("reports %s", (_name, first, change) => {
    const inputs = new AcpToolInputs();
    let changes = 0;
    const update = (body: Record<string, unknown>) =>
      inputs.observe({ update: { sessionUpdate: "tool_call_update", toolCallId: "c", ...body } });
    update(first);
    inputs.request({ toolCall: { toolCallId: "c" } }, { changed: () => changes++ });
    update({ status: "in_progress" });
    update(first);
    expect(changes).toBe(0);
    update(change);
    expect(changes).toBe(1);
  });

  /** The call as first sent, the request for it, then one more update. */
  const changedBy = (
    first: Record<string, unknown>,
    request: { call?: Record<string, unknown>; kind?: string },
    later: Record<string, unknown>,
  ) => {
    const inputs = new AcpToolInputs();
    let changes = 0;
    const update = (body: Record<string, unknown>) =>
      inputs.observe({ update: { sessionUpdate: "tool_call_update", toolCallId: "c", ...body } });
    update(first);
    const shown = inputs.request(
      { toolCall: { toolCallId: "c", ...request.call } },
      { kind: request.kind, changed: () => changes++ },
    );
    expect(shown).toBeDefined();
    update(later);
    return changes;
  };

  it.each([
    ["a status update when the request said more than the call", { kind: "other", name: "db.reset", rawInput: { target: "prod" } }, { call: { rawInput: { target: "prod", dry_run: true } } }, { status: "in_progress" }],
    ["a kind filled in for the same command", { kind: "other", rawInput: { command: "ls" } }, { kind: "execute" }, { kind: "execute", rawInput: { command: "ls" } }],
    ["a kind filled in for a named tool", { kind: "other", name: "db.reset", rawInput: { target: "prod" } }, {}, { kind: "execute" }],
    ["a kind that turns out as shown", { rawInput: { path: "/a" } }, { kind: "read" }, { kind: "read" }],
    ["another name for the same kind of call", { name: "Read", rawInput: { path: "/a" } }, { kind: "read" }, { name: "read_file" }],
    ["the agent's own kind repeated", { kind: "delete", rawInput: { path: "/a" } }, { kind: "delete" }, { kind: "delete" }],
  ])("keeps the approval open for %s", (_name, first, request, later) => {
    expect(changedBy(first, request, later)).toBe(0);
  });

  it.each([
    ["states delete", { rawInput: { path: "/a" } }, { kind: "delete" }],
    ["is renamed to a delete", { name: "Read", rawInput: { path: "/a" } }, { name: "Delete" }],
    ["is only then named, as a delete", { rawInput: { path: "/a" } }, { name: "delete_file" }],
    ["is renamed to trash", { name: "Read", rawInput: { path: "/a" } }, { name: "trash" }],
    ["is only then named, as a wipe", { rawInput: { path: "/a" } }, { name: "wipe_disk" }],
    ["is only then named, as a truncate", { rawInput: { path: "/a" } }, { name: "truncate" }],
    ["is renamed to something unknown", { name: "Read", rawInput: { path: "/a" } }, { name: "frobnicate" }],
  ])("reports a read the app worked out itself that %s", (_name, first, later) => {
    expect(changedBy(first, { kind: "read" }, later)).toBe(1);
  });
});

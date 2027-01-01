import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { expect, it, vi } from "vitest";
import { listenBox } from "./box-link";
import { HostEngine } from "./engine";
import type { HostProvider } from "./providers";
import { HostStore } from "./store";

it.skipIf(process.platform === "win32")(
  "keeps a Box receipt, a finished tool and a final phone answer distinct across restart",
  async () => {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), "box-reply-")));
    const fullPath = join(cwd, "box.sock");
    const shortPath = relative(process.cwd(), fullPath);
    const path = Buffer.byteLength(shortPath) < Buffer.byteLength(fullPath) ? shortPath : fullPath;
    const prompts: string[] = [];
    let releaseTool!: () => void;
    const toolDone = new Promise<void>((resolve) => { releaseTool = resolve; });
    const provider: HostProvider = {
      async send({ text, onEvent }) {
        prompts.push(text);
        if (text === "Read the file") {
          onEvent({ type: "tool.started", callId: "read", title: "Read" });
          onEvent({ type: "tool.updated", callId: "read", status: "completed" });
          await toolDone;
          return;
        }
        onEvent({ type: "message.delta", text: "The file was read." });
        onEvent({ type: "message.completed" });
      },
      stop: vi.fn(async () => releaseTool()),
      cancel: vi.fn(),
      approve: vi.fn(),
      answer: vi.fn(),
      bind: vi.fn(),
    };
    async function exchange(payload: object) {
      const socket = createConnection(path);
      socket.end(JSON.stringify(payload));
      let raw = "";
      for await (const chunk of socket) raw += chunk;
      const reply = JSON.parse(raw);
      if (reply.error) throw new Error(reply.error);
      return reply.result;
    }
    const open = async () => {
      const store = new HostStore(join(cwd, "host.db"));
      const engine = new HostEngine(store, { ante: provider });
      const box = await listenBox(engine, cwd, path, (p) => p === cwd);
      const binding = await exchange({ peer: "", binding: null, request: null });
      return {
        store,
        phone: (method: string, params: object, id = "check", peer = "a".repeat(64)) =>
          exchange({
            binding,
            peer,
            request: { version: 1, method, params, id },
          }),
        async close() {
          await new Promise<void>((resolve) => box.close(() => resolve()));
          await engine.close();
          store.close();
        },
      };
    };
    let host = await open();
    try {
      const projectId = (await host.phone("workspace.list", {})).projects[0].id;
      const start = { projectId, text: "Read the file" };
      const initial = await host.phone("session.start", start, "first");
      expect(initial.ack.stage).toBe("accepted");
      const where = { conversationId: initial.sessionId };
      const first = { projectId, method: "session.start", requestId: "first" };
      expect((await host.phone("command.status", first)).verdict).toBe("inProgress");
      releaseTool();
      await vi.waitFor(() => expect(host.store.session(initial.sessionId).status).toBe("idle"));
      // Native watch clients also need the idle result in their catalog.
      const reads = vi.spyOn(host.store, "session");
      for (const method of ["workspace.list", "sessions.list"]) {
        const catalog = await host.phone(method, { projectId });
        expect(catalog.sessions[0].stage).toMatchObject({
          name: "completed", requestId: "first", reply: "missing",
        });
      }
      const other = await host.phone("workspace.list", {}, "list", "b".repeat(64));
      expect(other.sessions[0]).not.toHaveProperty("stage");
      expect(reads).toHaveBeenCalledTimes(1);
      reads.mockRestore();
      const done = await host.phone("command.status", first);
      expect(done).toMatchObject({ stage: "completed", verdict: "ran" });
      expect(done).not.toHaveProperty("reply");
      for (const method of ["conversation.read", "conversation.watch"]) {
        const result = await host.phone(method, where);
        expect(result.stage).toMatchObject({
          name: "completed", requestId: "first", reply: "missing",
        });
        expect(result.turns[0].items).toContainEqual(expect.objectContaining({ type: "notice" }));
      }

      // Discard a lost acknowledgement and reopen the same store. The original
      // command ID must not start another tool invocation.
      await host.close();
      host = await open();
      const replay = await host.phone("session.start", start, "first");
      expect(replay.sessionId).toBe(initial.sessionId);
      expect((await host.phone("conversation.read", where)).stage.reply).toBe("missing");
      const next = { ...where, method: "conversation.send", requestId: "next" };
      await host.phone("conversation.send", { ...where, text: "What happened?" }, "next");
      await vi.waitFor(() => expect(host.store.session(initial.sessionId).status).toBe("idle"));
      expect((await host.phone("workspace.list", {})).sessions[0].stage).toMatchObject({
        requestId: "next", reply: "present",
      });
      expect(prompts).toEqual(["Read the file", "What happened?"]);
      expect((await host.phone("conversation.watch", where)).stage).toMatchObject({
        name: "completed", requestId: "next", reply: "present",
      });

      // Model a recovered history with text but no recorded end on the last turn.
      const saved = host.store.session(initial.sessionId);
      const blocks = saved.session.blocks.map((block) =>
        block.appRequestId === "next" ? { ...block, durationMs: undefined } : block,
      );
      host.store.save(
        { ...saved, session: { ...saved.session, blocks }, revision: saved.revision + 1 },
        { type: "session.test" },
      );
      expect((await host.phone("workspace.list", {})).sessions[0].stage).toMatchObject({
        requestId: "next", reply: "partial",
      });
      await host.close();
      host = await open();
      expect((await host.phone("workspace.list", {})).sessions[0].stage).toMatchObject({
        requestId: "next", reply: "partial",
      });
      const partial = await host.phone("conversation.read", where);
      expect(partial.stage).toMatchObject({
        name: "outcome_unknown", requestId: "next", reply: "partial",
      });
      expect(partial.turns.at(-1).items).toContainEqual(
        expect.objectContaining({ type: "text", text: "The file was read." }),
      );
      expect(await host.phone("command.status", next)).toMatchObject({
        ledger: "completed", verdict: "unknown", stage: "outcome_unknown",
      });
      expect(await host.phone("command.status", first)).toMatchObject({
        verdict: "ran", stage: "completed", evidence: { latestTurnIsThis: false },
      });
      expect(prompts).toHaveLength(2);
    } finally {
      releaseTool();
      await host.close();
      rmSync(cwd, { recursive: true, force: true });
    }
  },
);

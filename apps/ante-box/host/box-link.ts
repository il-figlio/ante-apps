import installed from "./installed-identities.json";
import { randomUUID } from "node:crypto";
import { createServer } from "node:net";
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  unlinkSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { BoxApprovals, ownsTurn, phoneQuestion } from "./box-approvals";
import { BOX_MODEL, boxCommandId, BoxRefusal, boxTurn } from "./box-turn";
import { BoxLogin } from "./auth/box-login";
import type { HostEngine } from "./engine";
import { mobileTranscript } from "../src/features/mobile/model/mobileTranscript";
import { turnStage } from "../src/features/mobile/model/mobileStage";
import { turnsBefore } from "../src/features/mobile/model/mobileWatch";
import { hasPendingApproval } from "../src/features/sessions/model/session";

// Only the authenticated native pairing service may reach this private socket.
// Desktop keeps its own credentials and the ordinary loopback Host /rpc.
export async function listenBox(
  engine: HostEngine,
  cwd: string,
  path: string,
  granted: (cwd: string) => boolean,
  asAgent?: (argv: string[]) => string[],
) {
  const parent = lstatSync(dirname(path));
  // A shared listener runs as its own account. Its group may only search a
  // setgid 2710 directory, so only that group can connect to the socket.
  const listenerGroup = (parent.mode & 0o7077) === 0o2010;
  if (
    !parent.isDirectory() ||
    parent.uid !== process.getuid?.() ||
    (parent.mode & 0o077 && !listenerGroup)
  )
    throw new Error("Box socket needs a private owner directory");
  if (realpathSync(cwd) !== cwd || !granted(cwd))
    throw new Error("Project grant unavailable");
  const project = await engine.openProject(cwd);
  const binding = `${engine.store.environmentId}:${project.id}`;
  // Mobile scopes its offline send barriers to the project ID. The read-only
  // pilot used a fixed alias; the writable workspace shares Desktop's ID.
  const publicId = project.id;
  const db = engine.store.db;
  const login = asAgent && new BoxLogin(db, asAgent);
  // Phone identity can change on re-enrollment. Retain evidence across peers
  // and after a session is deleted, without exposing another peer's transcript.
  engine.store.transaction(() => {
    if (
      db.prepare("SELECT 1 FROM metadata WHERE key='boxRequestsIndexed'").get()
    )
      return;
    const index = db.prepare(
      "INSERT OR IGNORE INTO box_requests VALUES (?, ?, ?)",
    );
    for (const s of engine.store.sessions(project.id)) {
      for (const b of s.session.blocks) {
        if (b.role === "user" && b.appRequestId)
          index.run(b.appRequestId, b.id, s.session.id);
      }
    }
    db.exec("INSERT INTO metadata VALUES ('boxRequestsIndexed', '1')");
  });
  const bootId = randomUUID();
  // Native clients track a send through the catalog. Keep only the latest
  // eight idle summaries, never transcript blocks. The store sorts by recency.
  type IdleSummary = { revision: number; stage: ReturnType<typeof turnStage> };
  let recent = new Map<string, IdleSummary>();
  // Turns that wait on their phone: an approval or a question.
  const approvals = new BoxApprovals(engine, () =>
    engine.store
      .summaries(project.id)
      .filter(
        (s) =>
          s.harness === "ante" &&
          s.runtimeMode === "supervised" &&
          !s.archived &&
          s.cwd === project.cwd &&
          s.status === "running" &&
          s.needsInput,
      )
      .map((s) => engine.store.session(s.id)),
  );
  const dispatch = (peer: string, request: any) => {
    if (
      !/^[0-9a-f]{64}$/.test(peer) ||
      request.version !== 1 ||
      typeof request.id !== "string" ||
      !request.id ||
      request.id.length > 256
    )
      throw new Error("Invalid phone request");
    const { method, id, params: p = {} } = request;
    if (login && typeof method === "string" && method.startsWith("boxAuth."))
      return login.handle(peer, method, p);
    if (
      [
        "models.list",
        "project.worktrees",
        "project.files",
        "project.file",
      ].includes(method)
    ) {
      if (p.projectId !== publicId || p.worktreePath != null)
        throw new Error("Unknown project");
      if (method === "models.list") {
        return {
          harnesses: [{ id: "ante", label: "Ante" }],
          models: [
            {
              id: BOX_MODEL,
              name: "Box default",
              harness: "ante",
              settings: [],
            },
          ],
          runtimeModes: [
            {
              id: "supervised",
              label: "Supervised",
              hint: "You approve file changes and commands on this phone.",
            },
          ],
          current: {
            harness: "ante",
            model: BOX_MODEL,
            modelSettings: {},
            runtimeMode: "supervised",
          },
        };
      }
      if (method === "project.worktrees") return { worktrees: [] };
      // The playground is now writable. Keep the original sample allowlist and
      // verify the opened descriptor rather than trusting a previous listing.
      const files = ["README.md", "checklist.md"];
      if (method === "project.files" && p.path === "") {
        return {
          entries: files
            .filter((name) =>
              lstatSync(join(cwd, name), { throwIfNoEntry: false })?.isFile(),
            )
            .map((name) => ({ name, isDir: false, ignored: false })),
        };
      }
      if (method !== "project.file" || !files.includes(p.path))
        throw new Error("File unavailable");
      const fd = openSync(
        join(cwd, p.path),
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      try {
        const stat = fstatSync(fd);
        if (!stat.isFile() || stat.nlink !== 1 || stat.size > 65536)
          throw new Error("File unavailable");
        const data = Buffer.alloc(stat.size);
        const count = readSync(fd, data, 0, data.length, 0);
        return {
          path: p.path,
          text: data.toString("utf8", 0, count),
          truncated: false,
        };
      } finally {
        closeSync(fd);
      }
    }
    if (
      method === "session.start" ||
      method === "conversation.send" ||
      method === "session.cancel"
    ) {
      approvals.started(peer, id, method);
      const result = boxTurn(engine, project.id, peer, method, id, p);
      return {
        ...result,
        ack: { stage: "accepted", durable: true, bootId, at: Date.now() },
      };
    }
    if (method === "approvals.list") return { items: approvals.list(peer) };
    if (method === "approvals.decide") return approvals.decide(peer, p);
    if (method === "audit.list") return approvals.activity(peer);
    if (method === "workspace.list" || method === "sessions.list") {
      if (method === "sessions.list" && p.projectId !== publicId)
        throw new Error("Unknown project");
      // A request too long to show is denied before the list says it waits.
      approvals.list(peer);
      const nextRecent = new Map<string, IdleSummary>();
      const sessions = engine.store
        .summaries(project.id)
        .filter(
          (s) =>
            s.harness === "ante" &&
            s.runtimeMode === "supervised" &&
            !s.archived &&
            s.cwd === project.cwd,
        )
        .map((s) => {
          const busy = s.status === "running";
          // Every running session reports its stage: once one does, Mobile takes a
          // missing stage as a message that never started.
          const record = busy ? engine.store.session(s.id) : null;
          const session = record?.session;
          let stage = session && turnStage({ ...session, busy }, { box: true });
          if (!busy && nextRecent.size < 8) {
            let summary = recent.get(s.id);
            if (summary?.revision !== s.revision) {
              const idle = engine.store.session(s.id);
              summary = {
                revision: idle.revision,
                stage: turnStage({ ...idle.session, busy: false }, { box: true }),
              };
            }
            nextRecent.set(s.id, summary);
            const ended = summary.stage;
            const requestId = ended?.requestId;
            if (
              requestId &&
              ["session.start", "conversation.send"].some(
                (method) => boxCommandId(peer, requestId, method) === ended.turnId,
              )
            ) stage = ended;
          }
          const approval =
            stage?.name === "waiting_approval" &&
            hasPendingApproval(session!.blocks);
          return {
            id: s.id,
            projectId: publicId,
            title: s.title,
            harness: s.harness,
            model: s.model,
            runtimeMode: s.runtimeMode,
            branch: s.branch ?? "",
            busy,
            updatedAt: s.updatedAt,
            // Mobile calls every place but itself "desktop".
            approvals:
              approval && !ownsTurn(record!, peer)
                ? {
                    route: "desktop",
                    reason:
                      "Another phone started this turn. Approve it there, or stop the turn.",
                  }
                : { route: "phone" },
            ...(approval
              ? { waiting: "approval", stage }
              : session?.pendingQuestion
                ? { waiting: "question", stage }
                : stage
                  ? { stage }
                  : {}),
          };
        });
      recent = nextRecent;
      if (method === "sessions.list") return { sessions, hasMore: false };
      return {
        // The promise of OPERATOR_LINK_CONTRACT.md: every approval carries the whole
        // call, or the phone may not decide it, and the digest covers the whole call.
        compat: { protocol: 1, features: ["fullToolRequest"] },
        capabilities: [
          ...(login ? ["boxAuth", "boxApiKeys"] : []),
          "operatorApprovals",
          "toolApprovals",
        ],
        supportedMethods: [
          ...(login
            ? [
                "boxAuth.list",
                "boxAuth.addKey",
                "boxAuth.select",
                "boxAuth.begin",
                "boxAuth.finish",
                "boxAuth.cancel",
              ]
            : []),
          "workspace.list",
          "models.list",
          "project.worktrees",
          "project.files",
          "project.file",
          "sessions.list",
          "session.start",
          "session.cancel",
          "session.answerQuestion",
          "approvals.list",
          "approvals.decide",
          "audit.list",
          "conversation.send",
          "conversation.read",
          "conversation.watch",
          "conversation.older",
          "command.status",
          "device.leave",
        ],
        projects: [
          {
            id: publicId,
            name: project.name,
            path: cwd,
            machine: "Ante Box",
            branch: "",
            color: "#da843a",
            additions: 0,
            deletions: 0,
            defaultHarness: "ante",
            defaultRuntimeMode: "supervised",
          },
        ],
        sessions,
        [installed.agentList]: [],
        host: { bootId, name: "Ante Box", owner: "hidden" },
      };
    }
    if (method === "command.status") {
      const requestId = p.requestId;
      if (
        typeof requestId !== "string" ||
        !/^[a-zA-Z0-9_-]{1,128}$/.test(requestId) ||
        !["session.start", "conversation.send", "session.cancel"].includes(
          p.method,
        )
      )
        throw new Error("Unsupported command check");
      const key = boxCommandId(peer, requestId, p.method);
      const row = engine.store.db
        .prepare("SELECT receipt FROM receipts WHERE id=?")
        .get(key);
      const unknown = {
        requestId,
        ledger: "unknown",
        inFlight: false,
        evidence: null,
        verdict: "unknown",
      };
      const start = p.method === "session.start";
      const target = start ? p.projectId : p.conversationId;
      if (start && target !== publicId && target !== "ante-box-playground")
        return unknown;
      if (!row) {
        if (!start) {
          if (typeof target !== "string") return unknown;
          const s = engine.store.find(target);
          if (
            !s ||
            s.archived ||
            s.projectId !== publicId ||
            s.session.cwd !== cwd ||
            s.session.harness !== "ante" ||
            s.session.runtimeMode !== "supervised"
          )
            return unknown;
        }
        if (
          db.prepare("SELECT 1 FROM receipts WHERE id=?").get(`create:${key}`)
        )
          return unknown;
        // Dispatch is synchronous under the single Host writer. Reserve the ID
        // before returning notRun so a late network delivery cannot execute.
        const scope = JSON.stringify([p.method, target]);
        // Older builds reserved IDs before the busy check. With no receipt
        // the engine never committed a turn; retire only this peer and scope.
        db.prepare(
          `INSERT INTO box_requests VALUES (?, NULL, ?)
           ON CONFLICT(id) DO UPDATE SET command_id=NULL
           WHERE command_id=? AND target=excluded.target`,
        ).run(requestId, scope, key);
        const mark = db
          .prepare("SELECT * FROM box_requests WHERE id=?")
          .get(requestId);
        return mark?.command_id === null && mark.target === scope
          ? { ...unknown, ledger: "none", verdict: "notRun" }
          : unknown;
      }
      const sessionId = JSON.parse(String(row.receipt)).sessionId;
      const s = engine.store.find(sessionId);
      if (
        !s ||
        s.archived ||
        s.projectId !== project.id ||
        s.session.cwd !== cwd ||
        s.session.runtimeMode !== "supervised" ||
        s.session.harness !== "ante" ||
        (!start && target !== sessionId)
      )
        return unknown;
      if (p.method === "session.cancel")
        return { ...unknown, ledger: "completed", verdict: "ran" };
      const blocks = s.session.blocks,
        i = blocks.findIndex((b) => b.id === key && b.role === "user");
      if (i < 0) return unknown;
      const next = blocks.findIndex(
        (b, j) => j > i && b.role === "user" && !b.draft,
      );
      const busy = next < 0 && s.status === "running";
      // Resolve the requested turn, even if a newer follow-up has since ended.
      // command.status reports execution. The transcript carries reply state.
      const stage = turnStage(
        {
          ...s.session,
          blocks: blocks.slice(i, next < 0 ? undefined : next),
          busy,
        },
        { box: true },
      )?.name;
      const verdict = busy
        ? "inProgress"
        : stage === "completed"
          ? "ran"
          : stage === "failed" || stage === "interrupted"
            ? "failed"
            : "unknown";
      return {
        requestId,
        ledger: "completed",
        inFlight: busy,
        stage,
        verdict,
        evidence: {
          found: true,
          where: "turn",
          sessionId,
          busy,
          latestTurnIsThis: next < 0,
          stage,
        },
      };
    }
    if (
      ![
        "conversation.read",
        "conversation.watch",
        "conversation.older",
        "session.answerQuestion",
      ].includes(method)
    )
      throw new BoxRefusal("Unsupported phone method");
    const s = engine.store.session(String(p.conversationId));
    if (
      s.projectId !== project.id ||
      s.session.cwd !== cwd ||
      s.archived ||
      s.session.harness !== "ante" ||
      s.session.runtimeMode !== "supervised"
    )
      throw new Error("Session unavailable");
    if (method === "session.answerQuestion")
      return approvals.answer(peer, id, s, p);
    const busy = s.status === "running",
      stage = turnStage({ ...s.session, busy }, { box: true });
    let older = false;
    const turns = mobileTranscript(s.session, {
      busy,
      stage,
      range: (ids) => {
        const page =
          method === "conversation.older"
            ? turnsBefore(
                ids,
                String(p.before),
                Math.max(1, Math.min(Number(p.limit) || 30, 100)),
              )
            : { start: Math.max(0, ids.length - 30), end: ids.length };
        older = page.start > 0;
        return [page.start, page.end];
      },
    });
    return {
      id: s.session.id,
      revision: s.revision,
      bootId,
      busy,
      older,
      stage,
      question: phoneQuestion(s),
      usageLimit: null,
      turns,
      order: turns.map((t) => t.id),
      messages: [],
    };
  };
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    const chunks: Buffer[] = [];
    let size = 0;
    socket.on("error", () => {});
    socket.setTimeout(15000, () => socket.destroy());
    socket.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > 33 * 1024 * 1024) socket.destroy();
      else chunks.push(chunk);
    });
    socket.on("end", async () => {
      // A provider key check can take most of the listener's own 20 s limit.
      socket.setTimeout(19000);
      try {
        const {
          peer,
          request,
          binding: expected,
        } = JSON.parse(Buffer.concat(chunks).toString());
        if (!granted(project.cwd)) throw new Error("Project grant unavailable");
        if (
          expected === null &&
          peer === "" &&
          (request === null || request?.method === "box.binding")
        ) {
          // The legacy listener needs only the binding. A shared listener also
          // checks for overlapping grants before accepting any devices.
          const result =
            request === null ? binding : { binding, root: project.cwd };
          socket.end(JSON.stringify({ result }));
          return;
        }
        if (expected !== binding) throw new Error("Box workspace changed");
        socket.end(JSON.stringify({ result: await dispatch(peer, request) }));
      } catch (e) {
        socket.end(
          JSON.stringify({
            error: e instanceof Error ? e.message : "Box request failed",
            ...(e instanceof BoxRefusal ? { code: "refused" } : {}),
          }),
        );
      }
    });
  });
  // The CLI holds the exclusive Host owner lock. SIGKILL can leave a socket behind.
  const previous = lstatSync(path, { throwIfNoEntry: false });
  if (previous?.isSocket() && previous.uid === parent.uid) unlinkSync(path);
  server.maxConnections = 8;
  // A phone may be away when a request arrives or runs out of time.
  const sweeper = setInterval(() => {
    try {
      approvals.sweep();
    } catch (error) {
      console.error("ante-host: could not settle waiting approvals:", error);
    }
  }, 5000);
  sweeper.unref();
  server.once("close", () => {
    clearInterval(sweeper);
    login?.close();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, resolve);
  });
  chmodSync(path, listenerGroup ? 0o660 : 0o600);
  return server;
}

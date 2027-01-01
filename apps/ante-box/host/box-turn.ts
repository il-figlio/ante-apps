import { createHash } from "node:crypto";
import { statfsSync } from "node:fs";
import { dirname } from "node:path";
import { parseRemoteAttachments, writeAttachmentChunk } from "./attachments";
import { modelRefusal } from "./auth/box-sign-in";
import type { HostEngine } from "./engine";

/** The Host answered and nothing ran for this request, so the phone may settle it. */
export class BoxRefusal extends Error {}

export const BOX_MODEL = "ante:default";

/** Below this the Box takes no new work, so its database can still be written. */
export const MIN_FREE_BYTES = 512 * 1024 * 1024;
const freeBytes = (engine: HostEngine) => {
  const { bavail, bsize } = statfsSync(dirname(engine.store.attachmentDir));
  return bavail * bsize;
};

export function boxCommandId(device: string, id: string, method: string) {
  return createHash("sha256")
    .update(JSON.stringify([device, id, method]))
    .digest("hex");
}

// Build 410 sends inline bytes. The host stores descriptors, never client paths.
// Stable IDs let a lost response replay the same upload and command receipts.
export function boxTurn(
  engine: HostEngine,
  projectId: string,
  device: string,
  method: string,
  id: string,
  params: Record<string, unknown>,
  free: (engine: HostEngine) => number = freeBytes,
) {
  const start = method === "session.start";
  const cancel = method === "session.cancel";
  if (!start && !cancel && method !== "conversation.send")
    throw new Error("Unsupported phone command");
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(id)) throw new Error("Invalid phone turn");
  const settings = params.modelSettings;
  if (
    (params.model !== undefined && params.model !== BOX_MODEL) ||
    (settings !== undefined &&
      (!settings ||
        typeof settings !== "object" ||
        Array.isArray(settings) ||
        Object.keys(settings).length))
  )
    throw new Error("This box supports only its default model and settings");
  if (
    params.worktreePath != null ||
    params.workspaceMode === "worktree" ||
    params.continueFromSaved ||
    params.providerAccountId ||
    (params.harness && params.harness !== "ante") ||
    (params.runtimeMode && params.runtimeMode !== "supervised")
  )
    throw new Error("This box supports supervised Ante sessions only");
  const commandId = boxCommandId(device, id, method);
  const db = engine.store.db;
  const checkedSession = (sessionId: string) => {
    const record = engine.store.session(sessionId);
    if (
      record.projectId !== projectId ||
      record.session.cwd !== engine.store.project(projectId).cwd ||
      record.archived ||
      record.session.harness !== "ante" ||
      record.session.runtimeMode !== "supervised"
    )
      throw new Error("Session unavailable on this box");
    if (
      !cancel &&
      ((record.session.model !== BOX_MODEL &&
        !db
          .prepare("SELECT 1 FROM metadata WHERE key=? AND value=?")
          .get(`boxModel:${sessionId}`, record.session.model)) ||
        Object.keys(record.session.modelSettings ?? {}).length)
    )
      throw new Error("This box supports only its default model and settings");
    return sessionId;
  };
  if (start && params.projectId !== projectId)
    throw new Error("Unknown phone project");
  const target = start
    ? projectId
    : checkedSession(String(params.conversationId));
  const scope = JSON.stringify([method, target]);
  const existing = db
    .prepare("SELECT command_id, target FROM box_requests WHERE id=?")
    .get(id);
  if (
    existing &&
    (existing.command_id !== commandId || existing.target !== scope)
  ) {
    const message = "Request retired or already used by another device";
    // A retired ID never ran and never will. One another device used may have.
    throw existing.command_id === null && existing.target === scope
      ? new BoxRefusal(message)
      : new Error(message);
  }
  if (cancel) {
    // A retry must never resolve the conversation to a later run.
    if (existing) {
      if (!db.prepare("SELECT 1 FROM receipts WHERE id=?").get(commandId))
        throw new Error("Stop no longer applies to this turn");
      return { sessionId: target };
    }
    const { status, runId } = engine.store.session(target);
    const running = status === "running" && runId;
    db.prepare("INSERT INTO box_requests VALUES (?, ?, ?)").run(
      id,
      running ? commandId : null,
      scope,
    );
    if (running)
      engine.command({ type: "cancel", commandId, sessionId: target, runId });
    return { sessionId: target };
  }
  if (
    typeof params.text !== "string" ||
    params.text.length > 256000 ||
    params.text.includes("\0")
  )
    throw new Error("Invalid phone turn");
  if (
    !start &&
    !existing &&
    engine.store.session(target).status === "running"
  ) {
    db.prepare("INSERT INTO box_requests VALUES (?, NULL, ?)").run(id, scope);
    throw new BoxRefusal("This session is already running");
  }
  // Only a message that was really taken may skip this: a request ID alone can be left from
  // a Box that stopped before the message went out, and this would then send it.
  const taken =
    existing &&
    db.prepare("SELECT 1 FROM receipts WHERE id=?").get(commandId);
  const refusal =
    !taken &&
    modelRefusal(
      start
        ? db.prepare("SELECT value FROM metadata WHERE key='boxLogin'").get()
            ?.value
        : engine.store.session(target).session.model,
    );
  if (refusal) {
    db.prepare("INSERT OR IGNORE INTO box_requests VALUES (?, NULL, ?)").run(id, scope);
    throw new BoxRefusal(refusal);
  }
  // A retry of a message the Box already took is let through: it adds nothing.
  if (!existing && free(engine) < MIN_FREE_BYTES) {
    db.prepare("INSERT INTO box_requests VALUES (?, NULL, ?)").run(id, scope);
    throw new BoxRefusal(
      "The Box's disk is almost full, so it takes no new messages. Free some space on it, then send this again.",
    );
  }
  const files = params.attachments ?? [];
  if (
    !Array.isArray(files) ||
    files.length > 10 ||
    (!params.text.trim() && !files.length)
  )
    throw new Error("Invalid phone turn");
  let encoded = 0;
  const uploads = files.map((file, index) => {
    if (
      typeof file?.data !== "string" ||
      (encoded += file.data.length) > 24 * 1024 * 1024 ||
      file.data.length > 4 * Math.ceil((10 * 1024 * 1024) / 3)
    )
      throw new Error("Attachment too large");
    const bytes = Buffer.from(file.data, "base64");
    if (
      bytes.length > 10 * 1024 * 1024 ||
      bytes.toString("base64") !== file.data
    )
      throw new Error("Invalid attachment data");
    const uuid = createHash("sha256")
      .update(`${commandId}:${index}:`)
      .update(bytes)
      .digest("hex")
      .slice(0, 32);
    const ref = parseRemoteAttachments([
      {
        id: `${uuid.slice(0, 8)}-${uuid.slice(8, 12)}-8${uuid.slice(13, 16)}-a${uuid.slice(17, 20)}-${uuid.slice(20)}`,
        name: file.name,
        mimeType: file.mimeType,
        size: bytes.length,
        kind: file.mimeType?.startsWith("image/")
          ? "image"
          : file.mimeType?.startsWith("audio/")
            ? "audio"
            : "file",
      },
    ])[0];
    return { ref, bytes };
  });
  for (const { ref, bytes } of uploads) {
    for (
      let offset = 0;
      offset < bytes.length || offset === 0;
      offset += 512 * 1024
    ) {
      writeAttachmentChunk(engine.store, {
        ...ref,
        offset,
        data: bytes.subarray(offset, offset + 512 * 1024).toString("base64"),
      });
    }
  }
  if (!existing) {
    db.prepare("INSERT INTO box_requests VALUES (?, ?, ?)").run(
      id,
      commandId,
      scope,
    );
  }
  let sessionId = target;
  if (start) {
    const model = String(
      db.prepare("SELECT value FROM metadata WHERE key='boxLogin'").get()
        ?.value ?? BOX_MODEL,
    );
    sessionId = engine.command({
      type: "create",
      commandId: `create:${commandId}`,
      projectId,
      harness: "ante",
      model,
      modelSettings: params.modelSettings,
      runtimeMode: "supervised",
    }).sessionId;
    // A retry may return an older session after the user switched accounts.
    if (
      model !== BOX_MODEL &&
      engine.store.session(sessionId).session.model === model
    )
      db.prepare("INSERT OR IGNORE INTO metadata VALUES (?, ?)").run(
        `boxModel:${sessionId}`,
        model,
      );
    checkedSession(sessionId);
  }
  const result = engine.command(
    {
      type: "send",
      sessionId,
      commandId,
      text: params.text,
      attachments: uploads.map(({ ref }) => ref),
    },
    id,
  );
  return { sessionId: result.sessionId };
}

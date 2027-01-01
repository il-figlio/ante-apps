// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

import {
  attachmentsFromFiles,
  attachmentsFromPaths,
  MAX_EMBED_BYTES,
  persistableAttachment,
  prepareAttachments,
} from "./attachments";

beforeEach(() => {
  invoke.mockReset();
});

describe("file attachment preparation", () => {
  it.each([
    ["report.pdf", "application/pdf"],
    ["transcript.md", "text/markdown"],
    ["server.log", "text/plain"],
  ])(
    "persists a pasted %s before handing it to the harness",
    async (name, mimeType) => {
      const path = `/tmp/ante-attachments/${name}`;
      invoke.mockResolvedValue(path);
      const files = await attachmentsFromFiles([
        new File(["contents"], name, { type: mimeType }),
      ]);
      expect(invoke).toHaveBeenCalledWith("write_attachment", {
        name,
        data: "Y29udGVudHM=",
        keep: true,
      });
      expect(files).toHaveLength(1);
      expect(files[0]).toMatchObject({ name, mimeType, kind: "file", path });
      expect(files[0].data).toBeUndefined();
      expect(await prepareAttachments(files)).toEqual(files);
      expect(persistableAttachment(files[0]).path).toBe(path);
      expect(invoke).toHaveBeenCalledTimes(1);
    },
  );

  it("keeps a pasted picture as a file, so a saved draft or Retry still has it after a restart", async () => {
    URL.createObjectURL = vi.fn(() => "blob:x");
    invoke.mockImplementation(async (command: string) => (command === "write_attachment" ? "/data/pasted/shot.png" : "cG5n"));
    const [shot] = await attachmentsFromFiles([new File(["png"], "shot.png", { type: "image/png" })]);
    expect(invoke).toHaveBeenCalledWith("write_attachment", { name: "shot.png", data: "cG5n", keep: true });
    expect(shot).toMatchObject({ data: "cG5n", path: "/data/pasted/shot.png" });
    const saved = JSON.parse(JSON.stringify(persistableAttachment(shot)));
    expect(saved.data).toBeUndefined();
    expect(saved.data).toBeUndefined();
    expect((await prepareAttachments([saved]))[0]).toMatchObject({ data: "cG5n", path: "/data/pasted/shot.png" });
    // Without room on the disk it can still be sent now.
    invoke.mockRejectedValue(new Error("Disk full"));
    const [unsaved] = await attachmentsFromFiles([new File(["png"], "shot.png", { type: "image/png" })]);
    expect(unsaved).toMatchObject({ data: "cG5n" });
    expect(unsaved.path).toBeUndefined();
  });

  it("keeps large disk documents as paths without reading them into the prompt", async () => {
    invoke.mockResolvedValue([
      {
        path: "/tmp/large.md",
        name: "large.md",
        size: MAX_EMBED_BYTES + 1,
        isDir: false,
      },
    ]);
    const files = await prepareAttachments(
      await attachmentsFromPaths(["/tmp/large.md"]),
    );
    expect(files[0]).toMatchObject({
      path: "/tmp/large.md",
      mimeType: "text/markdown",
    });
    expect(files[0].data).toBeUndefined();
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it("retains the image path when byte loading fails", async () => {
    invoke.mockImplementation(async (command: string) => {
      if (command === "inspect_paths")
        return [
          {
            path: "/tmp/image.png",
            name: "image.png",
            size: 100,
            isDir: false,
          },
        ];
      throw new Error("read failed");
    });
    const files = await prepareAttachments(
      await attachmentsFromPaths(["/tmp/image.png"]),
    );
    expect(files[0]).toMatchObject({
      path: "/tmp/image.png",
      mimeType: "image/png",
    });
    expect(files[0].data).toBeUndefined();
  });
});

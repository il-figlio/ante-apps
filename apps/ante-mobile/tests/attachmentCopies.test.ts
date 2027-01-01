import { mkdirSync, mkdtempSync, existsSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { beforeEach, expect, it, vi } from "vitest";

const disk = vi.hoisted(() => ({ cache: "", fail: false }));
vi.mock("expo-file-system", () => {
  class Entry {
    uri: string;
    constructor(...parts: (string | { uri: string })[]) {
      this.uri = parts.map((part) => (typeof part === "string" ? part : part.uri)).join("/");
    }
    get name() { return basename(this.uri); }
    get exists() { return existsSync(this.uri); }
    delete() {
      if (disk.fail) throw new Error("Disk error");
      rmSync(this.uri, { recursive: true });
    }
  }
  class File extends Entry {}
  class Directory extends Entry {
    list() {
      return readdirSync(this.uri).map((name) => {
        const path = join(this.uri, name);
        return statSync(path).isDirectory() ? new Directory(path) : new File(path);
      });
    }
  }
  return { File, Directory, Paths: { get cache() { return new Directory(disk.cache); } } };
});

import { clearAttachmentCopies } from "@/features/sessions/attachmentCopies";

beforeEach(() => {
  disk.cache = mkdtempSync(join(tmpdir(), "copies-"));
  disk.fail = false;
  for (const folder of ["ImagePicker", "ImageManipulator", "background-dither"]) {
    mkdirSync(join(disk.cache, folder));
    writeFileSync(join(disk.cache, folder, "a.jpg"), "x");
  }
  writeFileSync(join(disk.cache, "pasted-1.png"), "x");
  writeFileSync(join(disk.cache, "other.png"), "x");
});

it("deletes the pickers' and the paste's copies and nothing else in the cache", () => {
  clearAttachmentCopies();
  expect(readdirSync(disk.cache).sort()).toEqual(["background-dither", "other.png"]);
  clearAttachmentCopies(); // nothing left to delete
});

it("never stops the launch or a forget when the cache can't be changed or read", () => {
  disk.fail = true;
  expect(clearAttachmentCopies).not.toThrow();
  disk.cache = join(disk.cache, "missing");
  expect(clearAttachmentCopies).not.toThrow();
});

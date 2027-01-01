import { beforeEach, expect, it, vi } from "vitest";

const pathsInside = vi.hoisted(() => vi.fn());
vi.mock("../../../platform/tauri/fs", () => ({ pathsInside }));

import { AcpToolInputs } from "./approvalRequest";
import { acpEditDecision, argPaths, stated } from "./editPaths";

beforeEach(() => void pathsInside.mockReset().mockResolvedValue(true));

const live = () => ({ cwd: "/repo", approvals: new Map<number, (d: "allow" | "deny") => void>(), toolInputs: new AcpToolInputs() });
const asks = (toolCall: object) => ({ toolCall: { toolCallId: "t", kind: "edit", ...toolCall } });

it.each([
  ["an argument", { path: "/repo/a" }, ["/repo/a"]],
  ["both ends of a move", { file_path: "/repo/a", newPath: "/b" }, ["/repo/a", "/b"]],
  ["a list of edits", { edits: [{ filePath: "/repo/a" }, { file: { path: "/b" } }] }, ["/repo/a", "/b"]],
  ["a list of paths", { paths: ["/repo/a", "/b"] }, ["/repo/a", "/b"]],
  ["none", { content: "x" }, undefined],
  ["a patch, which names its files inside", { path: "/repo/a", patch: "*** Update File: /b" }, undefined],
  ["the home folder", { path: "~/.zshrc" }, undefined],
  ["a URL", { uri: "file:///etc/hosts" }, undefined],
  ["something that is no text", { path: 5 }, undefined],
  ["an empty one", { path: "" }, undefined],
  ["where a file goes, by every name", { path: "/repo/a", to: "/b", dest: "/c", target: "/d", old_file_path: "/e", new_file_path: "/f", directory: "/g" }, ["/repo/a", "/b", "/c", "/d", "/e", "/f", "/g"]],
  ["one under a name that only sounds like a path", { path: "/repo/a", output_file: "x" }, undefined],
  ["a list under such a name", { path: "/repo/a", output_files: ["x"] }, undefined],
  ["one inside a list of contents", { path: "/repo/a", content: [{ type: "diff", path: "/b" }] }, ["/repo/a", "/b"]],
  ["one that only looks like a path", { path: "/repo/a", where: "/etc/x" }, undefined],
  ["not what is written, whatever it looks like", { path: "/repo/a", old_string: "/etc/x", new_string: "~/y", create: true, mode: "w" }, ["/repo/a"]],
  ["one with space before it", { path: " /etc/x" }, undefined],
  ["one with space after it", { path: "/repo/a\u00a0" }, undefined],
  ["one with a control character", { path: "/repo/a\u0000/../b" }, undefined],
])("reads %s", (_name, args, paths) => expect(stated(argPaths(args))).toEqual(paths));

it("allows an ACP edit only when every path is stated and in the project", async () => {
  const at = live();
  expect(await acpEditDecision(at, 1, asks({ rawInput: { path: "a" }, locations: [{ path: "/repo/b" }], content: [{ type: "diff", path: "/c" }] }))).toBe("allow");
  expect(pathsInside).toHaveBeenCalledWith("/repo", ["a", "/repo/b", "/c"]);
  expect(at.approvals.size).toBe(0);
  pathsInside.mockResolvedValue(false);
  expect(await acpEditDecision(live(), 1, asks({ rawInput: { path: "/x" } }))).toBeNull();
  pathsInside.mockRejectedValue(new Error("no"));
  expect(await acpEditDecision(live(), 1, asks({ rawInput: { path: "a" } }))).toBeNull();
  pathsInside.mockReset().mockResolvedValue(true);
  expect(await acpEditDecision(live(), 1, asks({ title: "Edit /repo/a" }))).toBeNull();
  expect(await acpEditDecision(live(), 1, asks({ rawInput: { path: "a" }, content: [{ type: "diff" }] }))).toBeNull();
  expect(pathsInside).not.toHaveBeenCalled();
});

it("counts what earlier messages named, and what comes while the paths are looked at", async () => {
  const at = live();
  at.toolInputs.observe({ update: { sessionUpdate: "tool_call", toolCallId: "t", kind: "edit", locations: [{ path: "/elsewhere" }] } });
  await acpEditDecision(at, 1, asks({ rawInput: { path: "/repo/a" } }));
  expect(pathsInside).toHaveBeenCalledWith("/repo", ["/elsewhere", "/repo/a"]);
  const late = live();
  pathsInside.mockImplementation(async () => {
    late.toolInputs.observe({ update: { sessionUpdate: "tool_call_update", toolCallId: "t", locations: [{ path: "/elsewhere" }] } });
    return true;
  });
  expect(await acpEditDecision(late, 1, asks({ rawInput: { path: "/repo/a" } }))).toBeNull();
});

it("refuses when the turn was stopped meanwhile", async () => {
  const at = live();
  pathsInside.mockImplementation(async () => (at.approvals.clear(), true));
  expect(await acpEditDecision(at, 1, asks({ rawInput: { path: "/repo/a" } }))).toBe("deny");
});

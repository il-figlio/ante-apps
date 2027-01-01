import { describe, expect, it } from "vitest";
import type { Block } from "./session";
import { desktopToolCall, desktopWorkSummary } from "./desktopToolCall";

function shell(text: string): Block {
  return { id: text, role: "tool", text, tool: { kind: "shell" } };
}

describe("Ante Desktop CLI tool calls", () => {
  it("recognizes app actions with absolute, quoted, or bare executables", () => {
    expect(
      desktopToolCall(
        shell(
          "/repo/target/debug/Ante.app/Contents/MacOS/ante-desktop app notes.list --json '{}'",
        ),
      )?.label,
    ).toBe("List notes");
    expect(
      desktopToolCall(
        shell(
          "'/Applications/Ante Desktop.app/Contents/MacOS/ante-desktop' app sessions.list",
        ),
      )?.label,
    ).toBe("List sessions");
    // The binary the shipped app actually runs (mainBinaryName in tauri.conf.json).
    expect(
      desktopToolCall(
        shell(
          "'/Applications/Ante Desktop.app/Contents/MacOS/ante-desktop' app sessions.start --json '{}'",
        ),
      )?.label,
    ).toBe("Start a session");
    expect(
      desktopToolCall(
        shell(
          "'/Applications/Ante Desktop/ante-desktop' app folders.move --input -",
        ),
      )?.label,
    ).toBe("Move a session");
    expect(
      desktopToolCall(
        shell('"C:\\Program Files\\Ante Desktop\\ante-desktop.exe" app notes.list'),
      )?.label,
    ).toBe("List notes");
    expect(desktopToolCall(shell("ante-desktop app --help"))?.label).toBe(
      "View CLI commands",
    );
    expect(
      desktopToolCall(shell("ante-desktop app sessions.read --json '{}'"))?.label,
    ).toBe("Read a session");
    expect(
      desktopToolCall(shell("ante-desktop app sessions.send --json '{}'"))?.label,
    ).toBe("Continue a session");
    expect(
      desktopToolCall(shell("ante-desktop app sessions.draft --json '{}'"))?.label,
    ).toBe("Save a draft");
    for (const [action, label] of [
      ["sessions.stop", "Stop a session"],
      ["sessions.archive", "Archive a session"],
      ["sessions.delete", "Delete a session"],
    ]) {
      expect(
        desktopToolCall(shell(`ante-desktop app ${action} --json '{}'`))?.label,
      ).toBe(label);
    }
    expect(
      desktopToolCall(shell("ante-desktop app notes.write --input -"))?.label,
    ).toBe("Write a note");
    expect(
      desktopToolCall({
        id: "generic",
        role: "tool",
        text: "Run command:",
        tool: { kind: "other", title: "ante-desktop app sessions.start" },
      })?.label,
    ).toBe("Start a session");
    expect(
      desktopToolCall({
        id: "codex-action",
        role: "tool",
        text: "List",
        tool: {
          kind: "execute",
          preview: { kind: "shell", title: "ante-desktop app notes.list" },
        },
      })?.label,
    ).toBe("List notes");
  });

  it("does not restyle unrelated commands or text mentioning the CLI", () => {
    expect(
      desktopToolCall(shell("echo ante-desktop app notes.list")),
    ).toBeUndefined();
    expect(desktopToolCall(shell("ante-desktop control list"))).toBeUndefined();
    expect(
      desktopToolCall({
        id: "prose",
        role: "assistant",
        text: "ante-desktop app notes.list",
      }),
    ).toBeUndefined();
  });

  it("does not compact compound shell commands or hide a longer shell preview", () => {
    for (const command of [
      "ante-desktop app notes.list && echo extra",
      "ante-desktop app notes.list; echo extra",
      "ante-desktop app notes.list | cat",
      "ante-desktop app notes.list\necho extra",
      "ante-desktop app notes.list --json \"$(echo extra)\"",
    ]) {
      expect(desktopToolCall(shell(command))).toBeUndefined();
    }
    expect(
      desktopToolCall({
        id: "short-title",
        role: "tool",
        text: "ante-desktop app notes.list",
        tool: {
          kind: "shell",
          title: "ante-desktop app notes.list",
          preview: {
            kind: "shell",
            title: "ante-desktop app notes.list && echo extra",
          },
        },
      }),
    ).toBeUndefined();
    expect(
      desktopToolCall(
        shell("ante-desktop app sessions.send --json '{\"prompt\":\"a; b\"}'"),
      )?.command,
    ).toBe("ante-desktop app sessions.send --json '{\"prompt\":\"a; b\"}'");
  });

  it("names a group only when all its tool calls use Ante Desktop", () => {
    const calls = [
      shell("ante-desktop app --help"),
      shell("ante-desktop app notes.list"),
    ];
    expect(desktopWorkSummary(calls, true)).toBe("Using Ante Desktop");
    expect(desktopWorkSummary(calls, false)).toBe("Used Ante Desktop");
    expect(
      desktopWorkSummary([...calls, shell("git status")], true),
    ).toBeUndefined();
  });
});

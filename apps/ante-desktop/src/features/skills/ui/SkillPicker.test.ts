import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { SkillPicker } from "./SkillPicker";
import { PLAN_COMMAND } from "../../sessions/model/plan";
import { COMPACT_COMMAND } from "../../sessions/model/compact";
import { SESSION_FOLDER_COMMAND } from "../../sessions/model/sessionFolderCommand";
import type { Skill } from "../model/skills";

describe("native command picker", () => {
  it("renders native commands and argument hints alongside Ante Desktop shortcuts", () => {
    const command = (name: string, rest: Partial<Skill> = {}) =>
      ({ kind: "native", name, invocation: name, source: "omp", description: "", origin: "builtin", ...rest }) as Skill;
    const native: Skill[] = [
      command("plan", { invocation: "omp:plan", description: "OMP planning" }),
      command("compact", { invocation: "omp:compact" }),
      command("workflow", { description: "Choose planners and reviewers", inputHint: "<reviewer> [path]", origin: "custom" } as Partial<Skill>),
      command("mcp", { subcommands: [{ name: "list", usage: "list --all" }] } as Partial<Skill>),
    ];
    const html = renderToStaticMarkup(
      createElement(SkillPicker, {
        skills: [
          SESSION_FOLDER_COMMAND,
          PLAN_COMMAND,
          COMPACT_COMMAND,
          ...native,
        ],
        query: "",
        active: 0,
        creating: false,
        cwd: "/repo",
        onActive: vi.fn(),
        onPick: vi.fn(),
        onStartCreate: vi.fn(),
        onCancelCreate: vi.fn(),
        onCreate: vi.fn(),
      }),
    );
    expect(html).toContain("/omp:plan");
    expect(html).toContain("/omp:compact");
    expect(html).toContain("/plan");
    expect(html).toContain("/compact");
    expect(html).toContain("/add-to-folder");
    expect(html).toContain("/workflow");
    expect(html).toContain("Choose planners and reviewers");
    expect(html).toContain("&lt;reviewer&gt; [path]");
    expect(html).toContain("omp · custom");
    expect(html).toContain("list --all");
  });
});

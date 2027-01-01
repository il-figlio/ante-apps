import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = join(process.cwd(), "src");
/** A button that lets something happen, as its text is written in the source. */
const ANSWER = /(?:>\s*|["'`])(?:Allow|Trust|Accept|Approve)(?: [\w&' ]+)?(?:\s*<|["'`])/;

/**
 * Where a person allows, trusts or accepts something, what they read has its hidden characters written out: the file
 * uses `visible` itself, or the reason says who does, or why there is nothing of others to read.
 */
const REASONS: Record<string, string> = {
  "features/agent-app/ui/AgentAppConfirmDialog.tsx": "uses visible",
  "features/antes/ui/AnteFilesReviewDialog.tsx": "uses visible",
  "features/parallel/ui/SwarmHive.tsx": "uses visible",
  "features/plugins/ui/PluginTrustDialog.tsx": "uses visible",
  "features/plugins/ui/ExtensionsSection.tsx": "uses visible",
  "features/agent-app/ui/ProjectFilesDialog.tsx": "uses visible",
  "features/workspace-files/ui/WorktreeSetupNotice.tsx": "uses visible",
  "features/parallel/ui/ParallelSidebarGroups.tsx": "ApprovalRequest shows it",
  "features/mobile/ui/OperatorApprovals.tsx": "its rows are written out where they are made (agentChief, phoneToolApprovals)",
  "features/sessions/ui/ApprovalToasts.tsx": "ApprovalRequest shows it",
  "features/connections/ui/RemoteBrowserPanel.tsx": "Remote Machines only, not in this version",
  "features/connections/ui/MachinePanel.tsx": "Remote Machines only, not in this version",
  "features/connections/ui/ConnectionsSettings.tsx": "Remote Machines only, not in this version",
};

/** Accepted with a button that is in another file. */
const ALSO = ["features/orchestration/ui/OrchestrationPreview.tsx"];

const files = readdirSync(SRC, { recursive: true, encoding: "utf8" }).filter((file) => file.endsWith(".tsx") && !/\.test\./.test(file));

describe("what is read before an Allow, Trust or Accept", () => {
  it("has its hidden characters written out, in every such place", () => {
    const found = files.filter((file) => ANSWER.test(readFileSync(join(SRC, file), "utf8")));
    expect(found.sort()).toEqual(Object.keys(REASONS).sort());
  });

  it.each([...ALSO, ...Object.keys(REASONS).filter((file) => REASONS[file] === "uses visible")])("%s uses it", (file) => {
    expect(readFileSync(join(SRC, file), "utf8")).toMatch(/\{visible\(|visible\(\w|visible as (\w+)[\s\S]*\{\1\(/);
  });
});

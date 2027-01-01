import { describe, expect, it, vi } from "vitest";

vi.mock("expo-constants", () => ({
  default: { expoConfig: { version: "0.1.0", ios: { buildNumber: "57" } } },
}));

import {
  approvalWhere,
  clientInfo,
  compatNotice,
  desktopApprovalNote,
  FEATURES,
  PROTOCOL,
  REQUIRES,
  UPDATE_DESKTOP,
  UPDATE_PHONE,
} from "@/features/connection/compat";
import { approvalPending } from "@/features/workspace/approvalWhere";
import { hasCapability } from "@/features/workspace/capabilities";

describe("what the phone says about itself", () => {
  it("reports the app version, the native build, the embedded JS bundle and what it supports", () => {
    const info = clientInfo();
    expect(info).toMatchObject({ app: "0.1.0", build: "57", protocol: PROTOCOL, features: FEATURES });
    // No over-the-air updates: the bundle is whatever was embedded at build time.
    expect(info.js).toBe("embedded");
    expect(info.features).toContain("toolApprovals");
    // It works with an older desktop: it requires nothing of it.
    expect(info.requires).toEqual(REQUIRES);
    expect(REQUIRES).toEqual([]);
  });

  it("carries no free text", () => {
    const keys = Object.keys(clientInfo()).sort();
    expect(keys).toEqual(["app", "build", "features", "js", "protocol", "requires"]);
  });
});

describe("the notice that names the side that needs an update", () => {
  it("says nothing for a desktop that sends no report, or one that fits", () => {
    expect(compatNotice({})).toBeNull();
    expect(compatNotice(null)).toBeNull();
    expect(compatNotice({ compat: { protocol: PROTOCOL, features: ["stage"] } })).toBeNull();
  });
  it("names the phone when the desktop is ahead, and the desktop when it is behind", () => {
    expect(compatNotice({ compat: { protocol: PROTOCOL + 1 } })).toBe(UPDATE_PHONE);
    expect(compatNotice({ compat: { protocol: PROTOCOL - 1 } })).toBe(UPDATE_DESKTOP);
  });
});

describe("who decides an approval, while one is pending", () => {
  it("reads either answer, and the desktop wins when either says it", () => {
    expect(approvalWhere({ approvals: { route: "desktop", reason: "r" } })).toEqual({ route: "desktop", reason: "r" });
    expect(approvalWhere({ stage: { approval: { route: "phone" } } })).toEqual({ route: "phone" });
    expect(approvalWhere({ stage: { approval: { route: "phone" } }, approvals: { route: "phone" } })).toEqual({
      route: "phone",
    });
    expect(
      approvalWhere({ stage: { approval: { route: "phone" } }, approvals: { route: "desktop", reason: "r" } }),
    ).toEqual({ route: "desktop", reason: "r" });
    expect(approvalWhere({})).toBeUndefined();
    expect(approvalWhere({ approvals: { route: "elsewhere" as never } })).toBeUndefined();
  });
  it("gives the line for an approval waiting for the Mac, and none when the phone can decide it", () => {
    const reason = "Needs approval on the desktop: supervised.";
    expect(desktopApprovalNote({ waiting: "approval", approvals: { route: "desktop", reason } })).toBe(reason);
    expect(desktopApprovalNote({ waiting: "approval", approvals: { route: "desktop" } })).toBe(
      "Needs approval on the desktop",
    );
    expect(desktopApprovalNote({ waiting: "approval", approvals: { route: "phone" } })).toBeNull();
    expect(desktopApprovalNote({})).toBeNull();
  });
  it("says nothing while no approval is pending, whatever the route would be", () => {
    const approvals = { route: "desktop", reason: "Needs approval on the desktop: link off." } as const;
    expect(desktopApprovalNote({ approvals })).toBeNull();
    expect(desktopApprovalNote({ waiting: "question", approvals })).toBeNull();
    expect(desktopApprovalNote({ stage: { name: "running" }, approvals })).toBeNull();
    expect(desktopApprovalNote({ stage: { name: "waiting_approval" }, approvals })).toBe(approvals.reason);
  });
  it("shows the catalog's reason when the stage says phone but the connection cannot decide it", () => {
    // The real shape: the stage's answer knows only delegation, cap and pairing; the catalog's knows the link.
    const reason =
      "Needs approval on the desktop: approving from the phone is off. Turn on \u201cLet your phone talk to your Ante Orchestrator\u201d (Operator link) in Settings \u203a Mobile on your Mac.";
    const session = {
      waiting: "approval",
      stage: { name: "waiting_approval", approval: { route: "phone" as const } },
      approvals: { route: "desktop" as const, reason },
    };
    expect(approvalWhere(session)).toEqual({ route: "desktop", reason });
    expect(desktopApprovalNote(session)).toBe(reason);
    // The stage's own desktop answer still counts, and the catalog's reason wins when both name one.
    expect(
      desktopApprovalNote({ stage: { name: "waiting_approval", approval: { route: "desktop", reason: "stage" } } }),
    ).toBe("stage");
    expect(
      desktopApprovalNote({
        stage: { name: "waiting_approval", approval: { route: "desktop", reason: "stage" } },
        approvals: { route: "desktop", reason: "catalog" },
      }),
    ).toBe("catalog");
    expect(
      desktopApprovalNote({
        stage: { name: "waiting_approval", approval: { route: "desktop" } },
        approvals: { route: "desktop", reason: "catalog" },
      }),
    ).toBe("catalog");
  });
  it("says nothing while the agent waits on a question, which the phone can answer", () => {
    // The real shape: the desktop names the stage `waiting_approval` for a question too, sends no
    // stage `approval` for it, and the catalog's answer still says desktop (link off, LAN, cap, delegation).
    const reason =
      "Needs approval on the desktop: approving from the phone is off. Turn on \u201cLet your phone talk to your Ante Orchestrator\u201d (Operator link) in Settings \u203a Mobile on your Mac.";
    const approvals = { route: "desktop" as const, reason };
    const question = { waiting: "question", stage: { name: "waiting_approval" }, approvals };
    expect(approvalPending(question)).toBe(false);
    expect(desktopApprovalNote(question)).toBeNull();
    // The same connection state with a real pending approval still shows the card.
    const approval = { waiting: "approval", stage: { name: "waiting_approval" }, approvals };
    expect(approvalPending(approval)).toBe(true);
    expect(desktopApprovalNote(approval)).toBe(reason);
    // A session with no `waiting` field (an older desktop) still goes by the stage.
    expect(approvalPending({ stage: { name: "waiting_approval" }, approvals })).toBe(true);
    expect(desktopApprovalNote({ stage: { name: "waiting_approval" }, approvals })).toBe(reason);
  });
  it("toolApprovals is a known capability", () => {
    expect(hasCapability({ capabilities: ["toolApprovals"] }, "toolApprovals")).toBe(true);
    expect(hasCapability({}, "toolApprovals")).toBe(false);
  });
});

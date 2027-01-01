// @vitest-environment happy-dom
import { act, createElement, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { updateNotificationPreferences } from "../../notifications/model/notificationPreferences";
import { ApprovalToasts } from "./ApprovalToasts";
import { resetAnswers } from "../../../shared/lib/oneAnswer";

beforeEach(resetAnswers);

type Notice = ComponentProps<typeof ApprovalToasts>["notices"][number];
function block(command?: string): Notice["block"] {
  return {
    id: "b",
    role: "tool",
    text: "Read a.txt",
    approval: { requestId: 1, ...(command ? { request: { tool: "Bash", args: { command } } } : {}) },
  };
}
function notice(
  id: string,
  kind: Notice["kind"] = "approval",
  requestId = 1,
): Notice {
  return {
    sessionId: id,
    requestId,
    label: `Request ${id}`,
    kind,
    ...(kind === "approval" ? { block: block(`Request ${id}`) } : {}),
    session: {
      id,
      cwd: `/projects/${id}`,
      title: id,
      harness: "codex",
      model: "",
      modelSettings: {},
      runtimeMode: "supervised",
      blocks: [],
    },
  };
}

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear();
  onApproval.mockClear();
  onFocusSession.mockClear();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const onApproval = vi.fn();
const onFocusSession = vi.fn();
function render(notices: Notice[]) {
  root.render(
    createElement(ApprovalToasts, { notices, onApproval, onFocusSession }),
  );
}
function visibleRequests() {
  return [...document.querySelectorAll(".approval-toast")].map(
    (item) => item.textContent,
  );
}

it("hides muted project approval popups while another project's controls remain usable", async () => {
  updateNotificationPreferences(["local:/projects/private"], {
    mutedUntil: null,
  });
  act(() => render([notice("private"), notice("work")]));
  expect(visibleRequests()).toHaveLength(1);
  expect(visibleRequests()[0]).toContain("Request work");
  const allow = [...document.querySelectorAll("button")].find(
    (item) => item.textContent === "Allow",
  )!;
  act(() => allow.click());
  expect(onApproval).toHaveBeenCalledWith("work", 1, "allow");
});

it("offers Allow only beside the whole request, and otherwise opens the conversation", () => {
  const button = (label: string) =>
    [...document.querySelectorAll("button")].find((item) => item.textContent === label);
  const show = (command?: string) =>
    act(() => render([{ ...notice("work"), label: "Read a.txt", block: block(command) }]));

  // The label hides the second line; the toast shows it.
  show("sed -n 1,5p a.txt\nrm -rf src");
  expect(visibleRequests()[0]).toContain("rm -rf src");
  expect(button("Allow")).toBeDefined();

  // A long script, a request the harness did not state: read it first.
  for (const command of [`${"echo ok\n".repeat(20)}rm -rf src`, `echo ${"x".repeat(400)}; rm -rf src`, undefined]) {
    show(command);
    expect(button("Allow")).toBeUndefined();
    act(() => button("Review")!.click());
  }
  expect(onFocusSession).toHaveBeenCalledTimes(3);
  expect(onApproval).not.toHaveBeenCalled();
  act(() => button("Deny")!.click());
  expect(onApproval).toHaveBeenCalledWith("work", 1, "deny");
});

it("a double click on Allow does not allow the request that moves into its place", () => {
  act(() => render([notice("work"), notice("other")]));
  const allow = (at: number, y: number) => act(() => void [...document.querySelectorAll("button")].filter((item) => item.textContent === "Allow")[at].dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1, clientX: 50, clientY: y })));
  allow(0, 40);
  act(() => render([notice("other")]));
  allow(0, 42);
  expect(onApproval.mock.calls).toEqual([["work", 1, "allow"]]);
  // Another request elsewhere on the screen is answered at once.
  act(() => render([notice("other"), notice("third")]));
  allow(1, 140);
  expect(onApproval.mock.calls).toHaveLength(2);
});

it("immediately hides an existing question when its notification category is disabled", async () => {
  await act(async () => render([notice("work", "question")]));
  expect(visibleRequests()).toHaveLength(1);
  act(() =>
    updateNotificationPreferences(["local:/projects/work"], {
      disabled: ["agentInput"],
    }),
  );
  expect(visibleRequests()).toHaveLength(0);
});

it("does not replay a mounted approval after its path is resumed", async () => {
  let now = 1_800_000_000_000;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const ids = ["local:/projects/work"];
  updateNotificationPreferences(ids, {
    mutedUntil: null,
  });
  await act(async () => render([notice("work")]));
  expect(visibleRequests()).toHaveLength(0);
  now += 1000;
  act(() =>
    updateNotificationPreferences(ids, {
      mutedUntil: undefined,
    }),
  );
  expect(visibleRequests()).toHaveLength(0);
  now += 1;
  await act(async () => render([notice("work", "approval", 2)]));
  expect(visibleRequests()).toHaveLength(1);
});

it.each(["resume", "expiry", "category"] as const)(
  "does not replay a suppressed request after %s, but shows a new request",
  async (reason) => {
    let now = 1_800_000_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const ids = ["local:/projects/private"];
    updateNotificationPreferences(
      ids,
      reason === "category"
        ? { disabled: ["agentInput"] }
        : { mutedUntil: reason === "expiry" ? now + 60_000 : null },
    );
    await act(async () => render([notice("private", "question")]));
    expect(visibleRequests()).toHaveLength(0);
    now += 120_000;
    act(() => {
      if (reason === "resume")
        updateNotificationPreferences(ids, { mutedUntil: undefined });
      else if (reason === "category")
        updateNotificationPreferences(ids, { disabled: [] });
      else window.dispatchEvent(new Event("focus"));
    });
    expect(visibleRequests()).toHaveLength(0);
    now += 1;
    await act(async () => render([notice("private", "question", 2)]));
    expect(visibleRequests()).toHaveLength(1);
  },
);

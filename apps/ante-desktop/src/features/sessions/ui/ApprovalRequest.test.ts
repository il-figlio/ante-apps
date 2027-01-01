// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { ApprovalRequest } from "./ApprovalRequest";

async function render(command: string, card = false) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  await act(async () =>
    createRoot(host).render(createElement(ApprovalRequest, { request: { tool: "execute", args: { command } }, card })),
  );
  return host;
}

it("says when a request runs past its box, and can show all of it", async () => {
  const host = await render(Array.from({ length: 30 }, (_, i) => `echo ${i}`).join("\n"));
  expect(host.textContent).toContain("Long request");
  expect(host.querySelector("pre")!.className).toContain("approval-scroll");
  await act(async () => host.querySelector("button")!.click());
  expect(host.querySelector("pre")!.className).not.toContain("max-h-60");
  expect(host.textContent).not.toContain("Long request");
});

it("counts a long line as the many rows it wraps to", async () => {
  expect((await render(`echo ${"x".repeat(900)}`)).textContent).toContain("Long request");
});

it("adds nothing to a short request or a small card", async () => {
  expect((await render("ls")).querySelector("button")).toBeNull();
  expect((await render("x\n".repeat(30), true)).querySelector("button")).toBeNull();
});

it("measures the box, so a narrow window cannot hide the end without saying so", async () => {
  const height = vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(400);
  const shown = vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(240);
  expect((await render("one two three\nfour")).textContent).toContain("Long request");
  height.mockRestore();
  shown.mockRestore();
});

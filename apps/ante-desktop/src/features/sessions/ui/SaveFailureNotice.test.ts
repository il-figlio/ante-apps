// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { clearSaveFailure, noteCopy, saveFailed } from "../model/saveHealth";
import { setRefused } from "../model/refusedChats";
import { RefusedChatNotice, useRefusedChat } from "./RefusedChatNotice";
import { SaveFailureNotice } from "./SaveFailureNotice";

const notice = () => document.querySelector('[role="alert"]');
const button = (label: string) =>
  [...document.querySelectorAll("button")].find((item) => item.textContent === label)!;

it("shows one notice with a retry, and shows again only for a new failure once hidden", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(createElement(SaveFailureNotice)));
  expect(notice()).toBeNull();

  const retry = vi.fn();
  act(() => {
    saveFailed("s1", new Error("disk full"), retry);
    saveFailed("s2", new Error("disk full"), retry);
  });
  expect(document.querySelectorAll('[role="alert"]')).toHaveLength(1);
  expect(notice()?.textContent).toContain("disk full");
  act(() => button("Try again").click());
  expect(retry).toHaveBeenCalledTimes(2);

  act(() => button("Hide").click());
  act(() => saveFailed("s1", new Error("still full"), retry));
  expect(notice()).toBeNull();
  act(() => {
    clearSaveFailure("s1");
    clearSaveFailure("s2");
  });
  act(() => saveFailed("s1", new Error("disk full"), retry));
  expect(notice()).not.toBeNull();
  act(() => clearSaveFailure("s1"));
  expect(notice()).toBeNull();
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

it("says that a chat was saved as a copy, and opens it", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(document.createElement("div"));
  const onOpen = vi.fn();
  await act(async () => root.render(createElement(SaveFailureNotice, { onOpen })));
  act(() => noteCopy("app-c-copy-1", "Plans"));
  expect(notice()?.textContent).toContain("“Plans (copy from another window)”");
  act(() => button("Open the copy").click());
  expect(onOpen).toHaveBeenCalledWith("app-c-copy-1");
  expect(notice()).toBeNull();
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

it("names the copy by the chat it is of, and opens it from there", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  const root = createRoot(host);
  const onOpen = vi.fn();
  const Pane = ({ busy }: { busy: boolean }) => {
    const chat = useRefusedChat("c");
    return chat ? createElement(RefusedChatNotice, { chat, busy, onOpen }) : null;
  };
  await act(async () => root.render(createElement(Pane, { busy: true })));
  expect(host.textContent).toBe("");
  act(() => setRefused("c", { copyId: "app-c-copy-1", copyTitle: "Plans (copy from another window)" }));
  expect(host.textContent).toContain("What is new here is saved in “Plans (copy from another window)”");
  expect(host.textContent).toContain("Once this turn ends, nothing more can be sent from here.");
  // The rest of the turn still goes into the copy: opened now, it would need a second one.
  expect(host.querySelector("button")).toBeNull();
  await act(async () => root.render(createElement(Pane, { busy: false })));
  act(() => host.querySelector("button")!.click());
  expect(onOpen).toHaveBeenCalledWith("app-c-copy-1");
  act(() => setRefused("c", undefined));
  expect(host.textContent).toBe("");
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

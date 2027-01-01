import { useEffect, useState, useRef } from "react";
import { createRoot } from "react-dom/client";
import { View, ScrollView, Pressable, useWindowDimensions } from "react-native";
import { useColors } from "@/ui/theme";
import { Icon } from "@/ui/Icon";
import { ProjectSwitch, useProjectPages } from "@/features/workspace/ProjectPages";
import { WorkspaceMenu, WorkspaceLine } from "@/features/workspace/WorkspaceMenu";
import { EmptySession } from "@/features/sessions/EmptySession";
import { SessionsPage } from "@/features/sessions/SessionsPage";
import { Composer } from "@/features/sessions/Composer";
import { TranscriptTurn } from "@/features/sessions/TranscriptTurn";
import { SessionTitle, SessionToolbar } from "@/features/sessions/SessionToolbar";
import { LiquidView } from "@/ui/LiquidView";

import { ComposerWorkspace } from "@/features/workspace/ComposerWorkspace";
import { WorkspaceDrawer } from "@/features/workspace/WorkspaceDrawer";
import ChangesRoute from "@/app/changes";
import DiffRoute from "@/app/diff";
import { keepDiff } from "@/features/changes/shownDiffs";
import changes from "sample-files";
import { TopScrim, SessionLayoutContext } from "frame-scrim";

const incoming = { harness: "ante", model: "ante:default", modelName: "Ante default" };
const project = {
  id: "relay",
  path: "relay",
  name: "Relay",
  color: "#EA5518",
  branch: "main",
  defaultHarness: incoming.harness,
  defaultModel: incoming.model,
  defaultModelName: incoming.modelName,
};
const sessions = [
  {
    id: "retry",
    title: "Prevent duplicate comments",
    branch: "fix/comment-retry",
    ...incoming,
    projectId: "relay",
    updatedAt: Date.now() - 4 * 60000,
    prompt: "Fix #418. Retrying a comment after a lost reply posts it twice.",
    work: "Replayed a lost reply, then retried the same queued comment. The two requests had different IDs.",
    answer:
      "The server saves the first comment, but the reply can get lost. The retry used to send a new request ID.\n\nI moved ID creation to the queue. Both attempts now use the **same ID**, so the retry returns the original comment.",
    follow:
      "Try two separate posts with identical text, then retry one of them. The first two should have different IDs and the retry should reuse its original ID.",
  },
  {
    id: "views",
    title: "Share an inbox view",
    branch: "feat/share-view",
    ...incoming,
    projectId: "relay",
    updatedAt: Date.now() - 51 * 60000,
    prompt:
      "Let me share an inbox view for standup. Include my filters but leave the selected issue and page behind.",
    work: "Checked the URL reader with two labels, good first issue and C++. The old reader only kept the first label.",
    answer:
      "The link now carries the filters and sort order. Each label gets its own URL parameter, including labels like **C++** and **good first issue**.\n\nOpening the link starts on page one with nothing selected.",
    follow:
      "For the sample, set the assignee to Mira and choose both labels. Copying the view should preserve both labels and leave the cursor and selection out.",
  },
  {
    id: "search",
    title: "Review stale search results",
    branch: "fix/stale-results",
    ...incoming,
    projectId: "relay",
    updatedAt: Date.now() - 4 * 3600000,
    prompt: "Review #431. Test what happens when an earlier search finishes last.",
    work: "Ran the sample in reverse completion order. Next I cleared the query before the older request finished.",
    answer:
      "The slow request could replace newer results. An old failure could also cover them with an error.\n\nEach search now gets a sequence number. Only the latest one updates the list, error and loading state. **Clearing the field** cancels earlier updates too.",
    follow:
      "Start searches for in and inbox. Finish inbox first, then return an error for in. The page should still show the inbox results.",
  },
];
const params = new URLSearchParams(location.search);
const startScreen =
  ["new", "sessions", "turn", "changes", "diff", "drawer"].find(
    (s) => params.get("screen") === s,
  ) ?? "new";
const startRow = sessions.find((s) => s.id === params.get("sample")) ?? sessions[0];
const detail = ["turn", "changes", "diff"].includes(startScreen);
function notify(data) {
  const event = { type: "ante-mobile-preview", ...data };
  window.dispatchEvent(new CustomEvent(event.type, { detail: event }));
  if (window.parent !== window) window.parent.postMessage(event, "*");
}
function unavailable(action) {
  notify({ event: "unavailable", action });
}
function turnFor(row, question = null, index = 0) {
  const at = new Date(2026, 11, 1, 9, 40 + index).getTime();
  const answer = index ? row.follow : row.answer;
  return {
    id: String(index),
    items: [
      { type: "user", id: "u", text: question ?? row.prompt, at },
      {
        type: "header",
        id: "h",
        live: false,
        harness: row.harness,
        durationMs: 48000,
        entries: [{ id: "e", type: "prose", text: row.work }],
      },
      { type: "text", id: "a", text: answer },
    ],
    copyText: answer,
    footer: true,
    completedAt: at + 48000,
    durationMs: 48000,
  };
}
function Chrome({ label, name, back = false, action }) {
  return (
    <LiquidView
      accessibilityLabel={label}
      onPress={action}
      borderRadius={22}
      innerStyle={{ width: 44, height: 44 }}
    >
      <View style={back ? { transform: [{ rotate: "180deg" }] } : null}>
        <Icon name={name} size={22} />
      </View>
    </LiquidView>
  );
}
function Visual() {
  const colors = useColors();
  const { width, height } = useWindowDimensions();
  const [active, setActive] = useState(detail ? startRow : null);
  const [catalog, setCatalog] = useState(sessions);
  const [drawer, setDrawer] = useState(startScreen === "drawer");
  const [modal, setModal] = useState(
    ["changes", "diff"].includes(startScreen) ? startScreen : null,
  );
  const [diffId, setDiffId] = useState(() =>
    startScreen === "diff" ? keepDiff(changes[startRow.id]) : null,
  );
  const [turns, setTurns] = useState(() =>
    Object.fromEntries(sessions.map((row) => [row.id, [turnFor(row)]])),
  );
  const ref = useRef(null);
  const pages = useProjectPages(project.id);
  const [entered, setEntered] = useState(false);
  if (!entered) {
    setEntered(true);
    if (detail || startScreen === "sessions") pages.setView("sessions");
  }
  const list = !active && pages.view === "sessions";
  const row = active ?? startRow;
  const screen = drawer ? "drawer" : (modal ?? (active ? "turn" : list ? "sessions" : "new"));
  const sample = row.sample ?? row.id;
  const file = changes[sample];
  const top = height > 750 ? 48 : height > 490 ? 20 : 8;
  const bottom = height > 750 ? 32 : 12;
  window.insets = { top, left: 0, right: 0, bottom };
  const header = top + 44,
    dock = Math.max(bottom, 12),
    frame = header + (active ? 0 : 24);
  window.layout = {
    settled: true,
    top: frame + 36,
    frame,
    pageTop: modal ? 0 : frame + 8,
    bottom: dock + 66,
    bareBottom: dock + 40,
    dockBottom: dock,
    keyboardOffset: dock - 8,
  };
  function back() {
    if (modal === "diff") setModal("changes");
    else if (modal === "changes") setModal(null);
    else if (drawer) setDrawer(false);
    else setActive(null);
  }
  function open(to) {
    if (to.pathname === "/changes") setModal("changes");
    else if (to.pathname === "/diff") {
      setDiffId(to.params.id);
      setModal("diff");
    } else unavailable("Settings");
  }
  window.sim = {
    projects: [project],
    sessions: catalog,
    row,
    file,
    unavailable,
    back,
    push: open,
    closeDrawer: () => setDrawer(false),
    params: { projectId: project.id, harness: row.harness, id: diffId },
  };
  useEffect(() => {
    notify({ event: "screen", screen, sample });
  }, [screen, sample]);
  useEffect(() => {
    const listener = (e) => {
      if (e.key === "Escape" && !e.defaultPrevented) {
        if (modal || drawer || active) back();
        else if (list) pages.setView("chat");
      }
      if (e.target.closest('[role="tab"]') && ["ArrowLeft", "ArrowRight"].includes(e.key)) {
        e.preventDefault();
        const toList = e.key === "ArrowRight";
        pages.setView(toList ? "sessions" : "chat");
        document.querySelectorAll('[role="tab"]')[Number(toList)]?.focus();
      }
    };
    const gesture = (e) => {
      const point = e.changedTouches[0];
      if (e.type === "touchstart") {
        refTouch.current =
          e.target.closest("input,textarea,[role=button],[role=tab]") || e.touches.length !== 1
            ? null
            : point;
        return;
      }
      const begin = refTouch.current;
      refTouch.current = null;
      if (!begin || !point || modal) return;
      const dx = point.clientX - begin.clientX,
        dy = point.clientY - begin.clientY;
      if (Math.abs(dx) < 50 || Math.abs(dx) < 2 * Math.abs(dy)) return;
      if (drawer) {
        if (dx < 0) setDrawer(false);
      } else if (active) {
        if (dx > 0 && begin.clientX < 35) back();
      } else if (dx < 0) pages.setView("sessions");
      else if (list) pages.setView("chat");
      else setDrawer(true);
    };
    window.addEventListener("keydown", listener);
    window.addEventListener("touchstart", gesture, { passive: true });
    window.addEventListener("touchend", gesture, { passive: true });
    return () => {
      window.removeEventListener("keydown", listener);
      window.removeEventListener("touchstart", gesture);
      window.removeEventListener("touchend", gesture);
    };
  });
  const refTouch = useRef(null);
  const lines = turns[row.id];
  useEffect(() => {
    if (lines.length > 1 && active && !modal)
      requestAnimationFrame(() => ref.current?.scrollToEnd({ animated: false }));
  }, [lines, active, modal]);
  function send(text) {
    const script = /(?:431|search|out.of.order)/i.test(text)
      ? sessions[2]
      : /(?:427|filters?|share|labels?|views?)/i.test(text)
        ? sessions[1]
        : /(?:418|retry|comment)/i.test(text)
          ? sessions[0]
          : startRow;
    const chosen = active ?? {
      ...script,
      id: "draft-" + catalog.length,
      sample: script.id,
      updatedAt: Date.now(),
      title: text.split(/\r?\n/)[0].slice(0, 90),
    };
    if (!active) setCatalog([chosen, ...catalog]);
    setTurns((previous) => {
      const prior = previous[chosen.id] ?? [];
      return { ...previous, [chosen.id]: [...prior, turnFor(chosen, text, prior.length)] };
    });
    setActive(chosen);
    notify({ event: "scripted", sample: chosen.sample ?? chosen.id });
  }
  if (modal === "changes") return <ChangesRoute />;
  if (modal === "diff") return <DiffRoute />;
  const drawerWidth = Math.min(Math.round(width * 0.82), 330);
  return (
    <View style={{ flex: 1, overflow: "hidden", backgroundColor: colors.drawer }}>
      {drawer && (
        <View style={{ position: "absolute", top: 0, left: 0, bottom: 0, width: drawerWidth }}>
          <WorkspaceDrawer />
        </View>
      )}
      <View
        style={{
          flex: 1,
          backgroundColor: colors.background,
          transform: [{ translateX: drawer ? drawerWidth : 0 }],
        }}
      >
        <div
          style={{
            display: "flex",
            flex: 1,
            minHeight: 0,
            flexDirection: "column",
            position: "relative",
          }}
          inert={drawer}
          aria-hidden={drawer}
        >
          {active ? (
            <ScrollView
              key={row.id}
              ref={ref}
              contentContainerStyle={{ paddingTop: frame + 36, paddingBottom: dock + 82 }}
            >
              {lines.map((turn) => (
                <TranscriptTurn key={turn.id} turn={turn} onError={() => unavailable("Details")} />
              ))}
            </ScrollView>
          ) : list ? (
            <SessionsPage projectId={project.id} active onOpen={setActive} />
          ) : (
            <EmptySession draftKey="project:relay" project={project} />
          )}
          {active && (
            <SessionLayoutContext value={window.layout}>
              <TopScrim />
            </SessionLayoutContext>
          )}
          <View
            style={{
              position: "absolute",
              top,
              left: 16,
              right: 16,
              height: 44,
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
            }}
          >
            {active ? (
              <>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
                  <Chrome name="chevronRight" label="Back" back action={back} />
                  <SessionTitle title={row.title} subtitle={project.name + " · " + row.branch} />
                </View>
                <SessionToolbar
                  session={row}
                  projectId={project.id}
                  sessionId={row.id}
                  harness={row.harness}
                  changed={1}
                  onSettings={() => unavailable("Settings")}
                />
              </>
            ) : (
              <>
                <Chrome name="sidebar" label="Projects and Antes" action={() => setDrawer(true)} />
                <ProjectSwitch pages={pages} />
                <Chrome name="settings" label="Settings" action={() => unavailable("Settings")} />
              </>
            )}
          </View>
          {!active && (
            <View
              style={{
                position: "absolute",
                top: header + 2,
                height: 22,
                left: 0,
                right: 0,
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <WorkspaceMenu
                value={{ mode: "current" }}
                branch="main"
                checkoutBranch="main"
                files={[]}
                worktrees={[]}
                onChange={() => unavailable("Workspace")}
                loading={false}
                onOpenChanges={() => unavailable("Workspace")}
              />
            </View>
          )}
          {!list && (
            <View style={{ position: "absolute", bottom: dock, left: 0, right: 0 }}>
              <Composer
                key={active?.id ?? "new"}
                draftKey={active?.id ?? "project:relay"}
                context={project.name}
                branch={active?.branch ?? project.branch}
                model={row.modelName}
                harness={row.harness}
                workspace={
                  active ? (
                    <WorkspaceLine current={false} branch={row.branch} files={[file]} />
                  ) : (
                    <ComposerWorkspace value={{ mode: "current" }} />
                  )
                }
                onSend={send}
                onModelPress={() => unavailable("Model")}
              />
            </View>
          )}
        </div>
        {drawer && (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Close sidebar"
            style={{
              position: "absolute",
              inset: 0,
              backgroundColor: colors.background === "#131313" ? "rgba(0,0,0,.5)" : "transparent",
            }}
            onPress={() => setDrawer(false)}
          />
        )}
      </View>
    </View>
  );
}
// Native-only controls keep the originals' labels & layout. Never perform an operation.
function intercept(e) {
  const button = e.target.closest?.('[role="button"],[role="checkbox"]');
  const label = button?.getAttribute("aria-label");
  if (!label) return;
  const action = label.startsWith("Stage ")
    ? "Stage"
    : label.startsWith("Workspace:")
      ? "Workspace"
      : label.startsWith("Copy")
        ? "Copy"
        : label.startsWith("Dictate")
          ? "Dictate"
          : "";
  if (!action) return;
  e.preventDefault();
  e.stopPropagation();
  if (e.type !== "keydown") unavailable(action);
}
document.addEventListener("click", intercept, true);
for (const key of ["keydown", "keyup"])
  document.addEventListener(
    key,
    (e) => {
      if (["Enter", " "].includes(e.key)) intercept(e);
    },
    true,
  );
createRoot(document.getElementById("root")).render(<Visual />);

import versionOne from "../compatibility/protocol-v1.json";
import { AndroidImportance } from "expo-notifications/build/NotificationChannelManager.types";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import {
  SessionNotifications,
  useNotificationsBlocked,
} from "@/features/notifications/SessionNotifications";

const state = vi.hoisted(() => ({
  os: "android",
  appState: "active",
  paired: true,
  pairingId: "pair-a",
  enabled: true,
  push: false,
  sessions: [] as { id: string; projectId: string; busy: boolean; waiting: string | null }[],
  settings: { status: "undetermined", canAskAgain: true } as {
    status: string;
    canAskAgain: boolean;
    granted?: boolean;
    ios?: { status: number };
  },
  onAppState: undefined as ((next: string) => void) | undefined,
  getPermissions: vi.fn(),
  requestPermissions: vi.fn(),
  setChannel: vi.fn(),
  schedule: vi.fn(),
  pushToken: vi.fn(),
  deviceToken: vi.fn(),
  disabledCategory: "",
  response: vi.fn(),
  clearResponse: vi.fn(),
  navigate: vi.fn(),
  command: vi.fn(),
}));

vi.mock("react-native", () => ({
  Platform: { get OS() { return state.os; } },
  AppState: {
    get currentState() { return state.appState; },
    addEventListener: (_event: string, listener: (next: string) => void) => {
      state.onAppState = listener;
      return { remove: vi.fn() };
    },
  },
}));
// Exercise the actual adapter. Importing the SDK barrel starts token auto-registration.
vi.mock("expo-notifications", () => {
  throw new Error("Local alerts must not load the push registration barrel");
});
vi.mock("expo-notifications/build/getExpoPushTokenAsync", () => ({
  getExpoPushTokenAsync: state.pushToken,
}));
vi.mock("expo-notifications/build/getDevicePushTokenAsync", () => ({
  getDevicePushTokenAsync: state.deviceToken,
}));
vi.mock("expo-notifications/build/NotificationsHandler", () => ({
  setNotificationHandler: vi.fn(),
}));
vi.mock("expo-notifications/build/NotificationPermissions", () => ({
  getPermissionsAsync: state.getPermissions,
  requestPermissionsAsync: state.requestPermissions,
}));
vi.mock("expo-notifications/build/setNotificationChannelAsync", () => ({
  setNotificationChannelAsync: state.setChannel,
}));
vi.mock("expo-notifications/build/scheduleNotificationAsync", () => ({
  scheduleNotificationAsync: state.schedule,
}));
vi.mock("expo-notifications/build/useLastNotificationResponse", () => ({
  useLastNotificationResponse: state.response,
}));
vi.mock("expo-notifications/build/NotificationsEmitter", () => ({
  DEFAULT_ACTION_IDENTIFIER: "default",
  clearLastNotificationResponseAsync: state.clearResponse,
}));
vi.mock("expo-router", () => ({ router: { push: state.navigate } }));
vi.mock("@/features/connection/ConnectionProvider", () => {
  const pairings = new Map(["pair-a", "pair-b"].map((deviceId) => [deviceId, { desktop: { deviceId } }]));
  return { useConnection: () => ({
    pairing: state.paired ? pairings.get(state.pairingId) : null,
    connected: state.paired,
    catalog: { sessions: state.sessions, projects: [], capabilities: state.push ? ["push"] : [] },
    command: state.command,
  }) };
});
vi.mock("@/features/settings/notifications", () => ({
  NOTIFICATION_CATEGORIES: [{ id: "agentInput" }, { id: "agentFinished" }, { id: "anteMessages" }],
  useNotificationPreferences: () => ({ enabled: (id: string) => state.enabled && id !== state.disabledCategory }),
}));

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: ReturnType<typeof createRoot>;
const render = () => act(async () => root.render(<SessionNotifications />));

beforeEach(() => {
  vi.clearAllMocks();
  state.os = "android";
  state.appState = "active";
  state.paired = true;
  state.pairingId = "pair-a";
  state.enabled = true;
  state.push = false;
  state.sessions = [];
  state.settings = { status: "undetermined", canAskAgain: true };
  state.getPermissions.mockImplementation(async () => state.settings);
  state.requestPermissions.mockResolvedValue({ status: "granted" });
  state.setChannel.mockResolvedValue(null);
  state.schedule.mockResolvedValue("notification");
  state.disabledCategory = "";
  state.response.mockReturnValue(null);
  state.command.mockResolvedValue(null);
  root = createRoot(document.createElement("div"));
});
afterEach(() => act(() => root.unmount()));

it("creates the Android channel before requesting notification permission", async () => {
  // Expo may report denied before the first Android prompt, with canAskAgain true.
  state.settings.status = "denied";
  await render();
  expect(state.setChannel).toHaveBeenCalledWith("sessions", {
    name: "Session alerts", importance: AndroidImportance.DEFAULT,
  });
  expect(state.requestPermissions).toHaveBeenCalledOnce();
  expect(state.setChannel.mock.invocationCallOrder[0]).toBeLessThan(
    state.requestPermissions.mock.invocationCallOrder[0],
  );
});

it.each([
  ["unpaired", false, true],
  ["alerts disabled", true, false],
])("does not prompt when %s", async (_name, paired, enabled) => {
  state.paired = paired;
  state.enabled = enabled;
  await render();
  expect(state.setChannel).not.toHaveBeenCalled();
  expect(state.requestPermissions).not.toHaveBeenCalled();
});

it.each([
  ["granted", true],
  ["denied", false],
])("does not prompt when permission is %s and canAskAgain is %s", async (status, canAskAgain) => {
  state.settings = { status, canAskAgain };
  await render();
  expect(state.requestPermissions).not.toHaveBeenCalled();
});

it("keeps the iOS permission request without creating an Android channel", async () => {
  state.os = "ios";
  state.settings.ios = { status: 0 };
  await render();
  expect(state.requestPermissions).toHaveBeenCalledOnce();
  expect(state.setChannel).not.toHaveBeenCalled();
});

it("does not prompt again for provisional iOS authorization", async () => {
  state.os = "ios";
  state.settings.ios = { status: 3 };
  await render();
  expect(state.requestPermissions).not.toHaveBeenCalled();
});

it.each(["android", "ios"])("routes immediate session alerts on %s", async (os) => {
  state.os = os;
  state.sessions = [{ id: "session", projectId: "project", busy: true, waiting: null }];
  await render();
  state.appState = "background";
  state.sessions = [{ ...state.sessions[0], busy: false }];
  await render();
  expect(state.schedule).toHaveBeenCalledWith(expect.objectContaining({
    content: expect.objectContaining({ body: "A session finished" }),
    trigger: os === "android" ? { channelId: "sessions" } : null,
  }));
});

it.each([true, false])("reflects Android notification denial with canAskAgain %s and updates after returning from Settings", async (canAskAgain) => {
  let blocked = false;
  function Probe() {
    blocked = useNotificationsBlocked();
    return null;
  }
  state.settings = { status: "denied", canAskAgain };
  await act(async () => root.render(<Probe />));
  expect(blocked).toBe(!canAskAgain);
  state.settings.status = "granted";
  await act(async () => state.onAppState?.("active"));
  expect(blocked).toBe(false);
});

it.each(["ios", "android"])("keeps %s alerts local even when the peer advertises push", async (os) => {
  state.os = os;
  state.push = true;
  state.settings = { status: "granted", canAskAgain: true, granted: true };
  state.sessions = [{ id: "s1", projectId: "p1", busy: true, waiting: null }];
  await render();
  state.appState = "background";
  state.sessions = [{ ...state.sessions[0], busy: false }];
  await render();
  expect(state.pushToken).not.toHaveBeenCalled();
  expect(state.deviceToken).not.toHaveBeenCalled();
  expect(state.command).not.toHaveBeenCalled();
  expect(state.schedule).toHaveBeenCalledOnce();
  expect(state.schedule).toHaveBeenCalledWith({
    identifier: "session-pair-a-s1",
    content: { title: "Ante", body: "A session finished", data: { pairingId: "pair-a", projectId: "p1", sessionId: "s1" } },
    trigger: os === "android" ? { channelId: "sessions" } : null,
  });
});

it("does not send a token or unregister RPC when iOS permission is denied", async () => {
  state.os = "ios";
  state.push = true;
  state.settings = { status: "denied", canAskAgain: false, granted: false };
  await render();
  expect(state.pushToken).not.toHaveBeenCalled();
  expect(state.deviceToken).not.toHaveBeenCalled();
  expect(state.command).not.toHaveBeenCalled();
});

it("applies category changes locally without sending preferences to a push peer", async () => {
  state.os = "ios";
  state.push = true;
  state.sessions = [{ id: "s1", projectId: "p1", busy: true, waiting: null }];
  await render();
  state.disabledCategory = "agentFinished";
  state.appState = "background";
  state.sessions = [{ ...state.sessions[0], busy: false }];
  await render();
  expect(state.schedule).not.toHaveBeenCalled();
  state.sessions = [{ ...state.sessions[0], waiting: "question" }];
  await render();
  expect(state.schedule).toHaveBeenCalledOnce();
  expect(state.schedule.mock.calls[0][0].content.body).toBe("A session needs you");
  expect(state.command).not.toHaveBeenCalled();
});

it.each([
  [{ attention: true }, "/attention"],
  [{ pairingId: "pair-a", [versionOne.anteId]: "a" }, { pathname: "/ante/[anteId]", params: { anteId: "a" } }],
  [{ pairingId: "pair-a", anteId: "a" }, { pathname: "/ante/[anteId]", params: { anteId: "a" } }],
  [{ pairingId: "pair-a", anteId: "a", projectId: "p", sessionId: "s" }, { pathname: "/session", params: { projectId: "p", sessionId: "s" } }],
  [{ pairingId: "pair-a", projectId: "p", sessionId: "s" }, { pathname: "/project/[projectId]/session/[sessionId]", params: { projectId: "p", sessionId: "s" } }],
])("clears and routes a local tap with %j", async (data, destination) => {
  state.os = "ios";
  state.response.mockReturnValue({
    actionIdentifier: "default",
    notification: { request: { content: { data } } },
  });
  await render();
  expect(state.clearResponse).toHaveBeenCalledOnce();
  expect(state.navigate).toHaveBeenCalledWith(destination);
});

const waitFor = (sessions: typeof state.sessions) => async () => {
  state.sessions = sessions;
  await render();
};

it("alerts for a session that starts waiting while the app is in the background, without naming it", async () => {
  state.os = "ios";
  state.enabled = true;
  state.sessions = [{ id: "s1", projectId: "p1", busy: true, waiting: null }];
  await render();
  state.appState = "background";
  await waitFor([{ id: "s1", projectId: "p1", busy: true, waiting: "question" }])();
  expect(state.schedule).toHaveBeenCalledOnce();
  const request = state.schedule.mock.calls[0][0];
  expect(request.identifier).toBe("session-pair-a-s1");
  expect(request.content).toEqual({
    title: "Ante",
    body: "A session needs you",
    data: { pairingId: "pair-a", projectId: "p1", sessionId: "s1" },
  });
});

it("alerts once per state change, and not for the same catalog arriving again", async () => {
  state.sessions = [{ id: "s1", projectId: "p1", busy: true, waiting: null }];
  await render();
  state.appState = "inactive";
  await waitFor([{ id: "s1", projectId: "p1", busy: false, waiting: null }])();
  expect(state.schedule).toHaveBeenCalledOnce();
  expect(state.schedule.mock.calls[0][0].content.body).toBe("A session finished");
  await waitFor([{ id: "s1", projectId: "p1", busy: false, waiting: null }])();
  await waitFor([{ id: "s1", projectId: "p1", busy: false, waiting: null }])();
  expect(state.schedule).toHaveBeenCalledOnce();
});

it("posts nothing for a change seen while the app is in the foreground, and nothing late on leaving", async () => {
  state.sessions = [{ id: "s1", projectId: "p1", busy: true, waiting: null }];
  await render();
  await waitFor([{ id: "s1", projectId: "p1", busy: false, waiting: null }])();
  state.appState = "background";
  await waitFor([{ id: "s1", projectId: "p1", busy: false, waiting: null }])();
  expect(state.schedule).not.toHaveBeenCalled();
});

const respond = (data: object) => state.response.mockReturnValue({
  actionIdentifier: "default",
  notification: { request: { content: { data } } },
});

it("namespaces overlapping sessions by pairing and still replaces alerts within one pairing", async () => {
  state.appState = "background";
  const busy = { id: "s1", projectId: "p1", busy: true, waiting: null };
  await waitFor([busy])();
  await waitFor([{ ...busy, busy: false }])();

  state.pairingId = "pair-b";
  await waitFor([{ ...busy, waiting: "existing prompt" }])();
  expect(state.schedule).toHaveBeenCalledOnce();
  await waitFor([{ ...busy, busy: false }])();
  await waitFor([{ ...busy, waiting: "new prompt" }])();

  const requests = state.schedule.mock.calls.map(([request]) => request);
  expect(requests.map(({ identifier }) => identifier)).toEqual([
    "session-pair-a-s1", "session-pair-b-s1", "session-pair-b-s1",
  ]);
  expect(requests.map(({ content }) => content.data)).toEqual(
    ["pair-a", "pair-b", "pair-b"].map((pairingId) => ({ pairingId, projectId: "p1", sessionId: "s1" })),
  );
});

it.each(["warm switch", "late cold tap", "legacy tap"])("discards a stale session response: %s", async (scenario) => {
  state.sessions = [{ id: "s1", projectId: "p1", busy: false, waiting: null }];
  if (scenario === "warm switch") await render();
  state.pairingId = "pair-b";
  await render();
  respond({ ...(scenario === "legacy tap" ? {} : { pairingId: "pair-a" }), projectId: "p1", sessionId: "s1" });
  await render();
  expect(state.clearResponse).toHaveBeenCalledOnce();
  expect(state.navigate).not.toHaveBeenCalled();

  // Re-render with the same response still visible while clearing completes.
  state.pairingId = "pair-a";
  await render();
  expect(state.clearResponse).toHaveBeenCalledOnce();
  expect(state.navigate).not.toHaveBeenCalled();
});

it("routes a late cold response for the active pairing only once", async () => {
  await render();
  respond({ pairingId: "pair-a", projectId: "p1", sessionId: "s1" });
  await render();
  expect(state.navigate).toHaveBeenCalledWith({
    pathname: "/project/[projectId]/session/[sessionId]",
    params: { projectId: "p1", sessionId: "s1" },
  });
  state.pairingId = "pair-b";
  await render();
  expect(state.navigate).toHaveBeenCalledOnce();
  expect(state.clearResponse).toHaveBeenCalledOnce();
});

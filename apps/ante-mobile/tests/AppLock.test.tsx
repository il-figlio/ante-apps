import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const handlers = new Set<(state: string) => void>();
  return {
    handlers,
    appState: { currentState: "active" as string },
    level: { value: 3 },
    levelFails: { value: false },
    authenticateAsync: vi.fn(async () => ({ success: true })),
    store: new Map<string, string>(),
  };
});
vi.mock("react-native", () => ({
  AppState: {
    get currentState() {
      return mocks.appState.currentState;
    },
    addEventListener: (_: string, handler: (state: string) => void) => {
      mocks.handlers.add(handler);
      return { remove: () => mocks.handlers.delete(handler) };
    },
  },
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Text: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  Image: () => null,
  Modal: ({ visible, children }: { visible: boolean; children?: ReactNode }) =>
    visible ? <div data-testid="cover">{children}</div> : null,
  Platform: { OS: "ios" },
  Pressable: ({ children, onPress }: { children?: ReactNode; onPress?: () => void }) => (
    <button onClick={onPress}>{children}</button>
  ),
}));
vi.mock("expo-local-authentication", () => ({
  SecurityLevel: { NONE: 0, SECRET: 1, BIOMETRIC_WEAK: 2, BIOMETRIC_STRONG: 3 },
  AuthenticationType: { FINGERPRINT: 1, FACIAL_RECOGNITION: 2, IRIS: 3 },
  supportedAuthenticationTypesAsync: async () => [2],
  getEnrolledLevelAsync: async () => {
    if (mocks.levelFails.value) throw new Error("synthetic: enrollment unavailable");
    return mocks.level.value;
  },
  authenticateAsync: mocks.authenticateAsync,
}));
vi.mock("expo-sqlite/kv-store", () => ({
  default: {
    getItemSync: (key: string) => mocks.store.get(key) ?? null,
    setItem: async (key: string, value: string) => void mocks.store.set(key, value),
    setItemSync: (key: string, value: string) => void mocks.store.set(key, value),
  },
}));
vi.mock("@/ui/theme", () => {
  // The same object each time, as in the app: a new one would send the cover again on every render.
  const colors = { content: "#fff" };
  return { themedStyles: () => () => ({}), useColors: () => colors };
});
vi.mock("@/ui/brand", () => ({ ANTE_MARK: 1 }));
// Android has no native cover and keeps the Modal, which these tests read; the last test has one.
const native = vi.hoisted(() => ({
  on: false,
  states: [] as { visible: boolean; locked: boolean; note: string | null }[],
  press: () => {},
  away: null as number | "none" | "unknown" | null,
}));
vi.mock("@/features/connection/nativeLink", () => ({
  takeTimeAway: () => {
    const away = native.away;
    if (native.away !== null) native.away = "none";
    return away;
  },
  get appCover() {
    return native.on
      ? {
          set: async (state: (typeof native.states)[number]) => void native.states.push(state),
          onUnlock: (listener: () => void) => ((native.press = listener), { remove: () => {} }),
        }
      : null;
  },
}));

import { AppLock } from "@/features/connection/AppLock";
import { currentLockMethod, setAppLockEnabled } from "@/features/settings/appLock";
import { WorkspaceCrashGuard, WorkspaceErrorBoundary } from "@/features/workspace/WorkspaceErrorBoundary";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const emit = async (state: string) => {
  await act(async () => {
    mocks.appState.currentState = state;
    mocks.handlers.forEach((handler) => handler(state));
  });
};
const mount = async () => {
  await act(async () => {
    root.render(
      <AppLock>
        <p>transcript</p>
      </AppLock>,
    );
  });
};
const covered = () => !!container.querySelector('[data-testid="cover"]');

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(1_000_000);
  native.away = null;
  mocks.handlers.clear();
  mocks.store.clear();
  mocks.appState.currentState = "active";
  mocks.level.value = 3;
  mocks.levelFails.value = false;
  mocks.authenticateAsync.mockReset();
  mocks.authenticateAsync.mockResolvedValue({ success: true });
  setAppLockEnabled(true);
  container = document.createElement("div");
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
});

it("asks on a cold start and unlocks on success", async () => {
  await mount();
  expect(mocks.authenticateAsync).toHaveBeenCalledTimes(1);
  expect(covered()).toBe(false);
});

it("stays locked, with a retry, when authentication fails", async () => {
  mocks.authenticateAsync.mockResolvedValue({ success: false });
  await mount();
  expect(covered()).toBe(true);
  expect(container.textContent).toContain("Ante is locked");
  mocks.authenticateAsync.mockResolvedValue({ success: true });
  await act(async () => container.querySelector("button")!.click());
  expect(covered()).toBe(false);
});

it("does not ask again within five minutes away", async () => {
  await mount();
  mocks.authenticateAsync.mockClear();
  await emit("inactive");
  await emit("background");
  vi.setSystemTime(1_000_000 + 5 * 60_000);
  await emit("active");
  expect(mocks.authenticateAsync).not.toHaveBeenCalled();
  expect(covered()).toBe(false);
});

it("asks after more than five minutes away", async () => {
  await mount();
  mocks.authenticateAsync.mockClear();
  await emit("background");
  vi.setSystemTime(1_000_000 + 5 * 60_000 + 1);
  await emit("active");
  expect(mocks.authenticateAsync).toHaveBeenCalledTimes(1);
});

it("asks after more than five minutes away when iOS suspended the app before it heard it was in the background", async () => {
  await mount();
  mocks.authenticateAsync.mockResolvedValue({ success: false });
  await emit("inactive");
  // Suspended here: the event that starts the clock is only handled on the way back.
  vi.setSystemTime(1_000_000 + 6 * 60_000);
  native.away = 6 * 60_000;
  await emit("background");
  await emit("active");
  expect(covered()).toBe(true);
  expect(container.textContent).toContain("Ante is locked");
  // Counted once: a short absence after unlocking doesn't ask again.
  mocks.authenticateAsync.mockResolvedValue({ success: true });
  await act(async () => container.querySelector("button")!.click());
  await emit("background");
  native.away = 1_000;
  await emit("active");
  expect(covered()).toBe(false);
});

it("locks on return when iOS's time can't be read, but not after a prompt that only made the app inactive", async () => {
  await mount();
  mocks.authenticateAsync.mockClear();
  native.away = "unknown";
  await emit("inactive");
  await emit("active");
  expect(mocks.authenticateAsync).not.toHaveBeenCalled();
  native.away = "unknown";
  await emit("background");
  await emit("active");
  expect(mocks.authenticateAsync).toHaveBeenCalledOnce();
});

it("takes the native cover down after a return that JS heard of all at once, and disarms it when the lock goes", async () => {
  native.on = true;
  try {
    await mount();
    native.away = 1_000;
    const before = native.states.length;
    await act(async () => {
      for (const state of ["inactive", "background", "active"]) {
        mocks.appState.currentState = state;
        mocks.handlers.forEach((handler) => handler(state));
      }
    });
    expect(native.states.length).toBeGreaterThan(before);
    expect(native.states.at(-1)).toMatchObject({ visible: false, armed: true });
    // Six minutes, heard all at once: it goes straight from the cover to the lock.
    const later = native.states.length;
    mocks.authenticateAsync.mockResolvedValue({ success: false });
    native.away = 6 * 60_000;
    await act(async () => {
      for (const state of ["inactive", "background", "active"]) mocks.handlers.forEach((handler) => handler(state));
    });
    expect(native.states.slice(later).every((state) => state.visible)).toBe(true);
    expect(native.states.at(-1)).toMatchObject({ visible: true, locked: true });
    await act(async () => root.render(<p>gone</p>));
    expect(native.states.at(-1)).toMatchObject({ visible: false, armed: false });
  } finally {
    native.on = false;
  }
});

it("covers the content while inactive or in the background", async () => {
  await mount();
  await emit("inactive");
  expect(covered()).toBe(true);
  await emit("active");
  expect(covered()).toBe(false);
  await emit("background");
  expect(covered()).toBe(true);
});

it("an inactive pause (the Face ID prompt) does not start the clock", async () => {
  await mount();
  mocks.authenticateAsync.mockClear();
  await emit("inactive");
  vi.setSystemTime(1_000_000 + 10 * 60_000);
  await emit("active");
  expect(mocks.authenticateAsync).not.toHaveBeenCalled();
});

it("is a no-op when nothing is enrolled, and when turned off", async () => {
  mocks.level.value = 0;
  await mount();
  expect(mocks.authenticateAsync).not.toHaveBeenCalled();
  expect(covered()).toBe(false);
  await emit("background");
  vi.setSystemTime(1_000_000 + 60 * 60_000);
  await emit("active");
  expect(covered()).toBe(false);
  setAppLockEnabled(false);
  await emit("background");
  vi.setSystemTime(1_000_000 + 120 * 60_000);
  await emit("active");
  expect(covered()).toBe(false);
});

it("shows a cancellation as a retry prompt, not a failure, and retries", async () => {
  mocks.authenticateAsync.mockResolvedValue({ success: false, error: "user_cancel" } as never);
  await mount();
  expect(container.textContent).toContain("Unlock cancelled");
  mocks.authenticateAsync.mockResolvedValue({ success: false, error: "lockout" } as never);
  await act(async () => container.querySelector("button")!.click());
  expect(container.textContent).toContain("Use your passcode");
  mocks.authenticateAsync.mockResolvedValue({ success: true });
  await act(async () => container.querySelector("button")!.click());
  expect(covered()).toBe(false);
});

it("keeps the device passcode fallback on when asking", async () => {
  await mount();
  const options = (mocks.authenticateAsync.mock.calls as unknown as [{ disableDeviceFallback?: boolean }][])[0][0];
  expect(options.disableDeviceFallback).toBeUndefined();
});

it("drives the native cover on iOS, with no Modal for another screen to dismiss", async () => {
  native.on = true;
  try {
    mocks.authenticateAsync.mockResolvedValue({ success: false, error: "user_cancel" } as never);
    await mount();
    expect(covered()).toBe(false);
    expect(native.states.at(-1)).toMatchObject({ visible: true, locked: true, note: expect.stringContaining("Unlock cancelled") });
    // In the background the plain cover shows, so the app switcher has no lock text either.
    await emit("background");
    expect(native.states.at(-1)).toMatchObject({ visible: true, locked: false });
    await emit("active");
    expect(native.states.at(-1)).toMatchObject({ visible: true, locked: true });
    mocks.authenticateAsync.mockResolvedValue({ success: true });
    await act(async () => native.press());
    expect(native.states.at(-1)).toMatchObject({ visible: false });
  } finally {
    native.on = false;
  }
});

it("lifts the native cover when the error screen replaces the lock too, without the error, and starts locked after it", async () => {
  native.on = true;
  try {
    mocks.authenticateAsync.mockResolvedValue({ success: false, error: "user_cancel" } as never);
    await mount();
    expect(native.states.at(-1)).toMatchObject({ visible: true, locked: true });
    await act(async () => root.render(<WorkspaceErrorBoundary error={new Error("SECRET PROJECT")} retry={async () => {}} />));
    expect(container.textContent).toContain("Something went wrong");
    expect(container.textContent).not.toContain("SECRET");
    expect(native.states.at(-1)).toMatchObject({ visible: false });
    await mount();
    expect(native.states.at(-1)).toMatchObject({ visible: true, locked: true });
  } finally {
    native.on = false;
  }
});

it("stays locked when the phone can't say whether a passcode is set, until authentication passes", async () => {
  mocks.levelFails.value = true;
  mocks.authenticateAsync.mockResolvedValue({ success: false, error: "not_available" } as never);
  await mount();
  expect(mocks.authenticateAsync).toHaveBeenCalledTimes(1);
  expect(covered()).toBe(true);
  // Settings reads "none" as nothing set up, and would turn the lock off without asking.
  expect(await currentLockMethod()).not.toBe("none");
  mocks.authenticateAsync.mockResolvedValue({ success: true });
  await act(async () => container.querySelector("button")!.click());
  expect(covered()).toBe(false);
});

it("a screen that crashes while locked leaves the lock up and working, and Try again keeps it unlocked", async () => {
  native.on = true;
  vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    mocks.authenticateAsync.mockResolvedValue({ success: false, error: "user_cancel" } as never);
    let broken = false;
    const Screen = () => {
      if (broken) throw new Error("SECRET PROJECT");
      return <p>transcript</p>;
    };
    const render = () => act(async () => root.render(<AppLock><WorkspaceCrashGuard><Screen /></WorkspaceCrashGuard></AppLock>));
    await render();
    broken = true;
    const before = native.states.length;
    await render();
    expect(container.textContent).toContain("Something went wrong");
    // Never lifted, not even for a moment.
    expect(native.states.slice(before).every((state) => state.visible)).toBe(true);
    expect(native.states.at(-1)).toMatchObject({ visible: true, locked: true });
    mocks.authenticateAsync.mockResolvedValue({ success: true });
    await act(async () => native.press());
    expect(native.states.at(-1)).toMatchObject({ visible: false });
    broken = false;
    mocks.authenticateAsync.mockClear();
    await act(async () => [...container.querySelectorAll("button")].find((b) => b.textContent === "Try again")!.click());
    expect(container.textContent).toBe("transcript");
    expect(mocks.authenticateAsync).not.toHaveBeenCalled();
  } finally {
    native.on = false;
    vi.restoreAllMocks();
  }
});

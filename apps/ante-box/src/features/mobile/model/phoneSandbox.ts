import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { TurnOrigin } from "../../antes/model/turnOrigin";

/**
 * "Sandbox phone turns" (Settings > Mobile, on by default): a phone-origin
 * harness turn runs its process under the macOS sandbox (Rust `phone_sandbox`),
 * and only a phone-origin turn does. Desktop and habit turns never do.
 */
export function turnSandboxed(
  origin: TurnOrigin | undefined,
  sandboxPhoneTurns: boolean,
): boolean {
  return origin === "phone" && sandboxPhoneTurns;
}

/**
 * What the spawn call tells Rust (round 9, S5): the raw phone-origin claim, never ANDed with this
 * window's cached setting. Rust ANDs it with the stored setting itself (`sandbox_decision`), so a
 * stale-off cache here cannot unsandbox a phone turn.
 */
export function sandboxClaim(origin: TurnOrigin | undefined): boolean {
  return origin === "phone";
}

// Fails closed: until the setting has been read, and whenever it cannot be, it is on.
let cached = true;

/** The last value read from the desktop, for decisions that cannot await. */
export function phoneSandboxCached(): boolean {
  return cached;
}

/** Re-read the owner's setting; an unreadable one counts as on. */
export async function refreshPhoneSandbox(): Promise<boolean> {
  try {
    cached = (await invoke<boolean>("mobile_sandbox_phone_turns")) !== false;
  } catch {
    cached = true;
  }
  return cached;
}

/**
 * Tell Rust where this session's turns begin and end, so its phone-origin mark follows the turn:
 * a desktop UI turn is never sandboxed because a phone is looking at the session, and a phone turn's
 * mark ends with it. Best effort: Rust also clears the mark when the process exits.
 */
export function reportTurnBoundary(
  sessionId: string,
  kind: "desktop-begin" | "end" | "slot-wait" | "slot-done",
): void {
  try {
    void invoke("phone_turn_boundary", { sessionId, kind }).catch(() => undefined);
  } catch {
    // not running under Tauri
  }
}

/**
 * The project's real path is recorded in Rust for the phone sandbox when it is added or opened
 * (`replace`: the owner adding it afresh; opening it again keeps the record).
 */
export function pinProjectForPhone(path: string, replace: boolean): void {
  try {
    void invoke("phone_pin_project", { path, replace }).catch(() => undefined);
  } catch {
    // not running under Tauri
  }
}

/** Sent when a phone turn is refused because its state or project folder changed under it. */
export const SANDBOX_REFUSED_EVENT = "ante-phone-sandbox-refused";

/** Test seam. */
export function resetPhoneSandboxCache(): void {
  cached = true;
}

/** Sent by the desktop to every window when the owner changes the setting. */
export const SANDBOX_SETTING_EVENT = "ante-sandbox-phone-turns";

/**
 * Keep this window's cache in step with the stored setting: another window may
 * change it, and a stale `false` here must not outlive that. (Rust no longer
 * trusts this cache for the decision either; it reads the setting itself.)
 */
export function watchPhoneSandbox(): () => void {
  let stop: (() => void) | undefined;
  let stopRefused: (() => void) | undefined;
  let closed = false;
  // A refused phone turn is raised as a desktop attention item (best effort; the turn's own error
  // also shows in the chat).
  void listen<{ sessionId?: string; message?: string }>(SANDBOX_REFUSED_EVENT, ({ payload }) => {
    void import("./operatorLink")
      .then(({ raiseAttention }) =>
        raiseAttention({
          kind: "error",
          title: "A phone turn was refused by the sandbox",
          detail: String(payload?.message ?? "").slice(0, 1800),
          sessionId: payload?.sessionId,
          desktopOnly: true,
        }),
      )
      .catch(() => undefined);
  })
    .then((unlisten) => {
      if (closed) unlisten();
      else stopRefused = unlisten;
    })
    .catch(() => undefined);
  void listen<boolean>(SANDBOX_SETTING_EVENT, ({ payload }) => {
    cached = payload !== false;
  })
    .then((unlisten) => {
      if (closed) unlisten();
      else stop = unlisten;
    })
    .catch(() => {
      void refreshPhoneSandbox();
    });
  return () => {
    closed = true;
    stopRefused?.();
    stop?.();
  };
}

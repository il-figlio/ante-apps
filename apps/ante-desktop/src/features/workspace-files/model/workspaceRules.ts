import { storeItem } from "../../../shared/lib/storedChange";
import { invoke } from "@tauri-apps/api/core";

/**
 * `.ante/AGENTS.md` and the app-data AGENTS.md (Milestone G-5), read by Rust
 * (trimmed, capped, symlinks out of the project refused) and appended to every
 * session's rules for every harness. A session is handed them once per native
 * session, and again in-turn whenever their hash changes.
 */
export type WorkspaceRules = { text: string; hash: string };

const NONE: WorkspaceRules = { text: "", hash: "" };

export async function loadWorkspaceRules(
  project: string | undefined,
): Promise<WorkspaceRules> {
  try {
    const rules = await invoke<WorkspaceRules>("workspace_rules", {
      project: project ?? null,
    });
    return rules?.text ? rules : NONE;
  } catch {
    return NONE;
  }
}

const HANDED_KEY = "ante-desktop:workspace-rules-handed";

type Handed = { provider?: string; hash: string };

function readHanded(): Record<string, Handed> {
  try {
    const parsed = JSON.parse(localStorage.getItem(HANDED_KEY) ?? "{}");
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

/** Pure: does a native session that was handed `handed` need `rules` again? */
export function rulesNeedHanding(
  handed: Handed | undefined,
  providerSessionId: string | undefined,
  rules: WorkspaceRules,
): boolean {
  if (!rules.text) return false;
  const same =
    !!handed &&
    !!providerSessionId &&
    (handed.provider == null || handed.provider === providerSessionId) &&
    handed.hash === rules.hash;
  return !same;
}

/**
 * The rules this turn must carry (undefined: none, or the native session has
 * this exact version). `record` notes that a turn the provider accepted
 * carried them, whether in the user text or as the system prompt.
 */
export function planWorkspaceRules(
  sessionId: string,
  providerSessionId: string | undefined,
  rules: WorkspaceRules,
): { text: string; record: (providerSessionId?: string) => void } | undefined {
  if (!rulesNeedHanding(readHanded()[sessionId], providerSessionId, rules))
    return undefined;
  return {
    text: rules.text,
    record: (provider) => {
      const next = {
        ...readHanded(),
        [sessionId]: {
          ...((provider ?? providerSessionId)
            ? { provider: provider ?? providerSessionId }
            : {}),
          hash: rules.hash,
        },
      };
      try {
        storeItem(HANDED_KEY, JSON.stringify(next));
      } catch {
        // Without the record the next turn resends them, which is safe.
      }
    },
  };
}

export function forgetWorkspaceRules(sessionId: string): void {
  const handed = readHanded();
  if (!(sessionId in handed)) return;
  delete handed[sessionId];
  try {
    storeItem(HANDED_KEY, JSON.stringify(handed));
  } catch {
    // Nothing to do.
  }
}

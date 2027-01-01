/**
 * One sign-in controller for every Ante auth surface (the picker's Accounts
 * section and Settings › Accounts). It is module-level on purpose: a sign-in
 * keeps running if the picker closes, and both surfaces show the same run.
 * The official CLI owns the browser and the tokens; nothing pasted is stored.
 */
import { mayAnteSignIn, NO_ACCOUNT_SIGN_IN } from "../../../shared/lib/accountSignIn";
import {
  anteChildIo,
  anteCredentialPoolGet,
  anteCredentialPoolSet,
  anteDefaultModelSet,
  loadAnteCatalog,
  refreshAnteModels,
  resolveAnteBinary,
} from "../anteApi";
import {
  getAnteSnapshot,
} from "../../../integrations/harness/providers/ante/anteSnapshot";
import { anteKeyProblem, toAnteAccounts, nextPoolReferences } from "./anteAccounts";
import { assignmentNotice, signInNotice } from "./accountNotices";
import {
  runAnteAuth,
  type AnteRun,
  type AnteRunState,
} from "./anteLogin";

export type AnteActiveRun = {
  kind: "login" | "logout" | "key";
  name: string;
  state: AnteRunState;
};

export type AnteAuthUiState = {
  active: AnteActiveRun | null;
  notice: string | null;
  error: string | null;
};

let ui: AnteAuthUiState = { active: null, notice: null, error: null };
const listeners = new Set<() => void>();
let run: AnteRun | null = null;
let starting = false;

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

function set(patch: Partial<AnteAuthUiState>) {
  ui = { ...ui, ...patch };
  for (const listener of [...listeners]) listener();
}

export const getAnteAuthState = () => ui;
export function subscribeAnteAuth(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Load the catalog and credentials once (picker open, Settings open). */
export function ensureAnteSnapshot(): void {
  const snap = getAnteSnapshot();
  if (!snap.loaded && !snap.loading) void refreshAnteModels();
}

/** Re-read `ante auth list` and rebuild the picker in place. */
export function refreshAnteAccounts(): Promise<void> {
  return refreshAnteModels();
}

/** Whether it was done. */
async function start(
  kind: AnteActiveRun["kind"],
  name: string,
  args: string[],
  cwd: string,
  stdin?: string,
): Promise<boolean> {
  if (run || starting) return false;
  if (kind === "login" && !mayAnteSignIn(name)) {
    set({ error: NO_ACCOUNT_SIGN_IN, notice: null });
    return false;
  }
  // Set before any await so a double click cannot start two processes.
  starting = true;
  set({ notice: null, error: null });
  try {
    const { path } = await resolveAnteBinary();
    const next = runAnteAuth({
      io: anteChildIo,
      command: path,
      args,
      cwd,
      stdin,
      onChange: (state) => set({ active: { kind, name, state } }),
    });
    run = next;
    set({ active: { kind, name, state: next.state() } });
    const final = await next.done;
    run = null;
    set({ active: null });
    if (final.phase === "succeeded") {
      set({
        notice:
          kind === "login"
            ? signInNotice(name)
            : kind === "key"
              ? `Saved the API key as ${name}.`
              : `Removed ${name}.`,
      });
      await refreshAnteModels();
      return true;
    }
    if (final.phase === "failed") set({ error: final.error ?? "Sign-in failed." });
    return false;
  } catch (e) {
    run = null;
    set({ active: null, error: message(e) });
    return false;
  } finally {
    starting = false;
  }
}

/** `name` is `anthropic`, or `anthropic/work` for a second account. */
export const signInAnte = (name: string, cwd: string) =>
  start("login", name, ["auth", "login", name], cwd);

export const signOutAnte = (name: string, reference: string, cwd: string) =>
  start("logout", name, ["auth", "logout", reference], cwd);

/**
 * Store an API key with `ante auth add NAME`, which reads it from stdin. NAME
 * is the provider's secret name, or `name/label` for a second key. The key
 * goes only to the CLI's stdin; it is not kept, shown or logged here.
 */
export function addAnteKey(name: string, key: string, cwd: string) {
  const problem = anteKeyProblem(name, key);
  if (problem) {
    set({ error: problem, notice: null });
    return Promise.resolve(false);
  }
  return start("key", name, ["auth", "add", name], cwd, key.trim());
}

/** `ante auth rm secret:NAME`: forget a stored key. */
export const removeAnteKey = (name: string, reference: string, cwd: string) =>
  start("logout", name, ["auth", "rm", reference], cwd);

export const submitAntePaste = (value: string) =>
  Promise.resolve(run?.submitPaste(value)).then(
    () => true,
    (e: unknown) => {
      set({ error: message(e) });
      return false;
    },
  );

export const cancelAnteAuth = () => void run?.cancel();

export const dismissAnteAuthMessage = () => set({ notice: null, error: null });

/** Pin a signed-in account to a provider's pool (explicit user click only). */
export async function useAnteAccountWith(
  catalogId: string,
  providerLabel: string,
  accountReference: string,
): Promise<void> {
  set({ notice: null, error: null });
  try {
    const snap = getAnteSnapshot();
    const accounts = toAnteAccounts(snap.credentials);
    const account = accounts.find((a) => a.reference === accountReference);
    const { references } = await anteCredentialPoolGet(catalogId);
    const effective =
      references === null
        ? ((await loadAnteCatalog().catch(() => [])).find(
            (p) => p.id === catalogId,
          )?.credentialPool ?? [])
        : [];
    const next = nextPoolReferences(
      references,
      accounts,
      catalogId,
      accountReference,
      effective,
    );
    await anteCredentialPoolSet(catalogId, next);
    set({ notice: assignmentNotice(providerLabel, account?.label) });
    await refreshAnteModels();
  } catch (e) {
    set({ error: message(e) });
  }
}

/** Save the model Ante uses when a chat picks none (null: Ante's own default). */
export async function setAnteDefaultModel(
  choice: { provider: string; model: string; label: string } | null,
): Promise<boolean> {
  set({ notice: null, error: null });
  try {
    await anteDefaultModelSet(
      choice ? { provider: choice.provider, model: choice.model } : null,
    );
    set({
      notice: choice
        ? `New Ante chats now start on ${choice.label}.`
        : "New Ante chats now start on Ante's own default.",
    });
    await refreshAnteModels();
    return true;
  } catch (e) {
    set({ error: message(e) });
    return false;
  }
}

import { ANTE_SIGN_IN_PROVIDERS } from "../../src/features/ante/connections/anteAccounts";
import { decodeAnteModelId } from "../../src/integrations/harness/providers/ante/anteProtocol";

/**
 * Providers whose account sign-in a Box does not offer; their API keys still work.
 * Empty: the owner decided on 2026-12-24 to offer all three. Adding a name ("anthropic",
 * "openai") refuses its sign-in, hides accounts saved earlier and runs no turn on one.
 */
export const SIGN_IN_OFF = new Set<string>();

/** What a phone may offer to sign in to. */
export const signInProviders = () =>
  ANTE_SIGN_IN_PROVIDERS.map((p) => p.profile).filter(
    (p) => !SIGN_IN_OFF.has(p),
  );

/** Why this account (NAME or NAME/label, not an API key) is refused, if it is. */
export function signInRefusal(account: string) {
  const [profile] = account.split("/");
  if (!SIGN_IN_OFF.has(profile)) return undefined;
  const label = ANTE_SIGN_IN_PROVIDERS.find((p) => p.profile === profile)?.label;
  return `This Box does not offer ${label} account sign-in. Add an ${label} API key instead.`;
}

/** Why Ante may not run on the credential it announced (`oauth:NAME` or `secret:NAME`), if it may not. */
export function credentialRefusal(reference: unknown) {
  const [kind, name] = String(reference ?? "").split(/:(.*)/s);
  if ((kind !== "oauth" && kind !== "secret") || !name)
    return "Choose an account for this Box first, in Settings, Providers.";
  return kind === "oauth" ? signInRefusal(name) : undefined;
}

/** The same for a model that names the account it runs on. */
export const modelRefusal = (model: unknown) =>
  signInRefusal(decodeAnteModelId(String(model ?? ""))?.credentialName ?? "");

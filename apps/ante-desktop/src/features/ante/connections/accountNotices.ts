import { ANTE_SIGN_IN_PROVIDERS } from "./anteAccounts";

// A CLI profile names a provider. Only its optional suffix identifies an account.
export function signInNotice(name: string) {
  const [profile, label] = name.split("/");
  const provider = ANTE_SIGN_IN_PROVIDERS.find((entry) => entry.profile === profile);
  const service = provider ? ` to ${provider.label}` : "";
  return `Signed in${service}${label ? ` · ${label}` : ""}.`;
}

export function assignmentNotice(provider: string, label?: string) {
  return label ? `Assigned ${label} to ${provider}.` : `Account assigned to ${provider}.`;
}

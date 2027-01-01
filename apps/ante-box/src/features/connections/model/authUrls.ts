// Verification-URL allow-list (REMOTE_MACHINES_SPEC.md 2.1). A compromised remote must not be able
// to make the desktop open an arbitrary page under an "authorize" button. Shared by the host
// (to flag) and the desktop (to decide whether "Open in browser" is a one-click action).
export const VERIFICATION_HOSTS: Record<string, string[]> = {
  github: ["github.com"],
  vercel: ["vercel.com"],
  cloudflare: ["dash.cloudflare.com", "cloudflare.com"],
  docker: ["login.docker.com", "docker.com", "hub.docker.com"],
  npm: ["www.npmjs.com", "npmjs.com"],
  anthropic: ["claude.ai", "console.anthropic.com", "anthropic.com"],
  openai: ["auth.openai.com", "openai.com", "chatgpt.com"],
  ante: ["ante.sh", "ante.dev", "antigma.ai"],
};

/** True only for https URLs without credentials whose host equals or is a subdomain of an allowed host. */
export function verificationUrlAllowed(provider: string, value: string): boolean {
  let url: URL;
  try { url = new URL(value); } catch { return false; }
  if (url.protocol !== "https:" || url.username || url.password) return false;
  const host = url.hostname.toLowerCase();
  return (VERIFICATION_HOSTS[provider] ?? []).some((h) => host === h || host.endsWith(`.${h}`));
}

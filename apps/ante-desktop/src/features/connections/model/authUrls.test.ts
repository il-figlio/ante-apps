import { describe, expect, it } from "vitest";
import { verificationUrlAllowed, VERIFICATION_HOSTS } from "./authUrls";

describe("verification URL allow-list", () => {
  it.each([
    ["github", "https://github.com/login/device", true],
    ["cloudflare", "https://dash.cloudflare.com/oauth2/device", true],
    ["docker", "https://login.docker.com/activate", true],
    ["npm", "https://www.npmjs.com/login?next=x", true],
    ["github", "https://github.com.attacker.example/login/device", false],
    ["github", "https://attacker.example/github.com", false],
    ["github", "https://notgithub.com/", false],
    ["github", "http://github.com/login/device", false],
    ["github", "https://u:p@github.com/", false],
    ["github", "ftp://github.com/", false],
    ["github", "https://vercel.com/", false],
    ["unknown", "https://github.com/", false],
    ["github", "", false],
  ])("%s %s -> %s", (provider, url, ok) => expect(verificationUrlAllowed(provider, url)).toBe(ok));
  it("covers every broker provider that has a device flow or a vendor page", () => {
    for (const p of ["github", "vercel", "cloudflare", "docker", "npm"]) expect(VERIFICATION_HOSTS[p]?.length).toBeGreaterThan(0);
  });
});

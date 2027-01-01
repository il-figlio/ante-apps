// Vault for tokens the owner supplies (REMOTE_MACHINES_SPEC.md 2.3). Values live in
// <dir>/vault/<name>, 0600 in a 0700 directory, written from a string the caller got on
// stdin / over the tunnel, never from argv or the environment of a child. Metadata
// (never the value) is kept beside it. Only the host's privileged runner reads values.
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { beforeReplacing } from "./kept";

export type CredentialClass = "agent-readable" | "owner-gated";
export type VaultEntry = {
  name: string;
  provider: string;
  class: CredentialClass;
  scopes?: string;
  createdAt: number;
  expiresAt?: number;
  /** "this-mac" when the owner explicitly chose to copy it from the desktop. */
  source: "entered" | "this-mac" | "device-flow";
};

const NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
/** Environment variable each provider's CLI reads its token from. */
export const TOKEN_ENV: Record<string, string> = {
  github: "GH_TOKEN", vercel: "VERCEL_TOKEN", cloudflare: "CLOUDFLARE_API_TOKEN", npm: "NPM_TOKEN", docker: "DOCKER_PASSWORD",
};

export class Vault {
  private dir: string;
  private meta: string;
  constructor(directory: string, private now: () => number = Date.now) {
    this.dir = join(directory, "vault");
    this.meta = join(directory, "vault-meta.json");
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    chmodSync(this.dir, 0o700);
  }
  private readMeta(): VaultEntry[] {
    try { return JSON.parse(readFileSync(this.meta, "utf8")); } catch { return []; }
  }
  private writeMeta(entries: VaultEntry[]) {
    beforeReplacing(this.meta, Array.isArray);
    const tmp = `${this.meta}.tmp`;
    writeFileSync(tmp, JSON.stringify(entries), { mode: 0o600 });
    renameSync(tmp, this.meta);
  }
  put(entry: Omit<VaultEntry, "createdAt">, value: string): VaultEntry {
    if (!NAME.test(entry.name)) throw new Error("Invalid credential name");
    if (!value || value.length > 8192 || /[\r\n\0]/.test(value)) throw new Error("Invalid credential value");
    const file = join(this.dir, entry.name);
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, value, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, file);
    const saved = { ...entry, createdAt: this.now() };
    this.writeMeta([...this.readMeta().filter((e) => e.name !== entry.name), saved]);
    return saved;
  }
  /** Metadata only. */
  list(): VaultEntry[] { return this.readMeta(); }
  /** Only the privileged-action runner calls this. */
  read(name: string): string | null {
    if (!NAME.test(name)) return null;
    const file = join(this.dir, name);
    return existsSync(file) ? readFileSync(file, "utf8") : null;
  }
  delete(name: string): boolean {
    if (!NAME.test(name)) return false;
    rmSync(join(this.dir, name), { force: true });
    const before = this.readMeta();
    this.writeMeta(before.filter((e) => e.name !== name));
    return before.some((e) => e.name === name);
  }
  clear(): number {
    const all = this.readMeta();
    for (const e of all) rmSync(join(this.dir, e.name), { force: true });
    this.writeMeta([]);
    return all.length;
  }
  /** Environment for the privileged runner: owner-gated values only. */
  ownerGatedEnv(): Record<string, string> {
    const env: Record<string, string> = {};
    for (const e of this.readMeta()) {
      const key = TOKEN_ENV[e.provider];
      const value = e.class === "owner-gated" ? this.read(e.name) : null;
      if (key && value) env[key] = value;
    }
    return env;
  }
  /** Entries expiring within `days`, for the 7-day attention item. */
  expiring(days = 7): VaultEntry[] {
    const limit = this.now() + days * 86_400_000;
    return this.readMeta().filter((e) => e.expiresAt !== undefined && e.expiresAt <= limit);
  }
  mode(name: string): number | null {
    const file = join(this.dir, name);
    return existsSync(file) ? statSync(file).mode & 0o777 : null;
  }
}

import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import type { DatabaseSync } from "node:sqlite";
import {
  ACCOUNT_LABEL_PATTERN,
  ANTE_SIGN_IN_PROVIDERS,
} from "../../src/features/ante/connections/anteAccounts";
import {
  decodeAnteModelId,
  encodeAnteModelId,
  isUsableCredentialState,
  parseAnteCredentials,
} from "../../src/integrations/harness/providers/ante/anteProtocol";
import { BoxRefusal } from "../box-turn";
import { modelRefusal, signInProviders, signInRefusal } from "./box-sign-in";

const issuers = new Map([
  ["anthropic", "https://claude.com/cai/oauth/authorize"],
  ["openai", "https://auth.openai.com/oauth/authorize"],
  ["antix", "https://antix.antigma.ai/oauth/authorize"],
]);

function provider(name: string) {
  const [profile, label, extra] = name.split("/");
  const entry = ANTE_SIGN_IN_PROVIDERS.find((p) => p.profile === profile);
  if (
    !entry ||
    extra !== undefined ||
    (label !== undefined && !ACCOUNT_LABEL_PATTERN.test(label))
  )
    throw new Error("Invalid Ante account");
  return entry;
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms).unref());
/** The promise's answer, or `late` as an error after `ms`: a child that hangs must not hold the phone. */
const within = <T>(ms: number, promise: Promise<T>, late: string) =>
  Promise.race([promise, wait(ms).then((): T => { throw new BoxRefusal(late); })]);
const BUSY = "Another sign-in is running on this Box. Finish or cancel it first.";

/** Why an API key was refused, in words of the Box's own; safe to show the phone. */
class KeyRejected extends BoxRefusal {}

// Only the native CLI handles the exchange and stores credentials. Never return
// its transcript or exec errors: either can contain sensitive provider data.
export class BoxLogin {
  private writing = false;
  /** Ends the last sign-in's Ante. The next one needs its port. */
  private ending: Promise<void> = Promise.resolve();
  private flow?: {
    peer: string;
    id: string;
    name: string;
    state: string;
    redirect: string;
    child: ReturnType<typeof spawn>;
    done: Promise<boolean>;
    timer: NodeJS.Timeout;
    submitted: boolean;
    /** Ante's process number, which the sign-in prints first; undefined if it ended before. */
    pid: Promise<string | undefined>;
  };

  constructor(
    private db: DatabaseSync,
    private asAgent: (argv: string[]) => string[],
  ) {}

  private async read(args: string[]) {
    const [exe, ...argv] = this.asAgent(["/usr/local/bin/ante", ...args]);
    const { stdout } = await promisify(execFile)(exe, argv, {
      timeout: 4000,
      maxBuffer: 4 * 1024 * 1024,
    });
    return JSON.parse(stdout);
  }

  private async accounts() {
    const list = await this.read(["auth", "list", "--json"]);
    return parseAnteCredentials(JSON.stringify(list))
      .filter(
        (a) =>
          ((a.kind === "oauth" &&
            issuers.has(a.provider) &&
            !signInRefusal(a.name)) ||
            (a.kind === "secret" &&
              ["anthropic", "openai"].includes(a.provider))) &&
          a.reference === `${a.kind}:${a.name}` &&
          (!a.label || ACCOUNT_LABEL_PATTERN.test(a.label)) &&
          // Ante 0.4.5 lists a stored API key as "set" and a sign-in as "valid".
          // A sign-in reads "expired" between uses and Ante renews it on the
          // next request, so it stays listed: hiding it would make a working
          // account look signed out and refuse to select it.
          (isUsableCredentialState(a.state) ||
            a.state === (a.kind === "secret" ? "set" : "expired")),
      )
      .map((a) => (a.kind === "secret" ? a.reference : a.name));
  }

  private async addKey(name: string, key: string) {
    const { profile } = provider(name);
    if (profile === "antix" || !/^[!-~]{1,4096}$/.test(key))
      throw new Error("Invalid API key");
    const [exe, ...argv] = this.asAgent([
      "/usr/local/bin/ante",
      "auth",
      "add",
      name,
    ]);
    await new Promise<void>((resolve, reject) => {
      const child = spawn(exe, argv, {
        stdio: ["pipe", "ignore", "pipe"],
        // Under the Box socket's 15 s idle limit, so a slow provider check
        // still returns Ante's reason and not a dropped connection.
        timeout: 12000,
      });
      let stderr = "";
      child.stderr.on("data", (d) => (stderr = (stderr + d).slice(-2000)));
      child.on("error", reject);
      child.stdin.on("error", reject);
      // Ante's own words may repeat the key, whole or in part, so only the
      // provider's status code is taken from them.
      child.once("close", (code) => {
        if (code === 0) return resolve();
        const status = /\bHTTP (4\d\d|5\d\d)\b/.exec(stderr.split(key).join(""))?.[1];
        reject(
          new KeyRejected(
            !status
              ? "The key could not be checked. Check it and the Box's connection, then try again."
              : status === "401" || status === "403"
                ? `The provider refused this key (${status}).`
                : status === "429"
                  ? "The provider refused this key for now: too many requests, or no credit left (429)."
                  : `The provider could not check this key (${status}). Try again later.`,
          ),
        );
      });
      child.stdin.end(`${key}\n`);
    });
    return this.select(`secret:${name}`);
  }

  private async select(name: string) {
    const source = provider(name.replace(/^secret:/, ""));
    const catalogId = name.startsWith("secret:")
      ? source.profile
      : source.catalogId;
    const [accounts, catalog] = await Promise.all([
      this.accounts(),
      this.read(["catalog"]),
    ]);
    if (!accounts.includes(name)) throw new Error("Sign in first");
    const entry = catalog.providers.find(
      (p: { id: string }) => p.id === catalogId,
    );
    const modelId = entry?.preferred_models?.[0]?.id;
    if (typeof modelId !== "string" || !modelId || modelId.includes("~"))
      throw new Error("No default model");
    const model = encodeAnteModelId({
      providerId: catalogId,
      credentialName: name,
      modelId,
    });
    this.db
      .prepare(
        "INSERT OR REPLACE INTO metadata (key,value) VALUES ('boxLogin', ?)",
      )
      .run(model);
    return { accounts, selected: name };
  }

  close() {
    const flow = this.flow;
    if (!flow) return;
    // Forget the flow first: whatever becomes of the child, the next sign-in can start.
    this.flow = undefined;
    clearTimeout(flow.timer);
    // The child is root's sudo, which this account may not signal, and Ante also waits for a
    // browser on port 1455, so it can outlive its input and sudo (seen on Ubuntu 24.04). The
    // agent's account ends it, by number: the Host's service hides other accounts' processes.
    flow.child.stdin?.destroy();
    flow.child.kill();
    this.ending = this.end(flow);
  }

  private async end({ pid, done }: { pid: Promise<string | undefined>; done: Promise<boolean> }) {
    // It may have been cancelled before it said its number.
    const number = await Promise.race([pid, wait(3000)]);
    if (number) {
      const [exe, ...argv] = this.asAgent(["/usr/bin/kill", number]);
      // It has often ended already, which is a failure to kill, and fine.
      await new Promise<void>((resolve) => {
        execFile(exe, argv, { timeout: 3000 }, () => resolve()).stdin?.end();
      });
    }
    await Promise.race([done, wait(2000)]);
  }

  private async begin(peer: string, name: string) {
    const { profile } = provider(name);
    const refusal = signInRefusal(name);
    if (refusal) throw new BoxRefusal(refusal);
    if (this.flow?.submitted || (this.flow && this.flow.peer !== peer))
      throw new BoxRefusal(BUSY);
    this.close();
    await this.ending;
    if (this.flow) throw new BoxRefusal(BUSY);
    const [exe, ...argv] = this.asAgent([
      "/usr/local/bin/ante",
      "auth",
      "login",
      name,
      "--no-browser",
    ]);
    const child = spawn(exe, argv, { stdio: "pipe" });
    child.stdin.on("error", () => child.kill());
    const done = new Promise<boolean>((resolve) => {
      // Stays attached: a refused kill() is reported as an error each time.
      child.on("error", () => resolve(false));
      child.once("close", (code) => resolve(code === 0));
    });
    const id = randomUUID();
    const timer = setTimeout(() => this.close(), 5 * 60_000);
    let announce!: (pid?: string) => void;
    const pid = new Promise<string | undefined>((resolve) => (announce = resolve));
    void done.then(() => announce());
    const redirect = `http://localhost:1455/${profile === "openai" ? "auth/" : ""}callback`;
    this.flow = {
      peer,
      id,
      name,
      child,
      done,
      timer,
      redirect,
      state: "",
      submitted: false,
      pid,
    };
    const prompt = new Promise<string>((resolve, reject) => {
      for (const stream of [child.stdout, child.stderr]) {
        let text = "";
        stream.setEncoding("utf8").on("data", (chunk) => {
          text += chunk;
          const said = /^ante-box-pid (\d+)$/m.exec(text)?.[1];
          if (said) announce(said);
          if (text.length > 16384)
            return reject(new Error("Unexpected prompt"));
          const url = text.match(/Authorize URL: (https:\/\/\S+)\s/);
          if (url) resolve(url[1]);
        });
      }
      void done.then(() =>
        reject(new BoxRefusal("The sign-in ended before it began. If one is open in a terminal on the Box, finish that one first.")),
      );
    });
    try {
      const url = new URL(await within(6000, prompt, "The sign-in did not start in time. Try again."));
      const state = url.searchParams.get("state");
      if (
        this.flow?.id !== id ||
        !state ||
        url.username ||
        url.password ||
        url.origin + url.pathname !== issuers.get(profile) ||
        url.searchParams.get("redirect_uri") !== redirect
      )
        throw new Error("Unexpected login URL");
      this.flow.state = state;
      return { id, url: url.href };
    } catch (error) {
      if (this.flow?.id === id) this.close();
      throw error;
    }
  }

  async handle(peer: string, method: string, params: Record<string, unknown>) {
    try {
      if (method === "boxAuth.list") {
        const row = this.db
          .prepare("SELECT value FROM metadata WHERE key='boxLogin'")
          .get();
        return {
          accounts: await this.accounts(),
          selected: modelRefusal(row?.value)
            ? null
            : (decodeAnteModelId(String(row?.value ?? ""))?.credentialName ??
              null),
          // Older phones ignore this and show every provider's sign-in.
          signIn: signInProviders(),
        };
      }
      if (this.writing) throw new Error("Provider change pending");
      if (
        !this.flow &&
        typeof params.name === "string" &&
        (method === "boxAuth.select" || method === "boxAuth.addKey")
      ) {
        this.writing = true;
        try {
          if (method === "boxAuth.select")
            return await this.select(params.name);
          if (typeof params.key !== "string") throw new Error("Missing key");
          return await this.addKey(params.name, params.key);
        } finally {
          this.writing = false;
        }
      }
      if (method === "boxAuth.begin" && typeof params.name === "string")
        return await this.begin(peer, params.name);
      const f = this.flow;
      if (!f || f.peer !== peer || f.id !== params.id || f.submitted)
        throw new Error("Unknown flow");
      if (method === "boxAuth.cancel") {
        this.close();
        return {};
      }
      if (
        method !== "boxAuth.finish" ||
        typeof params.callback !== "string" ||
        params.callback.length > 8192 ||
        /\s/.test(params.callback)
      )
        throw new Error("Invalid reply");
      const url = new URL(params.callback);
      if (
        url.origin + url.pathname !== f.redirect ||
        url.username ||
        url.password ||
        url.hash ||
        !f.state ||
        url.searchParams.get("state") !== f.state ||
        url.searchParams.getAll("state").length !== 1 ||
        !url.searchParams.get("code") ||
        url.searchParams.getAll("code").length !== 1
      )
        throw new BoxRefusal("That address is not the answer to this sign-in. Copy the whole address of the last page.");
      f.submitted = true;
      f.child.stdin!.end(`${url.href}\n`);
      try {
        const ok = await within(8000, f.done, "The provider did not answer in time. Look whether the account is listed. If not, sign in again.");
        if (!ok || this.flow !== f) throw new BoxRefusal("The sign-in did not work. Start it again.");
        return await this.select(f.name);
      } finally {
        if (this.flow === f) this.close();
      }
    } catch (error) {
      if (error instanceof BoxRefusal) throw error;
      throw new Error("Could not complete Ante sign-in");
    }
  }
}

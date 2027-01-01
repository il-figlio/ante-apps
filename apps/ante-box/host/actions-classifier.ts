// Classifies a command as push-class, delete-class or safe (REMOTE_MACHINES_SPEC.md 2.6).
// Pure. The shim layer is advisory; this table decides what needs a host-run approval.
export type ActionClass = "safe" | "push" | "delete";
export type Classification = { class: ActionClass; tool: string; summary: string };

const WRAPPERS = new Set(["env", "command", "exec", "nice", "nohup", "time", "sudo", "doas", "setsid", "stdbuf", "builtin"]);
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh"]);
const TOOLS = ["git", "gh", "vercel", "wrangler", "docker", "npm", "pnpm", "yarn", "terraform", "tofu"];
const rank = { safe: 0, push: 1, delete: 2 } as const;

/** Shell-ish tokenizer; null when quotes are unbalanced. */
export function tokenize(text: string): string[][] | null {
  const segments: string[][] = [];
  let cur: string[] = [];
  let word = "";
  let has = false;
  let quote: string | null = null;
  const endWord = () => { if (has) cur.push(word); word = ""; has = false; };
  const endSeg = () => { endWord(); if (cur.length) segments.push(cur); cur = []; };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === quote) quote = null;
      else if (c === "\\" && quote === '"' && i + 1 < text.length) word += text[++i];
      else word += c;
      continue;
    }
    if (c === "'" || c === '"') { quote = c; has = true; }
    else if (c === "\\" && i + 1 < text.length) { word += text[++i]; has = true; }
    else if (/\s/.test(c) && c !== "\n") endWord();
    else if (c === "\n" || c === ";" || c === "|" || c === "&" || c === "(" || c === ")" || c === "`") endSeg();
    else if (c === "$" && text[i + 1] === "(") { endSeg(); i++; }
    else { word += c; has = true; }
  }
  if (quote) return null;
  endSeg();
  return segments;
}

const base = (p: string) => p.split("/").pop() ?? p;
const isAssign = (t: string) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(t);
const mk = (cls: ActionClass, tool: string, summary: string): Classification => ({ class: cls, tool, summary });

function gitCommand(args: string[]): Classification {
  let i = 0;
  while (i < args.length && args[i].startsWith("-")) {
    // Global options that take a value.
    i += ["-c", "-C", "--exec-path", "--git-dir", "--work-tree", "--namespace"].includes(args[i]) ? 2 : 1;
  }
  if (args[i] !== "push") return mk("safe", "git", "");
  const rest = args.slice(i + 1);
  const del = rest.some((a) => a === "--delete" || a === "-d" || /^:[^:]/.test(a) || a === "--mirror" || /^--prune/.test(a));
  return del ? mk("delete", "git", "Deletes remote refs with git push") : mk("push", "git", "Pushes to a Git remote");
}

function ghCommand(args: string[]): Classification {
  const a = args.filter((x) => !x.startsWith("-"));
  const [g, s] = a;
  if (g === "repo" && s === "delete") return mk("delete", "gh", "Deletes a GitHub repository");
  if (g === "release" && s === "delete") return mk("delete", "gh", "Deletes a GitHub release");
  if (g === "pr" && ["create", "merge"].includes(s)) return mk("push", "gh", `gh pr ${s}`);
  if (g === "release" && s === "create") return mk("push", "gh", "Creates a GitHub release");
  if (g === "workflow" && s === "run") return mk("push", "gh", "Runs a GitHub workflow");
  if (g === "secret" && s === "set") return mk("push", "gh", "Sets a GitHub secret");
  if (g === "api") {
    const m = args.findIndex((x) => x === "-X" || x === "--method");
    const method = (m >= 0 ? args[m + 1] : args.find((x) => /^--method=/.test(x))?.slice(9) ?? "").toUpperCase();
    if (method === "DELETE") return mk("delete", "gh", "Sends a DELETE through the GitHub API");
    if (["POST", "PUT", "PATCH"].includes(method)) return mk("push", "gh", `Sends ${method} through the GitHub API`);
  }
  return mk("safe", "gh", "");
}

function vercelCommand(args: string[]): Classification {
  const a = args.filter((x) => !x.startsWith("-"));
  const [g, s] = a;
  if (g === "remove" || g === "rm" || (g === "project" && ["rm", "remove"].includes(s)))
    return mk("delete", "vercel", "Removes a Vercel deployment or project");
  if (g === "env" && ["add", "rm", "remove"].includes(s)) return mk("push", "vercel", "Changes Vercel environment variables");
  const SAFE = ["dev", "build", "ls", "list", "whoami", "inspect", "logs", "login", "logout", "link", "pull", "help", "env", "domains", "teams", "switch", "bisect", "curl", "git", "init"];
  // Anything else (no subcommand, a directory, deploy, promote, rollback, alias) deploys or changes a deployment.
  return g && SAFE.includes(g) ? mk("safe", "vercel", "") : mk("push", "vercel", "Deploys to Vercel");
}

function wranglerCommand(args: string[]): Classification {
  const a = args.filter((x) => !x.startsWith("-"));
  const [g, s, t] = a;
  const remote = args.includes("--remote");
  if (g === "delete") return mk("delete", "wrangler", "Deletes a Worker");
  if (g === "d1" && s === "delete") return mk("delete", "wrangler", "Deletes a D1 database");
  if (g === "r2" && s === "bucket" && t === "delete") return mk("delete", "wrangler", "Deletes an R2 bucket");
  if (g === "r2" && s === "object" && t === "delete") return mk("delete", "wrangler", "Deletes an R2 object");
  if (g === "deploy" || g === "publish" || (g === "pages" && s === "deploy")) return mk("push", "wrangler", "Deploys to Cloudflare");
  if (g === "secret" && s === "put") return mk("push", "wrangler", "Sets a Cloudflare secret");
  if (g === "d1" && ["migrations", "execute"].includes(s) && remote) return mk("push", "wrangler", "Changes a remote D1 database");
  if (g === "r2" && s === "object" && t === "put") return mk("push", "wrangler", "Writes an R2 object");
  return mk("safe", "wrangler", "");
}

function classifyCommand(argv: string[]): Classification {
  let i = 0;
  while (i < argv.length) {
    const t = argv[i];
    if (isAssign(t)) { i++; continue; }
    if (WRAPPERS.has(base(t))) {
      i++;
      while (i < argv.length && (argv[i].startsWith("-") || isAssign(argv[i]) || /^\d+$/.test(argv[i]))) i++;
      continue;
    }
    break;
  }
  const cmd = argv[i];
  if (!cmd) return mk("safe", "", "");
  const name = base(cmd);
  const args = argv.slice(i + 1);
  if (SHELLS.has(name)) {
    const c = args.findIndex((x) => /^-[a-z]*c[a-z]*$/.test(x));
    if (c >= 0 && args[c + 1] !== undefined) return classifyShell(args[c + 1]);
    return mk("safe", name, "");
  }
  if (name === "eval") return classifyShell(args.join(" "));
  if (name === "xargs") return classifyCommand(args.filter((x, k) => !(x.startsWith("-") && k === 0)));
  switch (name) {
    case "git": return gitCommand(args);
    case "gh": return ghCommand(args);
    case "vercel": return vercelCommand(args);
    case "wrangler": case "wrangler2": return wranglerCommand(args);
    case "docker": return args.find((x) => !x.startsWith("-")) === "push" ? mk("push", "docker", "Pushes an image to a registry") : mk("safe", "docker", "");
    case "npm": case "pnpm": case "yarn": {
      const s = args.filter((x) => !x.startsWith("-"));
      const sub = name === "yarn" && s[0] === "npm" ? s[1] : s[0];
      if (sub === "unpublish") return mk("delete", name, "Unpublishes a package");
      if (sub === "publish") return mk("push", name, "Publishes a package");
      return mk("safe", name, "");
    }
    case "terraform": case "tofu": {
      const s = args.find((x) => !x.startsWith("-"));
      if (s === "destroy") return mk("delete", name, "Destroys infrastructure");
      if (s === "apply") return mk("push", name, "Applies infrastructure changes");
      return mk("safe", name, "");
    }
  }
  return mk("safe", name, "");
}

/** Classifies a shell string; fails closed (push) when it cannot be parsed but names a tool. */
export function classifyShell(text: string): Classification {
  const segs = tokenize(text);
  if (!segs) {
    return TOOLS.some((t) => new RegExp(`\\b${t}\\b`).test(text)) ? mk("push", "shell", "Unparseable command naming a guarded tool") : mk("safe", "shell", "");
  }
  let worst = mk("safe", "", "");
  for (const seg of segs) {
    const c = classifyCommand(seg);
    if (rank[c.class] > rank[worst.class]) worst = c;
  }
  return worst;
}

export const classifyArgv = (argv: string[]): Classification => classifyCommand(argv);

/** Redacts values that follow flags which carry secrets. */
export function redactArgv(argv: string[]): string[] {
  const secret = /^--?(?:body|token|password|secret|value|key|p)$/i;
  return argv.map((a, i) => (i > 0 && secret.test(argv[i - 1]) ? "<redacted>" : /^--(?:body|token|password)=/.test(a) ? a.replace(/=.*/, "=<redacted>") : a));
}

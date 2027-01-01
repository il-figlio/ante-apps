// Open-source notices for the iOS app: the helpers behind collect-notices.mjs.
// Dependency-free (Node built-ins only). Pure where it can be: file system access takes explicit paths.
//
// The generated tree (`notices/`, git-ignored, added to the app by plugins/with-notices.js):
//   inventory.json        one record per package: ecosystem, name, version, licence, the texts it ships under
//   NOTICES.txt           the same, readable: every distinct text once, then who uses it
//   texts/<sha256>        each distinct licence text, named by its own hash
//   project/*             the app's own notices, verbatim
//   rust/*                the Rust toolchain's COPYRIGHT-library.html and its licenses/ folder, verbatim
import upstream from "../licenses/upstream.json" with { type: "json" };
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";

export const SCHEMA = 1;
export const NOTICES_DIR = "notices";
export const MAX_TEXT_BYTES = 2 * 1024 * 1024;

export const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const posix = (p) => p.split(sep).join("/");

// ---------------------------------------------------------------- licence files

const CODE_EXT = /\.(m?js|cjs|jsx|tsx?|json|map|rs|py|sh|css|toml|ya?ml|c|h|hpp|cc|cpp|s|pl|rb|swift|kt|java|lock)$/i;
const LICENSE_NAME = /^(licen[cs]e|licen[cs]ing|copying|copyright|notice|unlicense)($|[-_.\s])/i;
const SKIP_DIRS = /^(target|\.git|node_modules|tests?|__tests__|benches|examples?|docs?)$/i;

export const isLicenseFile = (name) => LICENSE_NAME.test(name) && !CODE_EXT.test(name);

/** Licence-named files under `dir`, as sorted relative posix paths. `maxDepth` 0 is the folder itself. */
export function findLicenseFiles(dir, maxDepth = 0) {
  const out = [];
  const walk = (current, depth) => {
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) {
        if (depth < maxDepth && !SKIP_DIRS.test(entry.name)) walk(path, depth + 1);
      } else if (entry.isFile() && isLicenseFile(entry.name) && statSync(path).size <= MAX_TEXT_BYTES) {
        out.push(posix(relative(dir, path)));
      }
    }
  };
  walk(dir, 0);
  return out.sort();
}

// ---------------------------------------------------------------- licence expressions

const REVIEW = /(^|[^A-Za-z])(A|L)?GPL|MPL|EPL|CDDL|SSPL|CC-BY-(NC|SA)|UNKNOWN|UNLICENSED|SEE LICENSE|CUSTOM/i;

/** True when no alternative of the SPDX expression is clearly permissive: a person should read it. */
export function needsReview(spdx) {
  if (!spdx) return true;
  const alternatives = spdx.replace(/[()]/g, "").split(/\s+OR\s+/i);
  return alternatives.every((alt) => REVIEW.test(alt));
}

// ---------------------------------------------------------------- npm

/**
 * The production closure of the app's lockfile that is installed here: everything not `dev`, minus
 * platform-specific binaries (`os`/`cpu`: host build tools, never in the app) and absent optional ones.
 * A superset of what Metro bundles; it is not a bundle graph.
 */
export function listJsPackages(appRoot) {
  const lock = JSON.parse(readFileSync(join(appRoot, "package-lock.json"), "utf8"));
  const packages = [];
  const excluded = { dev: 0, platform: 0, absentOptional: 0 };
  for (const [key, entry] of Object.entries(lock.packages ?? {})) {
    if (!key || entry.link) continue;
    if (entry.dev) {
      excluded.dev += 1;
      continue;
    }
    if (entry.os || entry.cpu) {
      excluded.platform += 1;
      continue;
    }
    const dir = join(appRoot, key);
    const manifest = join(dir, "package.json");
    if (!existsSync(manifest)) {
      if (entry.optional || entry.devOptional) {
        excluded.absentOptional += 1;
        continue;
      }
      throw new Error(`${key} is in the lockfile but not installed: run npm ci first`);
    }
    const pkg = JSON.parse(readFileSync(manifest, "utf8"));
    const license = entry.license ?? (typeof pkg.license === "string" ? pkg.license : pkg.license?.type) ?? null;
    const repository = typeof pkg.repository === "string" ? pkg.repository : pkg.repository?.url;
    packages.push({
      ecosystem: "js",
      name: pkg.name,
      version: pkg.version,
      path: key,
      dir,
      license,
      source: entry.resolved ?? null,
      integrity: entry.integrity ?? null,
      repository: repository ?? null,
      repositoryDirectory: pkg.repository?.directory ?? null,
    });
  }
  packages.sort((a, b) => (a.path < b.path ? -1 : 1));
  return { packages, excluded };
}

// ---------------------------------------------------------------- cargo

/** Keep opening // blocks across blank lines, stopping before a separate Rust doc block. */
export function leadingComment(text) {
  const lines = text.split(/\r?\n/);
  let end = 0;
  for (const [i, line] of lines.entries()) {
    if (!line.trim()) continue;
    if (!line.startsWith("//") || (i > end && /^\/\/[!/]/.test(line))) break;
    end = i + 1;
  }
  return lines.slice(0, end).join("\n");
}

/** `cargo tree --prefix none --format '{p}|{l}|{r}'` into unique packages; the local crate has `local: true`. */
export function parseCargoTree(text) {
  const seen = new Map();
  for (const raw of text.split("\n")) {
    const line = raw.replace(/\s\(\*\)$/, "").replace(/\s\(\*\)\|/, "|");
    const m = /^(\S+) v(\S+?)(?: \(([^)]*)\))?\|(.*?)\|(.*)$/.exec(line.trim());
    if (!m) continue;
    const [, name, version, extra, license, repository] = m;
    const local = !!extra && extra.startsWith("/");
    if (extra === "proc-macro") continue;
    seen.set(`${name}@${version}`, { name, version, license: license.trim() || null, repository: repository.trim() || null, local });
  }
  return [...seen.values()].sort((a, b) => (a.name + a.version < b.name + b.version ? -1 : 1));
}

/** Cargo.lock's `[[package]]` blocks: `name@version` to `{ source, checksum }`. */
export function parseCargoLock(text) {
  const out = new Map();
  for (const block of text.split(/^\[\[package\]\]\s*$/m).slice(1)) {
    const field = (key) => new RegExp(`^${key} = "([^"]*)"`, "m").exec(block)?.[1];
    const name = field("name");
    const version = field("version");
    if (name && version) out.set(`${name}@${version}`, { source: field("source") ?? null, checksum: field("checksum") ?? null });
  }
  return out;
}

// ---------------------------------------------------------------- cocoapods

/** Podfile.lock: root pods with versions, their external sources (`:path` / `:podspec`), and trunk-resolved pods. */
export function parsePodfileLock(text) {
  const sections = {};
  let current = null;
  for (const line of text.split("\n")) {
    if (/^[A-Z][A-Z ]+:$/.test(line)) {
      current = line.slice(0, -1);
      sections[current] = [];
    } else if (current) sections[current].push(line);
  }
  const unquote = (s) => s.trim().replace(/^"(.*)"$/, "$1").replace(/^'(.*)'$/, "$1");
  const roots = new Map();
  for (const line of sections.PODS ?? []) {
    const m = /^  - (.+?):?$/.exec(line);
    const spec = m && /^([^ (]+) \(([^)]+)\)$/.exec(unquote(m[1]));
    if (spec) {
      const root = spec[1].split("/")[0];
      if (!roots.has(root)) roots.set(root, spec[2]);
    }
  }
  const external = {};
  let name = null;
  for (const line of sections["EXTERNAL SOURCES"] ?? []) {
    let m;
    if ((m = /^  (\S.*):$/.exec(line))) {
      name = unquote(m[1]);
      external[name] = {};
    } else if (name && (m = /^    :(\w+): (.*)$/.exec(line))) external[name][m[1]] = unquote(m[2]);
  }
  const trunk = [];
  for (const line of sections["SPEC REPOS"] ?? []) {
    const m = /^    - (.+)$/.exec(line);
    if (m) trunk.push(unquote(m[1]).split("/")[0]);
  }
  return { roots, external, trunk };
}

/** The npm package (or the app itself) a pod's source folder belongs to, by walking up to a package.json. */
export function packageOfPath(start, stopAt) {
  let dir = start;
  while (dir.startsWith(stopAt)) {
    const manifest = join(dir, "package.json");
    if (existsSync(manifest)) {
      const pkg = JSON.parse(readFileSync(manifest, "utf8"));
      return { name: pkg.name, version: pkg.version, dir };
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

// ---------------------------------------------------------------- the notices tree

/** relative path to sha256 for every file under `dir`. */
export function hashTree(dir) {
  const out = {};
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) out[posix(relative(dir, path))] = sha256(readFileSync(path));
    }
  };
  if (existsSync(dir)) walk(dir);
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => (a < b ? -1 : 1)));
}

/** One hash for a whole tree: its sorted `path<NUL>sha256` lines. */
export function treeDigest(files) {
  return sha256(
    Object.entries(files)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([path, hash]) => `${path}\0${hash}\n`)
      .join(""),
  );
}

/** What differs between two trees: files missing from `actual`, extra in it, or with other content. */
export function diffTrees(expected, actual) {
  const missing = Object.keys(expected).filter((path) => !(path in actual));
  const extra = Object.keys(actual).filter((path) => !(path in expected));
  const changed = Object.keys(expected).filter((path) => path in actual && actual[path] !== expected[path]);
  return { missing, extra, changed, same: !missing.length && !extra.length && !changed.length };
}

/**
 * Whether a notices folder is self-consistent: the inventory parses, every text it names exists under
 * its own hash, every package line and text appears in NOTICES.txt, and every listed file is there.
 * Returns a list of problems (empty when it is sound) and a summary.
 */
export function checkNoticesTree(dir) {
  const problems = [];
  const read = (rel) => {
    try {
      return readFileSync(join(dir, rel));
    } catch {
      problems.push(`${rel} is missing`);
      return null;
    }
  };
  const raw = read("inventory.json");
  const index = read("NOTICES.txt")?.toString("utf8") ?? "";
  if (!raw) return { problems, summary: null };
  let inventory;
  try {
    inventory = JSON.parse(raw.toString("utf8"));
  } catch {
    return { problems: [...problems, "inventory.json is not JSON"], summary: null };
  }
  if (inventory.schema !== SCHEMA) problems.push(`inventory.json schema is ${inventory.schema}, expected ${SCHEMA}`);
  const hashes = new Set();
  for (const pkg of inventory.packages ?? []) {
    if (!index.includes(`${pkg.name}@${pkg.version}`)) problems.push(`NOTICES.txt does not list ${pkg.id}`);
    for (const text of pkg.texts ?? []) hashes.add(text.sha256);
  }
  for (const hash of hashes) {
    const body = read(`texts/${hash}`);
    if (body && sha256(body) !== hash) problems.push(`texts/${hash} does not hash to its name`);
    if (!index.includes(`sha256:${hash}`)) problems.push(`NOTICES.txt does not carry text ${hash}`);
  }
  for (const [rel, hash] of Object.entries(inventory.files ?? {})) {
    const body = read(rel);
    if (body && sha256(body) !== hash) problems.push(`${rel} does not match the inventory`);
  }
  const ecosystems = {};
  for (const pkg of inventory.packages ?? []) ecosystems[pkg.ecosystem] = (ecosystems[pkg.ecosystem] ?? 0) + 1;
  return {
    problems,
    summary: { packages: (inventory.packages ?? []).length, ecosystems, texts: hashes.size, files: Object.keys(inventory.files ?? {}).length },
  };
}

// ---------------------------------------------------------------- rendering

/** NOTICES.txt: each distinct text once, headed by its hash and the packages that use it. */
export function renderNotices({ app, packages, texts }) {
  const out = [];
  out.push(`${app.name} ${app.version}: open-source notices`);
  out.push("");
  out.push(
    "This file lists the packages in the reviewed inventories (JavaScript, CocoaPods, Rust, and the app's own notices) and the licence " +
      "texts that come with them. It does not cover assets or anything those inventories do not reach. Each distinct text appears once, " +
      "below, followed by the packages it covers. The inventory.json beside it has the same data.",
  );
  out.push("");
  const byText = new Map();
  for (const pkg of packages) {
    for (const text of pkg.texts ?? []) {
      if (!byText.has(text.sha256)) byText.set(text.sha256, []);
      byText.get(text.sha256).push(pkg);
    }
  }
  const noText = packages.filter((pkg) => !(pkg.texts ?? []).length);
  const rule = "=".repeat(78);
  for (const [hash, users] of [...byText].sort(([a], [b]) => (a < b ? -1 : 1))) {
    out.push(rule, `sha256:${hash}`, rule, "", "Applies to:");
    const unique = [...new Map(users.map((pkg) => [pkg.id, pkg])).values()].sort((a, b) => (a.id < b.id ? -1 : 1));
    for (const pkg of unique) out.push(`  ${pkg.name}@${pkg.version}  [${pkg.ecosystem}${pkg.license ? `, ${pkg.license}` : ""}]`);
    out.push("", texts.get(hash).toString("utf8").replace(/\r\n/g, "\n").trimEnd(), "");
  }
  if (noText.length) {
    out.push(rule, "Entries without a separate text", rule, "");
    for (const pkg of noText) {
      out.push(`  ${pkg.name}@${pkg.version}  [${pkg.ecosystem}${pkg.license ? `, ${pkg.license}` : ""}]`);
      if (pkg.note) out.push(`      ${pkg.note}`);
      if (pkg.files?.length) out.push(`      see: ${pkg.files.join(", ")}`);
    }
    out.push("");
  }
  return `${out.join("\n")}\n`;
}

// ---------------------------------------------------------------- the shipped app

/** What every release must carry, whatever else changes: the two MIT notices and the Rust standard library's. */
export const REQUIRED_SHIPPED = [
  ["project/LICENSE", /Copyright \(c\) 2026 Nick/],
  ["project/LICENSE-EXPO-TEMPLATE", /Copyright \(c\) 2015-present 650 Industries/],
  ["project/LICENSE-ANTE-ROOT", /Apache License/],
  ["project/NOTICE.md", new RegExp(upstream.name)],
  ["rust/COPYRIGHT-library.html", /./],
];
export const REQUIRED_ECOSYSTEMS = ["js", "rust", "pods", "project"];

/**
 * Whether an app folder (`Payload/<name>.app`, or a copy of it) carries the notices that `expected` (the source
 * notices folder) holds: the same files with the same bytes, a sound inventory, both stages (pre and pods) run,
 * every ecosystem present and the required notices in place. Never throws on a bad folder: returns problems.
 */
export function verifyShippedNotices(appDir, expected) {
  const problems = [];
  const shipped = join(appDir, "notices");
  if (!existsSync(shipped)) return { ok: false, problems: [`${shipped} is not in the app`], evidence: null };
  const want = hashTree(expected);
  const got = hashTree(shipped);
  const diff = diffTrees(want, got);
  for (const [label, list] of [["missing from the app", diff.missing], ["not in the generated folder", diff.extra], ["different in the app", diff.changed]]) {
    if (list.length) problems.push(`${list.length} file(s) ${label}: ${list.slice(0, 5).join(", ")}${list.length > 5 ? ", ..." : ""}`);
  }
  const check = checkNoticesTree(shipped);
  problems.push(...check.problems.map((p) => `in the app: ${p}`));
  let inventory = null;
  try {
    inventory = JSON.parse(readFileSync(join(shipped, "inventory.json"), "utf8"));
  } catch {}
  if (inventory) {
    for (const stage of ["pre", "pods"]) if (!inventory.stages?.includes(stage)) problems.push(`inventory.json lacks the ${stage} stage`);
    for (const ecosystem of REQUIRED_ECOSYSTEMS) if (!inventory.packages?.some((p) => p.ecosystem === ecosystem)) problems.push(`inventory.json has no ${ecosystem} records`);
    const unreviewed = (inventory.packages ?? []).filter((p) => !(p.texts ?? []).length && !(p.files ?? []).length && !p.note);
    if (unreviewed.length) problems.push(`${unreviewed.length} record(s) have neither a text nor a note: ${unreviewed.slice(0, 3).map((p) => p.id).join(", ")}`);
  }
  for (const [path, pattern] of REQUIRED_SHIPPED) {
    const file = join(shipped, path);
    if (!existsSync(file)) problems.push(`${path} is not in the app`);
    else if (!pattern.test(readFileSync(file, "utf8"))) problems.push(`${path} does not say what it must`);
  }
  const evidence = inventory && {
    inventorySha256: got["inventory.json"] ?? null,
    treeDigest: treeDigest(got),
    packages: inventory.packages.length,
    ecosystems: check.summary?.ecosystems ?? {},
    texts: check.summary?.texts ?? 0,
    files: Object.keys(got).length,
  };
  return { ok: problems.length === 0, problems, evidence };
}

/** Unzips an .ipa into a fresh folder, checks its one .app with verifyShippedNotices, and removes the folder. */
export function verifyIpaNotices(ipa, expected) {
  const dir = mkdtempSync(join(tmpdir(), "ante-ipa-"));
  try {
    const res = spawnSync("unzip", ["-q", "-o", ipa, "-d", dir], { encoding: "utf8" });
    if (res.status !== 0) return { ok: false, problems: [`could not unzip ${ipa}: ${(res.stderr || res.stdout || "").trim().slice(0, 200)}`], evidence: null };
    const payload = join(dir, "Payload");
    const apps = existsSync(payload) ? readdirSync(payload).filter((name) => name.endsWith(".app")) : [];
    if (apps.length !== 1) return { ok: false, problems: [`expected one .app in Payload, found ${apps.length}`], evidence: null };
    return { ...verifyShippedNotices(join(payload, apps[0]), expected), app: apps[0] };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------- what Metro bundles

/** Package names that appear in a Metro source map's `sources` (the innermost `node_modules/<package>` of each path). */
export function bundledPackages(sourceMap) {
  const names = new Set();
  for (const source of sourceMap.sources ?? []) {
    const m = /^.*node_modules\/((?:@[^/]+\/)?[^/]+)/.exec(source);
    if (m) names.add(m[1]);
  }
  return [...names].sort();
}

/**
 * Checks an inventory against the packages Metro bundled: every bundled package has a record with a licence text,
 * and no package the inventory marks build-only (`build-time-only`) is in the bundle. Pure.
 */
export function checkBundle(bundled, inventory) {
  const byName = new Map();
  for (const pkg of inventory.packages ?? []) {
    if (pkg.ecosystem !== "js") continue;
    if (!byName.has(pkg.name)) byName.set(pkg.name, []);
    byName.get(pkg.name).push(pkg);
  }
  const missing = bundled.filter((name) => !byName.has(name));
  const withoutText = bundled.filter((name) => byName.has(name) && byName.get(name).every((pkg) => !(pkg.texts ?? []).length));
  const buildOnlyBundled = bundled.filter((name) => byName.get(name)?.some((pkg) => pkg.flags?.includes("build-time-only")));
  const flagged = bundled.filter((name) => byName.get(name)?.some((pkg) => pkg.flags?.length));
  return { missing, withoutText, buildOnlyBundled, flagged, ok: !missing.length && !withoutText.length && !buildOnlyBundled.length };
}

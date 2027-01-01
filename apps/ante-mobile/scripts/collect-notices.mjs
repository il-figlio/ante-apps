#!/usr/bin/env node
// Builds apps/ante-mobile/notices/ (git-ignored): the open-source notices the iOS app ships.
//
//   node scripts/collect-notices.mjs --stage pre     JS packages, the iOS Rust link library, the Rust toolchain, project notices
//   node scripts/collect-notices.mjs --stage pods    CocoaPods: run it after `expo prebuild` has resolved them
//   node scripts/collect-notices.mjs                 both, in that order (needs ios/)
//   node scripts/collect-notices.mjs --verify [dir]  check a notices folder is self-consistent
//
//   --out <dir>   default apps/ante-mobile/notices        --offline   do not `cargo fetch`
//
// It fails, rather than skipping, when a package has no licence text and no pinned supplement, when a
// downloaded crate does not match Cargo.lock's checksum, or when a pod cannot be traced to a source.
import upstream from "../licenses/upstream.json" with { type: "json" };
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  NOTICES_DIR, SCHEMA, checkNoticesTree, findLicenseFiles, hashTree, leadingComment, listJsPackages, needsReview, packageOfPath,
  parseCargoLock, parseCargoTree, parsePodfileLock, renderNotices, sha256,
} from "./notices-lib.mjs";

const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const desktopRoot = resolve(appRoot, "../ante-desktop");
const repoRoot = resolve(appRoot, "../..");
export const IOS_RUST_TARGET = "aarch64-apple-ios";
export const IOS_RUST_PACKAGE = "ante-desktop-mobile-link";
export const DISPLAY_NAME = "Ante Mobile";

const rel = (path) => relative(repoRoot, path).split("\\").join("/");
const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));

// ---------------------------------------------------------------- texts

/** Distinct licence texts by hash, with the names they were found under. */
class TextStore {
  constructor() {
    this.texts = new Map();
  }
  add(buffer) {
    const hash = sha256(buffer);
    if (!this.texts.has(hash)) this.texts.set(hash, buffer);
    return hash;
  }
}

const FAMILIES = [
  ["Apache-2.0", /Apache License[\s\S]{0,40}Version 2\.0/i],
  ["MPL-2.0", /Mozilla Public License/i],
  ["BSL-1.0", /Boost Software License/i],
  ["Unlicense", /free and unencumbered software/i],
  ["ISC", /Permission to use, copy, modify, and\/or distribute this software for any purpose/i],
  ["BSD", /Redistribution and use in source and binary forms/i],
  ["MIT", /Permission is hereby granted, free of charge/i],
];
/** A rough read of which family a text is, to catch a package whose declared licence and text disagree. */
export function detectFamily(text) {
  return FAMILIES.find(([, pattern]) => pattern.test(text))?.[0] ?? null;
}
const declares = (spdx, family) => {
  if (!spdx || !family) return true;
  if (family === "BSD") return /BSD/i.test(spdx);
  return spdx.toUpperCase().includes(family.toUpperCase()) || (family === "ISC" && /0BSD/i.test(spdx));
};

// ---------------------------------------------------------------- supplements

/** licenses/supplements.json and the texts it names, each checked against its own hash. */
export function loadSupplements(root = appRoot) {
  const dir = join(root, "licenses");
  const file = join(dir, "supplements.json");
  const empty = { npm: {}, npmAdditional: {}, prebuilt: {}, pins: {}, texts: new Map() };
  if (!existsSync(file)) return empty;
  const data = readJson(file);
  const texts = new Map();
  for (const hash of Object.keys(data.texts ?? {})) {
    const path = join(dir, "supplements", `${hash}.txt`);
    if (!existsSync(path)) throw new Error(`licenses/supplements/${hash}.txt is missing`);
    const body = readFileSync(path);
    if (sha256(body) !== hash) throw new Error(`licenses/supplements/${hash}.txt does not hash to its name`);
    texts.set(hash, body);
  }
  return { npm: data.npm ?? {}, npmAdditional: data.npmAdditional ?? {}, prebuilt: data.prebuilt ?? {}, pins: data.pins ?? {}, texts };
}

/** What a pinned text is called in the inventory: its path, repository, ref and the commit that ref resolved to. */
function pinnedText(supplements, pinKey, hash) {
  const pin = (supplements.pins[pinKey] ?? []).find((p) => p.sha256 === hash);
  if (!pin) throw new Error(`licenses/supplements.json has no provenance for ${pinKey} text ${hash}`);
  return { name: `${pin.path} (${pin.repo}@${pin.ref}, ${pin.commit.slice(0, 12)})`, sha256: hash, via: "supplement", refKind: pin.refKind };
}
/** Reference kinds that tie a text to the very version in use (its release tag, or the commit it was published from). */
const CLEAN_KINDS = ["tag", "gitHead"];

// ---------------------------------------------------------------- JS

/** The License section of a package's README, when it holds a recognisable licence text; else null. */
export function readmeLicenseSection(dir) {
  const readme = readdirSync(dir).find((name) => /^readme(\.md|\.markdown)?$/i.test(name));
  if (!readme) return null;
  const lines = readFileSync(join(dir, readme), "utf8").replace(/\r\n/g, "\n").split("\n");
  const start = lines.findIndex((line) => /^#{1,6}\s*licen[cs]e\b/i.test(line));
  if (start < 0) return null;
  const level = /^#+/.exec(lines[start])[0].length;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    const heading = /^(#+)\s/.exec(lines[i]);
    if (heading && heading[1].length <= level) {
      end = i;
      break;
    }
  }
  const section = lines.slice(start + 1, end).join("\n").trim();
  return detectFamily(section) ? section : null;
}

export function collectJs({ root = appRoot, supplements, store, sources = readJson(join(root, "licenses/sources.json")) }) {
  const { packages, excluded } = listJsPackages(root);
  const records = new Map();
  const missing = [];
  for (const pkg of packages) {
    const id = `js:${pkg.name}@${pkg.version}`;
    if (records.has(id)) continue;
    const texts = [];
    for (const name of findLicenseFiles(pkg.dir, 0)) {
      texts.push({ name, sha256: store.add(readFileSync(join(pkg.dir, name))), via: "package" });
    }
    const key = `${pkg.name}@${pkg.version}`;
    // Licences kept in a subfolder of the package (a bundled third-party tree), named in sources.json.
    for (const name of sources.npmNestedLicenses?.[pkg.name] ?? []) {
      const file = join(pkg.dir, name);
      if (!existsSync(file)) throw new Error(`${key}: ${name} is named in licenses/sources.json but is not in the package`);
      texts.push({ name, sha256: store.add(readFileSync(file)), via: "package" });
    }
    if (!texts.length && sources.npmReadmeLicense?.[pkg.name]) {
      const section = readmeLicenseSection(pkg.dir);
      if (!section) throw new Error(`${key}: no licence text in its README License section`);
      texts.push({ name: "README License section", sha256: store.add(Buffer.from(`${section}\n`)), via: "readme" });
    }
    if (!texts.length) {
      const pinned = supplements.npm[key] ?? [];
      for (const hash of pinned) {
        store.add(supplements.texts.get(hash));
        texts.push(pinnedText(supplements, `npm:${key}`, hash));
      }
      if (!pinned.length) missing.push(`${key} (${pkg.license ?? "no licence field"})`);
    }
    for (const hash of supplements.npmAdditional[key] ?? []) {
      store.add(supplements.texts.get(hash));
      texts.push(pinnedText(supplements, `additional:${key}`, hash));
    }
    const flags = [];
    const buildOnly = sources.npmBuildOnly?.[pkg.name];
    const note = [buildOnly && `Ships no code in the app. ${buildOnly.evidence}`, sources.npmNotes?.[pkg.name]].filter(Boolean).join(" ") || undefined;
    if (buildOnly) flags.push("build-time-only");
    if (sources.npmNotes?.[pkg.name]) flags.push("review-note");
    if (needsReview(pkg.license)) flags.push("review-licence");
    // A text from another release's tag or an untagged commit is the repository's, not proof of this version's own notice.
    const loose = [...new Set(texts.filter((t) => t.refKind && !CLEAN_KINDS.includes(t.refKind)).map((t) => t.refKind))];
    if (loose.length) flags.push(`text-from-${loose.join("+")}`);
    const families = texts.map((t) => detectFamily(store.texts.get(t.sha256)?.toString("utf8") ?? "")).filter(Boolean);
    if (families.length && pkg.license && !families.some((f) => declares(pkg.license, f)))
      flags.push(`text-differs:declared ${pkg.license}, text looks like ${[...new Set(families)].join("/")}`);
    records.set(id, {
      id, ecosystem: "js", name: pkg.name, version: pkg.version, license: pkg.license, source: pkg.source,
      integrity: pkg.integrity, texts, flags, ...(note ? { note } : {}),
    });
  }
  if (missing.length)
    throw new Error(
      `${missing.length} JS package(s) ship no licence text and have no pinned supplement:\n  ${missing.join("\n  ")}\n` +
        "Review and update the pinned licence supplements.",
    );
  return { records: [...records.values()], excluded };
}

// ---------------------------------------------------------------- Rust

function run(cmd, args, options = {}) {
  const res = spawnSync(cmd, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, ...options });
  if (res.status !== 0) throw new Error(`${cmd} ${args.join(" ")} failed (${res.status}): ${(res.stderr || res.stdout || "").trim().slice(0, 600)}`);
  return res.stdout;
}

export function collectRust({ offline = false, store, out, files, toolchain = process.env.RUSTUP_TOOLCHAIN ?? "1.97.1", sources = readJson(join(appRoot, "licenses/sources.json")) }) {
  const env = { ...process.env, RUSTUP_TOOLCHAIN: toolchain };
  const cwd = desktopRoot;
  if (!offline) run("cargo", ["fetch", "--locked", "--target", IOS_RUST_TARGET], { cwd, env });
  // Per package and for iOS only: a workspace-wide closure would mix in the desktop's and the helper's features.
  const tree = run(
    "cargo",
    ["tree", "--locked", "--offline", "--target", IOS_RUST_TARGET, "-p", IOS_RUST_PACKAGE, "-e", "normal,no-proc-macro", "--prefix", "none", "--format", "{p}|{l}|{r}"],
    { cwd, env },
  );
  const crates = parseCargoTree(tree);
  // A pin for a crate version that is no longer linked means the new version's source headers were not read.
  const stale = Object.keys(sources.rustSourceNotices ?? {}).filter((key) => !crates.some((c) => `${c.name}@${c.version}` === key));
  if (stale.length) throw new Error(`licenses/sources.json rustSourceNotices names ${stale.join(", ")}, which the iOS library does not link: review that crate's source headers and update the pins`);
  const lock = parseCargoLock(readFileSync(join(desktopRoot, "Cargo.lock"), "utf8"));
  const cargoHome = process.env.CARGO_HOME ?? join(homedir(), ".cargo");
  const indexes = existsSync(join(cargoHome, "registry/src")) ? readdirSync(join(cargoHome, "registry/src")) : [];
  const records = [];
  for (const crate of crates) {
    const id = `rust:${crate.name}@${crate.version}`;
    if (crate.local) {
      records.push({
        id, ecosystem: "rust", name: crate.name, version: crate.version, license: null,
        source: `path:${rel(join(desktopRoot, "crates/mobile-link"))}`, texts: [], flags: ["no-cargo-licence-field"],
        note:
          "Its Cargo.toml has no licence field. That does not establish that the source has no licence, and no file-level determination was made; " +
          `it is not given one here. Documented provenance: ${upstream.name}-derived and Ante-authored (apps/ante-mobile/PROVENANCE.md and ` +
          "apps/ante-desktop/PROVENANCE.md). The project notices in project/ apply to the app as a whole.",
      });
      continue;
    }
    const entry = lock.get(`${crate.name}@${crate.version}`);
    if (!entry?.source?.startsWith("registry+") || !entry.checksum)
      throw new Error(`${crate.name} ${crate.version}: not a checksummed registry crate in Cargo.lock (${entry?.source ?? "absent"}); the collector handles registry crates only`);
    const index = indexes.find((i) => existsSync(join(cargoHome, "registry/src", i, `${crate.name}-${crate.version}`)));
    if (!index) throw new Error(`${crate.name} ${crate.version} is not in the cargo registry: run without --offline`);
    const archive = join(cargoHome, "registry/cache", index, `${crate.name}-${crate.version}.crate`);
    if (!existsSync(archive)) throw new Error(`${archive} is missing, so ${crate.name} cannot be checked against Cargo.lock`);
    const actual = sha256(readFileSync(archive));
    if (actual !== entry.checksum) throw new Error(`${crate.name} ${crate.version}: archive sha256 ${actual} does not match Cargo.lock ${entry.checksum}`);
    const dir = join(cargoHome, "registry/src", index, `${crate.name}-${crate.version}`);
    const texts = findLicenseFiles(dir, 5).map((name) => ({ name, sha256: store.add(readFileSync(join(dir, name))), via: "package" }));
    // Copyright lines that a crate keeps only in source file headers travel as those headers, from files pinned by hash.
    for (const [path, pinned] of Object.entries(sources.rustSourceNotices?.[`${crate.name}@${crate.version}`] ?? {})) {
      const body = readFileSync(join(dir, path));
      if (sha256(body) !== pinned) throw new Error(`${crate.name} ${crate.version}: ${path} does not match its pin in licenses/sources.json`);
      const header = leadingComment(body.toString("utf8"));
      if (!/copyright/i.test(header)) throw new Error(`${crate.name} ${crate.version}: ${path} opens with no copyright header`);
      texts.push({ name: `${path} (file header)`, sha256: store.add(Buffer.from(`${header}\n`)), via: "package" });
    }
    if (!texts.length) throw new Error(`${crate.name} ${crate.version} ships no licence text (${crate.license ?? "no licence field"}): add a pinned supplement`);
    const flags = [];
    if (!crate.license) flags.push("no-cargo-licence-field");
    else if (needsReview(crate.license)) flags.push("review-licence");
    records.push({
      id, ecosystem: "rust", name: crate.name, version: crate.version, license: crate.license, source: entry.source,
      crateSha256: actual, repository: crate.repository, texts, flags,
    });
  }
  // The standard library is linked into the static library too; the toolchain carries its notices.
  const sysroot = run("rustc", ["--print", "sysroot"], { env }).trim();
  const docs = join(sysroot, "share/doc/rust");
  const copyright = join(docs, "COPYRIGHT-library.html");
  if (!existsSync(copyright)) throw new Error(`${copyright} is missing from the Rust ${toolchain} toolchain`);
  const toolchainFiles = [];
  const put = (from, to) => {
    mkdirSync(dirname(join(out, to)), { recursive: true });
    copyFileSync(from, join(out, to));
    files.add(to);
    toolchainFiles.push(to);
  };
  put(copyright, "rust/COPYRIGHT-library.html");
  const licensesDir = join(docs, "licenses");
  if (existsSync(licensesDir)) for (const name of readdirSync(licensesDir).sort()) put(join(licensesDir, name), `rust/licenses/${name}`);
  records.push({
    id: `rust:rust-std@${toolchain}`, ecosystem: "rust", name: "rust-std", version: toolchain,
    license: "MIT OR Apache-2.0 (and the libraries in COPYRIGHT-library.html)", source: `rustup toolchain ${toolchain}`,
    texts: [], files: toolchainFiles, flags: [], note: "The Rust standard library is statically linked into the app. Its dependencies' licences are in COPYRIGHT-library.html.",
  });
  return { records, crateCount: crates.length };
}

// ---------------------------------------------------------------- project

export function collectProject({ store, out, files, root = appRoot }) {
  const projectFiles = [
    ["LICENSE", join(root, "LICENSE"), `${upstream.name}'s MIT licence, copied verbatim from apps/ante-desktop/LICENSE`],
    ["LICENSE-EXPO-TEMPLATE", join(root, "LICENSE-EXPO-TEMPLATE"), "The Expo app template's MIT licence"],
    ["LICENSE-ANTE-ROOT", join(root, "../../LICENSE"), "The repository's Apache-2.0 licence, which PROVENANCE.md says covers the files Ante added"],
    ["NOTICE.md", join(root, "licenses/NOTICE.md"), "This app's notice"],
  ];
  const texts = {};
  for (const [name, from] of projectFiles) {
    if (!existsSync(from)) throw new Error(`${rel(from)} is missing`);
    mkdirSync(join(out, "project"), { recursive: true });
    copyFileSync(from, join(out, "project", name));
    files.add(`project/${name}`);
    texts[name] = store.add(readFileSync(from));
  }
  const text = (name, via = "project") => ({ name: `project/${name}`, sha256: texts[name], via });
  const { name, version } = readJson(join(root, "package.json"));
  const records = [
    {
      id: `project:${name}@${version}`, ecosystem: "project", name: DISPLAY_NAME, version,
      license: "MIT", source: upstream.source, texts: [text("LICENSE")], flags: [],
    },
    {
      id: "project:expo-app-template@0.0.0", ecosystem: "project", name: "Expo app template", version: "0.0.0", license: "MIT",
      source: `inherited with ${upstream.name}'s mobile/ (650 Industries, Inc.)`, texts: [text("LICENSE-EXPO-TEMPLATE")], flags: [],
    },
    {
      id: "project:ante-authored-files@0.0.0", ecosystem: "project", name: "Files added by Ante", version: "0.0.0", license: "Apache-2.0",
      source: "repository root licence, as PROVENANCE.md states; trademark boundaries in the root LICENSE-EXCEPTIONS.md", texts: [text("LICENSE-ANTE-ROOT")], flags: [],
    },
    {
      id: "project:notice@0.0.0", ecosystem: "project", name: "Notice: marks, artwork and affiliation", version: "0.0.0", license: null,
      source: "licenses/NOTICE.md", texts: [text("NOTICE.md")], flags: [],
    },
  ];
  return { records };
}

// ---------------------------------------------------------------- pods

const SQLITE_HEADER = /^\/\*([\s\S]*?)\*\//;

function checkPrebuiltVersions(root, prebuilt) {
  const podspecs = join(root, "node_modules/react-native/third-party-podspecs");
  const helpers = join(root, "node_modules/react-native/scripts/cocoapods/helpers.rb");
  const pinned = {
    boost: ["boost.podspec", /spec\.version\s*=\s*['"]([^'"]+)['"]/],
    "double-conversion": ["DoubleConversion.podspec", /spec\.version\s*=\s*['"]([^'"]+)['"]/],
    fast_float: ["fast_float.podspec", /spec\.version\s*=\s*['"]([^'"]+)['"]/],
    fmt: ["fmt.podspec", /spec\.version\s*=\s*['"]([^'"]+)['"]/],
    glog: ["glog.podspec", /spec\.version\s*=\s*['"]([^'"]+)['"]/],
  };
  const problems = [];
  for (const [name, entry] of Object.entries(prebuilt)) {
    let actual = null;
    if (pinned[name]) {
      const [file, pattern] = pinned[name];
      actual = pattern.exec(readFileSync(join(podspecs, file), "utf8"))?.[1] ?? null;
    } else if (name === "folly") actual = /@@folly_config = \{\s*:version => '([^']+)'/.exec(readFileSync(helpers, "utf8"))?.[1] ?? null;
    else if (name === "SocketRocket") actual = /@@socket_rocket_config = \{\s*:version => '([^']+)'/.exec(readFileSync(helpers, "utf8"))?.[1] ?? null;
    else continue;
    if (actual !== entry.version) problems.push(`${name}: supplement is for ${entry.version}, react-native pins ${actual ?? "(not found)"}`);
  }
  if (problems.length) throw new Error(`Prebuilt React Native dependencies changed: ${problems.join("; ")}. Review and update the pinned licence supplements.`);
}

export function collectPods({ root = appRoot, supplements, store, js, projectTexts }) {
  const ios = join(root, "ios");
  const lockPath = join(ios, "Podfile.lock");
  if (!existsSync(lockPath)) throw new Error("ios/Podfile.lock is missing: run `expo prebuild --platform ios` first");
  const { roots, external, trunk } = parsePodfileLock(readFileSync(lockPath, "utf8"));
  const sources = readJson(join(root, "licenses/sources.json"));
  const properties = existsSync(join(ios, "Podfile.properties.json")) ? readJson(join(ios, "Podfile.properties.json")) : {};
  if (properties["expo.sqlite.useSQLCipher"] === "true") throw new Error("expo-sqlite is set to use SQLCipher, whose licence this collector does not cover");
  const jsById = new Map(js.map((r) => [r.id, r]));
  const records = [];
  const problems = [];
  // Licence files a pod's own folder in ios/Pods carries (a downloaded prebuilt one does; a development pod has none),
  // added to whatever its package gave it, without repeating a text it already has.
  const withOwnTexts = (name, texts) => {
    const merged = [...texts];
    for (const file of findLicenseFiles(join(ios, "Pods", name), 0)) {
      const hash = store.add(readFileSync(join(ios, "Pods", name, file)));
      if (!merged.some((t) => t.sha256 === hash)) merged.push({ name: `Pods/${name}/${file}`, sha256: hash, via: "pod" });
    }
    return merged;
  };
  const add = (record) => records.push({ flags: [], ...record, texts: record.texts ?? [] });
  for (const [name, version] of [...roots].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const id = `pods:${name}@${version}`;
    const mapped = sources.pods?.[name];
    const ext = external[name];
    if (mapped?.npm) {
      const pkg = [...jsById.values()].find((r) => r.name === mapped.npm);
      if (!pkg) problems.push(`${name}: maps to npm ${mapped.npm}, which is not in the JS inventory`);
      else add({ id, ecosystem: "pods", name, version, license: pkg.license, source: `from ${pkg.name}@${pkg.version}`, texts: withOwnTexts(name, pkg.texts), via: pkg.id });
      continue;
    }
    if (mapped?.prebuilt) {
      checkPrebuiltVersions(root, Object.fromEntries(mapped.prebuilt.map((n) => [n, supplements.prebuilt[n] ?? { version: null }])));
      add({ id, ecosystem: "pods", name, version, license: "MIT", source: "prebuilt xcframework (react-native-artifacts)", texts: [], note: `Contains ${mapped.prebuilt.join(", ")}; each is listed below.` });
      for (const lib of mapped.prebuilt) {
        const entry = supplements.prebuilt[lib];
        if (!entry?.texts?.length) {
          problems.push(`${name}: no pinned licence text for prebuilt ${lib}`);
          continue;
        }
        const texts = entry.texts.map((hash) => {
          store.add(supplements.texts.get(hash));
          return pinnedText(supplements, `prebuilt:${lib}`, hash);
        });
        add({ id: `pods:${lib}@${entry.version}`, ecosystem: "pods", name: lib, version: entry.version, license: entry.license, source: `inside ${name}`, texts });
      }
      continue;
    }
    if (ext && (ext.path || ext.podspec)) {
      const folder = resolve(ios, ext.path ?? dirname(ext.podspec));
      const pkg = packageOfPath(folder, root);
      if (!pkg) {
        problems.push(`${name}: ${ext.path ?? ext.podspec} is not inside any package`);
        continue;
      }
      if (resolve(pkg.dir) === resolve(root)) {
        // The app's own native module: derived from the upstream app, under the project's notices.
        add({ id, ecosystem: "pods", name, version, license: `MIT (${upstream.name}-derived) with Ante additions under Apache-2.0`, source: `local:${relative(root, folder)}`, texts: projectTexts });
        continue;
      }
      const record = jsById.get(`js:${pkg.name}@${pkg.version}`);
      if (!record) problems.push(`${name}: its package ${pkg.name}@${pkg.version} is not in the JS inventory`);
      else add({ id, ecosystem: "pods", name, version, license: record.license, source: `npm:${record.name}@${record.version}`, texts: withOwnTexts(name, record.texts), via: record.id });
      continue;
    }
    // A pod resolved from a spec repo or downloaded as an archive: its own folder has to carry the licence.
    const dir = join(ios, "Pods", name);
    const names = findLicenseFiles(dir, 0);
    if (!names.length) {
      problems.push(`${name}${trunk.includes(name) ? " (spec repo)" : ""}: no licence file in ios/Pods/${name} and no mapping in licenses/sources.json`);
      continue;
    }
    add({
      id, ecosystem: "pods", name, version, license: sources.podLicenses?.[name] ?? null, source: "pod archive",
      texts: names.map((file) => ({ name: file, sha256: store.add(readFileSync(join(dir, file))), via: "package" })),
    });
  }
  if (roots.has("ExpoSQLite")) {
    const header = join(root, "node_modules/expo-sqlite/vendor/sqlite3/sqlite3.h");
    const body = readFileSync(header, "utf8");
    const version = /#define SQLITE_VERSION\s+"([^"]+)"/.exec(body)?.[1];
    const blessing = SQLITE_HEADER.exec(body)?.[0];
    if (!version || !blessing) problems.push("expo-sqlite: could not read the vendored sqlite3.h header");
    else
      add({
        id: `pods:sqlite3@${version}`, ecosystem: "pods", name: "sqlite3", version, license: "public domain (the author's blessing)",
        source: "vendored in expo-sqlite (vendor/sqlite3); https://sqlite.org/copyright.html", texts: [{ name: "sqlite3.h header", sha256: store.add(Buffer.from(`${blessing}\n`)), via: "package" }],
      });
  }
  const target = readJson(join(root, "app.json")).expo.name.replaceAll(" ", "");
  const ackPath = join(ios, `Pods/Target Support Files/Pods-${target}/Pods-${target}-acknowledgements.markdown`);
  if (!existsSync(ackPath)) problems.push(`Missing CocoaPods acknowledgements for ${target}`);
  if (problems.length) throw new Error(`CocoaPods notices incomplete:\n  ${problems.join("\n  ")}`);
  return { records, acknowledgements: ackPath, podCount: roots.size };
}

// ---------------------------------------------------------------- writing

const byId = (a, b) => (a.id < b.id ? -1 : 1);

export function writeNotices({ out, packages, store, files, stages, excluded, app }) {
  mkdirSync(join(out, "texts"), { recursive: true });
  const referenced = new Set(packages.flatMap((pkg) => pkg.texts.map((t) => t.sha256)));
  for (const name of readdirSync(join(out, "texts"))) if (!referenced.has(name)) rmSync(join(out, "texts", name));
  for (const hash of referenced) {
    const body = store.texts.get(hash);
    if (!body) throw new Error(`text ${hash} is referenced but was not collected`);
    writeFileSync(join(out, "texts", hash), body);
    files.add(`texts/${hash}`);
  }
  const index = renderNotices({ app, packages, texts: store.texts });
  writeFileSync(join(out, "NOTICES.txt"), index);
  files.add("NOTICES.txt");
  const hashes = hashTree(out);
  const listed = Object.fromEntries([...files].sort().filter((path) => path in hashes).map((path) => [path, hashes[path]]));
  const inventory = { schema: SCHEMA, app, stages, excluded, packages: packages.sort(byId), files: listed };
  writeFileSync(join(out, "inventory.json"), `${JSON.stringify(inventory, null, 2)}\n`);
  return inventory;
}

function loadExisting(out) {
  const path = join(out, "inventory.json");
  if (!existsSync(path)) return null;
  const inventory = readJson(path);
  const store = new TextStore();
  for (const pkg of inventory.packages) {
    for (const text of pkg.texts ?? []) {
      const file = join(out, "texts", text.sha256);
      if (!store.texts.has(text.sha256) && existsSync(file)) store.add(readFileSync(file));
    }
  }
  return { inventory, store };
}

export async function collect({ stage = "all", out = join(appRoot, NOTICES_DIR), offline = false, log = console.log } = {}) {
  const pkg = readJson(join(appRoot, "package.json"));
  const config = readJson(join(appRoot, "app.json")).expo;
  // The product name shown in the notices; technical identifiers (bundle id, package name) stay as they are.
  const app = { name: DISPLAY_NAME, version: config.version, bundleId: config.ios?.bundleIdentifier ?? null, package: pkg.name };
  const supplements = loadSupplements();
  const stages = new Set();
  let packages = [];
  const files = new Set();
  let store = new TextStore();
  let excluded = {};
  if (stage === "pre" || stage === "all") {
    rmSync(out, { recursive: true, force: true });
    mkdirSync(out, { recursive: true });
    const js = collectJs({ supplements, store });
    log(`js: ${js.records.length} packages (excluded: ${JSON.stringify(js.excluded)})`);
    const rust = collectRust({ offline, store, out, files });
    log(`rust: ${rust.crateCount} packages, plus the toolchain's notices`);
    const project = collectProject({ store, out, files });
    packages = [...js.records, ...rust.records, ...project.records];
    excluded = js.excluded;
    stages.add("pre");
  }
  if (stage === "pods" || stage === "all") {
    if (stage === "pods") {
      const existing = loadExisting(out);
      if (!existing || !existing.inventory.stages.includes("pre")) throw new Error("run `collect-notices.mjs --stage pre` before --stage pods");
      packages = existing.inventory.packages.filter((p) => p.ecosystem !== "pods");
      for (const [hash, body] of existing.store.texts) store.texts.set(hash, body);
      for (const path of Object.keys(existing.inventory.files)) if (path.startsWith("project/") || path.startsWith("rust/")) files.add(path);
      excluded = existing.inventory.excluded;
      for (const s of existing.inventory.stages) stages.add(s);
    }
    const js = packages.filter((p) => p.ecosystem === "js");
    const projectTexts = packages.find((p) => p.id === `project:${pkg.name}@${pkg.version}`)?.texts ?? [];
    const pods = collectPods({ supplements, store, js, projectTexts });
    mkdirSync(join(out, "pods"), { recursive: true });
    copyFileSync(pods.acknowledgements, join(out, "pods/Pods-acknowledgements.markdown"));
    files.add("pods/Pods-acknowledgements.markdown");
    log(`pods: ${pods.podCount} pod roots, ${pods.records.length} records`);
    packages = [...packages, ...pods.records];
    stages.add("pods");
  }
  const inventory = writeNotices({ out, packages, store, files, stages: [...stages].sort(), excluded, app });
  const check = checkNoticesTree(out);
  if (check.problems.length) throw new Error(`the notices folder is not self-consistent:\n  ${check.problems.join("\n  ")}`);
  const flagged = inventory.packages.filter((p) => p.flags?.length);
  log(`wrote ${rel(out)}: ${inventory.packages.length} records, ${check.summary.texts} distinct texts, ${check.summary.files} files; inventory sha256 ${sha256(readFileSync(join(out, "inventory.json")))}`);
  if (flagged.length) {
    log(`${flagged.length} record(s) for a person to review:`);
    for (const p of flagged) log(`  ${p.id} [${p.license ?? "no licence"}] ${p.flags.join("; ")}`);
  }
  return inventory;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const value = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
  try {
    if (args.includes("--verify")) {
      const dir = resolve(value("--verify") && !value("--verify").startsWith("--") ? value("--verify") : join(appRoot, NOTICES_DIR));
      const { problems, summary } = checkNoticesTree(dir);
      for (const problem of problems) console.error(`  ${problem}`);
      console.log(problems.length ? "notices: NOT sound" : `notices: sound ${JSON.stringify(summary)}`);
      process.exitCode = problems.length ? 1 : 0;
    } else {
      const stage = value("--stage") ?? "all";
      if (!["pre", "pods", "all"].includes(stage)) throw new Error(`unknown stage ${stage}`);
      await collect({ stage, out: value("--out") ? resolve(value("--out")) : undefined, offline: args.includes("--offline") });
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

import upstream from "../licenses/upstream.json" with { type: "json" };
import retired from "../tests/retired-products.json" with { type: "json" };
import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { collectPods, DISPLAY_NAME, detectFamily, loadSupplements, readmeLicenseSection, writeNotices } from "./collect-notices.mjs";
import { githubSlug } from "./license-origin.mjs";
import {
  bundledPackages, checkBundle, checkNoticesTree, diffTrees, findLicenseFiles, hashTree, isLicenseFile, leadingComment, needsReview, parseCargoLock, parseCargoTree,
  parsePodfileLock, renderNotices, sha256, treeDigest, verifyShippedNotices,
} from "./notices-lib.mjs";

const tmp = () => mkdtempSync(join(tmpdir(), "notices-test-"));
const put = (dir, rel, text) => {
  mkdirSync(join(dir, rel, ".."), { recursive: true });
  writeFileSync(join(dir, rel), text);
};
const MIT = "Permission is hereby granted, free of charge, to any person obtaining a copy of this software";

test("CocoaPods acknowledgements must belong to the current app target", (t) => {
  const root = tmp();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  put(root, "app.json", JSON.stringify({ expo: { name: "Ante Mobile" } }));
  put(root, "ios/Podfile.lock", "PODS:\n");
  put(root, "licenses/sources.json", "{}");
  const path = target => `ios/Pods/Target Support Files/Pods-${target}/Pods-${target}-acknowledgements.markdown`;
  put(root, path("PreviousTarget"), "old");
  assert.throws(() => collectPods({ root, js: [] }), /Missing CocoaPods acknowledgements for AnteMobile/);
  put(root, path("AnteMobile"), "current");
  assert.equal(collectPods({ root, js: [] }).acknowledgements, join(root, path("AnteMobile")));
});

test("licence file names: licences yes, code that is named like one no", () => {
  for (const name of ["LICENSE", "LICENSE.md", "LICENCE", "LICENSE-MIT", "license.txt", "COPYING", "NOTICE", "UNLICENSE", "LICENSE-APACHE", "COPYRIGHT.txt"])
    assert.equal(isLicenseFile(name), true, name);
  for (const name of ["license.js", "licenses.json", "license-checker.ts", "licensed.md", "package.json", "README.md", "copying.rs", "LICENSE.map"])
    assert.equal(isLicenseFile(name), false, name);
});

test("findLicenseFiles reads nested licences to a depth and skips test folders", () => {
  const dir = tmp();
  try {
    put(dir, "LICENSE", "a");
    put(dir, "third_party/fiat/LICENSE", "b");
    put(dir, "src/polyfill/once_cell/LICENSE-MIT", "c");
    put(dir, "tests/LICENSE", "never");
    put(dir, "deep/a/b/c/d/e/f/LICENSE", "too deep");
    assert.deepEqual(findLicenseFiles(dir, 0), ["LICENSE"]);
    assert.deepEqual(findLicenseFiles(dir, 5), ["LICENSE", "src/polyfill/once_cell/LICENSE-MIT", "third_party/fiat/LICENSE"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("needsReview flags copyleft and unknown, not permissive or dual-licensed with a permissive side", () => {
  for (const spdx of ["MIT", "ISC", "Apache-2.0 AND ISC", "(MIT OR Apache-2.0)", "BSD-3-Clause", "(BSD-3-Clause OR GPL-2.0)", "0BSD"]) assert.equal(needsReview(spdx), false, spdx);
  for (const spdx of ["MPL-2.0", "GPL-3.0-only", "LGPL-3.0-or-later", "AGPL-3.0", "SEE LICENSE IN LICENSE.txt", "UNLICENSED", null, ""]) assert.equal(needsReview(spdx), true, String(spdx));
});

test("cargo tree output: unique crates, the local one marked, proc macros left out", () => {
  const tree = [
    "ante-desktop-mobile-link v0.1.0 (/repo/apps/ante-desktop/crates/mobile-link)||",
    "ring v0.17.14|Apache-2.0 AND ISC|https://github.com/briansmith/ring",
    "ring v0.17.14|Apache-2.0 AND ISC|https://github.com/briansmith/ring (*)",
    "serde_derive v1.0.0 (proc-macro)|MIT OR Apache-2.0|https://github.com/serde-rs/serde",
    "libc v0.2.189|MIT OR Apache-2.0|",
    "",
  ].join("\n");
  const crates = parseCargoTree(tree);
  assert.deepEqual(crates.map((c) => `${c.name}@${c.version}`), ["ante-desktop-mobile-link@0.1.0", "libc@0.2.189", "ring@0.17.14"]);
  assert.equal(crates.find((c) => c.name === "ring").license, "Apache-2.0 AND ISC");
  assert.equal(crates.find((c) => c.name === "ring").repository, "https://github.com/briansmith/ring");
  assert.equal(crates[0].local, true);
  assert.equal(crates[1].license, "MIT OR Apache-2.0");
  assert.equal(crates[1].repository, null);
  assert.equal(crates.some((c) => c.name === "serde_derive"), false);
});

test("a source file's opening comment excludes code and separate module docs", () => {
  const header = "// This file is part of a crate.\n// Portions Copyright 2017 A Contributor";
  assert.equal(leadingComment(`${header}\n\n//! Module docs.\n// Copyright in the body\nfn f() {}\n`), header);
  assert.equal(leadingComment(`${header}\r\n//! Module docs.\r\n`), `${header}\n//! Module docs.`);
  assert.equal(leadingComment("fn f() {}\n// Copyright later\n"), "");
  assert.equal(leadingComment(header), header);
});

test("opening copyright blocks retain blank separators but not trailing whitespace lines", () => {
  const pair = "// Copyright A\n\n// Copyright B";
  assert.equal(leadingComment(pair), pair);
  const header = `${pair}\n \t\n\n// Portions by C\n// Copyright C`;
  const source = `${header}\n\nfn f() {}\n// Copyright later`;
  assert.equal(leadingComment(source.replaceAll("\n", "\r\n")), header);
  assert.equal(leadingComment(`${header}\n\n/// Item docs`), header);
  assert.equal(leadingComment(`${header}\n\n`), header);
});

test("Cargo.lock: source and checksum by name and version", () => {
  const lock = [
    "version = 4", "", "[[package]]", 'name = "ring"', 'version = "0.17.14"',
    'source = "registry+https://github.com/rust-lang/crates.io-index"', 'checksum = "abc123"', "",
    "[[package]]", 'name = "ante-desktop-mobile-link"', 'version = "0.1.0"', "",
  ].join("\n");
  const parsed = parseCargoLock(lock);
  assert.deepEqual(parsed.get("ring@0.17.14"), { source: "registry+https://github.com/rust-lang/crates.io-index", checksum: "abc123" });
  assert.deepEqual(parsed.get("ante-desktop-mobile-link@0.1.0"), { source: null, checksum: null });
});

test("Podfile.lock: root pods, external sources and spec-repo pods", () => {
  const lock = [
    "PODS:", "  - AnteLink (0.1.0):", "    - ExpoModulesCore", "  - ExpoModulesCore (57.0.1)", "  - ExpoModulesCore/Core (57.0.1)",
    '  - "React-Core (0.86.3)":', "    - boost", "  - SocketRocket (0.7.1)", "",
    "DEPENDENCIES:", "  - AnteLink (from `../modules/ante-link/ios`)", "",
    "SPEC REPOS:", "  trunk:", "    - SocketRocket", "",
    "EXTERNAL SOURCES:", "  AnteLink:", '    :path: "../modules/ante-link/ios"', "  ExpoCamera:", '    :podspec: "../node_modules/expo-camera/ios/ExpoCamera.podspec"', "",
    "SPEC CHECKSUMS:", "  AnteLink: abc", "",
  ].join("\n");
  const { roots, external, trunk } = parsePodfileLock(lock);
  assert.deepEqual([...roots], [["AnteLink", "0.1.0"], ["ExpoModulesCore", "57.0.1"], ["React-Core", "0.86.3"], ["SocketRocket", "0.7.1"]]);
  assert.deepEqual(external.AnteLink, { path: "../modules/ante-link/ios" });
  assert.deepEqual(external.ExpoCamera, { podspec: "../node_modules/expo-camera/ios/ExpoCamera.podspec" });
  assert.deepEqual(trunk, ["SocketRocket"]);
});

test("a tree digest changes with any file's content or name; diffTrees says how", () => {
  const a = { "x/1": sha256("one"), "x/2": sha256("two") };
  assert.equal(treeDigest(a), treeDigest({ "x/2": sha256("two"), "x/1": sha256("one") }));
  assert.notEqual(treeDigest(a), treeDigest({ ...a, "x/2": sha256("TWO") }));
  assert.notEqual(treeDigest(a), treeDigest({ "x/1": sha256("one"), "x/3": sha256("two") }));
  const diff = diffTrees(a, { "x/1": sha256("one"), "x/2": sha256("other"), "x/4": sha256("new") });
  assert.deepEqual([diff.missing, diff.extra, diff.changed, diff.same], [[], ["x/4"], ["x/2"], false]);
  assert.equal(diffTrees(a, a).same, true);
});

test("licence family detection and the README fallback", () => {
  assert.equal(detectFamily(`The MIT License\n\n${MIT}`), "MIT");
  assert.equal(detectFamily("Apache License\nVersion 2.0, January 2004"), "Apache-2.0");
  assert.equal(detectFamily("Redistribution and use in source and binary forms, with or without"), "BSD");
  assert.equal(detectFamily("nothing"), null);
  const dir = tmp();
  try {
    put(dir, "README.md", `# Pkg\n\nUse it.\n\n## License\n\n(The MIT License)\n\nCopyright (c) 2012 Someone\n\n${MIT}\n\n## Credits\n\nOthers.\n`);
    const section = readmeLicenseSection(dir);
    assert.match(section, /Copyright \(c\) 2012 Someone/);
    assert.doesNotMatch(section, /Credits|Others/);
    put(dir, "README.md", "# Pkg\n\n## License\n\nMIT\n");
    assert.equal(readmeLicenseSection(dir), null, "a bare 'MIT' is not a licence text");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("GitHub repositories from the ways package.json writes them", () => {
  assert.equal(githubSlug("git+https://github.com/react/metro.git"), "react/metro");
  assert.equal(githubSlug("ssh://git@github.com/facebook/hermes"), "facebook/hermes");
  assert.equal(githubSlug("git@github.com:facebook/watchman"), "facebook/watchman");
  assert.equal(githubSlug("nuxt-community/jimp-compact"), "nuxt-community/jimp-compact");
  assert.equal(githubSlug("github:evert/structured-header"), "evert/structured-header");
  assert.equal(githubSlug(undefined), null);
});

// A generated folder with everything a release needs, and an `.app` folder that holds a copy of it.
function noticesFixture() {
  const root = tmp();
  const out = join(root, "generated");
  const files = new Set();
  const store = { texts: new Map() };
  const add = (text) => {
    const body = Buffer.from(text);
    store.texts.set(sha256(body), body);
    return sha256(body);
  };
  const projectFiles = {
    LICENSE: `MIT License\n\nCopyright (c) 2026 Nick\n\n${MIT}`,
    "LICENSE-EXPO-TEMPLATE": `The MIT License (MIT)\n\nCopyright (c) 2015-present 650 Industries, Inc. (aka Expo)\n\n${MIT}`,
    "LICENSE-ANTE-ROOT": "Apache License\nVersion 2.0, January 2004",
    "NOTICE.md": `Derived from ${upstream.name}.`,
  };
  for (const [name, text] of Object.entries(projectFiles)) {
    put(out, `project/${name}`, text);
    files.add(`project/${name}`);
  }
  put(out, "rust/COPYRIGHT-library.html", "<html>std</html>");
  files.add("rust/COPYRIGHT-library.html");
  const text = (name, body) => ({ name, sha256: add(body), via: "package" });
  const packages = [
    { id: "js:left-pad@1.0.0", ecosystem: "js", name: "left-pad", version: "1.0.0", license: "MIT", texts: [text("LICENSE", `Copyright (c) A\n\n${MIT}`)], flags: [] },
    { id: "rust:ring@0.17.14", ecosystem: "rust", name: "ring", version: "0.17.14", license: "Apache-2.0 AND ISC", texts: [text("LICENSE", "Apache License\nVersion 2.0")], flags: [] },
    { id: "pods:fmt@12.1.0", ecosystem: "pods", name: "fmt", version: "12.1.0", license: "MIT", texts: [text("LICENSE", `Copyright (c) fmt\n\n${MIT}`)], flags: [] },
    { id: "project:app@0.1.0", ecosystem: "project", name: "App", version: "0.1.0", license: "MIT", texts: [text("LICENSE", projectFiles.LICENSE)], flags: [] },
  ];
  writeNotices({ out, packages, store, files, stages: ["pods", "pre"], excluded: {}, app: { name: "App", version: "0.1.0" } });
  const app = join(root, "Payload", "App.app");
  mkdirSync(app, { recursive: true });
  cpSync(out, join(app, "notices"), { recursive: true });
  return { root, out, app };
}

test("a folder the collector wrote is sound, and an app that holds a copy passes", () => {
  const { root, out, app } = noticesFixture();
  try {
    assert.deepEqual(checkNoticesTree(out).problems, []);
    const result = verifyShippedNotices(app, out);
    assert.deepEqual(result.problems, []);
    assert.equal(result.ok, true);
    assert.equal(result.evidence.packages, 4);
    assert.equal(result.evidence.inventorySha256, hashTree(out)["inventory.json"]);
    assert.equal(result.evidence.treeDigest, treeDigest(hashTree(out)));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an app without the folder, or with it changed, short or padded, fails and says which", () => {
  const { root, out, app } = noticesFixture();
  try {
    const shipped = join(app, "notices");
    const hash = Object.keys(hashTree(out)).find((p) => p.startsWith("texts/"));
    writeFileSync(join(shipped, hash), "tampered");
    let r = verifyShippedNotices(app, out);
    assert.equal(r.ok, false);
    assert.match(r.problems.join("\n"), /different in the app/);
    assert.match(r.problems.join("\n"), /does not hash to its name/);
    cpSync(join(out, hash), join(shipped, hash));
    rmSync(join(shipped, "rust/COPYRIGHT-library.html"));
    r = verifyShippedNotices(app, out);
    assert.match(r.problems.join("\n"), /missing from the app/);
    assert.match(r.problems.join("\n"), /rust\/COPYRIGHT-library\.html is not in the app/);
    cpSync(join(out, "rust"), join(shipped, "rust"), { recursive: true });
    writeFileSync(join(shipped, "texts", "extra"), "x");
    assert.match(verifyShippedNotices(app, out).problems.join("\n"), /not in the generated folder/);
    rmSync(shipped, { recursive: true });
    r = verifyShippedNotices(app, out);
    assert.equal(r.ok, false);
    assert.match(r.problems[0], /is not in the app/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a folder that skipped the pods stage, or lacks an ecosystem or a required notice, fails", () => {
  const { root, out } = noticesFixture();
  try {
    const rewrite = (change) => {
      const copy = join(root, "Payload", "Other.app");
      rmSync(copy, { recursive: true, force: true });
      cpSync(out, join(copy, "notices"), { recursive: true });
      change(join(copy, "notices"));
      return verifyShippedNotices(copy, join(copy, "notices"));
    };
    const edit = (dir, fn) => {
      const path = join(dir, "inventory.json");
      const inventory = JSON.parse(readFileSync(path, "utf8"));
      fn(inventory);
      writeFileSync(path, `${JSON.stringify(inventory, null, 2)}\n`);
    };
    // Compared with itself, so only the content rules fail; the inventory change also breaks its own file hash list.
    assert.match(rewrite((dir) => edit(dir, (i) => { i.stages = ["pre"]; })).problems.join("\n"), /lacks the pods stage/);
    assert.match(rewrite((dir) => edit(dir, (i) => { i.packages = i.packages.filter((p) => p.ecosystem !== "pods"); })).problems.join("\n"), /no pods records/);
    assert.match(rewrite((dir) => writeFileSync(join(dir, "project/LICENSE"), "something else")).problems.join("\n"), /project\/LICENSE does not say what it must/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("NOTICES.txt carries each text once, however many packages share it", () => {
  const body = Buffer.from(`Copyright (c) X\n\n${MIT}`);
  const hash = sha256(body);
  const mk = (name) => ({ id: `js:${name}@1.0.0`, ecosystem: "js", name, version: "1.0.0", license: "MIT", texts: [{ name: "LICENSE", sha256: hash, via: "package" }] });
  const out = renderNotices({ app: { name: "App", version: "1" }, packages: [mk("a"), mk("b")], texts: new Map([[hash, body]]) });
  assert.equal(out.split(MIT).length - 1, 1);
  assert.match(out, /a@1\.0\.0/);
  assert.match(out, /b@1\.0\.0/);
});

test("the product name in the notices is Ante Mobile, and the text claims only what the inventories cover", () => {
  assert.equal(DISPLAY_NAME, "Ante Mobile");
  const out = renderNotices({ app: { name: DISPLAY_NAME, version: "1" }, packages: [], texts: new Map() });
  assert.match(out, /^Ante Mobile 1: open-source notices/);
  assert.match(out, /reviewed inventories/);
  assert.match(out, /does not cover assets/);
  const notice = readFileSync(new URL("../licenses/NOTICE.md", import.meta.url), "utf8");
  assert.doesNotMatch(notice, new RegExp(`${retired.productPattern} (Mobile|Desktop)`, "i"));
  assert.match(notice, /Cargo\.toml/);
  assert.doesNotMatch(notice, /no declared licence/i);
  assert.match(notice, new RegExp(upstream.name));
});

test("bundled packages come from the innermost node_modules segment of each source path", () => {
  const map = { sources: [
    "/src/app/index.tsx", "/node_modules/react-native/index.js", "/node_modules/metro/node_modules/metro-runtime/src/x.js",
    "/node_modules/@hugeicons/core-free-icons/dist/a.js", "__prelude__",
  ] };
  assert.deepEqual(bundledPackages(map), ["@hugeicons/core-free-icons", "metro-runtime", "react-native"]);
});

test("a bundle check fails for a bundled package with no record, no text, or one marked build-only", () => {
  const record = (name, texts, flags = []) => ({ ecosystem: "js", name, texts, flags });
  const inventory = { packages: [record("a", [{ sha256: "x" }]), record("b", []), record("jimp-compact", [{ sha256: "y" }], ["build-time-only"]), record("c", [{ sha256: "z" }], ["review-note"])] };
  assert.deepEqual(checkBundle(["a", "c"], inventory), { missing: [], withoutText: [], buildOnlyBundled: [], flagged: ["c"], ok: true });
  const bad = checkBundle(["a", "b", "d", "jimp-compact"], inventory);
  assert.deepEqual([bad.missing, bad.withoutText, bad.buildOnlyBundled, bad.ok], [["d"], ["b"], ["jimp-compact"], false]);
});

test("every pinned licence text records which reference it came from, and each pin names the text it holds", () => {
  const sup = loadSupplements();
  const kinds = new Set(["tag", "gitHead", "other-tag", "untagged"]);
  const listed = Object.entries({
    ...Object.fromEntries(Object.entries(sup.npm).map(([k, v]) => [`npm:${k}`, v])),
    ...Object.fromEntries(Object.entries(sup.npmAdditional).map(([k, v]) => [`additional:${k}`, v])),
    ...Object.fromEntries(Object.entries(sup.prebuilt).map(([k, v]) => [`prebuilt:${k}`, v.texts])),
  });
  assert.ok(listed.length > 60);
  for (const [key, hashes] of listed) {
    const pins = sup.pins[key] ?? [];
    assert.deepEqual(pins.map((p) => p.sha256).sort(), [...hashes].sort(), key);
    for (const pin of pins) {
      assert.ok(kinds.has(pin.refKind), `${key}: ${pin.refKind}`);
      assert.match(pin.commit, /^[0-9a-f]{40}$/, key);
      assert.ok(sup.texts.has(pin.sha256), key);
    }
  }
  // The libraries inside a prebuilt archive are pinned to the release tag of the version React Native uses.
  for (const key of Object.keys(sup.prebuilt)) assert.ok(sup.pins[`prebuilt:${key}`].every((p) => p.refKind === "tag"), key);
});

test("a package recorded as build-only says so in its record, with the evidence, and fb-watchman keeps both texts", () => {
  const sources = JSON.parse(readFileSync(new URL("../licenses/sources.json", import.meta.url), "utf8"));
  const buildOnly = Object.entries(sources.npmBuildOnly);
  assert.ok(buildOnly.length >= 10);
  for (const [name, entry] of buildOnly) assert.ok(entry.evidence.length > 40, name);
  for (const name of ["fb-watchman", "bser", "lightningcss", "jimp-compact", "badgin"]) assert.ok(sources.npmBuildOnly[name], name);
  // The bundled packages are not build-only, or the bundle check would be a contradiction.
  for (const name of ["standard-navigation", "react-material-icon-theme", "expo-router"]) assert.equal(sources.npmBuildOnly[name], undefined, name);
  assert.match(sources.npmNotes["fb-watchman"], /Apache-2\.0/);
  assert.match(sources.npmNotes["fb-watchman"], /MIT/);
  assert.match(sources.npmNotes["fb-watchman"], /Both texts are included/);
  assert.equal(sources.npmAdditional["fb-watchman"].length, 1);
});

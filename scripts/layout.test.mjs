import { createHash } from "node:crypto";
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { mobileGeneratedFiles } from "../apps/ante-desktop/scripts/changelog.mjs";

const repo = fileURLToPath(new URL("../", import.meta.url));
const read = (file) => readFileSync(join(repo, file), "utf8");
const json = (file) => JSON.parse(read(file));
const desktop = "apps/ante-desktop";
const mobile = "apps/ante-mobile";
const box = "apps/ante-box";

test("each app has a private npm manifest and its own current lock", () => {
  for (const dir of [desktop, mobile, box, "apps/web", "."]) {
    const manifest = json(dir + "/package.json");
    const lock = json(dir + "/package-lock.json");
    assert.equal(manifest.private, true, dir);
    assert.equal(lock.name, manifest.name, dir);
    const locked = lock.packages[""];
    for (const key of ["name", "version", "dependencies", "devDependencies", "optionalDependencies"]) {
      assert.deepEqual(locked[key], manifest[key], dir + " " + key);
    }
    for (const pkg of Object.values(lock.packages)) {
      if (pkg.resolved) {
        assert.equal(new URL(pkg.resolved).hostname, "registry.npmjs.org", dir);
        assert.ok(pkg.integrity, "Missing integrity in " + dir);
      }
    }
  }
});

test("app versions agree with their native projects and latest release notes", () => {
  const version = (dir) => json(dir + "/package.json").version;
  for (const dir of [desktop, box]) {
    const cargo = read(dir + "/Cargo.toml").split("[workspace.package]")[1];
    assert.equal(cargo.match(/^version\s*=\s*"([^"]+)"/m)?.[1], version(dir));
  }
  assert.equal(json(desktop + "/src-tauri/tauri.conf.json").version, version(desktop));
  assert.equal(json(mobile + "/app.json").expo.version, version(mobile));
  for (const [dir, name] of [[mobile, "changelog"], [desktop, "desktop-changelog"]]) {
    assert.equal(json(mobile + "/src/generated/" + name + ".json").releases[0].version, version(dir));
  }
});

test("both generated Mobile changelogs match the Markdown sources exactly", () => {
  for (const {rel, contents} of mobileGeneratedFiles(repo)) {
    assert.equal(read(rel) === contents, true, rel + " is stale. Run npm --prefix apps/ante-mobile run changelog.");
  }
});

test("shared code, host entry points and cross-app test inputs are present", () => {
  for (const name of ["ante-identity", "ante-models"]) {
    const dir = "packages/" + name;
    assert.equal(json(dir + "/package.json").name, "@ante/" + name.slice(5));
    assert.ok(existsSync(join(repo, dir, "src/index.ts")), dir);
  }
  for (const dir of [desktop, box]) {
    for (const rel of ["host/build.mjs", "Cargo.lock"]) {
      assert.ok(existsSync(join(repo, dir, rel)), dir + "/" + rel);
    }
  }
  assert.ok(existsSync(join(repo, desktop, "src-tauri/src/mobile_access.rs")));
  for (const rel of ["Cargo.toml", "Cargo.lock", "src/lib.rs"]) {
    assert.ok(existsSync(join(repo, "packages/mobile-link", rel)), rel);
  }
  // Desktop and Box must build the shared connection crate, not a copy of it.
  for (const [manifest, path] of [
    [desktop + "/src-tauri/Cargo.toml", "../../../packages/mobile-link"],
    [box + "/crates/box-pair/Cargo.toml", "../../../../packages/mobile-link"],
  ]) {
    assert.ok(read(manifest).includes(`ante-desktop-mobile-link = { path = "${path}" }`), manifest);
  }
  for (const dir of [desktop, box]) assert.ok(!existsSync(join(repo, dir, "crates/mobile-link")), dir);
});

test("the iPhone policy mirrors the bundled draft", () => {
  const policy = json(mobile + "/src/generated/privacy.json");
  const text = read(mobile + "/docs/PRIVACY.md").trim().split("\n").filter(Boolean).map((line) =>
    line.replace(/^#{1,2} /, "").replace(/^- /, "• ").replaceAll("**", "").replace(/\[([^\]]+)\]\(mailto:[^)]+\)/g, "$1"));
  assert.deepEqual([policy.title, ...policy.sections.flatMap(({ title, paragraphs }) =>
    [title, ...paragraphs].filter(Boolean))], text);
});

test("source notices, credits and font licenses travel with the developer checkout", () => {
  for (const file of [
    "LICENSE", "LICENSE-EXCEPTIONS.md", "THIRD_PARTY_NOTICES.md",
    desktop + "/LICENSE", desktop + "/NOTICE", desktop + "/PROVENANCE.md",
    desktop + "/licenses/lobe-icons-LICENSE", desktop + "/vendor/portable-pty/LICENSE.md",
    desktop + "/crates/ante-voice/LICENSE", desktop + "/crates/ante-voice/THIRD_PARTY_NOTICES.md",
    desktop + "/host/vendor/browse/LICENSE", desktop + "/host/vendor/opentunnel/LICENSE",
    mobile + "/LICENSE", mobile + "/LICENSE-EXPO-TEMPLATE", mobile + "/licenses/NOTICE.md",
    box + "/LICENSE", box + "/NOTICE", box + "/LICENSE-APACHE",
    "packages/brand/fonts/space-grotesk-OFL.txt", "packages/brand/fonts/ibm-plex-mono-OFL.txt",
  ]) assert.ok(read(file).trim().length > 0, file);
});

test("the provider and account artwork matches its recorded sources", () => {
  const inventory = json(mobile + "/licenses/artwork.json");
  const hash = (value) => createHash("sha256").update(value).digest("hex");
  const digest = (name) => hash(readFileSync(join(repo, mobile, name)));
  assert.ok(json(mobile + "/licenses/upstream.json").source.includes(inventory.upstream.revision));
  assert.equal(digest("LICENSE"), inventory.upstream.license);
  assert.equal(digest("licenses/LICENSE-SIMPLE-ICONS.md"), inventory.simpleIcons.license);
  for (const [name, expected] of Object.entries(inventory.local)) assert.equal(digest(name), expected, name);
  for (const [name, record] of Object.entries(inventory.simpleIcons.providers)) {
    assert.equal(digest("assets/images/" + name + ".png"), record.accountPng, name);
  }
  const svg = read(mobile + "/src/features/sessions/providerSvgs.ts");
  const vectors = new Map([...svg.matchAll(/^  (\w+): (".+"),?$/gm)].map(([, name, body]) => [name, JSON.parse(body)]));
  const { images, monochromeProviders } = json(mobile + "/modules/ante-link/ios/Resources/transcript-artwork.json");
  const { initials, ante } = inventory.sessions;
  const replaced = inventory.upstream.replacedProviders;
  const names = Object.keys(replaced).sort();
  const ids = ["ante", ...names].sort();
  assert.equal(names.length, 11);
  assert.deepEqual(Object.keys(initials).sort(), names);
  assert.deepEqual([...vectors.keys()].sort(), ids);
  assert.deepEqual(Object.keys(images).filter(k => k.startsWith("provider:")).sort(), ids.map(k => "provider:" + k));
  assert.deepEqual([...monochromeProviders].sort(), names);
  const reactTint = svg.match(/new Set<Harness>\((\[[^\]]+\])\)/);
  assert.ok(reactTint);
  assert.deepEqual(JSON.parse(reactTint[1]).sort(), names);

  // The old provider hashes are comparison data. No original should return under another ID.
  const retired = new Set(Object.values(replaced).flatMap(record =>
    [record.desktopSvg, record.mobileSvg, record.transcriptPng]));
  const pngHash = key => hash(Buffer.from(images[key], "base64"));
  for (const key of Object.keys(images)) assert.ok(!retired.has(pngHash(key)), key);
  const retained = Object.keys(images).filter(k => !k.startsWith("provider:")).sort();
  assert.equal(retained.length, inventory.upstream.nativeImages - names.length);
  assert.equal(retained.length, inventory.upstream.retainedImages);
  assert.equal(hash(retained.map(k => pngHash(k) + "  " + k + "\n").join("")), inventory.upstream.retainedImageIndex);

  const records = { ante, ...initials };
  assert.equal(new Set(Object.values(initials).map(r => r.letters)).size, names.length);
  assert.equal(new Set(ids.map(id => records[id].transcriptPng)).size, ids.length);
  for (const id of ids) {
    const vector = vectors.get(id);
    const image = Buffer.from(images["provider:" + id], "base64");
    assert.equal(hash(vector), records[id].mobileSvg, id);
    assert.equal(hash(image), records[id].transcriptPng, id);
    assert.ok(!retired.has(hash(vector)), id);
    assert.equal(image.subarray(0, 8).toString("hex"), "89504e470d0a1a0a", id);
    assert.equal(image.readUInt32BE(16), 48, id);
    assert.equal(image.readUInt32BE(20), 48, id);
    if (id !== "ante") {
      assert.match(initials[id].letters, /^[A-Z]{2}$/);
      assert.match(vector, /stroke="currentColor"/);
      assert.doesNotMatch(vector, /<(?:text|image|use)\b/);
    }
  }
});

test("project documentation links resolve locally", () => {
  for (const file of [
    "README.md", "log.md", "CONTRIBUTING.md", "THIRD_PARTY_NOTICES.md", "LICENSE-EXCEPTIONS.md",
    ...[desktop, mobile, box, "apps/web"].map((app) => app + "/README.md"),
    desktop + "/PROVENANCE.md", mobile + "/PROVENANCE.md", desktop + "/docs/roam.md",
    desktop + "/docs/browse.md", desktop + "/docs/web-search.md", desktop + "/src/app/README.md",
  ]) {
    const body = read(file);
    const references = [
      ...body.matchAll(/\]\(([^)\s]+)\)/g),
      ...body.matchAll(/<img\b[^>]*\bsrc=["']([^"']+)["']/gi),
    ];
    for (const [, ref] of references) {
      if (/^(?:https?:|mailto:|#)/.test(ref)) continue;
      const name = join(repo, dirname(file), decodeURIComponent(ref.split("#")[0]));
      assert.ok(name.startsWith(repo) && existsSync(name), file + " points to " + ref);
      if (name.endsWith(".png")) {
        const image = readFileSync(name);
        assert.equal(image.subarray(0, 8).toString("hex"), "89504e470d0a1a0a", ref);
        assert.ok(image.readUInt32BE(16) && image.readUInt32BE(20), ref);
      }
    }
  }
});

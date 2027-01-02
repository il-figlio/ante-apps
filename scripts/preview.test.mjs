import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const web = fileURLToPath(new URL("../apps/web/", import.meta.url));
const dest = join(web, "dist/desktop");
const text = (name) => readFileSync(join(dest, name), "utf8");
const sha = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");
const manifest = (name) => JSON.parse(readFileSync(join(web, name), "utf8"));

test("all three product routes and both browser adapters are present", () => {
  const home = text("index.html");
  for (const page of ["desktop", "mobile", "box"]) assert.ok(home.includes('href="#' + page + '"'));
  assert.match(home, /scripted replies/i);
  assert.equal(home.match(/>Experimental</gi)?.length, 1);
  for (const page of ["index.html", "app/index.html", "phone/index.html", "licenses/index.html"]) {
    const folder = page.slice(0, page.lastIndexOf("/") + 1);
    for (const [, url] of text(page).matchAll(/(?:href|src)="([^"#]+)"/g)) {
      assert.doesNotMatch(url, /^(?:\/\/|\w+:)/, page + " should use local assets");
      const path = join(folder, url.split(/[?#]/)[0]);
      const resolved = path === "./" || path === "." ? "index.html" : path;
      assert.ok(readFileSync(join(dest, resolved)).length, resolved);
    }
  }
});

test("Desktop and Mobile compiled locally with no source map exports", () => {
  const assets = readdirSync(join(dest, "app/assets"));
  assert.ok(assets.some((file) => /^app-.*\.js$/.test(file)));
  const inventory = manifest("phone/inventory.json");
  assert.ok(inventory.packages.length && Object.keys(inventory.input_sha256).length);
  for (const [path, hash] of Object.entries(inventory.input_sha256)) {
    assert.equal(sha(join(web, "../ante-mobile", path)), hash, path);
  }
  assert.equal(sha(join(dest, "phone/app.js")), inventory.output_sha256["preview/app.js"]);
  assert.equal(sha(join(dest, "phone/index.html")), inventory.output_sha256["preview/index.html"]);
  const files = readdirSync(dest, { recursive: true });
  assert.deepEqual(files.filter((p) => /\.map$/.test(p)), []);
});

for (const [name, claims] of [
  ["studio", [/replies are scripted/i, /nothing is saved or sent/i]],
  ["trading", [/prices are simulated/i, /replies are scripted/i]],
]) test(`the ${name} demo is self-contained and says what is simulated`, () => {
  const folder = `web/${name}/`;
  const page = text(folder + "index.html");
  const css = text(folder + name + ".css");
  const script = text(folder + name + ".js");
  const local = [
    ...page.matchAll(/(?:link[^>]* href|src)="([^"#]+)"/g),
    ...css.matchAll(/url\("?([^)"]+)"?\)/g),
    ...script.matchAll(/"(\.\/fonts\/[^"]+)"/g),
  ];
  assert.ok(local.length >= 6);
  for (const [, url] of local) {
    assert.doesNotMatch(url, /^(?:\/|\w+:)/, url + " should be a relative local asset");
    assert.ok(readFileSync(join(dest, folder, url)).length, url);
  }
  // The live site only allows scripts served from their own files.
  for (const [, attributes, body] of page.matchAll(/<script([^>]*)>([^]*?)<\/script>/g)) {
    assert.match(attributes, /src=/);
    assert.equal(body, "");
  }
  assert.doesNotMatch(page, /\son\w+=/);
  for (const claim of claims) assert.match(page, claim);
  for (const [file, source] of [
    ["inter-OFL.txt", "node_modules/@fontsource-variable/inter/LICENSE"],
    ["space-grotesk-OFL.txt", "../../packages/brand/fonts/space-grotesk-OFL.txt"],
    ["ibm-plex-mono-OFL.txt", "../../packages/brand/fonts/ibm-plex-mono-OFL.txt"],
    ...(name === "studio" ? [["mp4-muxer.txt", "node_modules/mp4-muxer/LICENSE"]] : []),
  ]) assert.equal(sha(join(dest, folder, "licenses", file)), sha(join(web, source)), file);
});

test("bundled licenses match the recorded sources", () => {
  const policy = manifest("desktop-notices.json");
  const notices = text("licenses/desktop.txt");
  for (const [file, hash] of Object.entries(policy.local)) {
    const path = join(web, "../ante-desktop", file);
    assert.equal(sha(path), hash);
    assert.ok(notices.includes(readFileSync(path, "utf8")));
  }
  for (const entry of policy.npm) {
    for (const file of Object.keys(entry.files)) assert.ok(notices.includes(entry.path + "/" + file));
  }
  for (const [file, path] of [
    ["mobile.txt", "phone/notice-copies.txt"], ["ante-mobile.txt", "../ante-mobile/LICENSE"],
    ["three.txt", "node_modules/three/LICENSE"], ["space-grotesk-OFL.txt", "../../packages/brand/fonts/space-grotesk-OFL.txt"],
    ["ibm-plex-mono-OFL.txt", "../../packages/brand/fonts/ibm-plex-mono-OFL.txt"],
  ]) assert.equal(sha(join(dest, "licenses", file)), sha(join(web, path)), file);
});

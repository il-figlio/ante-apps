"use strict";
// Build the paired browser tour from approved Mobile view modules. No workspace
// connection, account lookup, native link, clipboard, file picker or live model.
const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");
const { pathToFileURL } = require("node:url");
const { execFileSync } = require("node:child_process");
const esbuild = require("esbuild");
const { views: allowed, shims } = require("./fixture.cjs");
const app = fs.realpathSync(
  path.resolve(__dirname, "../.src/apps/ante-mobile"),
);
const src = path.join(app, "src");
const out = path.join(__dirname, "preview");
const mocks = { ...shims };
const marks = new Set(["../assets/images/ante-mark.png", "../assets/images/ante-mark-inverse.png"]);
const shared =
  /^\.\.\/\.\.\/packages\/ante-identity\/src\/(index|model|mascot|render|shading|voice)\.ts$/;
const localName = (dir, file) => path.relative(dir, file).split(path.sep).join("/");
const python = (file) =>
  execFileSync("python3", ["-B", path.join(__dirname, file), app], { encoding: "utf8" });

// Render the existing SessionScreen scrim with a web linear gradient in place of Expo's native layer.
const frameSource = fs.readFileSync(
  path.join(app, "src/features/sessions/SessionScreen.tsx"),
  "utf8",
);
const scrim = frameSource.match(/export function TopScrim\(\) \{[\s\S]*?\n\}/)[0];
const dimensions = ["SCRIM_MARGIN", "TOP_FADE"].map(
  (k) => frameSource.match(new RegExp("const " + k + " = [0-9]+;"))[0],
);
mocks["frame-scrim"] =
  'import {useColors,withAlpha} from "@/ui/theme";import {use,createContext} from "react";export const SessionLayoutContext=createContext(null);' +
  dimensions.join("") +
  'const LinearGradient=({style,colors,locations})=><div aria-hidden="true" style={{...style,pointerEvents:"none",backgroundImage:"linear-gradient(to bottom,"+colors.map((v,i)=>v+" "+locations[i]*100+"%").join(",")+")"}}/>;' +
  scrim;

function adapt(b) {
  b.onResolve({ filter: /.*/ }, (args) => {
    const spec = args.path;
    if (spec === "react-native")
      return { path: path.join(app, "node_modules/react-native-web/dist/index.js") };
    const own = args.importer.startsWith(src + path.sep);
    const name = spec.startsWith("@/")
      ? spec.slice(2)
      : own && spec.startsWith(".")
        ? localName(src, path.resolve(path.dirname(args.importer), spec))
        : spec;
    if (Object.hasOwn(mocks, name)) return { path: name, namespace: "adapter" };
    if (spec.startsWith("@/") || (own && spec.startsWith("."))) {
      if (!allowed.has(name) && !marks.has(name)) throw Error("Unlisted app dependency: " + name);
    } else if (own || args.namespace === "adapter" || args.importer === "<stdin>") {
      if (
        ![
          "react",
          "react/jsx-runtime",
          "react-dom/client",
          "@ante/identity",
          "@hugeicons/react-native",
        ].includes(spec) &&
        !spec.startsWith("@hugeicons/core-free-icons/")
      ) {
        throw Error("Unlisted dependency: " + name);
      }
    }
    return null;
  });
  b.onLoad({ filter: /.*/, namespace: "adapter" }, (args) => ({
    contents: mocks[args.path],
    loader: "tsx",
    resolveDir: app,
  }));
  b.onLoad({ filter: /.*/, namespace: "file" }, (args) => {
    const file = localName(app, args.path);
    if (file.startsWith("node_modules/") || file.includes("/node_modules/")) return null;
    if (file.startsWith("src/") && allowed.has(file.slice(4).replace(/\.tsx?$/, ""))) return null;
    if (marks.has("../" + file) || shared.test(file)) return null;
    throw Error("Unlisted source: " + file);
  });
}

async function build() {
  const changes = JSON.parse(python("demo-data.py"));
  mocks["sample-files"] = "export default " + JSON.stringify(changes);
  const lib = await import(
    pathToFileURL(path.join(app, "node_modules/react-material-icon-theme/dist/index.esm.js")).href
  );
  const kind = lib.getFileIcon({ fileExtension: "js", fallback: "", iconPack: "" });
  assert.equal(kind, "javascript");
  const icon = lib.getIconSvg(kind);
  assert(icon.startsWith("<svg"));
  mocks["react-material-icon-theme"] =
    'export const getFileIcon=({fileExtension})=>fileExtension==="js"?"javascript":"",getFolderIcon=()=>"",getIconSvg=key=>key==="javascript"?' +
    JSON.stringify(icon) +
    ":null";
  const r = await esbuild.build({
    absWorkingDir: app,
    bundle: true,
    write: false,
    metafile: true,
    platform: "browser",
    jsx: "automatic",
    minify: true,
    legalComments: "eof",
    sourcemap: false,
    logLevel: "silent",
    loader: { ".png": "dataurl" },
    resolveExtensions: [
      ".web.tsx",
      ".web.ts",
      ".web.jsx",
      ".web.js",
      ".tsx",
      ".ts",
      ".jsx",
      ".js",
      ".mjs",
      ".json",
    ],
    nodePaths: [path.join(app, "node_modules")],
    tsconfigRaw: { compilerOptions: { jsx: "react-jsx" } },
    define: { "process.env.NODE_ENV": '"production"', __DEV__: "false" },
    alias: {
      "@": src,
      "@ante/identity": path.resolve(app, "../../packages/ante-identity/src/index.ts"),
    },
    stdin: {
      contents: fs.readFileSync(path.join(__dirname, "preview-ui.tsx"), "utf8"),
      loader: "tsx",
      resolveDir: app,
    },

    plugins: [{ name: "paired-views", setup: adapt }],
  });
  const inputs = Object.keys(r.metafile.inputs).sort();
  const views = inputs.filter((k) => k.startsWith("src/"));
  assert.deepEqual(views.map((v) => v.slice(4).replace(/\.tsx?$/, "")).sort(), [...allowed].sort());
  const assets = inputs.filter((k) => shared.test(k) || k.startsWith("assets/"));
  const packages = [
    ...new Set([
      ...inputs
        .filter((k) => k.includes("node_modules/"))
        .map(
          (k) =>
            k
              .split("node_modules/")
              .pop()
              .match(/^(@[^/]+\/)?[^/]+/)[0],
        ),
      "react-material-icon-theme",
    ]),
  ].sort();
  const adapters = inputs
    .filter((k) => k.startsWith("adapter:"))
    .map((k) => k.slice("adapter:".length));
  const js = r.outputFiles[0].text;
  assert.equal(r.outputFiles.length, 1);
  assert(!js.includes(app) && !js.includes(__dirname) && !js.includes("sourceMappingURL"));
  assert(!/<\/script/i.test(js) && !js.includes("<!--"));
  const html =
    '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><title>Ante Mobile · Scripted preview</title><meta name="color-scheme" content="light dark"><style>html,body,#root{height:100%;width:100%;margin:0;overflow:hidden;background:#f7f7f7}#root{display:flex;flex-direction:column} @media(prefers-color-scheme:dark){html,body,#root{background:#131313}}</style></head><body><div id="root"></div><script src="app.js"></script></body></html>\n';
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, "index.html"), html);
  fs.writeFileSync(path.join(out, "app.js"), js);

  const inline = html.replace(
    '<script src="app.js"></script>',
    () => "<script>" + js + "</script>",
  );
  assert(inline.includes(js));
  fs.writeFileSync(path.join(__dirname, "preview-inline.html"), inline);
  fs.writeFileSync(
    path.join(__dirname, "preview-sources.json"),
    JSON.stringify({ views, assets, packages, adapters }, null, 2) + "\n",
  );
  process.stdout.write(python("inventory.py"));
  console.log(
    views.length,
    "Mobile sources",
    Buffer.byteLength(js),
    "bytes",
    packages.length,
    "dependencies",
  );
}
build().catch((e) => {
  console.error(e.message);
  process.exitCode = 1;
});

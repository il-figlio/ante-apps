import { defineConfig, loadEnv, type Plugin, type Rollup } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { fileURLToPath } from "node:url";
import { writeGenerated } from "./scripts/changelog.mjs";

// @ts-expect-error process is a nodejs global
const host = process.env.TAURI_DEV_HOST;

// Shiki loads every grammar and theme through a dynamic import. Both the page and the code-highlight
// worker import shiki, and Vite builds a worker as a separate bundle that never shares chunks with the
// page, so each of ~290 grammar/theme chunks (about 8 MB of a 34 MB `dist/`) was emitted twice under
// two different content hashes (the two bundles minify the same module differently). Giving these
// chunks a name without a hash makes both bundles write the same file, so one copy remains. That is
// only safe for a chunk whose sole export is `default`: another chunk that imports a grammar
// statically gets it as a shared chunk with minifier-chosen export names (`a`, `b`, ...) that can differ
// between the two bundles, so those keep their content hash and stay duplicated. A grammar or theme
// chunk holds only modules from its own package, so its imports of other grammars use the same
// hash-free names in both bundles; languages and themes go to separate folders because a few names
// (for example `red`) exist in both. Everything else keeps its content hash.
function chunkFileNames(chunk: Rollup.PreRenderedChunk) {
  const defaultOnly = chunk.exports.length === 1 && chunk.exports[0] === "default";
  const only = (pkg: string) =>
    defaultOnly &&
    chunk.moduleIds.length > 0 &&
    chunk.moduleIds.every((id) => id.includes(`/node_modules/@shikijs/${pkg}/`));
  if (only("langs")) return "assets/shiki-langs/[name].js";
  if (only("themes")) return "assets/shiki-themes/[name].js";
  return "assets/[name]-[hash].js";
}

/**
 * `@antigma/ante-sdk` ships Node transports (stdio, WebSocket) next to its
 * pure protocol helpers, and its single entry point imports them statically.
 * The webview uses only the helpers (anteProtocol.ts), so the Node built-ins
 * those transports import resolve to stubs that throw if ever called. Scoped
 * to imports made from inside the SDK; nothing else is affected.
 */
const ANTE_SDK_NODE_STUBS: Record<string, string[]> = {
  "node:child_process": ["spawn"],
  "node:fs": ["accessSync", "constants"],
  "node:os": ["homedir"],
  "node:path": ["delimiter", "isAbsolute", "join"],
  "node:net": ["createConnection"],
  "node:timers": ["setTimeout"],
};
const ANTE_SDK_STUB_PREFIX = "\0ante-sdk-node-stub:";

function anteSdkBrowserShim(): Plugin {
  return {
    name: "ante-sdk-browser-shim",
    enforce: "pre",
    resolveId(source, importer) {
      if (!importer?.includes("/@antigma/ante-sdk/") || !(source in ANTE_SDK_NODE_STUBS)) return null;
      return `${ANTE_SDK_STUB_PREFIX}${source}`;
    },
    load(id) {
      if (!id.startsWith(ANTE_SDK_STUB_PREFIX)) return null;
      const module = id.slice(ANTE_SDK_STUB_PREFIX.length);
      const names = ANTE_SDK_NODE_STUBS[module] ?? [];
      const fail = `() => { throw new Error("${module} is not available in the webview; pass ante-sdk a transport"); }`;
      return names
        .map((name) => (name === "constants" || name === "delimiter"
          ? `export const ${name} = ${name === "delimiter" ? '":"' : "{}"};`
          : `export const ${name} = ${fail};`))
        .join("\n");
    },
  };
}

/**
 * Settings > What's new: parses CHANGELOG.md into src/generated/changelog.json.
 * Runs when a build or the dev server starts; the file is gitignored.
 */
function whatsNewData(): Plugin {
  return {
    name: "ante-whats-new-data",
    buildStart() {
      writeGenerated(fileURLToPath(new URL(".", import.meta.url)));
    },
  };
}

/** The source-only identity package shared with the phone (packages/ante-identity). */
const identityEntry = fileURLToPath(new URL("../../packages/ante-identity/src/index.ts", import.meta.url));
/** The source-only model registry (packages/ante-models). */
const modelsEntry = fileURLToPath(new URL("../../packages/ante-models/src/index.ts", import.meta.url));

export default defineConfig(async ({ mode }) => {
  const stable = mode === "stable";
  // Remote machines release gate (round 12): off unless VITE_REMOTE_MACHINES=1 (environment or a .env file, the
  // same places scripts/release.mjs refuses). The Rust side is the `remote-machines` cargo feature.
  const remoteMachines =
    loadEnv(mode, process.cwd(), "VITE_").VITE_REMOTE_MACHINES === "1" ||
    process.env.VITE_REMOTE_MACHINES === "1";

  return {
    define: { __ANTE_REMOTE_MACHINES__: JSON.stringify(remoteMachines) },
    plugins: [anteSdkBrowserShim(), react(), tailwindcss(), whatsNewData()],
    worker: { format: "es", rollupOptions: { output: { chunkFileNames } } },
    resolve: {
      alias: [
        {
          find: /^@ante\/identity$/,
          replacement: identityEntry,
        },
        {
          find: /^@ante\/models$/,
          replacement: modelsEntry,
        },
      ],
    },
    clearScreen: false,
    build: {
      rollupOptions: {
        output: { chunkFileNames },
        // Both bundles write the same hash-free grammar/theme file (see chunkFileNames); rollup reports
        // every one of those as an overwritten file. The two copies are interchangeable by construction.
        onwarn(warning, warn) {
          if (
            warning.code === "FILE_NAME_CONFLICT" &&
            /assets\/shiki-(?:langs|themes)\//.test(warning.message)
          ) {
            return;
          }
          warn(warning);
        },
        // The quick composer panel loads its own page so it does not boot the
        // whole workspace.
        input: {
          main: "index.html",
          quickComposer: "quick-composer.html",
          anteChat: "ante-chat.html",
          ...(mode.startsWith("benchmark")
            ? { workspaceBenchmark: "tests/browser/workspace-performance.html" }
            : {}),
        },
      },
    },
    server: {
      // The dev server may serve the identity and model packages from outside the app folder.
      fs: {
        allow: [
          fileURLToPath(new URL(".", import.meta.url)),
          fileURLToPath(new URL("../../packages/ante-identity", import.meta.url)),
          fileURLToPath(new URL("../../packages/ante-models", import.meta.url)),
        ],
      },
      port: 1420,
      strictPort: true,
      host: host || false,
      hmr: stable
        ? false
        : host
          ? {
              protocol: "ws",
              host,
              port: 1421,
            }
          : undefined,
      watch: {
        ignored: stable ? ["**/*"] : ["**/src-tauri/**"],
      },
    },
  };
});

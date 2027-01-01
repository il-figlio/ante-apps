// Builds the demo against Ante Desktop's own Vite config, from a read-only snapshot of
// apps/ante-desktop from the selected source in ../.src (see ../prepare.sh). The native projects stay unchanged.
import { readFileSync } from "node:fs";
import { demoOnly } from "./demoOnly";
import { fileURLToPath } from "node:url";
import desktopConfig from "../.src/apps/ante-desktop/vite.config.ts";

const here = fileURLToPath(new URL(".", import.meta.url));
const desktop = fileURLToPath(new URL("../.src/apps/ante-desktop/", import.meta.url));

// Demo-only filter for Settings > What's new: show only Ante Desktop's own releases, with no
// upstream history and no obsolete display names. The upstream
// section disappears on its own once no upstream releases are bundled.
const demoChangelogFilter = {
  name: "ante-tour-changelog-filter",
  enforce: "post" as const,
  transform(code: string, id: string) {
    if (id.includes("CHANGELOG.md?raw")) {
      // The raw plugin already wrapped the markdown: `export default "<escaped>"`.
      const literal = code.match(/^export default ("(?:[^"\\]|\\.|\\\n)*")/m);
      if (!literal) throw new Error("changelog filter: raw markdown not found");
      return { code: `export default ${JSON.stringify(filterRawChangelog(JSON.parse(literal[1])))}`, map: null };
    }
    if (!id.includes("src/generated/changelog.json")) return null;
    // Vite 7's json plugin (namedExports) emits `export const releases = /* #__PURE__ */
    // JSON.parse("<escaped json>"); export default { releases };` for this file. Pull the
    // serialized value straight out of the literal; other forms fall back to plain parsing.
    const literal = code.match(/JSON\.parse\(("(?:[^"\\]|\\.)*")\)/s);
    const data = (literal
      ? { releases: JSON.parse(JSON.parse(literal[1])) }
      : JSON.parse(
          code
            .trim()
            .replace(/^export\s+default\s*/, "")
            .replace(/^export\s+const\s+\w+\s*=\s*/, "")
            .replace(/;\s*$/, ""),
        )) as { releases: Array<Record<string, unknown>> };
    if (!Array.isArray(data.releases)) throw new Error("changelog filter: unexpected shape");
    const stale = staleName;
    data.releases = (data.releases as any[])
      .filter((r) => !r.upstream)
      .map((r) => ({
        ...r,
        intro: stale.test(String(r.intro ?? "")) ? "" : r.intro,
        sections: (r.sections as Array<{ title: string; items: string[] }>)
          .map((s) => ({ ...s, items: s.items.filter((item) => !stale.test(item)) }))
          .filter((s) => s.items.length > 0),
      }));
    return { code: `export default ${JSON.stringify(data)}`, map: null };
  },
};

// Filters the raw CHANGELOG.md the release-notes modal reads: keep the Ante Desktop releases,
// stop at the upstream-history section, and drop any paragraph or bullet naming the old app.
const compatibility = JSON.parse(readFileSync(
  new URL("../.src/apps/ante-desktop/src/shared/lib/desktopCompatibility.json", import.meta.url), "utf8",
));
const retiredNames: string[] = [
  ...compatibility.operatorAliases.filter((alias: string) => alias.length > 4),
  compatibility.phone.agents,
  ...compatibility.branchPrefixes.flatMap((prefix: string) => [prefix + " Desktop", prefix + " Mobile"]),
];
const staleName = new RegExp(retiredNames.map(value => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "i");

function dropStaleBlocks(lines: string[]): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const bullet = line.startsWith("- ");
    if (line.trim() === "" || line.startsWith("#")) {
      out.push(line);
      i += 1;
      continue;
    }
    const block: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() !== "" &&
      !lines[i].startsWith("#") &&
      (block.length === 0 || lines[i].startsWith("- ") === bullet)
    ) {
      block.push(lines[i]);
      i += 1;
    }
    if (!block.some((l) => staleName.test(l))) out.push(...block);
  }
  return out;
}

function filterRawChangelog(markdown: string): string {
  const cutoff = markdown.search(/^## Upstream history\s*$/m);
  const head = cutoff >= 0 ? markdown.slice(0, cutoff) : markdown;
  return dropStaleBlocks(head.split("\n")).join("\n").trimEnd() + "\n";
}

export default async (env: { mode: string; command: string }) => {
  const base = await (desktopConfig as (e: typeof env) => Promise<any>)({ ...env, mode: "production" });
  return {
    ...base,
    plugins: [demoOnly(here, true), ...((base.plugins as unknown[]) ?? []), demoChangelogFilter],
    root: here,
    base: "./",
    resolve: { ...base.resolve, alias: [{ find: /^@desktop\//, replacement: `${desktop}src/` }, ...base.resolve.alias] },
    build: { ...base.build, outDir: fileURLToPath(new URL("../dist/desktop/app", import.meta.url)), emptyOutDir: true, sourcemap: false, reportCompressedSize: false,
      target: "es2022", rollupOptions: { ...base.build.rollupOptions, input: { app: `${here}index.html` } } },
    server: { ...base.server, port: 1436, strictPort: true, fs: { allow: [here, fileURLToPath(new URL("../.src", import.meta.url))] } },
  };
};

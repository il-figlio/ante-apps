import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Plugin } from "vite";

// Only for the browser tour. The synthetic tour has
// fresh in-memory settings on each load, with neither imports nor paired clients.
export function demoOnly(here: string, linkedNotices = false): Plugin {
  const app = resolve(here);
  const desktop = resolve(app, "../.src/apps/ante-desktop");
  const data = resolve(desktop, "src/shared/lib/desktopCompatibility.json");
  const settings = resolve(desktop, "src/features/settings/ui/AboutSection.tsx");
  let replacedData = false;
  let replacedCredits = false;
  return {
    name: "ante-tour-only",
    apply: "build",
    enforce: "pre",
    configResolved(config) {
      if (!app.endsWith("/apps/web/app") || resolve(config.root) !== app ||
          config.build.ssr || config.build.lib ||
          resolve(app, config.build.outDir) !== resolve(app, "../dist/desktop/app")) {
        throw new Error("This adapter is only for the browser tour.");
      }
    },
    load(id) {
      if (id !== data) return null;
      // Vite's JSON plugin handles the replacement as usual. Empty strings
      // would match every prefix, and a shared key would alias all settings.
      const { preferences } = JSON.parse(readFileSync(id, "utf8"));
      replacedData = true;
      return JSON.stringify({
        phone: { agents: "antes", conversationPrefix: "ante:" },
        operatorAliases: [], desktopExecutables: [], branchPrefixes: [],
        orchestrationPrefix: "tour-unused/orchestration/",
        completionPrefix: "tour-unused/completion/",
        assignmentTag: "tour-unused-assignment",
        fields: {}, preferencePrefixes: {},
        preferences: Object.fromEntries(Object.keys(preferences).map(k => [k, "tour-unused/" + k])),
      });
    },
    transform(source, id) {
      if (!linkedNotices || id !== settings) return null;
      // build.js writes this before Vite runs. Preserve the exact three texts
      // and labels in Settings. The rest of the file contains dependency notices.
      const bundle = readFileSync(resolve(app, "../dist/desktop/notices.txt"), "utf8");
      const names = ["LICENSE", "NOTICE", "licenses/LICENSE-APACHE-2.0"];
      let prefix = "";
      const spans = names.map(name => {
        const raw = readFileSync(resolve(desktop, name), "utf8");
        prefix += name + "\n\n";
        const start = prefix.length;
        prefix += raw + "\n\n";
        return [start, start + raw.length];
      });
      if (!bundle.startsWith(prefix)) throw new Error("Tour notice layout changed.");
      function replace(pattern: RegExp, replacement: string) {
        if (!pattern.test(source)) throw new Error("Tour Settings source changed: " + pattern);
        source = source.replace(pattern, () => replacement);
      }
      replace(/^import mitLicense from "[^"]+LICENSE\?raw";\nimport projectNotice from "[^"]+NOTICE\?raw";\nimport apacheLicense from "[^"]+LICENSE-APACHE-2\.0\?raw";\n/m, "");
      replace(/^const \[originalProject\] = .*?;\nconst licenseTexts = \[/m, `
const noticesURL = "../licenses/desktop.txt";
function useTourNotices() {
  const [texts, setTexts] = useState<string[] | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    void fetch(noticesURL, { mode: "same-origin", redirect: "error", credentials: "omit", signal: controller.signal })
      .then(response => response.ok ? response.text() : "")
      .then(body => {
        const names = ${JSON.stringify(names)};
        const spans = ${JSON.stringify(spans)};
        if (body.length !== ${bundle.length} || !spans.every(([start], i) =>
          body.slice(start - names[i].length - 2, start) === names[i] + "\\n\\n")) return;
        if (!controller.signal.aborted) setTexts(spans.map(([start, end]) => body.slice(start, end)));
      })
      .catch(() => {}); // The direct link stays available even if embedding fails.
    return () => controller.abort();
  }, []);
  return texts;
}
function LicenseDisclosure({ texts }: { texts: string[] }) {
const [mitLicense, projectNotice, apacheLicense] = texts;
const [originalProject] = projectNotice.trimStart().split(/\\s+/, 1);
const licenseTexts = [`);
      replace(/^function LicenseDisclosure\(\) \{\n/m, "");
      replace(/^  const \[appVersion, setAppVersion\] = useState\("…"\);/m,
        `  const texts = useTourNotices();
  const originalProject = texts?.[1].trimStart().split(/\\s+/, 1)[0];
  const [appVersion, setAppVersion] = useState("…");`);
      replace(/Includes \{originalProject\} \(MIT,/, 'Includes {originalProject ?? <a href={noticesURL} target="_blank" rel="noopener">the original project</a>} (MIT,');
      replace(/<li><LicenseDisclosure \/><\/li>/, `<li>{texts && <LicenseDisclosure texts={texts} />}</li>
            <li><a href={noticesURL} target="_blank" rel="noopener" className="underline">All licenses and notices</a></li>`);
      replacedCredits = true;
      return { code: source, map: null };
    },
    generateBundle() {
      if (!replacedData || (linkedNotices && !replacedCredits)) {
        this.error("Expected tour inputs were not transformed. Check the snapshot and plugin order.");
      }
    },
  };
}

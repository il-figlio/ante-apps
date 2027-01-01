// Renders every Ante Mobile launcher raster from the vector masters in this directory.
// Build-time tool only; nothing at runtime depends on it. No dependencies.
//
//   node apps/ante-mobile/assets/icon-source/render.mjs
//
// Needs headless Chrome (set CHROME to override). Everything is rasterised from the SVGs here,
// never resampled from a smaller bitmap.
//
// assets/images/splash-icon.png is deliberately NOT regenerated: the splash keeps the Ante
// pixel mascot (see PROVENANCE.md).

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ASSETS = join(HERE, "..");
const CHROME = process.env.CHROME || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

const tmp = mkdtempSync(join(tmpdir(), "mcm-icons-"));
process.on("exit", () => rmSync(tmp, { recursive: true, force: true }));

function render(svg, out, size) {
  const page = join(tmp, `p-${Math.random().toString(36).slice(2)}.html`);
  writeFileSync(
    page,
    `<!doctype html><html><body style="margin:0;padding:0;background:transparent">` +
      `<div style="width:${size}px;height:${size}px;overflow:hidden">${svg.replace(
        /<svg /,
        `<svg width="${size}" height="${size}" `,
      )}</div></body></html>`,
  );
  mkdirSync(dirname(out), { recursive: true });
  execFileSync(CHROME, [
    "--headless=new",
    "--disable-gpu",
    "--hide-scrollbars",
    "--force-device-scale-factor=1",
    "--default-background-color=00000000",
    `--window-size=${size},${size}`,
    `--screenshot=${out}`,
    `file://${page}`,
  ], { stdio: "ignore" });
}

const tile = readFileSync(join(HERE, "app-icon.svg"), "utf8");   // full-bleed, no rounding (iOS masks it)
const mark = readFileSync(join(HERE, "mark-only.svg"), "utf8");  // transparent ground

// iOS / Expo launcher icon
render(tile, join(ASSETS, "images", "icon.png"), 1024);
render(tile, join(ASSETS, "app.icon", "Assets", "icon.png"), 1024);

// Android adaptive icon
render(tile.replace(/<g id="mark"[\s\S]*?<\/g>/, ""), join(ASSETS, "images", "android-icon-background.png"), 512);
render(mark, join(ASSETS, "images", "android-icon-foreground.png"), 512);
render(mark.replace(/fill="#EA5518"/, 'fill="#FFFFFF"'), join(ASSETS, "images", "android-icon-monochrome.png"), 432);

// Web
render(tile, join(ASSETS, "images", "favicon.png"), 48);

// Hand-off master for the brand package
render(tile, join(HERE, "master-1024.png"), 1024);

console.log("icons rendered from", HERE);

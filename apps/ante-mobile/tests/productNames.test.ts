// @vitest-environment node
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

import previous from "../compatibility/protocol-v1.json";
import upstream from "../licenses/upstream.json";
import retired from "./retired-products.json";

// The compatibility map and third-party notices preserve interoperability and attribution.
// Do not paste their historical names back into app code or path names.
it("keeps retired product names out of Mobile source, scripts and native modules", () => {
  const literal = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp([
    retired.productPattern,
    retired.nounPattern,
    ...[upstream.name, previous.anteId, previous.selection, ...Object.values(previous.preferences)].map(literal),
  ].join("|"), "i");
  const matches: string[] = [];
  function visit(folder: string) {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const path = join(folder, entry.name);
      if (entry.isDirectory()) {
        if (!["node_modules", "build", ".gradle", ".cxx"].includes(entry.name)) visit(path);
      } else if (entry.isFile() && /\.(?:[cm]?jsx?|tsx?|swift|kt|podspec|sh)$/.test(entry.name)) {
        if (pattern.test(path) || pattern.test(readFileSync(path, "utf8"))) matches.push(path);
      }
    }
  }
  for (const folder of ["src", "scripts", "plugins", "modules", "tests"]) visit(folder);
  expect(matches).toEqual([]);
});

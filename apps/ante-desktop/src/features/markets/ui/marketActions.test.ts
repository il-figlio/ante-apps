import { describe, expect, it } from "vitest";
import { askAgentPrompt, rowMenuItems } from "./marketActions";

const row = { coin: "xyz:TSLA", price: 390.6, change24h: 0.012, funding: 0.0000125 };

describe("market action text", () => {
  it("never shows a builder prefix or a raw k name", () => {
    const builder = askAgentPrompt(row, "xyz:TSLA");
    expect(builder).toContain("TSLA market (builder venue xyz)");
    expect(builder).not.toContain("xyz:");
    expect(builder).toContain("hl_search for TSLA");
    const scaled = askAgentPrompt({ ...row, coin: "kPEPE" }, "kPEPE");
    expect(scaled).toContain("PEPE ×1000");
    expect(scaled).not.toContain("kPEPE");
    const menu = rowMenuItems("xyz:TSLA", false, true).find((item) => item.kind === "item" && item.id === "ticker");
    expect(menu && "description" in menu ? menu.description : "").toBe("Show TSLA first in the menu bar");
  });

  it("keeps the plain perp wording and its exact tool call", () => {
    const text = askAgentPrompt(null, "BTC");
    expect(text).toContain("BTC perpetual market");
    expect(text).toContain("hl_market for BTC");
  });
});

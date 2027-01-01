import { describe, expect, it } from "vitest";
import { appBrief } from "./appBrief";

describe("appBrief", () => {
  it("is a few lines pointing at the tools, help and guide", () => {
    const text = appBrief(true, "/Apps/ante-desktop app");
    expect(text.split("\n").length).toBeLessThanOrEqual(6);
    expect(text.length).toBeLessThan(900);
    expect(text).toContain("built-in tools for project files");
    expect(text).toContain("Reserve ante_desktop__* for Desktop actions");
    expect(text).toContain("/Apps/ante-desktop app --help");
    expect(text).toContain("/Apps/ante-desktop app guide");
    expect(text).not.toContain("sessions.start");
  });
  it("names /operator when access comes from it", () => {
    expect(appBrief(false, "x app")).toContain("/operator");
    expect(appBrief(true, "x app")).not.toContain("/operator");
  });
});

import { describe, expect, it } from "vitest";
import {
  detectDevUrl,
  isLoopbackHost,
  normalizePreviewInput,
  parsePreviewUrl,
  routeLink,
} from "./previewUrl";

describe("preview url routing", () => {
  it("recognises loopback hosts", () => {
    for (const h of ["localhost", "127.0.0.1", "[::1]", "::1", "0.0.0.0", "LOCALHOST"])
      expect(isLoopbackHost(h)).toBe(true);
    for (const h of ["antigma.ai", "localhost.evil.com", "192.168.1.2"])
      expect(isLoopbackHost(h)).toBe(false);
  });

  it("routes loopback to the pane, others and cmd-click outside", () => {
    expect(routeLink("http://127.0.0.1:4321/x.html")).toBe("preview");
    expect(routeLink("http://localhost:5173")).toBe("preview");
    expect(routeLink("http://[::1]:3000/")).toBe("preview");
    expect(routeLink("https://antigma.ai")).toBe("external");
    expect(routeLink("http://localhost:5173", { metaKey: true })).toBe("external");
    expect(routeLink("https://antigma.ai", { ctrlKey: true })).toBe("external");
  });

  it("ignores non-web and credentialed links", () => {
    for (const h of ["javascript:alert(1)", "mailto:a@b.co", "file:///etc/hosts", "./x.md", "antigma.ai", "http://u:p@localhost/"])
      expect(routeLink(h)).toBe("ignore");
  });

  it("normalises address-bar input", () => {
    expect(normalizePreviewInput("localhost:5173/x")).toBe("http://localhost:5173/x");
    expect(normalizePreviewInput("[::1]:3000")).toBe("http://[::1]:3000");
    expect(normalizePreviewInput("antigma.ai")).toBe("https://antigma.ai");
    expect(parsePreviewUrl("mailto:a@b.co")).toBeUndefined();
    expect(parsePreviewUrl("javascript:alert(1)")).toBeUndefined();
    expect(parsePreviewUrl("127.0.0.1:4321")?.hostname).toBe("127.0.0.1");
  });
});

describe("detectDevUrl", () => {
  it("finds common dev-server banners", () => {
    expect(detectDevUrl("  \x1b[32m➜\x1b[39m  Local:   \x1b[36mhttp://localhost:\x1b[1m5173\x1b[22m/\x1b[39m\n")).toBe(
      "http://localhost:5173/",
    );
    expect(detectDevUrl("Server listening on http://0.0.0.0:3000")).toBe("http://localhost:3000/");
    expect(detectDevUrl("ready - started server on 127.0.0.1:3000, url: http://127.0.0.1:3000")).toBe(
      "http://127.0.0.1:3000/",
    );
    expect(detectDevUrl("Serving at http://[::1]:8080/index.html.")).toBe("http://[::1]:8080/index.html");
  });

  it("ignores unrelated output and remote URLs", () => {
    expect(detectDevUrl("compiled in 120ms")).toBeUndefined();
    expect(detectDevUrl("Local: https://example.com/")).toBeUndefined();
    expect(detectDevUrl("see http://localhost:3000 for docs")).toBeUndefined();
  });
});

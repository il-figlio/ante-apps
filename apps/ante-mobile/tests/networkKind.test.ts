import { describe, expect, it } from "vitest";
import { classifyHost, pillLabel } from "@/features/connection/networkKind";

describe("connection pill classification", () => {
  it("calls 100.64.0.0/10 and *.ts.net Tailscale", () => {
    for (const host of ["100.64.0.1", "100.100.5.5", "100.127.255.254", "mac.tail1234.ts.net", "MAC.TS.NET"])
      expect(classifyHost(host)).toBe("tailscale");
    expect(classifyHost("100.63.255.255")).toBe("remote");
    expect(classifyHost("100.128.0.1")).toBe("remote");
    expect(classifyHost("fd7a:115c:a1e0::1")).toBe("tailscale");
  });
  it("calls other private addresses LAN", () => {
    for (const host of ["10.0.0.5", "172.16.0.1", "172.31.255.1", "192.168.1.20", "169.254.3.3", "fd12::1", "fe80::1", "[fd12::1]", "studio.local"])
      expect(classifyHost(host)).toBe("lan");
    expect(classifyHost("172.32.0.1")).toBe("remote");
    expect(classifyHost("172.15.0.1")).toBe("remote");
  });
  it("calls everything else Remote", () => {
    for (const host of ["8.8.8.8", "example.com", "2001:db8::1", "notts.net.example.com"])
      expect(classifyHost(host)).toBe("remote");
  });
  it("words the pill", () => {
    expect(pillLabel({ connected: true, host: "100.64.1.1" })).toBe("Tailscale");
    expect(pillLabel({ connected: true, host: "192.168.0.2" })).toBe("LAN");
    expect(pillLabel({ connected: true, host: "1.2.3.4" })).toBe("Remote");
    expect(pillLabel({ connected: true })).toBe("Connected");
    const at = new Date(2026, 10, 12, 14, 2).getTime();
    expect(pillLabel({ connected: false, offlineSince: at })).toBe("Offline since 14:02");
  });
});

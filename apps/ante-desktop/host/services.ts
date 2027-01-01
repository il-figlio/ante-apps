import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AuditLog, HostApprovals } from "./approvals";
import { BrowserManager } from "./browser";
import { BrowserProcesses, remoteBrowserGate, verifyInstalled } from "./browser/launch";
import { RelayClient } from "./browser/relay-client";
import { ProcessViewer } from "./browser/viewer";
import browsePin from "./vendor/browse/PIN.json";
import opentunnelPin from "./vendor/opentunnel/PIN.json";
import { beforeReplacing } from "./kept";
import type { HostServices } from "./server";
import { defaultRunner, ShareManager, type ShareSettings } from "./tunnel";

/**
 * Builds the optional remote-browser and sharing services from what is installed on this machine. Nothing starts
 * unless a pinned build is present AND matches its PIN.json (commit, patch hashes, binary hash). Failures are
 * returned as reasons, never thrown: a machine without the tools simply does not advertise the capability.
 *
 *   ANTE_BROWSE_DIR       output directory of vendor/browse/build.mjs (also needs --remote-browser or
 *                         ANTE_REMOTE_BROWSER_VERIFIED=1, and Linux: the release gate, see remoteBrowserGate)
 *   ANTE_CHROMIUM         the Chromium binary the dedicated browser runs
 *   (the virtual display is chosen by Xvfb with -displayfd and verified; ANTE_BROWSER_DISPLAY is ignored)
 *   ANTE_NOVNC_DIR        the noVNC web client for the viewer
 *   ANTE_OPENTUNNEL_DIR   output directory of vendor/opentunnel/build.mjs
 */
export function createHostServices(options: { directory: string; hostPort: number; env?: NodeJS.ProcessEnv; /** --remote-browser */ remoteBrowser?: boolean; platform?: NodeJS.Platform }): { services: HostServices; reasons: string[]; close: () => Promise<void> } {
  const env = options.env ?? process.env;
  const reasons: string[] = [];
  const audit = new AuditLog(join(options.directory, "audit", "remote.jsonl"));
  const approvals = new HostApprovals(audit);
  const services: HostServices = { approvals };
  const closers: Array<() => Promise<void> | void> = [() => approvals.denyAll()];
  let relayPort = Number(env.ANTE_BROWSER_RELAY_PORT ?? 19988);
  let viewerPort = 0;

  // Release gate: without the explicit opt-in on Linux there is no browser service, so the host does not advertise
  // `browser`, no browser.* method exists, no viewer is created and nothing is started.
  const gate = remoteBrowserGate({ env, platform: options.platform, flag: options.remoteBrowser });
  if (env.ANTE_BROWSE_DIR && !gate.enabled) reasons.push(`browser: ${gate.reason}`);
  if (env.ANTE_BROWSE_DIR && gate.enabled) {
    try {
      const installed = verifyInstalled(env.ANTE_BROWSE_DIR, browsePin);
      const stateDir = join(options.directory, "browser");
      const ownerTokenFile = join(stateDir, "owner", "owner-token");
      const relay = new RelayClient({
        port: relayPort,
        relayToken: () => readFileSync(join(stateDir, "relay-token"), "utf8").trim(),
        ownerToken: () => readFileSync(ownerTokenFile, "utf8").trim(),
      });
      let processes: BrowserProcesses | undefined;
      const viewer = new ProcessViewer({ display: () => processes?.display, webRoot: env.ANTE_NOVNC_DIR ?? "/usr/share/novnc", xauthority: join(stateDir, "Xauthority") });
      const manager = new BrowserManager(relay, viewer, approvals, audit);
      services.browser = manager;
      if (env.ANTE_CHROMIUM) {
        const started = new BrowserProcesses({
          browse: installed, chromium: env.ANTE_CHROMIUM, stateDir, profileDir: join(options.directory, "browser-profile"),
          port: relayPort, ownerTokenFile, gate,
        });
        processes = started;
        // Xvfb picks and reports a free display; the browser and viewer wait for it and for the owner check on its socket.
        // On failure nothing falls back to a fixed display: the viewer has none and refuses to start.
        started.start().catch((error) => { reasons.push(`browser display: ${error instanceof Error ? error.message : String(error)}`); });
        closers.push(() => started.stop());
      }
      manager.startPolling();
      closers.push(() => manager.stopPolling());
    } catch (error) {
      reasons.push(`browser: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  if (env.ANTE_OPENTUNNEL_DIR) {
    try {
      const installed = verifyInstalled(env.ANTE_OPENTUNNEL_DIR, opentunnelPin, "opentunnel");
      const settingsPath = join(options.directory, "tunnel-settings.json");
      const settings = {
        get: (): ShareSettings => {
          try {
            return JSON.parse(readFileSync(settingsPath, "utf8")) as ShareSettings;
          } catch {
            return {};
          }
        },
        set: (next: ShareSettings) => {
          mkdirSync(options.directory, { recursive: true, mode: 0o700 });
          beforeReplacing(settingsPath, (value) => typeof value === "object" && value !== null);
          const tmp = `${settingsPath}.tmp`;
          writeFileSync(tmp, JSON.stringify(next), { mode: 0o600 });
          renameSync(tmp, settingsPath);
          if (existsSync(settingsPath)) chmodSync(settingsPath, 0o600);
        },
      };
      const shares = new ShareManager({
        stateDir: join(options.directory, "tunnel"),
        approvals, audit, settings: settings.get, run: defaultRunner(installed.binary),
        reserved: () => [options.hostPort, relayPort, viewerPort].filter((port) => port > 0),
      });
      services.shares = shares;
      services.shareSettings = settings;
      closers.push(() => shares.stopAll("app-quit"));
    } catch (error) {
      reasons.push(`sharing: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return { services, reasons, close: async () => { for (const close of closers) await close(); } };
}

import { listen } from "@tauri-apps/api/event";
import { useCallback, useEffect, useState } from "react";
import { revealPath } from "../../../platform/tauri/fs";
import { RefreshCw } from "../../../shared/ui/icons";
import {
  listPluginServices,
  listPlugins,
  openPluginPanel,
  pluginLogs,
  stopPluginService,
  refreshPluginCatalog,
  reloadPlugins,
  isTrustChangedError,
  setPluginEnabled,
  trustPlugin,
  type PluginInfo,
  type PluginListing,
  type PluginServiceStatus,
} from "../model/plugins";
import { type OverflowItem, type PrimaryAction } from "../model/pluginView";
import { ExtensionsSection } from "./ExtensionsSection";
import { PluginCard } from "./PluginCard";
import { PluginTrustDialog } from "./PluginTrustDialog";

type Review = {
  plugin: PluginInfo;
  notice: string | null;
  error: string | null;
};

export function PluginsSettings({ cwd }: { cwd: string }) {
  const [listing, setListing] = useState<PluginListing | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [logs, setLogs] = useState<{ id: string; text: string } | null>(null);
  const [services, setServices] = useState<PluginServiceStatus[]>([]);
  const [review, setReview] = useState<Review | null>(null);
  const project = cwd || null;

  const loadServices = useCallback(() => {
    void listPluginServices(project)
      .then(setServices)
      .catch(() => undefined);
  }, [project]);

  useEffect(() => {
    loadServices();
    let stop: (() => void) | undefined;
    let disposed = false;
    try {
      void listen("ante-plugin-services-changed", loadServices)
        .then((fn) => (disposed ? fn() : (stop = fn)))
        .catch(() => undefined);
    } catch {
      // No Tauri (tests).
    }
    return () => {
      disposed = true;
      stop?.();
    };
  }, [loadServices]);

  const apply = useCallback((next: PluginListing) => {
    setListing(next);
    void refreshPluginCatalog();
  }, []);

  const run = useCallback(
    async (work: () => Promise<PluginListing | void>) => {
      setBusy(true);
      setError(null);
      try {
        const next = await work();
        if (next) apply(next);
      } catch (reason) {
        setError(String(reason));
      } finally {
        setBusy(false);
      }
    },
    [apply],
  );

  useEffect(() => {
    void run(() => listPlugins(project));
    let stop: (() => void) | undefined;
    let disposed = false;
    try {
      void listen("ante-plugins-changed", () => {
        void listPlugins(project)
          .then(apply)
          .catch(() => undefined);
      })
        .then((fn) => (disposed ? fn() : (stop = fn)))
        .catch(() => undefined);
    } catch {
      // No Tauri (tests): no live updates.
    }
    return () => {
      disposed = true;
      stop?.();
    };
  }, [project, run, apply]);

  const onTrust = (plugin: PluginInfo) => {
    if (!project && !plugin.bundled) return;
    // The dialog holds this snapshot: the hash it shows is the hash Rust is
    // asked to trust, and Rust refuses it if the folder changed since.
    setReview({ plugin, notice: null, error: null });
  };

  const confirmTrust = async () => {
    if (!review) return;
    const { plugin } = review;
    setBusy(true);
    setReview({ ...review, error: null });
    try {
      let next = await trustPlugin(project, plugin.id, true, plugin.hash);
      if (!plugin.enabled)
        next = await setPluginEnabled(project, plugin.id, true);
      apply(next);
      setReview(null);
    } catch (reason) {
      if (isTrustChangedError(reason)) {
        // Show the new version for review instead of trusting the old one.
        const fresh = await listPlugins(project).catch(() => null);
        const updated = fresh?.plugins.find((p) => p.id === plugin.id);
        if (fresh) apply(fresh);
        if (updated && !updated.trusted) {
          setReview({
            plugin: updated,
            notice:
              "This plugin changed while you were reviewing it. Check the updated details before trusting it.",
            error: null,
          });
          return;
        }
        setReview(null);
        return;
      }
      setReview({ plugin, notice: null, error: String(reason) });
    } finally {
      setBusy(false);
    }
  };

  const onPrimary = (plugin: PluginInfo, action: PrimaryAction) => {
    if (action.kind === "trust") return onTrust(plugin);
    if (action.kind === "enable")
      return void run(() => setPluginEnabled(project, plugin.id, true));
    void openPluginPanel(project, plugin.id, action.panelId)
      .then(loadServices)
      .catch((reason) => setError(String(reason)));
  };

  const onMenu = (plugin: PluginInfo, item: OverflowItem["id"]) => {
    switch (item) {
      case "folder":
        return void revealPath(plugin.dir).catch((reason) =>
          setError(String(reason)),
        );
      case "logs":
        return void onLogs(plugin);
      case "stop": {
        const live = services.find(
          (s) => s.pluginId === plugin.id && s.state !== "exited",
        );
        if (!live) return;
        return void stopPluginService(project, plugin.id, live.serviceId)
          .then(loadServices)
          .catch((reason) => setError(String(reason)));
      }
      case "disable":
        return void run(() => setPluginEnabled(project, plugin.id, false));
      case "revoke":
        return void run(() => trustPlugin(project, plugin.id, false));
    }
  };

  const onLogs = async (plugin: PluginInfo) => {
    if (logs?.id === plugin.id) return setLogs(null);
    try {
      setLogs({
        id: plugin.id,
        text: (await pluginLogs(plugin.id)) || "(empty)",
      });
    } catch (reason) {
      setError(String(reason));
    }
  };

  const plugins = listing?.plugins ?? [];
  return (
    <div id="setting-plugins" data-setting-id="plugins" className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold">Plugins</h2>
          <p className="mt-1 text-xs text-content/55">
            Plugins add panels, commands and agent tools to Ante Desktop. The
            ones that come with Ante are on. A plugin from a project, or one
            changed since you turned it on, stays off until you review it.
          </p>
          <details className="mt-1.5 text-xs text-content/45">
            <summary className="cursor-pointer">Where plugins live</summary>
            <p className="mt-1.5 select-text">
              This project: <code>{listing?.projectDir ?? "<project>/.ante/plugins"}</code>
              <br />
              All projects: <code>{listing?.userDir ?? "<app data>/plugins"}</code>
            </p>
          </details>
        </div>
        <button
          type="button"
          disabled={busy}
          onClick={() => void run(() => reloadPlugins(project))}
          className="flex items-center gap-1.5 rounded-md border border-stroke px-3 py-1.5 text-xs hover:bg-content/5 disabled:opacity-50"
        >
          <RefreshCw className="size-3.5" />
          Reload
        </button>
      </div>
      {error ? (
        <div
          role="alert"
          className="rounded-md border border-red-500/30 bg-red-500/10 p-3 text-xs text-red-400"
        >
          {error}
        </div>
      ) : null}
      {listing?.mcpNotice ? (
        <pre
          role="status"
          data-plugins-mcp-notice=""
          className="overflow-auto rounded-md border border-amber-500/30 bg-amber-500/10 p-3 font-sans text-xs whitespace-pre-wrap text-amber-500 select-text"
        >
          {listing.mcpNotice}
        </pre>
      ) : null}
      {listing && !plugins.length ? (
        <p className="text-sm text-content/55">
          No plugins yet. Ask an Ante agent to build one, for example
          &ldquo;make a plugin that shows my open pull requests&rdquo;.
        </p>
      ) : null}
      <ul className="space-y-3">
        {plugins.map((plugin) => (
          <PluginCard
            key={`${plugin.scope}:${plugin.id}`}
            plugin={plugin}
            services={services}
            busy={busy}
            logs={logs?.id === plugin.id ? logs.text : null}
            onPrimary={(action) => onPrimary(plugin, action)}
            onMenu={(item) => onMenu(plugin, item)}
          />
        ))}
      </ul>
      <ExtensionsSection />
      {review ? (
        <PluginTrustDialog
          plugin={review.plugin}
          busy={busy}
          notice={review.notice}
          error={review.error}
          onTrust={() => void confirmTrust()}
          onCancel={() => setReview(null)}
        />
      ) : null}
    </div>
  );
}

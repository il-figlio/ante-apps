import { useCallback, useEffect, useState } from "react";
import { RefreshCw } from "../../../shared/ui/icons";
import {
  fetchMarketsServerReport,
  offerBundled,
  summarizeServer,
  registerBundledMarketsServer,
  type MarketsServerReport,
} from "../model/marketsServer";

const BUTTON =
  "rounded-md border border-stroke px-2 py-1 text-xs hover:bg-content/5 disabled:opacity-50";
const TONES = { ok: "text-[#2EBF70] [html.theme-light_&]:text-[#1A8A4F]", warn: "text-[#E4B639] [html.theme-light_&]:text-[#A87508]", off: "text-content/55" } as const;

function Line({ label, value, fixedWidth = true }: { label: string; value: string; fixedWidth?: boolean }) {
  return (
    <div className="flex gap-3 text-xs">
      <dt className="w-28 shrink-0 text-content/45">{label}</dt>
      <dd className={`min-w-0 break-all text-content/80 select-text ${fixedWidth ? "font-mono text-[11px]" : ""}`}>
        {value}
      </dd>
    </div>
  );
}

/**
 * Settings › Markets (H-1): where `ante-markets` points and a one-click
 * "Use bundled ante-markets". Nothing here runs at launch.
 */
export function MarketsSettings() {
  const [report, setReport] = useState<MarketsServerReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ message: string; snippet: string | null } | null>(null);
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(() => {
    void fetchMarketsServerReport().then(
      (next) => {
        setReport(next);
        setError(null);
      },
      (e: Error) => setError(e.message),
    );
  }, []);
  useEffect(refresh, [refresh]);

  const onUseBundled = async () => {
    setBusy(true);
    setNotice(null);
    setError(null);
    try {
      const sync = await registerBundledMarketsServer();
      if (sync.status === "has-comments") {
        setNotice({ message: sync.message ?? "Add the entry by hand.", snippet: sync.snippet });
      } else {
        setNotice({
          message:
            sync.status === "changed"
              ? "ante-markets now runs the bundled server. Markets appears in the sidebar."
              : "ante-markets already runs the bundled server.",
          snippet: null,
        });
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
      refresh();
      // The Markets gate rechecks on focus; nudge it now.
      window.dispatchEvent(new Event("focus"));
    }
  };

  const summary = report ? summarizeServer(report) : null;
  return (
    <div id="setting-markets-server" data-setting-id="markets-server" className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-sm font-semibold">ante-markets server</h2>
          <p className="mt-1 text-xs text-content/55">
            The Markets view and alerts read public Hyperliquid data through the read-only{" "}
            <code>ante-markets</code> MCP server in Ante's <code>mcp_servers</code>. Ante
            Desktop ships a copy of it.
          </p>
        </div>
        <button type="button" className="flex items-center gap-1.5 rounded-md border border-stroke px-3 py-1.5 text-xs hover:bg-content/5" onClick={refresh}>
          <RefreshCw className="size-3.5" />
          Refresh
        </button>
      </div>
      {error ? (
        <div role="alert" className="rounded-md border border-red-500/30 bg-red-500/10 p-3 text-xs text-red-400">
          {error}
        </div>
      ) : null}
      {report && summary ? (
        <div className="space-y-3 rounded-xl border border-content/10 bg-content/3 p-4">
          <div className={`text-[13px] font-medium ${TONES[summary.tone]}`} data-markets-server-status={summary.tone}>
            {summary.label}
          </div>
          <dl className="space-y-1.5">
            <Line label="Settings file" value={report.settingsPath} />
            <Line
              label="Points to"
              value={
                report.entry
                  ? (report.serverPath ?? report.command ?? "—") +
                    (report.serverFileExists === false ? "  (missing)" : "")
                  : "Not listed"
              }
            />
            <Line
              label="Bundled server"
              value={report.bundledPath ? `${report.bundledPath}${report.bundledExists ? "" : "  (missing)"}` : "Not found"}
            />
            <Line label="node" value={report.nodePath ?? "Not found on the app's PATH (will use \"node\")"} />
          </dl>
          {offerBundled(report) ? (
            <div className="flex flex-wrap items-center gap-3 pt-1">
              <button
                type="button"
                className={BUTTON}
                disabled={busy}
                data-markets-use-bundled
                onClick={() => void onUseBundled()}
              >
                {busy ? "Saving…" : "Use bundled ante-markets"}
              </button>
              <span className="text-[11px] text-content/45">
                {report.entry
                  ? "Repoints command and args only; env, enabled_tools and other keys stay."
                  : "Adds the ante-markets entry to Ante's settings."}
              </span>
            </div>
          ) : null}
        </div>
      ) : !error ? (
        <p className="text-xs text-content/45">Checking…</p>
      ) : null}
      {notice ? (
        <div
          role="status"
          className={`rounded-md border p-3 text-xs ${
            notice.snippet
              ? "border-[#E4B639]/30 bg-[#3D331A] text-[#F2C36B] [html.theme-light_&]:bg-[#F8ECCA] [html.theme-light_&]:text-[#855C00]"
              : "border-content/10 text-content/70"
          }`}
        >
          <div>{notice.message}</div>
          {notice.snippet ? (
            <pre className="mt-2 overflow-auto rounded bg-content/5 p-2 font-mono text-[11px] whitespace-pre text-content/75 select-text">
              {notice.snippet}
            </pre>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

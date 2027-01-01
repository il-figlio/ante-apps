import { useCallback, useEffect, useState } from "react";
import { visible } from "../../mobile/model/phoneToolApprovals";
import {
  extensionActions,
  extensionStatusText,
  formatBytes,
  installExtension,
  listExtensions,
  refreshMarketsAvailable,
  setExtensionCatalog,
  uninstallExtension,
  type ExtensionPermissions,
  type ExtensionRow,
  type ExtensionsListing,
} from "../model/extensions";
import { refreshPluginCatalog } from "../model/plugins";

type Review = { row: ExtensionRow; permissions: ExtensionPermissions; added: string[] };
type Removing = { row: ExtensionRow; deleteData: boolean };

/**
 * Settings › Plugins › Extensions: optional apps from the local catalog.
 * Install / Update / Uninstall with an explicit permission review. Hiding a
 * nav entry, disabling and stopping a service stay in the plugin cards above.
 */
export function ExtensionsSection() {
  const [listing, setListing] = useState<ExtensionsListing | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [review, setReview] = useState<Review | null>(null);
  const [removing, setRemoving] = useState<Removing | null>(null);
  const [catalog, setCatalog] = useState("");
  const [note, setNote] = useState<string | null>(null);

  const load = useCallback(() => {
    listExtensions()
      .then((next) => {
        if (!next || !Array.isArray(next.rows)) return;
        setListing(next);
        setCatalog((c) => c || next.catalog);
      })
      .catch((reason) => setError(String(reason)));
  }, []);
  useEffect(load, [load]);

  const after = (next: ExtensionsListing | null) => {
    if (next?.rows) setListing(next);
    else load();
    void refreshPluginCatalog();
    void refreshMarketsAvailable();
  };

  const install = async (row: ExtensionRow, accepted: ExtensionPermissions | null) => {
    setBusy(row.id);
    setError(null);
    setNote(null);
    try {
      const result = await installExtension(row.id, accepted);
      if (result.kind === "needsReview") {
        setReview({ row, permissions: result.permissions, added: result.added });
        return;
      }
      setReview(null);
      setNote(`${row.displayName} ${result.report.version} installed${result.report.signed ? " (signature verified)" : " (unsigned local package)"}.`);
      after(result.listing);
    } catch (reason) {
      setError(String(reason));
      load();
    } finally {
      setBusy(null);
    }
  };

  const uninstall = async ({ row, deleteData }: Removing) => {
    setBusy(row.id);
    setError(null);
    try {
      const report = await uninstallExtension(row.id, deleteData);
      setRemoving(null);
      setNote(`${row.displayName} removed. Kept: ${report.kept.join(", ")}.`);
      after(null);
    } catch (reason) {
      setError(String(reason));
    } finally {
      setBusy(null);
    }
  };

  const saveCatalog = () => {
    setError(null);
    setExtensionCatalog(catalog.trim() || null)
      .then(after)
      .catch((reason) => setError(String(reason)));
  };

  const rows = listing?.rows ?? [];
  return (
    <section data-setting-id="extensions" className="space-y-3 border-t border-stroke pt-6">
      <div>
        <h2 className="text-sm font-semibold">Extensions</h2>
        <p className="mt-1 text-xs text-content/55">
          Optional apps, such as Markets, that you install when you want them. They run as you,
          like plugins, outside any sandbox. Uninstalling keeps your documents.
        </p>
      </div>
      <details className="text-xs text-content/45">
        <summary className="cursor-pointer">Install from a catalog folder</summary>
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <label className="sr-only" htmlFor="extension-catalog">
            Catalog
          </label>
          <input
            id="extension-catalog"
            value={catalog}
            onChange={(e) => setCatalog(e.target.value)}
            placeholder="/path/to/catalog or file:///…/index.json"
            className="min-w-0 flex-1 rounded-md border border-stroke bg-transparent px-2 py-1 text-xs text-content"
          />
          <button type="button" onClick={saveCatalog} className="rounded-md border border-stroke px-3 py-1 text-xs text-content hover:bg-content/5">
            Use
          </button>
        </div>
      </details>
      {listing?.catalogError ? (
        <p role="status" data-extension-catalog-error="" className="text-xs text-amber-500">
          {listing.catalogError}. Installed extensions keep working.
        </p>
      ) : null}
      {error ? (
        <div role="alert" className="rounded-md border border-red-500/30 bg-red-500/10 p-3 text-xs text-red-400">
          {error}
        </div>
      ) : null}
      {note ? <p role="status" className="text-xs text-content/70">{note}</p> : null}
      {listing && !rows.length ? <p className="text-sm text-content/55">No extensions to install yet.</p> : null}
      <ul className="space-y-2">
        {rows.map((row) => (
          <li key={row.id} data-extension-id={row.id} className="rounded-md border border-stroke p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="text-sm font-medium">
                  {row.displayName} <span className="text-xs text-content/45">{row.id}</span>
                </div>
                <div className="text-xs text-content/55">
                  {extensionStatusText(row)}
                  {row.packageSize ? ` · ${formatBytes(row.packageSize)}` : ""}
                  {row.publisher ? ` · ${row.publisher}` : ""}
                  {row.availableVersion ? (row.signed ? " · signed" : " · unsigned") : ""}
                </div>
              </div>
              <div className="flex gap-2">
                {extensionActions(row).map((action) => (
                  <button
                    key={action}
                    type="button"
                    disabled={busy !== null}
                    data-extension-action={action}
                    onClick={() =>
                      action === "uninstall" ? setRemoving({ row, deleteData: false }) : void install(row, null)
                    }
                    className="rounded-md border border-stroke px-3 py-1 text-xs hover:bg-content/5 disabled:opacity-50"
                  >
                    {busy === row.id ? "Working…" : action === "install" ? "Install" : action === "update" ? "Update" : "Uninstall"}
                  </button>
                ))}
              </div>
            </div>
            {review?.row.id === row.id ? (
              <div role="dialog" aria-label={`Review ${row.displayName} permissions`} className="mt-3 space-y-2 rounded-md bg-content/5 p-3 text-xs">
                <p className="font-medium">
                  {row.status === "installed" ? "This update asks for more:" : `${row.displayName} will be able to:`}
                </p>
                <ul className="list-disc pl-5">
                  {(review.added.length ? review.added : row.permissionLines).map((line) => (
                    <li key={line}>{visible(line)}</li>
                  ))}
                </ul>
                <p className="text-content/55">It runs as you, outside any sandbox. Only install extensions you trust.</p>
                <div className="flex gap-2">
                  <button type="button" disabled={busy !== null} onClick={() => void install(row, review.permissions)} className="rounded-md bg-accent px-3 py-1 text-xs text-white disabled:opacity-50">
                    Allow and install
                  </button>
                  <button type="button" onClick={() => setReview(null)} className="rounded-md border border-stroke px-3 py-1 text-xs">
                    Cancel
                  </button>
                </div>
              </div>
            ) : null}
            {removing?.row.id === row.id ? (
              <div role="dialog" aria-label={`Uninstall ${row.displayName}`} className="mt-3 space-y-2 rounded-md bg-content/5 p-3 text-xs">
                <p>Remove {row.displayName}&apos;s code. Your documents in projects are never touched.</p>
                <label className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={removing.deleteData}
                    onChange={(e) => setRemoving({ row, deleteData: e.target.checked })}
                  />
                  Also delete extension data (its settings in the app data folder)
                </label>
                <div className="flex gap-2">
                  <button type="button" disabled={busy !== null} onClick={() => void uninstall(removing)} className="rounded-md border border-red-500/40 px-3 py-1 text-xs text-red-400 disabled:opacity-50">
                    Uninstall
                  </button>
                  <button type="button" onClick={() => setRemoving(null)} className="rounded-md border border-stroke px-3 py-1 text-xs">
                    Cancel
                  </button>
                </div>
              </div>
            ) : null}
          </li>
        ))}
      </ul>
    </section>
  );
}

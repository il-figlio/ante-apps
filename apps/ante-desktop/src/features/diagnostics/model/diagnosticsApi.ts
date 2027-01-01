import { invoke } from "@tauri-apps/api/core";
import { save } from "@tauri-apps/plugin-dialog";

/** What kind of file a support bundle entry is. */
export type DiagnosticsKind =
  | "summary"
  | "phone"
  | "app-log"
  | "plugin-log"
  | "crash-report";

export interface DiagnosticsEntry {
  /** Path inside the zip. */
  path: string;
  /** Upper bound in a preview; exact in an export result. */
  bytes: number;
  kind: DiagnosticsKind;
  truncated: boolean;
}

export interface DiagnosticsPreview {
  files: DiagnosticsEntry[];
  totalBytes: number;
  /** Plain-language list of what is never collected. */
  excluded: string[];
  /** File name for the save dialog. */
  suggestedName: string;
  /** Whether free-form logs are part of this plan (off by default). */
  includeLogs: boolean;
  /** Shown beside the "Include logs" option. */
  logsWarning: string;
}

export interface DiagnosticsExport {
  path: string;
  /** Size of the zip. */
  bytes: number;
  files: DiagnosticsEntry[];
}

export class DiagnosticsApiError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DiagnosticsApiError";
  }
}

const KINDS: readonly DiagnosticsKind[] = [
  "summary",
  "phone",
  "app-log",
  "plugin-log",
  "crash-report",
];

function bad(what: string, why: string): never {
  throw new DiagnosticsApiError(`diagnostics: invalid ${what} (${why})`);
}

function record(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    bad(what, "expected an object");
  }
  return value as Record<string, unknown>;
}

function count(value: unknown, what: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    bad(what, "expected a non-negative number");
  }
  return value;
}

function text(value: unknown, what: string): string {
  if (typeof value !== "string") bad(what, "expected a string");
  return value;
}

export function parseEntry(value: unknown): DiagnosticsEntry {
  const o = record(value, "file entry");
  const kind = text(o.kind, "file kind");
  if (!KINDS.includes(kind as DiagnosticsKind)) bad("file kind", kind);
  return {
    path: text(o.path, "file path"),
    bytes: count(o.bytes, "file size"),
    kind: kind as DiagnosticsKind,
    truncated: o.truncated === true,
  };
}

function entries(value: unknown, what: string): DiagnosticsEntry[] {
  if (!Array.isArray(value)) bad(what, "expected an array");
  return value.map(parseEntry);
}

export function parsePreview(value: unknown): DiagnosticsPreview {
  const o = record(value, "preview");
  if (!Array.isArray(o.excluded)) bad("excluded list", "expected an array");
  return {
    files: entries(o.files, "file list"),
    totalBytes: count(o.totalBytes, "total size"),
    excluded: o.excluded.map((s) => text(s, "excluded item")),
    suggestedName: text(o.suggestedName, "suggested name"),
    includeLogs: o.includeLogs === true,
    logsWarning: typeof o.logsWarning === "string" ? o.logsWarning : "",
  };
}

export function parseExport(value: unknown): DiagnosticsExport {
  const o = record(value, "export result");
  return {
    path: text(o.path, "export path"),
    bytes: count(o.bytes, "export size"),
    files: entries(o.files, "file list"),
  };
}

/** `includeLogs` adds free-form logs (app log, plugin stderr, crash reports); off by default. */
export async function previewDiagnostics(
  includeLogs = false,
): Promise<DiagnosticsPreview> {
  return parsePreview(
    await invoke<unknown>("diagnostics_preview", { includeLogs }),
  );
}

export async function exportDiagnostics(
  dest: string,
  includeLogs = false,
): Promise<DiagnosticsExport> {
  return parseExport(
    await invoke<unknown>("diagnostics_export", { dest, includeLogs }),
  );
}

/** Opens the save dialog; null when the user cancels. Always a `.zip` path. */
export async function pickDiagnosticsDestination(
  suggestedName: string,
): Promise<string | null> {
  const picked = await save({
    title: "Save support bundle",
    defaultPath: suggestedName,
    filters: [{ name: "Zip archive", extensions: ["zip"] }],
  });
  if (typeof picked !== "string" || picked === "") return null;
  return withZipExtension(picked);
}

export function withZipExtension(path: string): string {
  return /\.zip$/i.test(path) ? path : `${path}.zip`;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb < 10 ? kb.toFixed(1) : Math.round(kb)} KB`;
  const mb = kb / 1024;
  return `${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB`;
}

const KIND_LABEL: Record<DiagnosticsKind, string> = {
  summary: "Summary",
  phone: "Phone link",
  "app-log": "App log",
  "plugin-log": "Plugin log",
  "crash-report": "Crash report",
};

export function kindLabel(kind: DiagnosticsKind): string {
  return KIND_LABEL[kind];
}

/** Message shown when the backend rejects with a string or an Error. */
export function errorMessage(error: unknown): string {
  if (typeof error === "string" && error) return error;
  if (error instanceof Error && error.message) return error.message;
  return "Could not create the support bundle.";
}

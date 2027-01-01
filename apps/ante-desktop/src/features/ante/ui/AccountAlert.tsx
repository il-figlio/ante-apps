import type { ReactNode } from "react";

type Source = "accounts" | "model" | "action";

const summary = {
  accounts: "Could not read Ante accounts.",
  model: "Could not load the default model.",
  action: "Could not complete the request.",
};

const timeout = {
  accounts: "The account check timed out. Refresh to retry.",
  model: "Loading the default model timed out.",
  action: "The request timed out. Check the result before trying again.",
};

/** Keep actionable messages inline and command diagnostics available on demand. */
export function AccountAlert({
  source = "action",
  error,
  compact,
  children,
}: {
  source?: Source;
  error: string;
  compact?: boolean;
  children?: ReactNode;
}) {
  const timedOut = /\btimed?\s*out\b/i.test(error);
  const diagnostic = timedOut || /(?:^|[\s"'(=:])(?:~?\/|[a-z]:[\\/])/i.test(error);
  const message = timedOut ? timeout[source] : summary[source];
  return (
    <div role="alert" className={`min-w-0 text-content/70 [overflow-wrap:anywhere] ${compact ? "text-[11px]" : "text-[12px]"}`}>
      {diagnostic ? message : source === "action" ? error : `${message} ${error}`} {children}
      {diagnostic ? (
        <details className="mt-1">
          <summary className="cursor-pointer hover:text-content">Details</summary>
          <p className="mt-1 whitespace-pre-wrap select-text">{error}</p>
        </details>
      ) : null}
    </div>
  );
}

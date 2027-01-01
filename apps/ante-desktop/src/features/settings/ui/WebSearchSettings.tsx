import { askFirst } from "../../../platform/tauri/askFirst";
import { useCallback, useEffect, useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { SecondaryButton } from "../../../shared/ui/SecondaryButton";
import {
  listWebProviders,
  removeWebProviderKey,
  saveWebProviderKey,
  type WebProviderStatus,
} from "../../agent-app/model/agentWeb";

const BLURBS: Record<string, { use: string; keysUrl: string }> = {
  parallel: {
    use: "Research questions: ranks results and picks excerpts by what the agent is trying to learn.",
    keysUrl: "https://platform.parallel.ai",
  },
  exa: {
    use: "Finding pages by meaning: similar companies, papers, people and docs.",
    keysUrl: "https://dashboard.exa.ai/api-keys",
  },
  firecrawl: {
    use: "Reading pages: renders JavaScript-heavy sites into clean Markdown.",
    keysUrl: "https://www.firecrawl.dev/app/api-keys",
  },
};

/** API keys for the web.search and web.fetch app actions; keys stay in the login keychain. */
export function WebSearchSettings() {
  const [providers, setProviders] = useState<WebProviderStatus[] | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      setProviders(await listWebProviders());
    } catch (err) {
      setError(String(err instanceof Error ? err.message : err));
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const act = async (work: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await work();
      await refresh();
    } catch (err) {
      setError(String(err instanceof Error ? err.message : err));
    } finally {
      setBusy(false);
    }
  };

  if (!providers)
    return (
      <p className="px-4 py-3.5 text-[12px] text-content/45">
        {error ?? "Checking web search keys…"}
      </p>
    );

  const defaultId = providers.find((provider) => provider.configured)?.id;
  return (
    <div>
      {providers.map((provider) => {
        const blurb = BLURBS[provider.id];
        const open = editing === provider.id;
        const state = provider.configured
          ? "A key is saved in your login keychain."
          : "No key.";
        return (
          <div
            key={provider.id}
            className="flex flex-col gap-2 border-b border-content/5 px-4 py-3.5 last:border-b-0"
          >
            <div className="flex items-start gap-6">
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2 text-[13px] font-medium text-content">
                  {provider.label}
                  {provider.id === defaultId ? (
                    <span className="rounded bg-content/8 px-1.5 py-px text-[11px] font-normal text-content/55">
                      Default
                    </span>
                  ) : null}
                </div>
                <p className="mt-1 text-[12px] leading-relaxed text-content/45">
                  {blurb?.use} {state}
                </p>
              </div>
              <div className="flex shrink-0 gap-1">
                {open ? null : provider.configured ? (
                  <>
                    <SecondaryButton
                      disabled={busy}
                      onClick={() => {
                        setKey("");
                        setEditing(provider.id);
                      }}
                    >
                      Replace
                    </SecondaryButton>
                    <SecondaryButton
                      danger
                      disabled={busy}
                      onClick={async () => {
                        if (await askFirst("Remove this key from your keychain? To use it again you have to enter it again.", "Remove"))
                          void act(() => removeWebProviderKey(provider.id));
                      }}
                    >
                      Remove
                    </SecondaryButton>
                  </>
                ) : (
                  <SecondaryButton
                    disabled={busy}
                    onClick={() => {
                      setKey("");
                      setEditing(provider.id);
                    }}
                  >
                    Add key
                  </SecondaryButton>
                )}
              </div>
            </div>
            {open ? (
              <form
                className="flex items-center gap-2"
                onSubmit={(event) => {
                  event.preventDefault();
                  void act(async () => {
                    await saveWebProviderKey(provider.id, key);
                    setKey("");
                    setEditing(null);
                  });
                }}
              >
                <input
                  type="password"
                  autoComplete="off"
                  spellCheck={false}
                  aria-label={`${provider.label} API key`}
                  placeholder="API key"
                  value={key}
                  disabled={busy}
                  autoFocus
                  onChange={(event) => setKey(event.target.value)}
                  className="h-8 min-w-0 flex-1 rounded-md border border-content/10 bg-transparent px-2 text-[12px] text-content outline-none focus:border-content/20"
                />
                <SecondaryButton type="submit" disabled={busy || !key.trim()}>
                  Save
                </SecondaryButton>
                <SecondaryButton
                  disabled={busy}
                  onClick={() => {
                    setKey("");
                    setEditing(null);
                  }}
                >
                  Cancel
                </SecondaryButton>
                {blurb ? (
                  <button
                    type="button"
                    onClick={() => void openUrl(blurb.keysUrl)}
                    className="shrink-0 text-[12px] text-content/65 hover:text-content"
                  >
                    Get a key
                  </button>
                ) : null}
              </form>
            ) : null}
          </div>
        );
      })}
      {error ? (
        <p role="alert" className="px-4 pb-3 text-[12px] text-red-400/90">
          {error}
        </p>
      ) : null}
    </div>
  );
}

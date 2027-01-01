import { askFirst } from "../../../platform/tauri/askFirst";
import { useEffect, useState } from "react";
import { Loader } from "../../../shared/ui/icons";
import {
  createSandbox,
  sandboxStatus,
  setExeToken,
  type Sandbox,
  type SandboxProviderStatus,
} from "../model/sandboxes";

const input =
  "w-full rounded-lg border border-content/15 bg-content/3 px-3 py-2 text-[13px] outline-none focus:border-content/35";
const button =
  "rounded-lg bg-selection px-3 py-2 text-[13px] font-medium hover:bg-selection-hover disabled:opacity-40";

export function CreateSandboxForm({
  working,
  onWorking,
  onConnect,
}: {
  working: boolean;
  onWorking: (working: boolean) => void;
  onConnect: (sandbox: Sandbox) => void;
}) {
  const [auth, setAuth] = useState<SandboxProviderStatus["auth"]>();
  const [name, setName] = useState("");
  const [cpu, setCpu] = useState("");
  const [memory, setMemory] = useState("");
  const [token, setToken] = useState("");
  const [error, setError] = useState("");
  useEffect(() => {
    void sandboxStatus()
      .then((providers) =>
        setAuth(providers.find((p) => p.provider === "exe")?.auth),
      )
      .catch((reason) => setError(String(reason)));
  }, []);

  const run = async (action: () => Promise<void>) => {
    onWorking(true);
    setError("");
    try {
      await action();
    } catch (reason) {
      setError(String(reason));
    } finally {
      onWorking(false);
    }
  };
  const create = () =>
    run(async () => {
      const vm = await createSandbox({
        name: name.trim() || undefined,
        cpu: cpu ? Number(cpu) : undefined,
        memoryGb: memory ? Number(memory) : undefined,
      });
      onConnect(vm);
    });
  const saveToken = (value: string) =>
    run(async () => {
      const providers = await setExeToken(value);
      setAuth(providers.find((p) => p.provider === "exe")?.auth);
      setToken("");
    });

  return (
    <div className="flex flex-col gap-4 rounded-xl border border-stroke p-5">
      <form
        className="flex flex-col gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          void create();
        }}
      >
        <label className="flex flex-col gap-1.5 text-[12px] text-content/65">
          Name <span className="sr-only">(optional)</span>
          <input
            autoFocus
            disabled={working}
            className={input}
            value={name}
            onChange={(event) => setName(event.target.value.toLowerCase())}
            placeholder="Optional, e.g. agents-1"
            pattern="[a-z][a-z0-9-]{0,61}[a-z0-9]|[a-z]"
            autoComplete="off"
            spellCheck={false}
          />
        </label>
        <div className="flex gap-3">
          <label className="flex max-w-32 flex-col gap-1.5 text-[12px] text-content/65">
            CPUs
            <input
              disabled={working}
              type="number"
              min={1}
              max={32}
              className={input}
              value={cpu}
              onChange={(event) => setCpu(event.target.value)}
              placeholder="2"
            />
          </label>
          <label className="flex max-w-32 flex-col gap-1.5 text-[12px] text-content/65">
            Memory (GB)
            <input
              disabled={working}
              type="number"
              min={1}
              max={256}
              className={input}
              value={memory}
              onChange={(event) => setMemory(event.target.value)}
              placeholder="Default"
            />
          </label>
        </div>
        <p className="text-[12px] leading-relaxed text-content/55">
          Setup requires SSH access. Delete the VM on exe.dev to stop billing,
          even if setup fails.
        </p>
        <div className="flex gap-2">
          <button
            className={`${button} flex items-center gap-2`}
            disabled={working}
          >
            {working ? <Loader className="size-4 animate-spin" /> : null}
            Create and connect
          </button>
        </div>
      </form>
      <details className="text-[12px] text-content/45">
        <summary className="cursor-pointer">
          exe.dev access · {auth === "token" ? "Saved API token" : "SSH keys"}
        </summary>
        <div className="mt-3 flex flex-col gap-3 leading-relaxed">
          <p>
            By default the app runs{" "}
            <code className="rounded bg-content/10 px-1">ssh exe.dev</code> with
            your own SSH keys. To limit VM creation and listing to the ante-desktop
            tag, generate a token with{" "}
            <code className="my-1 block w-fit max-w-full break-words rounded bg-content/10 px-1">
              ssh exe.dev ssh-key generate-api-key --tag=ante-desktop --cmds=new,ls
            </code>{" "}
            and save it here. It is kept in this Mac’s app data, readable only
            by you.
          </p>
          <form
            className="flex gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              if (token.trim()) void saveToken(token);
            }}
          >
            <input
              type="password"
              aria-label="exe.dev API token"
              autoComplete="off"
              className={input}
              value={token}
              readOnly={working}
              onChange={(event) => setToken(event.target.value)}
              placeholder="exe.dev API token"
            />
            <button className={button} disabled={working || !token.trim()}>
              Save
            </button>
            {auth === "token" ? (
              <button
                type="button"
                className={button}
                disabled={working}
                onClick={() => void askFirst("Remove the token? To use it again you have to enter it again.", "Remove").then((yes) => (yes ? saveToken("") : undefined))}
              >
                Remove
              </button>
            ) : null}
          </form>
        </div>
      </details>
      {error && (
        <p
          role="alert"
          className="whitespace-pre-wrap break-words rounded-lg bg-red-500/5 p-3 text-[12px] leading-relaxed text-red-400"
        >
          {error}
        </p>
      )}
    </div>
  );
}

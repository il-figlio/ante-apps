import { useCallback, useEffect, useRef, useState } from "react";
import { remoteRequest } from "./connections";

export const UNSUPPORTED = "does not support that yet";
export const isUnsupported = (error: unknown) => String(error).includes(UNSUPPORTED) || String(error).includes("Unsupported");

/** Polls a machine method while `enabled` and the window is visible; stops on unmount. */
export function useMachinePoll<T>(
  machineId: string,
  method: string,
  params: unknown,
  intervalMs: number,
  enabled = true,
): { data: T | undefined; error: string; unsupported: boolean; refresh: () => void } {
  const [data, setData] = useState<T>();
  const [error, setError] = useState("");
  const [unsupported, setUnsupported] = useState(false);
  const paramsRef = useRef(params);
  paramsRef.current = params;
  const live = useRef(true);
  const refresh = useCallback(() => {
    if (document.visibilityState === "hidden") return;
    remoteRequest<T>(machineId, method, paramsRef.current).then(
      (value) => { if (live.current) { setData(value); setError(""); setUnsupported(false); } },
      (reason) => {
        if (!live.current) return;
        if (isUnsupported(reason)) setUnsupported(true);
        else setError(String(reason instanceof Error ? reason.message : reason));
      },
    );
  }, [machineId, method]);
  useEffect(() => {
    live.current = true;
    if (!enabled) return () => { live.current = false; };
    refresh();
    const timer = setInterval(refresh, intervalMs);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      live.current = false;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [enabled, intervalMs, refresh]);
  return { data, error, unsupported, refresh };
}

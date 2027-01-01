import { useEffect, useState } from "react";
import { fetchMarketsStatus } from "../model/marketsBridge";
import { gateFromStatus, type MarketsGate } from "../model/marketsGate";

/** Whether `ante-markets` is configured; rechecked when the window regains focus. */
export function useMarketsGate(): MarketsGate {
  const [gate, setGate] = useState<MarketsGate>({ state: "checking" });
  useEffect(() => {
    let cancelled = false;
    const check = () =>
      void fetchMarketsStatus().then((status) => {
        if (!cancelled) setGate(gateFromStatus(status));
      });
    check();
    window.addEventListener("focus", check);
    return () => {
      cancelled = true;
      window.removeEventListener("focus", check);
    };
  }, []);
  return gate;
}

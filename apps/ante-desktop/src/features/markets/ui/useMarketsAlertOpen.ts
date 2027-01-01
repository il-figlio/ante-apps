import { listen } from "@tauri-apps/api/event";
import { useEffect, useRef } from "react";
import {
  MARKETS_ALERT_OPEN_EVENT,
  takeAlertOpen,
  type AlertOpenTarget,
} from "../model/marketsAlerts";

/**
 * A clicked markets-alert notification: Rust picks a window, stores the
 * target and nudges it (or opens a window, which takes the target on mount),
 * like reminders do. Only the chosen window receives the target.
 */
export function useMarketsAlertOpen(onOpen: (target: AlertOpenTarget) => void) {
  const handler = useRef(onOpen);
  handler.current = onOpen;
  useEffect(() => {
    let cancelled = false;
    const take = () =>
      void takeAlertOpen().then((target) => {
        if (!cancelled && target) handler.current(target);
      });
    take();
    const unlisten = listen(MARKETS_ALERT_OPEN_EVENT, take).catch(() => () => {});
    return () => {
      cancelled = true;
      void unlisten.then((fn) => fn());
    };
  }, []);
}

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  listAutomations,
  peekAutomations,
  subscribeAutomations,
  type Automation,
} from "../../../features/automations/model/automations";
import {
  ExplorerMenu,
  type ExplorerMenuItem,
} from "../../../features/files/ui/ExplorerMenu";
import { InboxNotificationMenu } from "../../../features/inbox/ui/InboxNotificationMenu";
import { loadAlerts } from "../../../features/markets/model/marketsAlerts";
import { loadWatchlist } from "../../../features/markets/model/marketsStore";
import {
  appViewMenu,
  appViewMenuAction,
  type MenuAppView,
} from "../../../features/workspace/model/appViewMenu";
import {
  performAppViewAction,
  type AppViewIntent,
  type AppViewIntentHandler,
} from "../../../features/workspace/model/appViewMenuActions";
import { APP_VIEW_LABELS } from "../../../features/workspace/model/appViewTabs";

/** Where a right-clicked app view's menu opens. */
export type AppViewMenuAnchor = { view: MenuAppView; x: number; y: number };

type OpenHandlers = {
  onAppViewIntent?: AppViewIntentHandler;
  onOpenInbox?: () => void;
  onOpenNotes?: () => void;
  onOpenAutomations?: () => void;
  onOpenMarkets?: () => void;
};

/**
 * The app's intent handler when it passes one; otherwise a stand-in that only
 * opens views through the existing callbacks (no launching, no settings).
 */
export function appViewIntentFor(handlers: OpenHandlers): {
  onIntent: AppViewIntentHandler;
  canLaunch: boolean;
} {
  if (handlers.onAppViewIntent)
    return { onIntent: handlers.onAppViewIntent, canLaunch: true };
  return {
    canLaunch: false,
    onIntent: (intent: AppViewIntent) => {
      if (intent.kind !== "open-view") return;
      const open = {
        inbox: handlers.onOpenInbox,
        notes: handlers.onOpenNotes,
        automations: handlers.onOpenAutomations,
        markets: handlers.onOpenMarkets,
      }[intent.view];
      open?.();
    },
  };
}

function useAutomationsForMenu(active: boolean): Automation[] | null {
  const [list, setList] = useState<Automation[] | null>(() =>
    active ? peekAutomations() : null,
  );
  useEffect(() => {
    if (!active) return;
    let live = true;
    const refresh = () =>
      listAutomations()
        .then((next) => live && setList(next))
        .catch(() => undefined);
    void refresh();
    const stop = subscribeAutomations(() => void refresh());
    return () => {
      live = false;
      stop();
    };
  }, [active]);
  return list;
}

function useAlertsPaused(active: boolean): boolean | null {
  const [paused, setPaused] = useState<boolean | null>(null);
  useEffect(() => {
    if (!active) return;
    let live = true;
    loadAlerts()
      .then((file) => live && setPaused(file.rules.length ? file.alertsPaused : null))
      .catch(() => live && setPaused(null));
    return () => {
      live = false;
    };
  }, [active]);
  return paused;
}

type Props = AppViewMenuAnchor & {
  /** Inbox: the projects its mute actions cover. */
  projectPaths: readonly string[];
  onOpenNotificationSettings?: () => void;
  onIntent: AppViewIntentHandler;
  /** Whether `onIntent` can launch automation runs. */
  canLaunch: boolean;
  /** Rows after the view's own (a title tab's), picked via `onExtraPick`. */
  extraItems?: ExplorerMenuItem[];
  onExtraPick?: (id: string) => void;
  ariaLabel?: string;
  onClose: () => void;
};

/** Milestone I-4: one right-click menu for every app view entry point. */
export function AppViewMenu(props: Props) {
  if (props.view === "inbox")
    return (
      <InboxNotificationMenu
        x={props.x}
        y={props.y}
        projectPaths={props.projectPaths}
        onOpenSettings={props.onOpenNotificationSettings}
        extraItems={props.extraItems}
        onExtraPick={props.onExtraPick}
        ariaLabel={props.ariaLabel}
        onClose={props.onClose}
      />
    );
  return <QuickActionMenu {...props} />;
}

function QuickActionMenu({
  view,
  x,
  y,
  onIntent,
  canLaunch,
  extraItems,
  onExtraPick,
  ariaLabel,
  onClose,
}: Props) {
  const automations = useAutomationsForMenu(view === "automations");
  const alertsPaused = useAlertsPaused(view === "markets");
  const watchlist = useMemo(
    () => (view === "markets" ? loadWatchlist() : []),
    [view],
  );
  const [error, setError] = useState<string | null>(null);
  const pending = useRef(false);

  const items = useMemo(() => {
    const own = appViewMenu(view, {
      automations: { list: automations, canRun: canLaunch },
      markets: { alertsPaused, watchlist },
    });
    return extraItems?.length ? [...own, { kind: "sep" as const }, ...extraItems] : own;
  }, [alertsPaused, automations, canLaunch, extraItems, view, watchlist]);

  const onPick = useCallback(
    (id: string) => {
      const action = appViewMenuAction(view, id);
      if (!action) {
        onExtraPick?.(id);
        return;
      }
      if (pending.current) return;
      // Navigation leaves the menu first so focus lands in the opened view.
      if (action.kind === "open-view" || action.kind === "open-settings") {
        onClose();
        void performAppViewAction(action, { onIntent });
        return;
      }
      pending.current = true;
      setError(null);
      performAppViewAction(action, { onIntent, automations })
        .then(() => onClose())
        .catch((reason: unknown) =>
          setError(reason instanceof Error ? reason.message : String(reason)),
        )
        .finally(() => {
          pending.current = false;
        });
    },
    [automations, onClose, onExtraPick, onIntent, view],
  );

  return (
    <ExplorerMenu
      x={x}
      y={y}
      width={256}
      ariaLabel={ariaLabel ?? `${APP_VIEW_LABELS[view]} actions`}
      items={items}
      onPick={onPick}
      onClose={onClose}
      header={
        <div className="space-y-1 px-2 py-1.5">
          <p className="text-xs font-medium text-content">{APP_VIEW_LABELS[view]}</p>
          {error ? (
            <p role="alert" className="text-xs text-red-400">
              {error}
            </p>
          ) : null}
        </div>
      }
    />
  );
}

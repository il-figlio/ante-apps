import { requestReload } from "../lib/reload";
import { Component, Fragment } from "react";
import type { ErrorInfo, ReactNode } from "react";
import { appLog } from "../../integrations/harness/core/appLog";
import { SecondaryButton } from "./SecondaryButton";

type Props = {
  children: ReactNode;
  /**
   * Short stable id for what this boundary wraps ("markets", "notes",
   * "root"). Written to the app log; never put user content here.
   */
  view?: string;
  /** Human label used in the fallback text. Defaults to "this view". */
  label?: string;
  /**
   * Optional "Export diagnostics" slot. When given, the fallback shows a
   * button that calls it. Wired by the integrator once diagnostics land.
   */
  onExport?: () => void;
  /** Replaces the default "Reload window" action (tests, non-browser hosts). */
  onReloadWindow?: () => void;
  /**
   * When any entry changes (by Object.is) while the fallback is showing, the
   * boundary resets itself, e.g. pass the active session id so switching
   * sessions leaves a broken one behind.
   */
  resetKeys?: readonly unknown[];
  /**
   * The wrapped view is hidden right now (e.g. a dock behind a full-screen
   * view): the fallback renders nothing until it is shown again.
   */
  hidden?: boolean;
};

type State = { error: Error | null; attempt: number };

function sameKeys(a?: readonly unknown[], b?: readonly unknown[]): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  return a.every((value, index) => Object.is(value, b[index]));
}

/**
 * Keeps one render exception from blanking the whole window. The fallback
 * is plain text and plain buttons on purpose: it must not depend on any
 * store, provider or feature module that could be the thing that threw.
 *
 * Logs `ui.boundary` with the view id and the component stack length only.
 * The error message itself is not logged here (the window `error` handler
 * already writes `ui.error`).
 */
export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null, attempt: 0 };

  static getDerivedStateFromError(error: unknown): Partial<State> {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  componentDidCatch(_error: Error, info: ErrorInfo) {
    appLog("ui.boundary", {
      view: this.props.view ?? "unnamed",
      stackLen: info.componentStack?.length ?? 0,
    });
  }

  componentDidUpdate(prev: Props) {
    if (this.state.error && !sameKeys(prev.resetKeys, this.props.resetKeys)) {
      this.reset();
    }
  }

  /** Remounts the subtree from scratch (fresh state for every child). */
  reset = () => {
    this.setState((s) => ({ error: null, attempt: s.attempt + 1 }));
  };

  private reloadWindow = () => {
    if (this.props.onReloadWindow) {
      this.props.onReloadWindow();
      return;
    }
    void requestReload();
  };

  render() {
    if (!this.state.error) {
      // The key changes on reset so children remount instead of re-rendering
      // into the same broken state.
      return <Fragment key={this.state.attempt}>{this.props.children}</Fragment>;
    }
    if (this.props.hidden) return null;
    const label = this.props.label ?? "this view";
    return (
      <div
        role="alert"
        data-error-boundary={this.props.view ?? "unnamed"}
        className="flex h-full min-h-0 w-full flex-1 flex-col items-center justify-center gap-3 p-6 text-center"
      >
        <p className="text-[13px] font-medium text-content">
          Something went wrong in {label}.
        </p>
        <p className="max-w-sm text-[12px] text-content/60">
          The rest of the app is still running. Reload this view to try again,
          or reload the window if that does not help. Your saved sessions and
          files are kept, but reloading the window interrupts any agent that is
          still running.
        </p>
        <div className="flex flex-wrap items-center justify-center gap-2">
          <SecondaryButton onClick={this.reset}>Reload this view</SecondaryButton>
          <SecondaryButton onClick={this.reloadWindow}>Reload window</SecondaryButton>
          {this.props.onExport ? (
            <SecondaryButton onClick={this.props.onExport}>
              Export diagnostics
            </SecondaryButton>
          ) : null}
        </div>
      </div>
    );
  }
}

import * as React from "react";
import { AlertTriangle, RotateCcw } from "lucide-react";
import { Button } from "./ui/button";

interface ErrorBoundaryProps {
  /** Region name shown to the user, e.g. "Side bar". */
  region: string;
  children: React.ReactNode;
  /** Render a full-window fallback (root boundary) instead of an inline one. */
  fullscreen?: boolean;
  /** Changing this value resets the boundary (e.g. the active view id). */
  resetKey?: unknown;
}

interface ErrorBoundaryState {
  error: Error | null;
}

/**
 * Contains a render failure to one region of the workbench (docs/ui-ux.md §72:
 * say what failed, why, and what to do). Without it, a single bad row in one
 * panel unmounts the entire React tree and leaves a blank window.
 *
 * Errors are logged without props or state, so no user content or secrets leak
 * into logs.
 */
export class ErrorBoundary extends React.Component<ErrorBoundaryProps, ErrorBoundaryState> {
  public state: ErrorBoundaryState = { error: null };

  public static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  public componentDidCatch(error: Error): void {
    console.error(`[ErrorBoundary:${this.props.region}] ${error.name}: ${error.message}`);
  }

  public componentDidUpdate(prev: ErrorBoundaryProps): void {
    if (this.state.error && prev.resetKey !== this.props.resetKey) {
      this.setState({ error: null });
    }
  }

  private reset = (): void => this.setState({ error: null });

  public render(): React.ReactNode {
    const { error } = this.state;
    if (!error) return this.props.children;

    if (this.props.fullscreen) {
      return (
        <div role="alert" className="flex h-screen w-screen flex-col items-center justify-center gap-3 bg-surface-base p-8 text-center">
          <AlertTriangle className="size-6 text-danger" aria-hidden="true" />
          <p className="text-label text-danger">CONFLUX hit an unexpected error</p>
          <p className="max-w-[52ch] text-sm text-fg-muted">
            The interface stopped rendering. Your files and agent runs are unaffected; reload the window to continue.
          </p>
          <code className="max-w-[70ch] truncate rounded-sm bg-surface-sunken px-2 py-1 text-xs text-fg-subtle">{error.message}</code>
          <Button variant="primary" onClick={() => window.location.reload()}>
            <RotateCcw /> Reload window
          </Button>
        </div>
      );
    }

    return (
      <div role="alert" data-testid={`error-boundary-${this.props.region.toLowerCase().replace(/\s+/g, "-")}`} className="flex h-full flex-col items-center justify-center gap-2 p-4 text-center">
        <AlertTriangle className="size-5 text-danger" aria-hidden="true" />
        <p className="text-label text-danger">{this.props.region} failed to render</p>
        <p className="max-w-[40ch] text-xs text-fg-muted">The rest of the workspace keeps working. Try again, or switch to another view.</p>
        <code className="max-w-full truncate rounded-sm bg-surface-sunken px-2 py-0.5 text-2xs text-fg-subtle">{error.message}</code>
        <Button size="sm" variant="secondary" onClick={this.reset}>
          <RotateCcw /> Try again
        </Button>
      </div>
    );
  }
}

import { Component, type ErrorInfo, type ReactNode } from 'react';
import { RefreshCw } from 'lucide-react';
import { Button, EmptyState } from './core';
import { ErrorCrumbs } from '../illustrations/states';

export interface ErrorBoundaryProps {
  children?: ReactNode;
  /** When this changes (a route, a path), a caught error is cleared and the children are drawn again. */
  resetKey?: string;
  /** What to draw instead of the children; `reset` clears the error and tries them again. Default: {@link CrashFallback}. */
  fallback?: (error: Error, reset: () => void) => ReactNode;
  /** Told about every caught error. Default: `console.error`. */
  onError?: (error: Error, info: ErrorInfo) => void;
}

interface ErrorBoundaryState {
  error: Error | null;
}

/**
 * Catches an exception thrown while drawing its children, so one broken view does not blank the whole window (React
 * unmounts the root on an uncaught render error). Shows `fallback`, or the "This page crumbled" state with "Try
 * again" and "Reload the app".
 */
export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: unknown): ErrorBoundaryState {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    if (this.props.onError) this.props.onError(error, info);
    else console.error('[moonpie] view crashed', error, info.componentStack);
  }

  componentDidUpdate(prev: ErrorBoundaryProps): void {
    if (prev.resetKey !== this.props.resetKey && this.state.error) this.setState({ error: null });
  }

  reset = (): void => {
    this.setState({ error: null });
  };

  render(): ReactNode {
    const { error } = this.state;
    if (!error) return this.props.children;
    return this.props.fallback ? this.props.fallback(error, this.reset) : <CrashFallback error={error} reset={this.reset} />;
  }
}

export interface CrashFallbackProps {
  error: Error;
  reset: () => void;
  /** Extra buttons after "Try again" (default: "Reload the app"). */
  actions?: ReactNode;
  title?: ReactNode;
  className?: string;
}

/** The default fallback of {@link ErrorBoundary}: what broke, "Try again" and "Reload the app". */
export function CrashFallback({ error, reset, actions, title = 'This page crumbled', className = 'mp-crash' }: CrashFallbackProps) {
  return (
    <div className={className} role="alert">
      <EmptyState
        illustration={<ErrorCrumbs />}
        title={title}
        description={
          <>
            Something went wrong while drawing this view. The rest of Moon-Pie is still running.
            <br />
            <code className="mp-mono">{error.message}</code>
          </>
        }
        action={
          <>
            <Button variant="primary" icon={<RefreshCw size={15} />} onClick={reset}>
              Try again
            </Button>
            {actions ?? <Button onClick={() => location.reload()}>Reload the app</Button>}
          </>
        }
      />
    </div>
  );
}

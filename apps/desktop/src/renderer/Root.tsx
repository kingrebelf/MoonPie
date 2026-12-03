import { useEffect, type ReactNode } from 'react';
import { Home, RefreshCw } from 'lucide-react';
import { Button, CrashFallback, ErrorBoundary, ThemeProvider, ToastProvider, useToast, type ToastOptions } from '@moonpie/ui';
import { call } from './lib/ipc';
import { setToastSink, useApp, type ToastMessage } from './lib/store';
import { themeStore } from './lib/theme';
import { WindowControls } from './components/WindowControls';

const TONES: Record<ToastMessage['tone'], NonNullable<ToastOptions['tone']>> = { info: 'info', ok: 'ok', warn: 'warn', danger: 'danger' };

/** Forwards the store's `toast(tone, title, body)` calls to @moonpie/ui's toasts (one toast system, UI-01). */
export function ToastBridge() {
  const toast = useToast();
  useEffect(() => {
    setToastSink((t) => toast.toast({ tone: TONES[t.tone] ?? 'info', title: t.title, ...(t.body ? { description: <span className="selectable">{t.body}</span> } : {}), ...(t.sticky ? { duration: 0 } : {}) }));
    return () => setToastSink(null);
  }, [toast]);
  return null;
}

/** What the window shows when the whole app failed to draw: the window buttons stay, with Reload and Go to Sessions. */
function RootCrash({ error, reset }: { error: Error; reset: () => void }) {
  const home = () => {
    // Do not reopen the screen that broke at the next start either.
    void call('app.saveUi', { state: { route: 'sessions' } }).catch(() => {});
    useApp.getState().go('sessions');
    reset();
  };
  return (
    <div className="app">
      <header className="titlebar">
        <div className="titlebar__brand">Moon-Pie</div>
        <div className="titlebar__right">
          <WindowControls />
        </div>
      </header>
      <CrashFallback
        error={error}
        reset={reset}
        title="Moon-Pie hit a snag"
        actions={
          <>
            <Button icon={<Home size={15} />} onClick={home}>Go to Sessions</Button>
            <Button icon={<RefreshCw size={15} />} onClick={() => location.reload()}>Reload</Button>
          </>
        }
      />
    </div>
  );
}

/**
 * Everything around `<App />` (main.tsx): the theme, the toast provider that @moonpie/ui components (UsersManager,
 * ...) need, and a last error boundary so a render error never leaves a blank, frameless window.
 */
export function AppProviders({ children }: { children: ReactNode }) {
  return (
    <ThemeProvider store={themeStore}>
      <ToastProvider>
        <ToastBridge />
        <ErrorBoundary fallback={(error, reset) => <RootCrash error={error} reset={reset} />}>{children}</ErrorBoundary>
      </ToastProvider>
    </ThemeProvider>
  );
}

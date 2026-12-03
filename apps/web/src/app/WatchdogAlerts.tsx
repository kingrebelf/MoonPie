import { useEffect, useRef } from 'react';
import { useNavigate } from 'react-router';
import { useToast } from '@moonpie/ui';
import { ApiError, api, invalidateQueries, isAbortError, type WatchdogEvent } from '../api';
import { alertKind, browserAlertPermission, incidentLink, isDesktopApp, parseBody, readBrowserAlerts } from '../pages/incidents/logic';
import { useAuth } from './auth';

const BACKOFF_MS = [2000, 5000, 15000, 30000, 60000];

/**
 * Live watchdog alerts for everyone who may read the monitor: one subscription to `/api/watchdog/events` for the
 * whole app. A warning or critical alert shows a toast with a link to the incident (and a browser notification when
 * this tab is hidden and the person turned those on); a resolved one a short success toast. Renders nothing.
 */
export function WatchdogAlerts() {
  const { has } = useAuth();
  const enabled = has('monitor:read');
  const toast = useToast();
  const navigate = useNavigate();
  const ref = useRef({ toast, navigate });
  ref.current = { toast, navigate };

  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    const signal = controller.signal;
    const seen: string[] = [];

    const onEvent = (e: WatchdogEvent): void => {
      if (e.id) {
        if (seen.includes(e.id)) return;
        seen.push(e.id);
        if (seen.length > 50) seen.shift();
      }
      invalidateQueries((key) => key.startsWith('watchdog'));
      const kind = alertKind(e);
      if (!kind) return;
      const link = incidentLink(e);
      const { toast: t, navigate: go } = ref.current;
      const body = parseBody(e.body);
      if (kind === 'resolved') {
        t.toast({ title: e.title, description: body.what ?? undefined, tone: 'ok', action: { label: 'Details', onClick: () => go(link) } });
      } else if (kind === 'test') {
        t.toast({ title: e.title, description: 'Alerts reach this browser.', tone: 'info' });
      } else {
        t.toast({
          title: e.title,
          description: body.what ?? undefined,
          tone: e.severity === 'critical' ? 'danger' : 'warn',
          // A critical alert stays until dismissed; a warning for a while.
          duration: e.severity === 'critical' ? 0 : 15000,
          action: { label: 'Open', onClick: () => go(link) },
        });
      }
      if ((kind === 'alert' || kind === 'test') && readBrowserAlerts() && !isDesktopApp() && browserAlertPermission() === 'granted' && typeof document !== 'undefined' && document.hidden) {
        try {
          const n = new Notification(e.title, { body: e.body, tag: e.incident?.id ?? e.id ?? undefined });
          n.onclick = () => {
            window.focus();
            go(link);
            n.close();
          };
        } catch {
          /* a browser that only allows notifications from a service worker */
        }
      }
    };

    void (async () => {
      let attempts = 0;
      while (!signal.aborted) {
        try {
          for await (const e of api.watchdog.events({ signal })) {
            attempts = 0;
            onEvent(e);
          }
        } catch (e) {
          if (signal.aborted || isAbortError(e)) return;
          // A server without the watchdog, or a role that may not listen: nothing to retry.
          if (e instanceof ApiError && (e.status === 404 || e.status === 403 || e.status === 401)) return;
        }
        attempts++;
        const delay = BACKOFF_MS[Math.min(attempts - 1, BACKOFF_MS.length - 1)] as number;
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, delay);
          signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
        });
      }
    })();
    return () => controller.abort();
  }, [enabled]);

  return null;
}

import { useState } from 'react';
import { Switch } from '@moonpie/ui';
import { browserAlertPermission, isDesktopApp, readBrowserAlerts, writeBrowserAlerts } from './logic';

/**
 * The per-device switch for browser notifications: while this tab is in the background, a warning or critical alert
 * also shows as a system notification. Kept in this browser only. The desktop app shows its own, so it is off there.
 */
export function BrowserAlertsSwitch() {
  const [on, setOn] = useState(() => readBrowserAlerts() && browserAlertPermission() === 'granted');
  const [permission, setPermission] = useState(browserAlertPermission);
  const toggle = async (next: boolean): Promise<void> => {
    if (!next) {
      writeBrowserAlerts(false);
      setOn(false);
      return;
    }
    let p = browserAlertPermission();
    if (p === 'default') {
      try {
        p = await Notification.requestPermission();
      } catch {
        p = browserAlertPermission();
      }
    }
    setPermission(p);
    const granted = p === 'granted';
    writeBrowserAlerts(granted);
    setOn(granted);
  };
  const desktop = isDesktopApp();
  const note = desktop
    ? 'The desktop app shows alerts as system notifications itself.'
    : permission === 'unsupported'
      ? 'This browser cannot show notifications.'
      : permission === 'denied'
        ? 'This browser blocks notifications from this site. Allow them in the site settings, then turn this on.'
        : 'Only while this tab is in the background. Kept in this browser only.';
  return (
    <span data-testid="browser-alerts" data-permission={permission}>
      <Switch
        checked={on} disabled={permission === 'unsupported' || permission === 'denied'} onChange={(v) => void toggle(v)}
        label="Browser notifications" description={note}
      />
    </span>
  );
}

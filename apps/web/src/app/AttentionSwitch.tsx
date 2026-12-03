import { useState } from 'react';
import { Switch } from '@moonpie/ui';
import { browserAlertPermission, isDesktopApp } from '../pages/incidents/logic';
import { readAttentionNotify, writeAttentionNotify } from './attention';

/**
 * The per-browser switch of UI-F01: while this tab is in the background, an agent that starts waiting for you (an
 * approval, a question, a plan) or a studio job that finishes also shows as a system notification. The tab title and
 * the favicon dot need no switch. Kept in this browser only.
 */
export function AttentionNotifySwitch() {
  const [permission, setPermission] = useState(browserAlertPermission);
  const [on, setOn] = useState(() => readAttentionNotify() && browserAlertPermission() === 'granted');
  const toggle = async (next: boolean): Promise<void> => {
    if (!next) {
      writeAttentionNotify(false);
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
    writeAttentionNotify(granted);
    setOn(granted);
  };
  const note = isDesktopApp()
    ? 'The desktop app does not use browser notifications. The window title still shows a count.'
    : permission === 'unsupported'
      ? 'This browser cannot show notifications. The tab title and its icon still show a count.'
      : permission === 'denied'
        ? 'This browser blocks notifications from this site. Allow them in the site settings, then turn this on.'
        : 'When an agent waits for you or a studio job finishes while this tab is in the background. Kept in this browser only.';
  return (
    <span data-testid="attention-notify" data-permission={permission}>
      <Switch checked={on} disabled={permission === 'unsupported' || permission === 'denied'} onChange={(v) => void toggle(v)} label="Browser notifications" description={note} />
    </span>
  );
}

/**
 * Settings > Tools: the agent browser card. How the `browser` tool works in four pictures, its two switches, and
 * the browsers open right now (watch one, or close it).
 */
import { useCallback, useEffect, useState } from 'react';
import { ArrowRight, BookOpenText, Eye, EyeOff, Globe, MousePointerClick, ShieldCheck, Send, X } from 'lucide-react';
import { Button, Card, Switch } from '@moonpie/ui';
import type { BrowserTabInfo } from '../../shared/browser';
import { call, errorMessage } from '../lib/ipc';
import { useApp, useSettings } from '../lib/store';
import './browser-settings.css';

const STEPS = [
  { icon: Globe, title: 'Opens pages', hint: 'Public sites only; asks in Ask mode' },
  { icon: BookOpenText, title: 'Reads them', hint: 'Text, links and screenshots' },
  { icon: MousePointerClick, title: 'Clicks and types', hint: 'Buttons, links and fields' },
  { icon: ShieldCheck, title: 'Asks before sending', hint: 'Form submits need your OK' },
];

function shortUrl(url: string): string {
  try {
    const u = new URL(url);
    return `${u.hostname}${u.pathname === '/' ? '' : u.pathname}`;
  } catch {
    return url;
  }
}

export function BrowserSettingsCard() {
  const settings = useSettings();
  const update = useApp((s) => s.updateSettings);
  const toast = useApp((s) => s.toast);
  const sessions = useApp((s) => s.sessions);
  const [open, setOpen] = useState<BrowserTabInfo[]>([]);
  const enabled = !settings.tools.disabled.includes('browser');

  const refresh = useCallback(() => {
    void call('browser.list')
      .then(setOpen)
      .catch(() => setOpen([]));
  }, []);
  useEffect(() => {
    refresh();
    const t = setInterval(refresh, 4000);
    return () => clearInterval(t);
  }, [refresh]);

  const act = (channel: 'browser.show' | 'browser.close', sessionId: string) => {
    void call(channel, { sessionId })
      .then((ok) => {
        if (!ok) toast('info', 'That browser is already closed');
        refresh();
      })
      .catch((err) => toast('danger', 'Could not reach the browser', errorMessage(err)));
  };
  const titleOf = (id: string) => sessions[id]?.title || 'Session';

  return (
    <Card variant="flat" pad icon={<Globe size={16} />} title="Agent browser" data-testid="browser-settings">
      <div className="stack">
        <p className="muted small">
          The <span className="mono">browser</span> tool gives each session its own private Chromium window, for sites that need JavaScript. It shares no cookies with you or with other sessions and
          forgets everything when it closes.
        </p>
        <div className="bsteps" aria-label="What the agent browser does">
          {STEPS.map((s, i) => (
            <div key={s.title} className="bsteps__item">
              <span className="bsteps__icon" data-step={i}>
                <s.icon size={18} />
              </span>
              <span className="bsteps__title">{s.title}</span>
              <span className="bsteps__hint">{s.hint}</span>
              {i < STEPS.length - 1 && <ArrowRight size={14} className="bsteps__arrow" aria-hidden />}
            </div>
          ))}
        </div>
        <div className={`bswitch${enabled ? '' : ' bswitch--off'}`} data-testid="browser-show-window">
          <Eye size={16} className="bswitch__icon" />
          <Switch
            checked={settings.browser.showWindow}
            disabled={!enabled}
            onChange={(v) => void update({ browser: { showWindow: v } })}
            label="Show the browser window"
            description="Watch the agent browse. Off: the window stays hidden; you can still bring it up from a browser step in the chat."
          />
        </div>
        <div className={`bswitch${enabled ? '' : ' bswitch--off'}`} data-testid="browser-auto-submit">
          <Send size={16} className="bswitch__icon" />
          <Switch
            checked={settings.browser.autoSubmit}
            disabled={!enabled}
            onChange={(v) => void update({ browser: { autoSubmit: v } })}
            label="Auto mode may send forms without asking"
            description="Off (safer): signing in, posting or buying on a site always asks first, in Ask and Auto mode. Ask mode always asks."
          />
        </div>
        <div className="bopen" data-testid="browser-open-list">
          <div className="bopen__head">
            <Globe size={14} /> Open now <span className="mp-num muted">{open.length}</span>
          </div>
          {open.length === 0 ? (
            <div className="bopen__empty muted small">
              <EyeOff size={14} /> No agent browser is open. One opens the first time an agent uses it.
            </div>
          ) : (
            open.map((b) => (
              <div key={b.sessionId} className="bopen__row">
                <span className="bopen__fav">
                  <Globe size={14} />
                </span>
                <div className="grow">
                  <div className="truncate">{b.title || shortUrl(b.url) || 'Blank page'}</div>
                  <div className="muted tiny truncate">
                    {titleOf(b.sessionId)} · {shortUrl(b.url)}
                  </div>
                </div>
                <Button size="sm" variant="ghost" onClick={() => act('browser.show', b.sessionId)} aria-label="Show this browser">
                  <Eye size={14} /> Show
                </Button>
                <Button size="sm" variant="ghost" onClick={() => act('browser.close', b.sessionId)} aria-label="Close this browser">
                  <X size={14} /> Close
                </Button>
              </div>
            ))
          )}
        </div>
      </div>
    </Card>
  );
}

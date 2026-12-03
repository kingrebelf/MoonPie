/**
 * Settings → Desktop (main/desktop-extras.ts): start at login, keep the computer awake, the quick-ask shortcut and
 * window, the tray menu and `moonpie://new` links. And the display picker on the Computer control screen.
 */
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { BatteryCharging, Camera, Check, Loader2, RefreshCw, ClipboardPaste, Coffee, Copy, EyeOff, FolderOpen, History, Keyboard, Link2, LogIn, Monitor, MonitorSmartphone, Moon, MousePointer2, PlusCircle, Power, Sparkles, Zap } from 'lucide-react';
import { Badge, Button, Card, Field, Input, Kbd, Segmented, Switch, copyText } from '@moonpie/ui';
import { acceleratorProblem, KEEP_AWAKE_MODES, sameAccelerator, suggestedQuickAskHotkey, type ExtrasStatus, type KeepAwakeMode } from '../../shared/desktop-extras';
import { acceleratorParts } from '../../shared/accelerator';
import { call, platform } from '../lib/ipc';
import { useApp, useSettings } from '../lib/store';
import { LoadError, PathField, Section, useAsync, useInterval } from '../components/common';
import './desktop-extras.css';

function Row({ icon, title, hint, children, testId }: { icon: ReactNode; title: ReactNode; hint?: ReactNode; children: ReactNode; testId?: string }) {
  return (
    <div className="setrow" data-testid={testId}>
      <span className="dx__icon" aria-hidden>
        {icon}
      </span>
      <div className="setrow__text">
        <div className="setrow__title">{title}</div>
        {hint && <div className="setrow__hint">{hint}</div>}
      </div>
      <div className="setrow__ctl">{children}</div>
    </div>
  );
}

function Keys({ accel }: { accel: string }) {
  return (
    <span className="row" style={{ gap: 4 }}>
      {acceleratorParts(accel, platform).map((p, i) => (
        <span key={i} className="row" style={{ gap: 4 }}>
          {i > 0 && <span className="muted">+</span>}
          <Kbd>{p}</Kbd>
        </span>
      ))}
    </span>
  );
}

const AWAKE_ICONS: Record<KeepAwakeMode, ReactNode> = { off: <Moon size={14} />, runs: <Coffee size={14} />, 'runs-and-schedules': <BatteryCharging size={14} /> };

export function DesktopSection() {
  const settings = useSettings();
  const d = settings.desktop;
  const update = useApp((s) => s.updateSettings);
  const toast = useApp((s) => s.toast);
  const status = useAsync(() => call('extras.status'), [d.openAtLogin, d.startHidden, d.keepAwake, d.quickAskHotkey]);
  const [hotkey, setHotkey] = useState(d.quickAskHotkey ?? '');
  useEffect(() => setHotkey(d.quickAskHotkey ?? ''), [d.quickAskHotkey]);
  const s: ExtrasStatus | null = status.data;
  const trimmed = hotkey.trim();
  const problem = trimmed ? acceleratorProblem(trimmed) ?? (sameAccelerator(trimmed, settings.computer.panicHotkey) ? 'That is the panic hotkey. Pick other keys.' : null) : null;
  const awake = KEEP_AWAKE_MODES.find((m) => m.id === d.keepAwake)!;

  return (
    <>
      <Section title="Start and stay ready" description="Have Moon-Pie waiting in the tray, and keep the computer from sleeping while agents work.">
        {status.error && !s && <LoadError title="Could not read the desktop status" error={status.error} onRetry={status.reload} />}
        <Card pad variant="flat">
          <Row icon={<LogIn size={18} />} title="Start Moon-Pie when I log in" hint={s?.loginItem.supported === false ? s.loginItem.detail : (s?.loginItem.detail ?? 'Starts with your desktop session.')} testId="desktop-login">
            <Switch checked={d.openAtLogin} disabled={s?.loginItem.supported === false} onChange={(v) => void update({ desktop: { openAtLogin: v } })} aria-label="Start Moon-Pie when I log in" />
          </Row>
          <Row icon={<EyeOff size={18} />} title="Start in the tray" hint="When started at login, show only the tray icon. Click it to open the window.">
            <Switch checked={d.startHidden} disabled={!d.openAtLogin} onChange={(v) => void update({ desktop: { startHidden: v } })} aria-label="Start in the tray" />
          </Row>
          <Row
            icon={<Power size={18} />}
            title={
              <span className="row" style={{ gap: 8 }}>
                Keep the computer awake
                {s && (
                  <Badge tone={s.keepAwake.active ? 'ok' : 'neutral'} dot data-testid="desktop-awake-state">
                    {s.keepAwake.active ? 'Awake now' : 'May sleep'}
                  </Badge>
                )}
              </span>
            }
            hint={awake.hint}
            testId="desktop-awake"
          >
            <Segmented<KeepAwakeMode> value={d.keepAwake} onChange={(v) => void update({ desktop: { keepAwake: v } })} options={KEEP_AWAKE_MODES.map((m) => ({ value: m.id, label: m.label, icon: AWAKE_ICONS[m.id], title: m.hint }))} size="sm" aria-label="Keep the computer awake" />
          </Row>
        </Card>
      </Section>

      <Section title="Quick ask" description="A small window for one question, from anywhere. It starts a new session and brings Moon-Pie to the front.">
        <Card pad variant="flat">
          <div className="dx__hero">
            <span className="dx__heroicon" aria-hidden>
              <Sparkles size={22} />
            </span>
            <div className="grow">
              <strong>Press a shortcut, type, press Enter.</strong>
              <div className="muted small">The question runs in a new session. Sessions started this way never use Don't ask mode, whatever your default is.</div>
            </div>
            <Button icon={<Zap size={15} />} onClick={() => void call('extras.quickAsk', { source: 'tray' }).catch(() => toast('warn', 'The quick-ask window could not open'))} data-testid="desktop-quickask-try">
              Try it
            </Button>
          </div>
          <Field label="Shortcut" error={problem ?? undefined} hint="A system-wide shortcut, like the panic hotkey. Leave it empty to turn it off; the tray menu always has Quick ask.">
            <div className="row">
              <Keyboard size={16} className="muted" />
              <Input className="mono" style={{ width: 260 }} value={hotkey} placeholder={`e.g. ${suggestedQuickAskHotkey(platform)}`} onChange={(e) => setHotkey(e.target.value)} spellCheck={false} invalid={!!problem} data-testid="desktop-quickask-hotkey" />
              <Button variant="primary" disabled={!!problem || trimmed === (d.quickAskHotkey ?? '')} onClick={() => void update({ desktop: { quickAskHotkey: trimmed || null } })} data-testid="desktop-quickask-save">
                Save
              </Button>
              {!d.quickAskHotkey && (
                <Button variant="ghost" onClick={() => void update({ desktop: { quickAskHotkey: suggestedQuickAskHotkey(platform) } })}>
                  Use <Keys accel={suggestedQuickAskHotkey(platform)} />
                </Button>
              )}
              {d.quickAskHotkey && s && (
                <Badge tone={s.quickAsk.registered ? 'ok' : 'warn'} dot data-testid="desktop-quickask-state">
                  {s.quickAsk.registered ? 'Active' : 'Could not be registered'}
                </Badge>
              )}
            </div>
          </Field>
          <div style={{ height: 12 }} />
          <Field label="Folder" hint="Where quick questions and links without a folder work. Empty: the folder you used last, else your home folder.">
            <div className="row">
              <FolderOpen size={16} className="muted" />
              <div className="grow">
                <PathField value={d.quickAskFolder ?? ''} onChange={(v) => void update({ desktop: { quickAskFolder: v.trim() || null } })} placeholder="The most recent folder" title="Folder for quick questions" testId="desktop-quickask-folder" />
              </div>
            </div>
          </Field>
        </Card>
      </Section>

      <Section title="Tray menu" description="Right-click (or click, on some desktops) the Moon-Pie icon in the tray.">
        <Card pad variant="flat">
          <div className="dx__tray">
            {[
              [<PlusCircle key="i" size={16} />, 'New session', 'Opens the window on an empty session.'],
              [<Sparkles key="i" size={16} />, 'Quick ask…', 'The quick-ask window.'],
              [<ClipboardPaste key="i" size={16} />, 'Ask about the clipboard…', 'Attaches the text on the clipboard.'],
              [<Camera key="i" size={16} />, 'Ask about a screenshot…', 'Takes a screenshot of the display computer control uses and attaches it.'],
              [<History key="i" size={16} />, 'Recent sessions', 'Your six most recent sessions (never incognito ones).'],
            ].map(([icon, title, hint], i) => (
              <div key={i} className="dx__trayitem">
                <span className="dx__icon" aria-hidden>
                  {icon}
                </span>
                <span>
                  <strong>{title}</strong>
                  <span className="muted small"> · {hint}</span>
                </span>
              </div>
            ))}
          </div>
        </Card>
      </Section>

      <Section title="Links that start a session" description="Web pages, notes and scripts can link to Moon-Pie. Nothing runs until you say so.">
        <Card pad variant="flat">
          <Row icon={<Link2 size={18} />} title={<span className="mono small">moonpie://new?prompt=…&amp;cwd=…</span>} hint="Opening such a link shows what it would run and where, with Start session, Open without running (the prompt goes into the message box) and Cancel. The folder must exist; the session never starts in Don't ask mode.">
            <Button
              size="sm"
              icon={<Copy size={14} />}
              onClick={() =>
                void copyText(s?.newLinkExample ?? 'moonpie://new?prompt=Hello').then((ok) =>
                  ok ? toast('ok', 'Example link copied') : toast('warn', 'Could not copy'),
                )
              }
            >
              Copy an example
            </Button>
          </Row>
        </Card>
      </Section>
    </>
  );
}

/** Computer control → which display the agent sees and acts on, and how the pointer position is read. */
export function DisplayPicker() {
  const settings = useSettings();
  const update = useApp((s) => s.updateSettings);
  const status = useAsync(() => call('extras.status'), [settings.computer.displayId]);
  const displays = status.data?.displays ?? [];
  const chosenId = settings.computer.displayId;
  const missing = !!chosenId && displays.length > 0 && !displays.some((d) => d.id === chosenId);
  const inUse = (chosenId && displays.find((d) => d.id === chosenId)) || displays.find((d) => d.primary) || displays[0];
  const pointer = status.data?.pointer;
  const previews = useDisplayPreviews(displays.length, status.data?.previewsAsk ?? false);
  return (
    <>
      <div className="dxd" data-testid="computer-display">
        {status.error && !status.data && <LoadError title="Could not list the displays" error={status.error} onRetry={status.reload} />}
        <div className="dxd__head">
          <span className="dx__icon" aria-hidden>
            <MonitorSmartphone size={18} />
          </span>
          <div className="grow">
            <div className="comprow__title">Display</div>
            <div className="muted small">
              {displays.length > 1 ? 'The screen the agent sees and clicks on. Click a screen to choose it.' : 'The screen the agent sees and clicks on. With one display there is nothing to choose.'}
              {missing ? ' The display chosen before is not connected: the main display is used until it is back.' : ''}
            </div>
          </div>
          <div className="dxd__actions">
            {chosenId && (
              <Button size="sm" variant="ghost" onClick={() => void update({ computer: { displayId: null } })} title="Always use whichever display is the main one" data-testid="computer-display-main">
                Follow the main display
              </Button>
            )}
            {displays.length > 0 && (
              <Button size="sm" variant="ghost" icon={previews.loading ? <Loader2 size={14} className="spin" /> : <RefreshCw size={14} />} onClick={previews.refresh} title="Take new pictures of the screens" data-testid="computer-display-refresh">
                {previews.asked ? 'Refresh' : 'Show previews'}
              </Button>
            )}
          </div>
        </div>
        {displays.length > 0 && <DisplayMap displays={displays} chosen={inUse?.id ?? ''} following={!chosenId} previews={previews.byId} onPick={(id) => void update({ computer: { displayId: id } })} />}
        {inUse && (
          <div className="dxd__caption muted small" data-testid="computer-display-inuse">
            <Check size={13} /> In use: <strong>{inUse.label}</strong>
            {!chosenId && displays.length > 1 ? ' · follows the main display' : ''}
          </div>
        )}
      </div>
      {pointer && (
        <div className="comprow">
          <span className="dx__icon" aria-hidden>
            <MousePointer2 size={18} />
          </span>
          <div className="grow">
            <div className="comprow__title">Pointer position</div>
            <div className="muted small">{pointer.detail}</div>
          </div>
          <Badge tone={pointer.ok ? 'ok' : 'warn'} dot>
            {pointer.ok ? 'Exact' : 'Limited'}
          </Badge>
        </div>
      )}
    </>
  );
}

/**
 * Small live pictures of the displays. Taken on open and every 10 s while the window is visible; where capturing asks
 * first (Wayland), only when the button is pressed.
 */
function useDisplayPreviews(count: number, ask: boolean) {
  const [byId, setById] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(false);
  const [asked, setAsked] = useState(false);
  const live = count > 0 && (!ask || asked);
  const take = useCallback(() => {
    setLoading(true);
    call('extras.displayPreviews')
      .then((list) => setById(Object.fromEntries(list.map((p) => [p.id, p.image]))))
      .catch(() => undefined)
      .finally(() => setLoading(false));
  }, []);
  useEffect(() => {
    if (live && !ask) take();
  }, [live, ask, take]);
  useInterval(() => {
    if (document.visibilityState === 'visible') take();
  }, live && !ask ? 10_000 : null);
  const refresh = useCallback(() => {
    setAsked(true);
    take();
  }, [take]);
  return { byId, loading, asked: asked || !ask, refresh };
}

/** The displays drawn to scale where they sit, each with a live picture; click one to choose it. */
export function DisplayMap({ displays, chosen, following, previews, onPick }: { displays: ExtrasStatus['displays']; chosen: string; following: boolean; previews: Record<string, string>; onPick: (id: string) => void }) {
  const minX = Math.min(...displays.map((d) => d.x));
  const minY = Math.min(...displays.map((d) => d.y));
  const maxX = Math.max(...displays.map((d) => d.x + d.width));
  const maxY = Math.max(...displays.map((d) => d.y + d.height));
  const scale = Math.min(680 / Math.max(1, maxX - minX), 190 / Math.max(1, maxY - minY));
  const GAP = 6;
  return (
    <div className="dx__mapwrap">
      <div className="dx__map" style={{ width: Math.round((maxX - minX) * scale), height: Math.round((maxY - minY) * scale) }} role="radiogroup" aria-label="Displays">
        {displays.map((d, i) => {
          const on = d.id === chosen;
          const img = previews[d.id];
          const name = d.label.split(':')[0];
          return (
            <button
              key={d.id}
              type="button"
              role="radio"
              aria-checked={on}
              className={`dx__screen${on ? ' dx__screen--on' : ''}${img ? ' dx__screen--img' : ''}`}
              style={{ left: Math.round((d.x - minX) * scale) + GAP / 2, top: Math.round((d.y - minY) * scale) + GAP / 2, width: Math.max(40, Math.round(d.width * scale) - GAP), height: Math.max(30, Math.round(d.height * scale) - GAP) }}
              title={d.label}
              onClick={() => onPick(d.id)}
              data-testid={`computer-display-${i + 1}`}
            >
              {img ? <img src={img} alt="" draggable={false} /> : <Monitor size={22} className="dx__screenicon" />}
              <span className="dx__screenlabel">
                <span className="dx__screennum">{i + 1}</span>
                <span className="dx__screenname">{name}</span>
                {d.primary && <span className="dx__screentag">Main</span>}
              </span>
              {on && (
                <span className="dx__screencheck" title={following ? 'In use (the main display)' : 'In use'}>
                  <Check size={13} />
                </span>
              )}
            </button>
          );
        })}
      </div>
    </div>
  );
}

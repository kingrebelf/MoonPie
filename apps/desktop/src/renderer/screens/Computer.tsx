import { useEffect, useState, type ReactNode } from 'react';
import { Camera, Check, Eye, EyeOff, Hand, Keyboard, Minus, MonitorSmartphone, MousePointerClick, RefreshCw, ShieldCheck, StopCircle, TriangleAlert, X } from 'lucide-react';
import { Badge, Button, Callout, Card, Kbd, Spinner, Switch } from '@moonpie/ui';
import { CopyButton } from '@moonpie/ui/markdown';
import type { ComputerCapabilities, PermissionsState } from '../../shared/types';
import { modelLabel } from '../../shared/types';
import { call, platform } from '../lib/ipc';
import { useApp, useSettings } from '../lib/store';
import { LoadError, PageHeader, Section, useAsync } from '../components/common';
import { DisplayPicker } from './DesktopExtras';
import { acceleratorParts } from '../../shared/accelerator';
import './computer.css';
import { callOrToast, stopAll } from '../lib/call-or-toast';

const ACTIONS: { id: string; label: string; text: string; input: boolean }[] = [
  { id: 'screenshot', label: 'Screenshot', text: 'Look at the screen.', input: false },
  { id: 'cursor_position', label: 'Pointer position', text: 'Read where the pointer is.', input: false },
  { id: 'wait', label: 'Wait', text: 'Pause for a moment.', input: false },
  { id: 'move', label: 'Move', text: 'Move the pointer.', input: true },
  { id: 'click', label: 'Click', text: 'Left-click at a point.', input: true },
  { id: 'double_click', label: 'Double-click', text: 'Double-click at a point.', input: true },
  { id: 'right_click', label: 'Right-click', text: 'Open a context menu.', input: true },
  { id: 'drag', label: 'Drag', text: 'Press, move and release.', input: true },
  { id: 'scroll', label: 'Scroll', text: 'Turn the wheel at a point.', input: true },
  { id: 'type', label: 'Type', text: 'Type text into whatever has the focus.', input: true },
  { id: 'key', label: 'Key', text: 'Press a key or a combination such as ctrl+c.', input: true },
];

const SESSION_TEXT: Record<string, { title: string; text: string }> = {
  x11: { title: 'Linux, X11 session', text: 'Screenshots come from the X server and input goes through xdotool. This is the best-supported Linux setup.' },
  wayland: { title: 'Linux, Wayland session', text: 'Wayland keeps applications apart on purpose. Screenshots go through the desktop portal (the system asks which screen to share) and input goes through ydotool, which needs its daemon.' },
  headless: { title: 'No desktop session', text: 'This Moon-Pie was started without a graphical session, so there is no screen to look at and nothing to click.' },
  macos: { title: 'macOS', text: 'Screenshots come from macOS and input goes through CoreGraphics events, sent by osascript (part of macOS); cliclick is used when it is installed. macOS asks for two permissions, Screen Recording and Accessibility, the first time they are needed.' },
  windows: { title: 'Windows', text: 'Screenshots come from Windows and input goes through SendInput, using a small PowerShell helper that ships with the app. Nothing needs to be installed.' },
};

function prettyHotkey(accel: string): ReactNode {
  return acceleratorParts(accel, platform).map((p, i) => (
    <span key={i} className="row" style={{ gap: 4 }}>
      {i > 0 && <span className="muted">+</span>}
      <Kbd>{p}</Kbd>
    </span>
  ));
}

function Mark({ ok }: { ok: boolean | null }) {
  return (
    <span className="capmark" data-ok={String(ok)}>
      {ok === true ? <Check size={15} strokeWidth={3} /> : ok === false ? <X size={15} strokeWidth={3} /> : <Minus size={15} />}
    </span>
  );
}

/** A guidance line; a shell command inside it gets its own copyable box. */
function Guidance({ text }: { text: string }) {
  const m = /^(.*?:)\s+((?:sudo |systemctl |ydotoold).+)$/.exec(text);
  if (!m) return <li>{text}</li>;
  const [cmd, ...rest] = m[2]!.split(/\s{2,}/);
  return (
    <li>
      {m[1]}
      <span className="cmdline">
        <code className="selectable">{cmd}</code>
        <CopyButton text={cmd!} label="Copy" />
      </span>
      {rest.length > 0 && <span className="muted small">{rest.join(' ')}</span>}
    </li>
  );
}

function Capabilities({ caps, loading, error, reload }: { caps: ComputerCapabilities | null; loading: boolean; error: string | null; reload: () => void }) {
  const info = caps ? (SESSION_TEXT[caps.session] ?? { title: caps.session, text: '' }) : null;
  const ready = !!caps && caps.screenshot.ok && caps.input.ok;
  return (
    <Section
      title="This computer"
      actions={
        <Button size="sm" icon={<RefreshCw size={14} className={loading ? 'spin' : undefined} />} onClick={reload} data-testid="computer-recheck">
          Check again
        </Button>
      }
    >
      {!caps && error ? (
        <LoadError title="Could not check this computer" error={error} onRetry={reload} />
      ) : !caps ? (
        <Card pad variant="flat">
          <div className="center" style={{ height: 120 }}>
            <Spinner />
          </div>
        </Card>
      ) : (
        <Card pad className="caps" data-testid="computer-capabilities" data-screenshot-ok={caps.screenshot.ok} data-input-ok={caps.input.ok} data-session={caps.session} data-ready={ready}>
          <div className="row row--top" style={{ gap: 14 }}>
            <span className="caps__icon" data-ready={ready}>
              <MonitorSmartphone size={22} />
            </span>
            <div className="grow stack stack--tight">
              <div className="row row--wrap">
                <strong>{info!.title}</strong>
                <Badge tone={ready ? 'ok' : 'warn'} dot>
                  {ready ? 'Ready for computer control' : 'Not ready yet'}
                </Badge>
              </div>
              <p className="dim small">{info!.text}</p>
            </div>
          </div>
          <div className="caps__grid">
            <div className="caps__item">
              <Mark ok={caps.screenshot.ok} />
              <div>
                <div className="caps__label">
                  <Camera size={14} /> Seeing the screen
                </div>
                <div className="muted small">{caps.screenshot.detail}</div>
              </div>
            </div>
            <div className="caps__item">
              <Mark ok={caps.input.ok} />
              <div>
                <div className="caps__label">
                  <Keyboard size={14} /> Mouse and keyboard
                  {caps.input.backend && (
                    <Badge size="sm" tone="accent">
                      {caps.input.backend}
                    </Badge>
                  )}
                </div>
                <div className="muted small">{caps.input.detail}</div>
              </div>
            </div>
          </div>
          {caps.macPermissions && <MacPermissions perms={caps.macPermissions} reload={reload} />}
          {caps.guidance.length > 0 && (
            <div className="caps__guide" data-testid="computer-guidance">
              <div className="mp-eyebrow">{ready ? 'Good to know' : 'What to do'}</div>
              <ul>
                {caps.guidance.map((g, i) => (
                  <Guidance key={i} text={g} />
                ))}
              </ul>
            </div>
          )}
        </Card>
      )}
    </Section>
  );
}

/** macOS privacy permissions: what is allowed now, and a button to the right list in System Settings. */
function MacPermissions({ perms, reload }: { perms: NonNullable<ComputerCapabilities['macPermissions']>; reload: () => void }) {
  const open = (pane: 'accessibility' | 'screen') => void callOrToast('computer.openPrivacySettings', { pane }, 'Could not open System Settings');
  const screenOk = perms.screenRecording === 'granted';
  return (
    <div className="caps__guide" data-testid="computer-mac-permissions">
      <div className="mp-eyebrow">macOS permissions</div>
      <ul>
        <li>
          <span className="row" style={{ gap: 8 }}>
            <Mark ok={screenOk ? true : perms.screenRecording === 'unknown' ? null : false} /> Screen Recording: {screenOk ? 'allowed' : 'not allowed yet'}.
            {!screenOk && <Button size="sm" variant="ghost" onClick={() => open('screen')}>Open System Settings</Button>}
          </span>
        </li>
        <li>
          <span className="row" style={{ gap: 8 }}>
            <Mark ok={perms.accessibility} /> Accessibility: {perms.accessibility ? 'allowed' : perms.accessibility === false ? 'not allowed yet' : 'unknown'}.
            {perms.accessibility !== true && <Button size="sm" variant="ghost" onClick={() => open('accessibility')}>Open System Settings</Button>}
          </span>
        </li>
      </ul>
      <Button size="sm" onClick={reload}>Check again</Button>
    </div>
  );
}

function VisionCheck() {
  const settings = useSettings();
  const fail = useApp((s) => s.fail);
  const [busy, setBusy] = useState(false);
  const [detail, setDetail] = useState<string | null>(null);
  const model = settings.defaults.model;
  const server = settings.servers.find((s) => s.id === settings.activeServerId) ?? null;
  const vision = settings.models[model]?.vision ?? null;
  const test = async () => {
    if (!server) return;
    setBusy(true);
    try {
      const res = await call('servers.testVision', { serverId: server.id, model });
      setDetail(res.detail);
    } catch (err) {
      fail(err);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Section title="Can the model see?" description="The agent works from screenshots, so the model has to accept images.">
      <Card pad variant="flat" data-testid="computer-vision" data-vision={String(vision)}>
        <div className="row row--top" style={{ gap: 14 }}>
          <span className="caps__icon" data-ready={vision === true} data-tone={vision === false ? 'danger' : undefined}>
            {vision === false ? <EyeOff size={22} /> : <Eye size={22} />}
          </span>
          <div className="grow stack stack--tight">
            <div className="row row--wrap">
              <strong>
                {modelLabel(model)} <span className="mono muted small">{model}</span>
              </strong>
              <Badge tone={vision === true ? 'ok' : vision === false ? 'danger' : 'neutral'} dot>
                {vision === true ? 'Accepts images' : vision === false ? 'No image input' : 'Not known yet'}
              </Badge>
              {server && <span className="muted small">on {server.name}</span>}
            </div>
            {vision === false ? (
              <p className="dim small">
                Computer control needs a model with vision. This server's model has no image input (on a llama.cpp server that means it was started without an <span className="mono">mmproj</span> file). Sessions with computer control on would send screenshots the model cannot read, so sending images is blocked for it. Ask the server owner to add the vision projector, or pick another model.
              </p>
            ) : vision === true ? (
              <p className="dim small">Screenshots are sent to this model as images.</p>
            ) : (
              <p className="dim small">The server has not said whether this model takes images. Test it: one tiny image is sent and the answer tells.</p>
            )}
            {detail && <p className="muted tiny selectable">{detail}</p>}
          </div>
          <Button loading={busy} disabled={!server} onClick={() => void test()} data-testid="computer-vision-test">
            Test now
          </Button>
        </div>
      </Card>
    </Section>
  );
}

function ScreenshotTest() {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; dataUrl?: string; width?: number; height?: number; error?: string } | null>(null);
  const run = async () => {
    setBusy(true);
    try {
      setResult(await call('computer.testScreenshot'));
    } catch (err) {
      setResult({ ok: false, error: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };
  return (
    <Section title="Test a screenshot" description="Takes one picture of the screen the way an agent would, and shows it here. It is not sent anywhere.">
      <Card pad variant="flat">
        <div className="stack">
          <div className="row">
            <Button variant="primary" loading={busy} icon={<Camera size={15} />} onClick={() => void run()} data-testid="computer-test-shot">
              Take a test screenshot
            </Button>
            {result?.ok && (
              <span className="muted small mp-num">
                Screen: {result.width} × {result.height} px
              </span>
            )}
          </div>
          {result && (
            <div data-testid="computer-shot-result" data-ok={result.ok}>
              {result.ok && result.dataUrl ? (
                <img className="shotpreview" src={result.dataUrl} alt="Test screenshot of this computer" />
              ) : (
                <Callout tone="danger" title="The screen could not be captured">
                  {result.error}
                </Callout>
              )}
            </div>
          )}
        </div>
      </Card>
    </Section>
  );
}

function ActionRules() {
  const settings = useSettings();
  const fail = useApp((s) => s.fail);
  const perms = useAsync<PermissionsState>(() => call('permissions.get'), []);
  const allowed = new Set((perms.data?.global.allow ?? []).filter((r) => /^computer(\(|$)/.test(r)));
  const all = allowed.has('computer');
  const toggle = async (action: string, on: boolean) => {
    if (!perms.data) return;
    const rule = `computer(${action})`;
    const allow = perms.data.global.allow.filter((r) => r !== rule);
    if (on) allow.push(rule);
    try {
      perms.set(await call('permissions.setRules', { scope: 'global', rules: { ...perms.data.global, allow } }));
    } catch (err) {
      fail(err, 'Could not change the rule');
    }
  };
  return (
    <Section title="What needs your approval" description="In Ask and Auto mode every computer action asks first, each time, unless a rule allows that action. Switch an action on here to always allow it, everywhere. Don't ask mode never asks.">
      <div className="actioncard" data-testid="computer-confirm-ask" data-on={settings.computer.confirmInAsk}>
        <Switch
          checked={settings.computer.confirmInAsk}
          onChange={(v) => void useApp.getState().updateSettings({ computer: { confirmInAsk: v } })}
          label="In Ask mode, confirm every action"
          description="On: a session in Ask mode asks before each screenshot, click and key press, even for the actions switched on below. Off: the switches below also apply in Ask mode. A running agent picks this up at its next message."
        />
      </div>
      {all && (
        <Callout tone="warn" title="A global rule allows every computer action">
          The rule <span className="mono">computer</span> is in your global allow list, so nothing below asks. Remove it on the Rules screen to decide per action.
        </Callout>
      )}
      {perms.error && !perms.data && <LoadError title="Could not read your rules" error={perms.error} onRetry={perms.reload} />}
      <div className="actiongrid">
        {ACTIONS.map((a) => {
          const on = all || allowed.has(`computer(${a.id})`);
          return (
            <div key={a.id} className="actioncard" data-testid="computer-rule-toggle" data-action={a.id} data-allowed={on}>
              <div className="grow">
                <div className="row">
                  <strong>{a.label}</strong>
                  {!a.input && (
                    <Badge size="sm" tone="neutral">
                      looks only
                    </Badge>
                  )}
                </div>
                <div className="muted small">{a.text}</div>
                <div className="mono tiny muted">computer({a.id})</div>
              </div>
              <Switch checked={on} disabled={all || !perms.data} onChange={(v) => void toggle(a.id, v)} aria-label={`Always allow ${a.label}`} />
            </div>
          );
        })}
      </div>
      <p className="muted small">
        A common setup: always allow <span className="mono">screenshot</span> so the agent can look freely, and keep approving what it does with the mouse and keyboard. Per-workspace rules are on the Rules screen.
      </p>
    </Section>
  );
}

function SizeBox({ label, value, min, max, onCommit, testId }: { label: string; value: number; min: number; max: number; onCommit: (v: number) => void; testId: string }) {
  const [text, setText] = useState(String(value));
  useEffect(() => setText(String(value)), [value]);
  const commit = () => {
    const n = Math.round(Number(text));
    if (!Number.isFinite(n)) return setText(String(value));
    const c = Math.min(max, Math.max(min, n));
    setText(String(c));
    if (c !== value) onCommit(c);
  };
  return (
    <label className="sizebox">
      <span className="muted tiny">{label}</span>
      <input className="mp-input mp-num" value={text} inputMode="numeric" onChange={(e) => setText(e.target.value)} onBlur={commit} onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()} data-testid={testId} />
    </label>
  );
}

export default function ComputerScreen() {
  const settings = useSettings();
  const state = useApp((s) => s.computer);
  const sessions = useApp((s) => s.sessions);
  const update = useApp((s) => s.updateSettings);
  const go = useApp((s) => s.go);
  const openSession = useApp((s) => s.openSession);
  const caps = useAsync(() => call('computer.capabilities'), [settings.computer.panicHotkey]);
  const optedIn = Object.values(sessions).filter((s) => s.computerUse && !s.archived);

  return (
    <div className="page" data-testid="computer-screen">
      <div className="page__inner page__inner--narrow">
        <PageHeader
          icon={<MousePointerClick size={22} />}
          title="Computer control"
          description="Let an agent see the screen and use the mouse and keyboard, for the things that have no command line. It is off until you turn it on for a session."
          actions={
            <Button variant="danger" icon={<StopCircle size={16} />} onClick={() => void stopAll()} data-testid="computer-panic">
              Stop all agents now
            </Button>
          }
        />

        <div className={`livebar${state.active ? ' livebar--on' : ''}`} data-testid="computer-live" data-active={state.active}>
          <span className="livebar__dot" />
          <div className="grow">
            <strong>{state.active ? `An agent is controlling this computer${state.sessionIds.length > 1 ? ` (${state.sessionIds.length} sessions)` : ''}` : 'No agent has control right now'}</strong>
            <div className="muted small truncate">
              {state.active ? (state.lastAction ?? 'Waiting for its next action') : optedIn.length ? `${optedIn.length} session${optedIn.length === 1 ? ' has' : 's have'} computer control switched on.` : 'No session has computer control switched on.'}
            </div>
          </div>
          {state.active && state.sessionIds[0] && (
            <Button size="sm" onClick={() => void openSession(state.sessionIds[0]!)}>
              Open the session
            </Button>
          )}
          <span className="row" title="Panic hotkey">
            {prettyHotkey(settings.computer.panicHotkey)}
          </span>
        </div>

        <Capabilities caps={caps.data} loading={caps.loading} error={caps.error} reload={caps.reload} />
        <VisionCheck />
        <ScreenshotTest />

        <Section title="Settings">
          <Card pad variant="flat">
            <div className="comprow">
              <div className="grow">
                <div className="comprow__title">Screenshot size for the model</div>
                <div className="muted small">The screen is scaled down to fit inside this box before it is sent, and the agent's coordinates are scaled back. Smaller is faster and uses less context; larger makes small text readable.</div>
              </div>
              <div className="row">
                <SizeBox label="Max width" value={settings.computer.maxWidth} min={640} max={3840} onCommit={(v) => void update({ computer: { maxWidth: v } })} testId="computer-max-width" />
                <span className="muted">×</span>
                <SizeBox label="Max height" value={settings.computer.maxHeight} min={480} max={2160} onCommit={(v) => void update({ computer: { maxHeight: v } })} testId="computer-max-height" />
              </div>
            </div>
            <div className="comprow">
              <div className="grow">
                <div className="comprow__title">Panic hotkey</div>
                <div className="muted small">
                  Stops every agent from anywhere, also when another application has the focus.{' '}
                  {caps.data && !caps.data.panicHotkeyRegistered ? 'The system refused to register it: use "Stop all" in the title bar or the tray menu instead, or pick another shortcut.' : ''}
                </div>
              </div>
              <div className="row">
                {prettyHotkey(settings.computer.panicHotkey)}
                {caps.data && (
                  <Badge tone={caps.data.panicHotkeyRegistered ? 'ok' : 'warn'} dot data-testid="computer-hotkey-state" data-registered={caps.data.panicHotkeyRegistered}>
                    {caps.data.panicHotkeyRegistered ? 'Active' : 'Not registered'}
                  </Badge>
                )}
                <Button size="sm" variant="ghost" onClick={() => go('settings', 'shortcuts')}>
                  Change
                </Button>
              </div>
            </div>
            <DisplayPicker />
          </Card>
        </Section>

        <ActionRules />

        <Section title="How it works, and how it stays safe">
          <div className="grid grid--2">
            <div className="howcard">
              <span className="howcard__icon">
                <Hand size={18} />
              </span>
              <strong>You opt in, per session</strong>
              <p>Press the pointer button under the message box (or type /computer on). Without it the agent has no computer tool at all. Fleets never get it.</p>
            </div>
            <div className="howcard">
              <span className="howcard__icon" data-tone="gold">
                <MonitorSmartphone size={18} />
              </span>
              <strong>You always see it</strong>
              <p>While an agent has control, a gold border surrounds the screen with a label on top, and the title bar shows a pulsing marker. The border is left out of the agent's own screenshots.</p>
            </div>
            <div className="howcard">
              <span className="howcard__icon" data-tone="danger">
                <StopCircle size={18} />
              </span>
              <strong>You can always stop it</strong>
              <p>The panic hotkey, "Stop all" in the title bar, the tray menu, or Esc in the session. Each one interrupts at once; a half-done action is not continued.</p>
            </div>
            <div className="howcard">
              <span className="howcard__icon">
                <ShieldCheck size={18} />
              </span>
              <strong>Each action can ask</strong>
              <p>In Ask and Auto mode a click, a key press or typed text waits for your approval unless you allowed that action above. Points outside the screen are pulled back onto it.</p>
            </div>
          </div>
          <Callout tone="warn" title="What it cannot do" icon={<TriangleAlert size={17} />}>
            <ul className="limits">
              <li>Windows: input into windows that run as administrator is blocked by Windows unless Moon-Pie is elevated too. Secure screens (UAC prompts, the lock screen) cannot be controlled.</li>
              <li>macOS: nothing works until Moon-Pie is allowed under Screen Recording and Accessibility (System Settings → Privacy & Security). Screen Recording takes effect after Moon-Pie is restarted.</li>
              <li>Wayland: the pointer position cannot be read, and screenshots need your consent through the system's share dialog.</li>
              <li>Only the primary display is captured and controlled.</li>
              <li>Typed text goes to whatever has the keyboard focus. Do not use the keyboard yourself while an agent types.</li>
            </ul>
          </Callout>
        </Section>
      </div>
    </div>
  );
}

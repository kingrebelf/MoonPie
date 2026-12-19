import { useEffect, useMemo, type ErrorInfo, type ReactNode } from 'react';
import {
  Bell,
  Boxes,
  Brain,
  EyeOff,
  KeyRound,
  LayoutGrid,
  CalendarClock,
  MessagesSquare,
  Palette as StudioIcon,
  Radio,
  Moon,
  Sun,
  MonitorSmartphone,
  MousePointerClick,
  Plug,
  Search,
  Server,
  Settings as SettingsIcon,
  ShieldCheck,
  Sparkles,
  Webhook,
  StopCircle,
  Telescope,
  Zap,
} from 'lucide-react';
import { Button, Callout, CommandPalette, CrashFallback, Dialog, ErrorBoundary, IconTile, Kbd, Logo, LogoLoader, NightSky, PaletteSwatch, Tooltip, useTheme, type AccentTone, type Command, type IconLike } from '@moonpie/ui';
import { apiExplorerUrl, modelsPageUrl } from '../shared/server-links';
import { call, platform } from './lib/ipc';
import { activeServer, useApp, type Route } from './lib/store';
import { ApprovalsDrawer } from './components/Approvals';
import { FrontierApprovals } from './components/FrontierApprovals';
import { UpdateBanner } from './components/UpdateBanner';
import { WindowControls } from './components/WindowControls';
import { ModelLoadingPill } from './components/ModelLoading';
import Onboarding from './screens/Onboarding';
import SessionsScreen from './screens/sessions/SessionsScreen';
import StudioScreen from './screens/Studio';
import FleetScreen from './screens/Fleet';
import SchedulesScreen from './screens/Schedules';
import EnvironmentsScreen from './screens/Environments';
import PermissionsScreen from './screens/Permissions';
import HooksScreen from './screens/Hooks';
import MemoryScreen from './screens/Memory';
import SkillsScreen from './screens/Skills';
import McpScreen from './screens/Mcp';
import ComputerScreen from './screens/Computer';
import ServerScreen from './screens/Server';
import ModelsScreen from './screens/Models';
import SettingsScreen from './screens/Settings';
import { prettyAccelerator, primaryModifier } from '../shared/accelerator';
import { modelLabel } from '../shared/types';
import { callOrToast, stopAll } from './lib/call-or-toast';

/** The screens of the rail. `tone` colours the icon tile (docs/VISUAL-KIT.md, "Picking a tone"); the active one is solid. */
const NAV: { id: Route; label: string; Icon: IconLike; icon: ReactNode; tone: AccentTone; hint: string }[] = [
  { id: 'sessions', label: 'Sessions', Icon: MessagesSquare, icon: <MessagesSquare size={20} />, tone: 'violet', hint: 'Work with an agent' },
  { id: 'live', label: 'Live', Icon: Radio, icon: <Radio size={20} />, tone: 'rose', hint: 'Talk with a character while an agent works in the background' },
  { id: 'studio', label: 'Studio', Icon: StudioIcon, icon: <StudioIcon size={20} />, tone: 'rose', hint: 'Make pictures, 3D models, sounds, video and speech on the server' },
  { id: 'fleet', label: 'Fleet', Icon: LayoutGrid, icon: <LayoutGrid size={20} />, tone: 'orchid', hint: 'Run many agents at once' },
  { id: 'schedules', label: 'Schedules', Icon: CalendarClock, icon: <CalendarClock size={20} />, tone: 'gold', hint: 'Agent tasks that run at set times' },
  { id: 'environments', label: 'Places', Icon: Server, icon: <Server size={20} />, tone: 'ice', hint: 'This computer, SSH hosts, server projects' },
  { id: 'permissions', label: 'Rules', Icon: ShieldCheck, icon: <ShieldCheck size={20} />, tone: 'mint', hint: 'Permission modes, rules and the decision log' },
  { id: 'hooks', label: 'Hooks', Icon: Webhook, icon: <Webhook size={20} />, tone: 'orchid', hint: 'Your commands that run around agent actions' },
  { id: 'memory', label: 'Memory', Icon: Brain, icon: <Brain size={20} />, tone: 'violet', hint: 'What agents remember' },
  { id: 'skills', label: 'Skills', Icon: Sparkles, icon: <Sparkles size={20} />, tone: 'gold', hint: 'Instructions agents can load' },
  { id: 'mcp', label: 'MCP', Icon: Plug, icon: <Plug size={20} />, tone: 'ice', hint: 'Tool servers' },
  { id: 'computer', label: 'Computer', Icon: MousePointerClick, icon: <MousePointerClick size={20} />, tone: 'rose', hint: 'Screen, mouse and keyboard control' },
  { id: 'server', label: 'Server', Icon: MonitorSmartphone, icon: <MonitorSmartphone size={20} />, tone: 'mint', hint: 'Replicas, queue, GPUs and keys on the server' },
  { id: 'models', label: 'Models', Icon: Boxes, icon: <Boxes size={20} />, tone: 'orchid', hint: 'Find, download, add and choose the models on the server' },
];

const SCREENS: Record<Route, () => ReactNode> = {
  sessions: () => <SessionsScreen />,
  live: () => <SessionsScreen />,
  studio: () => <StudioScreen />,
  fleet: () => <FleetScreen />,
  schedules: () => <SchedulesScreen />,
  environments: () => <EnvironmentsScreen />,
  permissions: () => <PermissionsScreen />,
  hooks: () => <HooksScreen />,
  memory: () => <MemoryScreen />,
  skills: () => <SkillsScreen />,
  mcp: () => <McpScreen />,
  computer: () => <ComputerScreen />,
  server: () => <ServerScreen />,
  models: () => <ModelsScreen />,
  settings: () => <SettingsScreen />,
};

function Titlebar({ bypassCount }: { bypassCount: number }) {
  const settings = useApp((s) => s.settings)!;
  const approvals = useApp((s) => s.approvals.length);
  const computer = useApp((s) => s.computer);
  const setApprovalsOpen = useApp((s) => s.setApprovalsOpen);
  const setPaletteOpen = useApp((s) => s.setPaletteOpen);
  const go = useApp((s) => s.go);
  const running = useApp((s) => Object.values(s.sessions).filter((x) => x.running).length + Object.values(s.fleets).reduce((n, f) => n + (f.state === 'running' ? f.stats.running + f.stats.waitingPermission : 0), 0));
  const secrets = useApp((s) => s.app?.secrets);
  const incognitoSessions = useApp((s) => Object.values(s.sessions).filter((x) => x.incognito).length);
  const studioIncognito = useApp((s) => s.studioIncognito.on);
  const server = activeServer(settings);

  return (
    <header className="titlebar" onDoubleClick={(e) => e.target === e.currentTarget && void call('app.window', { action: 'maximize' }).catch(() => undefined)}>
      <div className="titlebar__brand">
        <Logo size={22} state={running > 0 ? 'loading' : 'idle'} />
        Moon-Pie
      </div>
      <div className="titlebar__mid">
        <button type="button" className="serverpill" onClick={() => setPaletteOpen(true)} title="Search screens, sessions and actions" data-testid="open-palette">
          <span className="serverpill__dot" data-state={server ? 'on' : 'off'} />
          <span className="truncate">{server ? server.name : 'No server'}</span>
          <span className="muted truncate">· {modelLabel(settings.defaults.model)}</span>
          <Search size={12} className="muted" />
          <Kbd>{primaryModifier(platform)} K</Kbd>
        </button>
      </div>
      <div className="titlebar__right">
        {secrets && !secrets.persistent && (
          <Tooltip content={secrets.available ? 'No system keychain: keys are kept only until you quit. See Settings.' : 'No encryption available: keys are kept only until you quit.'} side="bottom">
            <button type="button" className="chip chip--gold" onClick={() => go('settings', 'servers')}>
              <KeyRound size={12} /> Keys not saved
            </button>
          </Tooltip>
        )}
        {computer.active && (
          <Tooltip content={`An agent is controlling this computer. ${prettyAccelerator(settings.computer.panicHotkey, platform)} stops everything.`} side="bottom">
            <button type="button" className="chip chip--gold chip--pulse" onClick={() => go('computer')} data-testid="chip-computer">
              <MousePointerClick size={12} /> Controlling this computer
            </button>
          </Tooltip>
        )}
        {(incognitoSessions > 0 || studioIncognito) && (
          <Tooltip content="Incognito: kept only until closed. Closing the window or quitting discards it." side="bottom">
            <button type="button" className="chip chip--incognito" onClick={() => go(incognitoSessions > 0 ? 'sessions' : 'studio')} data-testid="chip-incognito">
              <EyeOff size={12} /> Incognito
              {incognitoSessions > 0 ? ` · ${incognitoSessions} session${incognitoSessions === 1 ? '' : 's'}` : ''}
              {studioIncognito ? ' · Studio' : ''}
            </button>
          </Tooltip>
        )}
        {bypassCount > 0 && (
          <Tooltip content="At least one agent runs without asking for permission." side="bottom">
            <button type="button" className="chip chip--danger" onClick={() => go('permissions')} data-testid="chip-bypass">
              <Zap size={12} /> Don't ask is on{bypassCount > 1 ? ` · ${bypassCount}` : ''}
            </button>
          </Tooltip>
        )}
        {running > 0 && (
          <Tooltip content="Stop every running agent" side="bottom">
            <button type="button" className="chip" onClick={() => void stopAll()} data-testid="stop-all">
              <StopCircle size={13} /> Stop all · {running}
            </button>
          </Tooltip>
        )}
        <Tooltip content={approvals ? `${approvals} approval${approvals === 1 ? '' : 's'} waiting` : 'Approvals'} side="bottom">
          <button type="button" className="mp-btn mp-btn--ghost mp-btn--sm mp-btn--icon bell" aria-label="Approvals" onClick={() => setApprovalsOpen(true)} data-testid="open-approvals">
            <Bell size={16} />
            {approvals > 0 && <span className="bell__count">{approvals}</span>}
          </button>
        </Tooltip>
        <WindowControls />
      </div>
    </header>
  );
}

function Rail() {
  const route = useApp((s) => s.route);
  const go = useApp((s) => s.go);
  const pendingSessions = useApp((s) => Object.values(s.sessions).reduce((n, x) => n + x.pending, 0));
  const fleetRunning = useApp((s) => Object.values(s.fleets).filter((f) => f.state === 'running').length);
  return (
    <nav className="rail" aria-label="Screens">
      {NAV.map((n) => (
        <Tooltip key={n.id} content={n.hint}>
          <button type="button" className="rail__btn" aria-current={route === n.id ? 'page' : undefined} onClick={() => go(n.id)} data-testid={`nav-${n.id}`}>
            <IconTile icon={n.Icon} tone={n.tone} size="md" variant={route === n.id ? 'solid' : 'ghost'} className="rail__tile" />
            {n.label}
            {n.id === 'sessions' && pendingSessions > 0 && <span className="rail__badge rail__badge--gold">{pendingSessions}</span>}
            {n.id === 'fleet' && fleetRunning > 0 && <span className="rail__badge">{fleetRunning}</span>}
          </button>
        </Tooltip>
      ))}
      <div className="rail__spacer" />
      <Tooltip content="Settings">
        <button type="button" className="rail__btn" aria-current={route === 'settings' ? 'page' : undefined} onClick={() => go('settings')} data-testid="nav-settings">
          <IconTile icon={SettingsIcon} tone="neutral" size="md" variant={route === 'settings' ? 'solid' : 'ghost'} className="rail__tile" />
          Settings
        </button>
      </Tooltip>
    </nav>
  );
}

/** Trust-on-first-use dialog for SSH host keys, with a loud warning when a known key changed. */
function HostKeyDialog() {
  const prompt = useApp((s) => s.hostKeyPrompts[0]);
  const dismiss = useApp((s) => s.dismissHostKey);
  if (!prompt) return null;
  const answer = (trust: boolean) => {
    dismiss(prompt.requestId);
    void call('ssh.hostkeyAnswer', { requestId: prompt.requestId, trust }).catch(() => {});
  };
  const changed = prompt.status === 'changed';
  const revoked = prompt.status === 'revoked';
  return (
    <Dialog
      open
      onClose={() => answer(false)}
      dismissable={false}
      width={560}
      title={revoked ? 'This host key is revoked' : changed ? 'Warning: the host key has changed' : `Trust ${prompt.hostLabel}?`}
      footer={
        <>
          <Button onClick={() => answer(false)} variant={changed || revoked ? 'primary' : 'default'} data-testid="hostkey-reject">
            {changed || revoked ? 'Do not connect' : 'Cancel'}
          </Button>
          {!revoked && (
            <Button variant={changed ? 'danger' : 'primary'} onClick={() => answer(true)} data-testid="hostkey-trust">
              {changed ? 'Connect anyway, this time only' : 'Trust and connect'}
            </Button>
          )}
        </>
      }
    >
      <div className="stack" data-testid="hostkey-dialog" data-status={prompt.status}>
        {changed ? (
          <Callout tone="danger" title="The key this host presents is not the one on record">
            Someone may be intercepting the connection, or the host was reinstalled. Check the fingerprint with whoever runs the machine before you go on. Trusting it now lasts for this connection only; nothing is saved.
          </Callout>
        ) : revoked ? (
          <Callout tone="danger" title="The key is marked as revoked in your known_hosts file">
            Moon-Pie will not connect to this host.
          </Callout>
        ) : (
          <p className="dim">
            This is the first connection to this host from Moon-Pie. Compare the fingerprint with the one the host's owner gave you. If it matches, the key is remembered and later connections are checked against it.
          </p>
        )}
        <dl className="kv">
          <dt>Host</dt>
          <dd className="mono">
            {prompt.host}:{prompt.port}
          </dd>
          <dt>Key type</dt>
          <dd className="mono">{prompt.keyType}</dd>
        </dl>
        <div className="hostkey__fp" data-testid="hostkey-fingerprint">
          {prompt.fingerprint}
        </div>
        <p className="muted tiny">On the host you can print it with: ssh-keygen -lf /etc/ssh/ssh_host_{prompt.keyType.includes('ed25519') ? 'ed25519' : prompt.keyType.includes('ecdsa') ? 'ecdsa' : 'rsa'}_key.pub</p>
      </div>
    </Dialog>
  );
}

function Palette() {
  const open = useApp((s) => s.paletteOpen);
  const setOpen = useApp((s) => s.setPaletteOpen);
  const go = useApp((s) => s.go);
  const sessions = useApp((s) => s.sessions);
  const openSession = useApp((s) => s.openSession);
  const setApprovalsOpen = useApp((s) => s.setApprovalsOpen);
  const serverUrl = useApp((s) => (s.settings ? activeServer(s.settings)?.url ?? null : null));
  const requestIncognito = useApp((s) => s.requestIncognito);
  const { palettes, theme, setMode, setPalette } = useTheme();
  const commands = useMemo<Command[]>(() => {
    const list: Command[] = [
      ...NAV.map((n) => ({ id: `go-${n.id}`, label: n.label === 'Places' ? 'Environments' : n.label === 'Rules' ? 'Permissions' : n.label, group: 'Go to', icon: n.icon, keywords: n.hint, run: () => go(n.id) })),
      { id: 'go-settings', label: 'Settings', group: 'Go to', icon: <SettingsIcon size={18} />, run: () => go('settings') },
      { id: 'new-session', label: 'New session', group: 'Actions', icon: <MessagesSquare size={18} />, run: () => void openSession(null) },
      { id: 'new-incognito-session', label: 'New incognito session', group: 'Actions', icon: <EyeOff size={18} />, keywords: 'private no history no memory', hint: `${primaryModifier(platform)}+Shift+N`, run: () => requestIncognito() },
      { id: 'approvals', label: 'Open approvals inbox', group: 'Actions', icon: <Bell size={18} />, run: () => setApprovalsOpen(true) },
      { id: 'stop-all', label: 'Stop all agents', group: 'Actions', icon: <StopCircle size={18} />, run: () => void stopAll() },
    ];
    if (serverUrl) {
      list.push({ id: 'manage-models', label: 'Model library in the web UI', group: 'Actions', icon: <Boxes size={18} />, keywords: 'model library hugging face gguf download upload add install', run: () => void callOrToast('app.openExternal', { url: modelsPageUrl(serverUrl) }, 'Could not open the browser') });
      list.push({ id: 'api-explorer', label: 'API explorer (opens the web UI)', group: 'Actions', icon: <Telescope size={18} />, keywords: 'openapi swagger routes reference docs api', run: () => void callOrToast('app.openExternal', { url: apiExplorerUrl(serverUrl) }, 'Could not open the browser') });
    }
    list.push(
      { id: 'theme-dark', label: 'Appearance: dark mode', group: 'Appearance', icon: <Moon size={18} />, keywords: 'theme night', run: () => setMode('dark') },
      { id: 'theme-light', label: 'Appearance: light mode', group: 'Appearance', icon: <Sun size={18} />, keywords: 'theme day', run: () => setMode('light') },
      { id: 'theme-system', label: 'Appearance: follow the system', group: 'Appearance', icon: <MonitorSmartphone size={18} />, keywords: 'theme auto os', run: () => setMode('system') },
      ...palettes.map((p) => ({ id: `palette-${p.id}`, label: `Palette: ${p.name}`, group: 'Appearance', icon: <PaletteSwatch colors={p.swatches[theme]} />, keywords: `theme colour color ${p.description}`, run: () => setPalette(p.id) })),
      { id: 'appearance-settings', label: 'Appearance settings', group: 'Appearance', icon: <SettingsIcon size={18} />, run: () => go('settings', 'appearance') },
    );
    for (const s of Object.values(sessions)
      .filter((x) => !x.archived)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, 40)) {
      list.push({ id: `s-${s.id}`, label: s.title, group: 'Sessions', icon: <MessagesSquare size={18} />, hint: s.envLabel, keywords: s.envLabel, run: () => void openSession(s.id) });
    }
    return list;
  }, [sessions, go, openSession, setApprovalsOpen, serverUrl, requestIncognito, palettes, theme, setMode, setPalette]);
  return <CommandPalette open={open} onClose={() => setOpen(false)} commands={commands} placeholder="Search screens, sessions and actions…" />;
}

/**
 * Remembers the open screen for the next start once it has drawn (its effect runs only after the screen mounted
 * without throwing), so a screen that crashes while drawing is not reopened at every start (UI-01).
 */
function RouteMemo({ route }: { route: Route }) {
  useEffect(() => {
    void call('app.saveUi', { state: { route } }).catch(() => {});
  }, [route]);
  return null;
}

/** A screen broke later (after data arrived): start on Sessions next time, not on the broken screen. */
function onScreenError(error: Error, info: ErrorInfo): void {
  console.error('[moonpie] screen crashed', error, info.componentStack);
  void call('app.saveUi', { state: { route: 'sessions' } }).catch(() => {});
}

/** One screen failed to draw: the rail, title bar and the other screens keep working. */
function ScreenCrash({ error, reset, route }: { error: Error; reset: () => void; route: Route }) {
  const go = useApp((s) => s.go);
  return (
    <CrashFallback
      error={error}
      reset={reset}
      actions={
        <>
          {route !== 'sessions' && <Button onClick={() => go('sessions')}>Go to Sessions</Button>}
          <Button onClick={() => location.reload()}>Reload the app</Button>
        </>
      }
    />
  );
}

export default function App() {
  const ready = useApp((s) => s.ready);
  const fatal = useApp((s) => s.fatal);
  const init = useApp((s) => s.init);
  const onboarded = useApp((s) => s.settings?.onboarded);
  const route = useApp((s) => s.route);
  const setPaletteOpen = useApp((s) => s.setPaletteOpen);
  // "Don't ask" must stay visible wherever the user is: count what is, or would start, in that mode.
  const bypassCount = useApp((s) => Object.values(s.sessions).filter((x) => x.permissionMode === 'bypass' && (x.running || x.id === s.activeSessionId)).length + Object.values(s.fleets).filter((f) => f.permissionMode === 'bypass' && f.state === 'running').length);

  useEffect(() => {
    void init();
  }, [init]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setPaletteOpen(true);
      }
      // Ctrl/Cmd+Shift+N, as in a browser: a new incognito session.
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey && e.key.toLowerCase() === 'n') {
        e.preventDefault();
        useApp.getState().requestIncognito();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [setPaletteOpen]);

  if (fatal) {
    return (
      <div className="fatal">
        <div className="stack" style={{ alignItems: 'center', maxWidth: 520 }}>
          <Logo size={64} state="still" />
          <h2>Moon-Pie could not start</h2>
          <p className="dim selectable">{fatal}</p>
          <Button onClick={() => location.reload()}>Try again</Button>
        </div>
      </div>
    );
  }
  if (!ready) {
    return (
      <div className="boot">
        <LogoLoader label="Warming the oven…" />
      </div>
    );
  }

  return (
    <>
      {!onboarded ? (
        <Onboarding />
      ) : (
        <div className={`app${bypassCount > 0 ? ' app--bypass' : ''}`} data-testid="app-shell">
          <NightSky className="app__sky" density={6} shootingStars={false} local />
          <Titlebar bypassCount={bypassCount} />
          <div className="shell">
            <Rail />
            <main className="screen" data-route={route}>
              <ErrorBoundary resetKey={route} onError={onScreenError} fallback={(error, reset) => <ScreenCrash error={error} reset={reset} route={route} />}>
                <RouteMemo route={route} />
                {SCREENS[route]()}
              </ErrorBoundary>
            </main>
          </div>
          <ApprovalsDrawer />
          <FrontierApprovals />
          <Palette />
          <UpdateBanner />
          <ModelLoadingPill />
        </div>
      )}
      <HostKeyDialog />
    </>
  );
}

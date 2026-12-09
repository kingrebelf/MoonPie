import { Suspense, useEffect, useMemo, useRef, useState, type ErrorInfo, type ReactNode } from 'react';
import { NavLink, Outlet, useLocation, useNavigate } from 'react-router';
import clsx from 'clsx';
import { AnimatePresence, motion } from 'motion/react';
import { ChevronDown, LogOut, Menu as MenuIcon, Monitor, Moon, MoreHorizontal, Palette, RefreshCw, Search, Sun, WifiOff, UserRound } from 'lucide-react';
import {
  Avatar, Badge, Button, CommandPalette, CrashFallback, Drawer, EmptyState, ErrorBoundary as UiErrorBoundary, IconButton, IconTile, Kbd, LogoLoader, Menu, NightSky, StatusPill, Tooltip, Wordmark, isMac, keyLabel,
  announce, formatTokPerSec, initAnnouncer, ThemeQuickSwitch, useTheme, type Command,
} from '@moonpie/ui';
import { isMock, useConnection, useMonitorKeepAlive, useMonitorValue } from '../api';
import { useAuth } from './auth';
import { navFor, settingsSectionsFor, type NavItem, type StudioKindId } from './nav';
import { useHiddenStudioTabs } from './studioAvailability';
import { useThemeAccountSync } from './themeSync';
import { ModelLoadingPill } from '../components/ModelLoading';
import { isStaleBuildError, reloadForNewBuild } from './stale-build';
import { WatchdogAlerts } from './WatchdogAlerts';
import { setAttentionNavigator } from './attention';

/* ---------------- error boundary ---------------- */
/**
 * The shared `ErrorBoundary` of @moonpie/ui, plus one case of the web's own: a page of the build this tab started
 * with is gone from the server (it was updated), so the new build is loaded instead of showing the crash.
 */
export function ErrorBoundary({ children, resetKey }: { children: ReactNode; resetKey?: string }) {
  return (
    <UiErrorBoundary
      resetKey={resetKey}
      onError={(error: Error, info: ErrorInfo) => {
        if (isStaleBuildError(error) && reloadForNewBuild()) return;
        console.error('[moonpie] view crashed', error, info.componentStack);
      }}
      fallback={(error, reset) =>
        isStaleBuildError(error) ? (
          <div className="shell__crash">
            <EmptyState
              illustration={<LogoLoader label="A fresh one is out of the oven" />}
              title="Moon-Pie was updated"
              description="This tab still runs the previous version, and the page you opened is no longer on the server. Reload to get the new one: nothing you saved is lost."
              action={<Button variant="primary" icon={<RefreshCw size={15} />} onClick={() => location.reload()}>Load the new version</Button>}
            />
          </div>
        ) : (
          <CrashFallback error={error} reset={reset} className="shell__crash" />
        )
      }
    >
      {children}
    </UiErrorBoundary>
  );
}

/* ---------------- live status ---------------- */
function useIsPhone(): boolean {
  const [phone, setPhone] = useState(() => typeof matchMedia !== 'undefined' && matchMedia('(max-width: 760px)').matches);
  useEffect(() => {
    const mq = matchMedia('(max-width: 760px)');
    const on = () => setPhone(mq.matches);
    mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, []);
  return phone;
}

function LiveStatus({ compact }: { compact?: boolean }) {
  // Only the `llm` section: slow frames and other sections do not re-render the shell.
  const llm = useMonitorValue((m) => m.snapshot?.llm ?? null);
  const conn = useConnection();
  if (conn.status !== 'live') return <StatusPill status={conn.status} label={conn.status === 'offline' ? (compact ? 'Offline' : 'Server not reachable') : 'Reconnecting'} />;
  if (!llm) return <StatusPill status="loading" label="Connecting" />;
  const label =
    llm.state === 'generating' ? (compact ? formatTokPerSec(llm.tokens_out_per_s) : `Generating · ${formatTokPerSec(llm.tokens_out_per_s)}`)
    : llm.state === 'reading' ? (compact ? 'Reading' : 'Reading prompt')
    : llm.state === 'queued' ? `${llm.queued} queued`
    : llm.state === 'unloaded' ? (compact ? 'Unloaded' : 'Model unloaded')
    : 'Idle';
  return (
    <Tooltip content={`${llm.slots_busy} of ${llm.slots_total} slots busy · ${llm.queued} waiting · ${Math.round(llm.requests_per_min)} requests/min`}>
      <span><StatusPill status={llm.state} label={label} className="mp-num" /></span>
    </Tooltip>
  );
}

function ConnectionBanner() {
  const conn = useConnection();
  const [, tick] = useState(0);
  useEffect(() => {
    if (conn.status === 'live') return;
    const t = window.setInterval(() => tick((n) => n + 1), 1000);
    return () => window.clearInterval(t);
  }, [conn.status]);
  const wait = conn.nextRetryAt ? Math.max(0, Math.ceil((conn.nextRetryAt - Date.now()) / 1000)) : 0;
  return (
    <AnimatePresence>
      {conn.status !== 'live' && (
        <motion.div className={clsx('shell__banner', conn.status === 'offline' && 'shell__banner--offline')} role="status" initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }}>
          <div className="shell__banner-in">
            <WifiOff size={15} aria-hidden />
            <span className="mp-grow">
              {conn.status === 'offline' ? 'The server is not reachable. Live data is paused; what you see may be stale.' : 'Connection lost. Reconnecting…'}
              {wait > 0 && <span className="mp-muted"> Next try in {wait} s.</span>}
            </span>
            <Button size="sm" onClick={conn.retry} icon={<RefreshCw size={13} />}>Retry now</Button>
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}

/* ---------------- nav ---------------- */
function isActive(pathname: string, to: string): boolean {
  return pathname === to || pathname.startsWith(`${to}/`);
}

function SideNav({ items, onNavigate }: { items: NavItem[]; onNavigate?: () => void }) {
  const { pathname } = useLocation();
  const groups = useMemo(() => {
    const m = new Map<string, NavItem[]>();
    for (const it of items) m.set(it.group, [...(m.get(it.group) ?? []), it]);
    return [...m.entries()];
  }, [items]);
  return (
    <nav className="nav" aria-label="Main">
      {groups.map(([g, list]) => (
        <div className="nav__group" key={g}>
          {groups.length > 1 && <div className="nav__label">{g}</div>}
          {list.map((it) => {
            const active = isActive(pathname, it.to);
            return (
              <div key={it.to}>
                <NavLink data-testid={`nav-${it.to.slice(1)}`} to={it.children?.[0]?.to ?? it.to} className={clsx('nav__item', active && 'nav__item--active')} onClick={onNavigate} aria-current={active ? 'page' : undefined}>
                  {active && <motion.span layoutId="nav-pill" className="nav__pill" transition={{ type: 'spring', stiffness: 480, damping: 40 }} />}
                  <IconTile icon={it.icon} tone={it.tone ?? 'violet'} size="sm" variant={active ? 'solid' : 'soft'} className="nav__icon" />
                  <span className="nav__text">{it.label}</span>
                  {it.children && <ChevronDown size={14} className={clsx('nav__chev', active && 'nav__chev--open')} aria-hidden />}
                </NavLink>
                <AnimatePresence initial={false}>
                  {it.children && active && (
                    <motion.div className="nav__sub" initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.22 }}>
                      {it.children.map((c) => (
                        <NavLink key={c.to} to={c.to} end className={({ isActive: a }) => clsx('nav__subitem', a && 'nav__subitem--active')} onClick={onNavigate}>
                          {c.icon}
                          <span>{c.label}</span>
                        </NavLink>
                      ))}
                    </motion.div>
                  )}
                </AnimatePresence>
              </div>
            );
          })}
        </div>
      ))}
    </nav>
  );
}

function UserMenu({ compact }: { compact?: boolean }) {
  const { user, logout } = useAuth();
  const { theme, toggle } = useTheme();
  const navigate = useNavigate();
  if (!user) return null;
  return (
    <Menu
      label="Account"
      align={compact ? 'end' : 'start'}
      trigger={
        <button type="button" className={clsx('usermenu', compact && 'usermenu--compact')} aria-label={`Account: ${user.username}`}>
          <Avatar name={user.username} size={compact ? 28 : 32} />
          {!compact && (
            <span className="usermenu__text">
              <span className="usermenu__name">{user.username}</span>
              <span className="usermenu__role">{user.role}</span>
            </span>
          )}
          {!compact && <MoreHorizontal size={16} className="mp-muted" aria-hidden />}
        </button>
      }
      items={[
        { heading: `Signed in as ${user.username}` },
        { id: 'theme', label: theme === 'dark' ? 'Light theme' : 'Dark theme', icon: theme === 'dark' ? <Sun size={15} /> : <Moon size={15} />, onSelect: toggle },
        { id: 'account', label: 'Your account', icon: <UserRound size={15} />, onSelect: () => navigate('/settings/account') },
        { separator: true as const },
        { id: 'out', label: 'Sign out', icon: <LogOut size={15} />, danger: true, onSelect: () => void logout() },
      ]}
    />
  );
}

/* ---------------- shell ---------------- */
export function AppShell() {
  const mac = useMemo(() => isMac(), []);
  const { role, has, logout, user, scopes } = useAuth();
  // Studio tabs whose engine this server does not have are left out of the nav (studioAvailability.ts).
  const hiddenStudio = useHiddenStudioTabs(role !== null);
  const items = useMemo(
    () => navFor(role, scopes).map((n) => (n.to === '/studio' && n.children ? { ...n, children: n.children.filter((c) => !hiddenStudio.has(c.to.slice('/studio/'.length) as StudioKindId)) } : n)),
    [role, scopes, hiddenStudio],
  );
  // The theme follows the account: pull it on sign-in (newest wins), push changes back.
  useThemeAccountSync(user?.id);
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const { theme, toggle, palettes, palette: themePalette, mode, setPalette: setThemePalette, setMode } = useTheme();
  const [palette, setPalette] = useState(false);
  const [drawer, setDrawer] = useState(false);
  const phone = useIsPhone();
  useMonitorKeepAlive();
  // A click on a "waiting for you" notification opens its page (UI-F01).
  useEffect(() => {
    setAttentionNavigator((path) => navigate(path));
    return () => setAttentionNavigator(null);
  }, [navigate]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setPalette((p) => !p);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  useEffect(() => setDrawer(false), [pathname]);

  // A route change replaces the page without a load: say where we are and move the focus to the content, as a
  // page load would. Only when the AREA changes (/chat -> /keys); moving inside one (a tab, a row) keeps the focus.
  const area = pathname.split('/')[1] ?? '';
  const firstArea = useRef(true);
  useEffect(() => {
    initAnnouncer();
    if (firstArea.current) {
      firstArea.current = false;
      return;
    }
    const timer = window.setTimeout(() => {
      const main = document.getElementById('main');
      const heading = main?.querySelector('h1')?.textContent?.trim();
      // Not while the person is typing somewhere that survived the navigation (the command palette closes first).
      // ...and not when the new page (or the person) has already put the focus inside it.
      if (main && !main.contains(document.activeElement) && !document.querySelector('[aria-modal="true"]')) main.focus({ preventScroll: true });
      if (heading) announce(`${heading} page`);
    }, 120);
    return () => window.clearTimeout(timer);
  }, [area]);
  const skipToContent = (e: React.MouseEvent): void => {
    e.preventDefault();
    const main = document.getElementById('main');
    main?.focus();
    main?.scrollIntoView({ block: 'start' });
  };

  const commands = useMemo<Command[]>(() => {
    const list: Command[] = [];
    for (const it of items) {
      if (it.children) for (const c of it.children) list.push({ id: c.to + c.label, label: `${it.label}: ${c.label}`, group: 'Go to', icon: c.icon ?? it.icon, keywords: it.keywords, run: () => navigate(c.to) });
      else list.push({ id: it.to, label: it.label, group: 'Go to', icon: it.icon, keywords: it.keywords, run: () => navigate(it.to) });
    }
    // Settings sections the role can open (scope by scope, as the server enforces them).
    for (const sec of settingsSectionsFor(role, scopes)) {
      list.push({ id: `set-${sec.id}`, label: `Settings: ${sec.label}`, group: 'Settings', icon: items.find((i) => i.to === '/settings')?.icon, keywords: sec.blurb, run: () => navigate(`/settings/${sec.id}`) });
    }
    if (has('llm')) list.push({ id: 'new-chat', label: 'New chat', group: 'Actions', icon: items.find((i) => i.to === '/chat')?.icon, run: () => navigate('/chat?new=1') });
    if (has('keys:manage')) list.push({ id: 'new-key', label: 'Create an API key', group: 'Actions', icon: items.find((i) => i.to === '/keys')?.icon, run: () => navigate('/keys?create=1') });
    list.push({ id: 'sign-out', label: 'Sign out', group: 'Actions', icon: <LogOut size={16} />, run: () => void logout() });
    list.push({ id: 'theme', label: theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme', group: 'Actions', icon: theme === 'dark' ? <Sun size={16} /> : <Moon size={16} />, run: toggle });
    // Theme: every palette and the three modes, so "aurora" or "dark" in the palette finds them.
    for (const p of palettes) list.push({ id: `palette-${p.id}`, label: `Theme: ${p.name}${p.id === themePalette ? ' (current)' : ''}`, group: 'Appearance', icon: <Palette size={16} />, keywords: `palette colour color appearance ${p.description}`, run: () => setThemePalette(p.id) });
    for (const [m, label, icon] of [['dark', 'dark', <Moon key="d" size={16} />], ['light', 'light', <Sun key="l" size={16} />], ['system', 'match the system', <Monitor key="s" size={16} />]] as const) {
      list.push({ id: `mode-${m}`, label: `Mode: ${label}${m === mode ? ' (current)' : ''}`, group: 'Appearance', icon, keywords: 'theme appearance dark light', run: () => setMode(m) });
    }
    return list;
  }, [items, navigate, role, has, logout, theme, toggle, palettes, themePalette, mode, setThemePalette, setMode]);

  const primary = items.filter((i) => i.primary).slice(0, 4);

  return (
    <div className="shell">
      <NightSky />
      <a className="shell__skip" href="#main" onClick={skipToContent}>Skip to content</a>

      <aside className="shell__side" aria-label="Sidebar">
        <NavLink to="/" className="shell__brand" aria-label="Moon-Pie home">
          <Wordmark size={21} />
        </NavLink>
        <div className="shell__side-scroll">
          <SideNav items={items} />
        </div>
        <div className="shell__side-foot">
          <UserMenu />
        </div>
      </aside>

      <div className="shell__main">
        <header className="shell__top">
          <IconButton label="Open menu" className="shell__burger" onClick={() => setDrawer(true)}>
            <MenuIcon size={19} />
          </IconButton>
          <NavLink to="/" className="shell__top-brand" aria-label="Moon-Pie home">
            <Wordmark size={18} />
          </NavLink>
          <button type="button" className="shell__search" onClick={() => setPalette(true)} aria-label="Search pages and actions">
            <Search size={15} aria-hidden />
            <span>Search or jump to…</span>
            <span className="shell__search-kbd"><Kbd>{keyLabel('Mod', mac)}</Kbd><Kbd>K</Kbd></span>
          </button>
          <div className="mp-grow" />
          {isMock && <Badge tone="gold" className="shell__mock" title="Data comes from the in-app mock server">Demo data</Badge>}
          <span className="shell__live"><LiveStatus compact={phone} /></span>
          <IconButton label="Search" className="shell__search-btn" onClick={() => setPalette(true)}><Search size={18} /></IconButton>
          <IconButton label={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'} onClick={toggle}>
            <AnimatePresence mode="wait" initial={false}>
              <motion.span key={theme} initial={{ rotate: -70, opacity: 0, scale: 0.6 }} animate={{ rotate: 0, opacity: 1, scale: 1 }} exit={{ rotate: 70, opacity: 0, scale: 0.6 }} transition={{ duration: 0.18 }} style={{ display: 'grid' }}>
                {theme === 'dark' ? <Moon size={18} /> : <Sun size={18} />}
              </motion.span>
            </AnimatePresence>
          </IconButton>
          <ThemeQuickSwitch onOpenSettings={() => navigate('/settings/appearance')} />
          <span className="shell__top-user"><UserMenu compact /></span>
        </header>
        <ConnectionBanner />
        <WatchdogAlerts />
        <ModelLoadingPill />
        <main id="main" className="shell__content" tabIndex={-1}>
          <ErrorBoundary resetKey={pathname}>
            <Suspense fallback={<LogoLoader />}>
              <Outlet />
            </Suspense>
          </ErrorBoundary>
        </main>
      </div>

      {primary.length > 1 && (
        <nav className="shell__tabs" aria-label="Primary">
          {primary.map((it) => {
            const active = isActive(pathname, it.to);
            return (
              <NavLink key={it.to} to={it.children?.[0]?.to ?? it.to} className={clsx('shell__tab', active && 'shell__tab--active')} aria-current={active ? 'page' : undefined}>
                {active && <motion.span layoutId="tab-glow" className="shell__tab-glow" transition={{ type: 'spring', stiffness: 480, damping: 40 }} />}
                {it.icon}
                <span>{it.label}</span>
              </NavLink>
            );
          })}
          <button type="button" className="shell__tab" onClick={() => setDrawer(true)} aria-haspopup="dialog" aria-expanded={drawer}>
            <MoreHorizontal size={18} aria-hidden />
            <span>More</span>
          </button>
        </nav>
      )}

      <Drawer open={drawer} onClose={() => setDrawer(false)} side="left" width={300} title={<Wordmark size={19} />} footer={<div className="mp-grow"><UserMenu /></div>}>
        <div className="shell__drawer-live"><LiveStatus /></div>
        <SideNav items={items} onNavigate={() => setDrawer(false)} />
      </Drawer>
      <CommandPalette open={palette} onClose={() => setPalette(false)} commands={commands} />
    </div>
  );
}

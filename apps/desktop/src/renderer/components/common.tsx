import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type DependencyList, type ReactNode } from 'react';
import { Check, ClipboardList, Cloud, Container, EyeOff, FolderOpen, Hand, Laptop, Server, ShieldAlert, ShieldCheck, Zap } from 'lucide-react';
import { Button, Callout, Checkbox, Dialog, IconTile, Input, ModelLogo, type MenuEntry, type ModelLogoLoader, type ToneValue } from '@moonpie/ui';
import { FAMILY_MAKERS, familyOfName } from '@moonpie/shared';
import { MODEL_PRESETS, PERMISSION_MODES, modelLabel, type EnvSpec, type ModelInfo, type PermissionMode, type Settings } from '../../shared/types';
import { call, errorMessage } from '../lib/ipc';
import { useApp } from '../lib/store';

/** The incognito badge (docs/INCOGNITO.md), on an incognito session and on the Studio while it is incognito. */
export function IncognitoBadge({ label = 'Incognito', ...rest }: { label?: string; 'data-testid'?: string }) {
  return (
    <span className="incognito-badge" {...rest}>
      <EyeOff size={12} /> {label}
    </span>
  );
}

/* ------------------------------------------------------------------ hooks */

export interface AsyncState<T> {
  data: T | null;
  error: string | null;
  loading: boolean;
  reload: () => void;
  set: (value: T) => void;
}

/** Run an async loader when `deps` change; `reload()` runs it again. */
export function useAsync<T>(fn: () => Promise<T>, deps: DependencyList): AsyncState<T> {
  const [state, setState] = useState<{ data: T | null; error: string | null; loading: boolean }>({ data: null, error: null, loading: true });
  const [tick, setTick] = useState(0);
  const fnRef = useRef(fn);
  fnRef.current = fn;
  useEffect(() => {
    let live = true;
    setState((s) => ({ ...s, loading: true }));
    fnRef.current().then(
      (data) => live && setState({ data, error: null, loading: false }),
      (err) => live && setState((s) => ({ data: s.data, error: errorMessage(err), loading: false })),
    );
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, tick]);
  return { ...state, reload: useCallback(() => setTick((t) => t + 1), []), set: useCallback((value: T) => setState({ data: value, error: null, loading: false }), []) };
}

/** A `useAsync` load that failed: say so (instead of looking empty) and offer to try again. */
export function LoadError({ title, error, onRetry, testId }: { title: string; error: string; onRetry: () => void; testId?: string }) {
  return (
    <Callout tone="danger" title={title} data-testid={testId ?? 'load-error'}>
      <div className="row row--wrap" style={{ gap: 8 }}>
        <span className="grow">{error}</span>
        <Button size="sm" onClick={onRetry}>Retry</Button>
      </div>
    </Callout>
  );
}

export function useInterval(fn: () => void, ms: number | null): void {
  const ref = useRef(fn);
  ref.current = fn;
  useEffect(() => {
    if (ms === null) return;
    const t = setInterval(() => ref.current(), ms);
    return () => clearInterval(t);
  }, [ms]);
}

/** Re-render every `ms` so relative times and elapsed counters stay fresh. */
export function useNow(ms = 1000, active = true): number {
  const [now, setNow] = useState(() => Date.now());
  useInterval(() => setNow(Date.now()), active ? ms : null);
  return now;
}

const modelCache = new Map<string, { at: number; models: ModelInfo[] }>();

/** Models offered by a server (cached for a minute), with the two presets always present. */
export interface ModelChoice {
  id: string;
  label: string;
  blurb: string;
  vision: boolean | null;
  engine: string | null;
  /** A frontier CLI's heading ("Claude Code", "Codex (this PC)"); null for the server's own models. */
  group?: string | null;
  /** The CLI's own model ("Opus"); null: the CLI's default. */
  choice?: string | null;
}

export function useModels(serverId: string | null | undefined): ModelChoice[] {
  const [models, setModels] = useState<ModelInfo[]>(() => (serverId ? (modelCache.get(serverId)?.models ?? []) : []));
  useEffect(() => {
    if (!serverId) return;
    const cached = modelCache.get(serverId);
    if (cached && Date.now() - cached.at < 60_000) {
      setModels(cached.models);
      return;
    }
    let live = true;
    call('servers.models', { serverId }).then(
      (res) => {
        modelCache.set(serverId, { at: Date.now(), models: res.models });
        if (live) setModels(res.models);
      },
      () => {},
    );
    return () => {
      live = false;
    };
  }, [serverId]);
  const out: ModelChoice[] = MODEL_PRESETS.map((p) => {
    const m = models.find((x) => x.id === p.id);
    return { ...p, vision: m?.vision ?? null, engine: m?.engine ?? null };
  });
  for (const m of models) {
    if (out.some((o) => o.id === m.id)) continue;
    if (m.group) {
      out.push({ id: m.id, label: m.label, blurb: m.description ?? (m.choice ? `${m.group} with ${m.choice}.` : `${m.group}: its default model, on your own subscription.`), vision: m.vision, engine: m.engine ?? null, group: m.group, choice: m.choice ?? null });
    } else out.push({ id: m.id, label: m.id, blurb: 'Offered by this server.', vision: m.vision, engine: m.engine ?? null });
  }
  return out;
}

/* ----------------------------------------------------------------- layout */

/** `tone` (visual kit) puts the icon in a tinted tile of that tone; without it the head keeps the accent colour. */
export function PageHeader({ icon, title, description, actions, tone }: { icon: ReactNode; title: ReactNode; description?: ReactNode; actions?: ReactNode; tone?: ToneValue }) {
  return (
    <header className="pagehead">
      {tone ? (
        <IconTile icon={icon} tone={tone} size="lg" className="pagehead__tile" />
      ) : (
        <div className="pagehead__icon" aria-hidden>
          {icon}
        </div>
      )}
      <div className="pagehead__text">
        <h1>{title}</h1>
        {description && <p>{description}</p>}
      </div>
      {actions && <div className="pagehead__actions">{actions}</div>}
    </header>
  );
}

export function Section({ title, description, actions, children, className }: { title?: ReactNode; description?: ReactNode; actions?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={`section${className ? ` ${className}` : ''}`}>
      {(title || actions) && (
        <div className="section__head">
          <div>
            {title && <h2>{title}</h2>}
            {description && <p>{description}</p>}
          </div>
          {actions && <div className="row">{actions}</div>}
        </div>
      )}
      {children}
    </section>
  );
}

export function StatusDot({ tone = 'neutral', pulse }: { tone?: 'neutral' | 'ok' | 'warn' | 'danger' | 'accent'; pulse?: boolean }) {
  return <span className="statusdot" data-tone={tone} data-pulse={pulse || undefined} aria-hidden />;
}

/** A path text box with a Browse button. The box is always editable, so paths can be typed or pasted. */
export function PathField({
  value,
  onChange,
  kind = 'folder',
  placeholder,
  extensions,
  title,
  id,
  testId,
}: {
  value: string;
  onChange: (value: string) => void;
  kind?: 'folder' | 'file';
  placeholder?: string;
  extensions?: string[];
  title?: string;
  id?: string;
  testId?: string;
}) {
  const browse = async () => {
    const picked = kind === 'folder' ? await call('app.pickFolder', { title, ...(value.startsWith('/') || /^[A-Za-z]:/.test(value) ? { defaultPath: value } : {}) }) : await call('app.pickFile', { title, extensions });
    if (picked) onChange(picked);
  };
  return (
    <div className="pathfield">
      <Input id={id} value={value} onChange={(e) => onChange(e.target.value)} placeholder={placeholder} spellCheck={false} className="mono" data-testid={testId} />
      <Button icon={<FolderOpen size={15} />} onClick={() => void browse().catch(() => {})}>
        Browse
      </Button>
    </div>
  );
}

/* --------------------------------------------------------------- popover */

/**
 * A small anchored panel for content a `Menu` cannot hold (the "Always allow" rule editor has a text field). Wrap the
 * trigger and the panel in an element with `position: relative`. Opening moves focus into the panel; Up and Down
 * move between its items; Escape or a click outside closes it and focus goes back to where it was (UI-40).
 */
export function Popover({ open, onClose, children, side = 'bottom', align = 'start', style, className, label }: { open: boolean; onClose: () => void; children: ReactNode; side?: 'top' | 'bottom'; align?: 'start' | 'end'; style?: CSSProperties; className?: string; label?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const returnTo = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (!open) return undefined;
    returnTo.current = document.activeElement as HTMLElement | null;
    ref.current?.querySelector<HTMLElement>('input, .popover__item, button')?.focus();
    return () => {
      const back = returnTo.current;
      returnTo.current = null;
      // Only when focus was inside the panel (a click elsewhere keeps its own focus).
      if (back && (!document.activeElement || document.activeElement === document.body || ref.current?.contains(document.activeElement))) back.focus();
    };
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const host = ref.current?.parentElement;
      if (host && !host.contains(e.target as Node)) onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey, true);
    };
  }, [open, onClose]);
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    const items = Array.from(ref.current?.querySelectorAll<HTMLElement>('.popover__item:not(:disabled)') ?? []);
    if (!items.length) return;
    e.preventDefault();
    const i = items.indexOf(document.activeElement as HTMLElement);
    items[e.key === 'ArrowDown' ? (i + 1) % items.length : i <= 0 ? items.length - 1 : i - 1]?.focus();
  };
  if (!open) return null;
  return (
    <div ref={ref} role="dialog" aria-label={label} className={`popover${className ? ` ${className}` : ''}`} style={{ [side === 'top' ? 'bottom' : 'top']: 'calc(100% + 6px)', [align === 'end' ? 'right' : 'left']: 0, ...style }} onKeyDown={onKeyDown}>
      {children}
    </div>
  );
}

/* ------------------------------------------------------------ env, mode */

export function envIcon(env: EnvSpec, size = 15) {
  if (env.kind === 'local') return <Laptop size={size} />;
  if (env.kind === 'ssh') return <Server size={size} />;
  if (env.kind === 'container') return <Container size={size} />;
  return <Cloud size={size} />;
}

/** Visual-kit tone of a place: this computer violet, SSH ice, a container gold, a server project mint. */
export function envTone(env: EnvSpec): 'violet' | 'ice' | 'gold' | 'mint' {
  return env.kind === 'local' ? 'violet' : env.kind === 'ssh' ? 'ice' : env.kind === 'container' ? 'gold' : 'mint';
}

export function envLabel(env: EnvSpec, settings: Settings, home: string): string {
  if (env.kind === 'local') return env.cwd === home ? '~' : env.cwd.startsWith(`${home}/`) || env.cwd.startsWith(`${home}\\`) ? `~${env.cwd.slice(home.length)}` : env.cwd;
  if (env.kind === 'ssh') return `${settings.ssh.hosts.find((h) => h.id === env.hostId)?.name ?? 'unknown host'}:${env.cwd}`;
  if (env.kind === 'container') return `${envLabel({ kind: 'local', cwd: env.cwd }, settings, home)} · ${env.image}${env.network ? '' : ' · offline'}`;
  return `${env.projectName || env.projectId} · server project`;
}

export function envKindLabel(env: EnvSpec): string {
  return env.kind === 'local' ? 'This computer' : env.kind === 'ssh' ? 'SSH host' : env.kind === 'container' ? 'Container' : 'Server project';
}

export const MODE_ICONS: Record<PermissionMode, (size?: number) => ReactNode> = {
  plan: (size = 15) => <ClipboardList size={size} />,
  ask: (size = 15) => <Hand size={size} />,
  auto: (size = 15) => <ShieldCheck size={size} />,
  bypass: (size = 15) => <Zap size={size} />,
};

export function modeTone(mode: PermissionMode): 'accent' | 'ok' | 'danger' {
  return mode === 'ask' || mode === 'plan' ? 'accent' : mode === 'auto' ? 'ok' : 'danger';
}

/**
 * Explicit confirmation for "Don't ask" mode. The button stays disabled until the box is ticked, so the mode
 * cannot be switched on by a stray click or keypress.
 */
export function BypassConfirm({ open, onClose, onConfirm, subject = 'this session' }: { open: boolean; onClose: () => void; onConfirm: () => void; subject?: string }) {
  const [understood, setUnderstood] = useState(false);
  useEffect(() => {
    if (open) setUnderstood(false);
  }, [open]);
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="Turn on Don't ask?"
      width={520}
      footer={
        <>
          <Button onClick={onClose}>Keep asking</Button>
          <Button variant="danger" disabled={!understood} onClick={onConfirm} data-testid="bypass-confirm">
            Turn on Don't ask
          </Button>
        </>
      }
    >
      <div className="stack">
        <div className="row row--top" style={{ gap: 12 }}>
          <ShieldAlert size={22} style={{ color: 'var(--mp-danger)', flex: 'none', marginTop: 2 }} />
          <p className="dim">
            In this mode the agent runs every command, edits any file it can reach, uses the network and (if enabled) controls the computer <strong>without asking</strong>, for {subject}. Deny rules and protected paths still apply.
          </p>
        </div>
        <p className="muted small">Use it in a throwaway folder, a container or a virtual machine. A red marker stays on screen while it is on.</p>
        <Checkbox checked={understood} onChange={setUnderstood} label="I understand that nothing will be asked." />
      </div>
    </Dialog>
  );
}

/** The permission modes as menu items for @moonpie/ui's `Menu` (keyboard, focus return, typeahead). */
export function modeMenuItems(value: PermissionMode, onPick: (mode: PermissionMode) => void): MenuEntry[] {
  return [
    { heading: 'Permission mode' },
    ...PERMISSION_MODES.map((m) => ({
      id: m.id,
      icon: <span style={{ color: m.id === 'bypass' ? 'var(--mp-danger)' : m.id === 'auto' ? 'var(--mp-ok)' : 'var(--mp-accent)', display: 'grid' }}>{MODE_ICONS[m.id](17)}</span>,
      label: m.label,
      detail: m.short,
      checked: value === m.id,
      testId: `mode-${m.id}`,
      onSelect: () => onPick(m.id),
    })),
  ];
}

/** The server's models (and the current one) as menu items. */
/**
 * The model menu: the server's own models under "Model", then each frontier CLI under its own heading (its plain
 * entry, then its own models), each with its maker's logo.
 */
export function modelMenuItems(models: ReturnType<typeof useModels>, value: string, onPick: (model: string) => void, serverId?: string | null): MenuEntry[] {
  const list: ModelChoice[] = models.some((m) => m.id === value) ? models : [...models, { id: value, label: value, blurb: 'Current model.', vision: null, engine: null }];
  const item = (m: ModelChoice): MenuEntry => {
    const family = familyOfName(m.id, m.label);
    return {
      id: m.id,
      label: m.group ? (m.choice ?? m.group) : m.label,
      icon: <ModelLogo family={family} name={m.label} maker={FAMILY_MAKERS[family] ?? null} size={m.group && m.choice ? 16 : 20} {...(serverId ? { load: logoLoaderFor(serverId) } : {})} />,
      detail: m.group ? `${m.blurb}${m.choice ? '' : ` · ${m.id}`}` : `${m.label === m.id ? m.blurb : m.id}${m.vision === true ? ' · sees images' : ''}`,
      checked: value === m.id,
      testId: `model-${m.id}`,
      onSelect: () => onPick(m.id),
    };
  };
  const groups = new Map<string, ModelChoice[]>();
  for (const m of list) if (m.group) groups.set(m.group, [...(groups.get(m.group) ?? []), m]);
  const out: MenuEntry[] = [{ heading: groups.size ? 'On the server' : 'Model' }, ...list.filter((m) => !m.group).map(item)];
  for (const [heading, entries] of groups) {
    out.push({ heading }, ...[...entries].sort((a, b) => Number(!!a.choice) - Number(!!b.choice)).map(item));
  }
  return out;
}

/** One logo loader per server, for the window's life: main asks the server, which fetches and caches from Hugging Face. */
const logoLoaders = new Map<string, ModelLogoLoader>();
function logoLoaderFor(serverId: string): ModelLogoLoader {
  let load = logoLoaders.get(serverId);
  if (!load) {
    load = (name) => call('models.hub.avatar', { serverId, name });
    logoLoaders.set(serverId, load);
  }
  return load;
}

/** A model's name for chips and titles: a CLI entry's own label ("Claude Code · Opus"), else the preset or the id. */
export function modelName(models: readonly ModelChoice[], id: string): string {
  const m = models.find((x) => x.id === id);
  return m?.group ? m.label : modelLabel(id);
}

export { modelLabel };

/**
 * Keep a scroll container pinned to the bottom while new content arrives, unless the user scrolled up or `follow`
 * is off (the "Auto-scroll" box beside a streaming answer).
 */
export function useStickToBottom<T extends HTMLElement>(dep: unknown, follow = true): { ref: React.RefObject<T | null>; atBottom: boolean; scrollToBottom: () => void } {
  const ref = useRef<T | null>(null);
  const stick = useRef(true);
  const [atBottom, setAtBottom] = useState(true);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const onScroll = () => {
      const near = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
      stick.current = near;
      setAtBottom(near);
    };
    el.addEventListener('scroll', onScroll, { passive: true });
    return () => el.removeEventListener('scroll', onScroll);
  }, []);
  useLayoutEffect(() => {
    const el = ref.current;
    if (el && stick.current && follow) el.scrollTop = el.scrollHeight;
  }, [dep, follow]);
  const scrollToBottom = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    stick.current = true;
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
  }, []);
  return { ref, atBottom, scrollToBottom };
}

export function useFail(): (err: unknown, title?: string) => void {
  return useApp((s) => s.fail);
}

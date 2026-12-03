/**
 * The session info side panel (chat, agent sessions, desktop sessions): Environment, Context, Connectors, Outputs.
 * The whole panel can be hidden, and each section folds on its own; `useInfoPanelState` remembers both.
 */
import { useCallback, useEffect, useId, useMemo, useSyncExternalStore, type ReactNode } from 'react';
import clsx from 'clsx';
import { ChevronRight, X } from 'lucide-react';
import { IconButton } from '../components/core';
import './context-meter.css';

export interface InfoPanelProps {
  /** Accessible name of the panel region. */
  label?: string;
  title?: ReactNode;
  /** Shows a close button in the panel's head. */
  onClose?: () => void;
  children: ReactNode;
  className?: string;
}

export function InfoPanel({ label = 'Session info', title, onClose, children, className }: InfoPanelProps) {
  return (
    <aside className={clsx('mp-info', className)} aria-label={label} data-testid="info-panel">
      {(title || onClose) && (
        <div className="mp-info__head">
          <span className="mp-info__title">{title ?? label}</span>
          {onClose && <IconButton size="sm" variant="ghost" label="Hide the info panel" onClick={onClose}><X size={15} /></IconButton>}
        </div>
      )}
      <div className="mp-info__body">{children}</div>
    </aside>
  );
}

export interface InfoSectionProps {
  title: ReactNode;
  icon?: ReactNode;
  /** A count or short value beside the title (e.g. "30%"). */
  aside?: ReactNode;
  open: boolean;
  onToggle: () => void;
  children: ReactNode;
  testId?: string;
}

/** A section whose heading folds it. */
export function InfoSection({ title, icon, aside, open, onToggle, children, testId }: InfoSectionProps) {
  const id = useId();
  return (
    <section className={clsx('mp-info__sec', !open && 'mp-info__sec--closed')} data-testid={testId}>
      <h2 className="mp-info__sechead">
        <button type="button" className="mp-info__toggle" aria-expanded={open} aria-controls={id} onClick={onToggle}>
          <ChevronRight size={14} className="mp-info__chev" aria-hidden />
          {icon && <span className="mp-info__icon" aria-hidden>{icon}</span>}
          <span className="mp-info__sectitle">{title}</span>
          {aside !== undefined && aside !== null && <span className="mp-info__aside mp-num">{aside}</span>}
        </button>
      </h2>
      <div id={id} className="mp-info__secbody" hidden={!open}>{children}</div>
    </section>
  );
}

/** Label / value rows. A row with a null value is left out. */
export function InfoFacts({ items }: { items: readonly (readonly [ReactNode, ReactNode])[] }) {
  const shown = items.filter(([, value]) => value !== null && value !== undefined && value !== false && value !== '');
  return (
    <dl className="mp-info__facts">
      {shown.map(([label, value], i) => (
        <div key={i}>
          <dt>{label}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

/** An expandable list ("MCP tools (169)") on native details/summary, so it works with the keyboard as is. */
export function InfoDisclosure({ summary, children, defaultOpen }: { summary: ReactNode; children: ReactNode; defaultOpen?: boolean }) {
  return (
    <details className="mp-info__disc" open={defaultOpen}>
      <summary><ChevronRight size={13} className="mp-info__chev" aria-hidden /> {summary}</summary>
      <div className="mp-info__discbody">{children}</div>
    </details>
  );
}

/** One line of a list (an output file, a connector, a tool): icon, name, a dim detail and a trailing value. */
export function InfoRow({ icon, name, detail, value, title }: { icon?: ReactNode; name: ReactNode; detail?: ReactNode; value?: ReactNode; title?: string }) {
  return (
    <span className="mp-info__row" title={title}>
      {icon && <span className="mp-info__rowicon" aria-hidden>{icon}</span>}
      <span className="mp-info__rowname mp-truncate">{name}</span>
      {detail && <span className="mp-info__rowdetail mp-truncate">{detail}</span>}
      {value !== undefined && value !== null && <span className="mp-info__rowvalue mp-num">{value}</span>}
    </span>
  );
}

/** A quiet line when a section has nothing to show. */
export function InfoEmpty({ children }: { children: ReactNode }) {
  return <p className="mp-info__empty">{children}</p>;
}

// ---------------------------------------------------------------- remembered state

/** What is remembered per surface (`chat`, `agents`, `desktop`): whether the panel is shown and which sections are folded. */
export interface InfoPanelPrefs {
  /** null: never chosen, so the surface's default (open on wide screens) applies. */
  open: boolean | null;
  collapsed: string[];
}

export type InfoPanelPrefsMap = Record<string, InfoPanelPrefs>;

/** Where prefs follow the person beyond this browser (the account's preferences); optional. */
export interface InfoPanelRemote {
  load(): Promise<unknown>;
  save(all: InfoPanelPrefsMap): Promise<void>;
}

export const INFO_PANEL_STORAGE_KEY = 'moonpie.infoPanel.v1';

/** Anything (stored JSON, a preferences value) to valid prefs; junk is dropped. */
export function cleanInfoPanelPrefs(value: unknown): InfoPanelPrefsMap {
  const out: InfoPanelPrefsMap = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out;
  for (const [surface, raw] of Object.entries(value as Record<string, unknown>)) {
    if (!/^[a-z0-9_-]{1,32}$/.test(surface) || !raw || typeof raw !== 'object') continue;
    const r = raw as Record<string, unknown>;
    const collapsed = Array.isArray(r['collapsed']) ? r['collapsed'].filter((x): x is string => typeof x === 'string' && x.length <= 40).slice(0, 20) : [];
    out[surface] = { open: typeof r['open'] === 'boolean' ? r['open'] : null, collapsed };
  }
  return out;
}

const listeners = new Set<() => void>();
let cache: InfoPanelPrefsMap | null = null;

function readAll(): InfoPanelPrefsMap {
  if (cache) return cache;
  try {
    cache = cleanInfoPanelPrefs(JSON.parse(localStorage.getItem(INFO_PANEL_STORAGE_KEY) ?? '{}'));
  } catch {
    cache = {};
  }
  return cache;
}

function writeAll(next: InfoPanelPrefsMap): void {
  cache = next;
  try {
    localStorage.setItem(INFO_PANEL_STORAGE_KEY, JSON.stringify(next));
  } catch {
    /* storage blocked: this visit only */
  }
  for (const fn of listeners) fn();
}

const subscribe = (fn: () => void): (() => void) => {
  listeners.add(fn);
  return () => listeners.delete(fn);
};

/** For tests: forget the in-memory copy. */
export function resetInfoPanelPrefs(): void {
  cache = null;
}

const NONE: InfoPanelPrefs = { open: null, collapsed: [] };
const remoteLoaded = new Set<string>();

export interface InfoPanelState {
  open: boolean;
  setOpen(open: boolean): void;
  toggle(): void;
  isOpen(section: string): boolean;
  toggleSection(section: string): void;
  /** Unfold a section (the meter opens the panel on Context). */
  reveal(section: string): void;
}

/**
 * The panel's open state and folded sections for one surface, remembered in this browser at once and, with
 * `remote`, in the account (read once per visit; the account's choice wins).
 */
export function useInfoPanelState(surface: string, defaultOpen: boolean, remote?: { id: string; store: InfoPanelRemote } | null): InfoPanelState {
  const prefs = useSyncExternalStore(subscribe, () => readAll()[surface] ?? NONE, () => NONE);
  useEffect(() => {
    if (!remote || remoteLoaded.has(remote.id)) return;
    remoteLoaded.add(remote.id);
    let live = true;
    remote.store.load().then((value) => {
      if (!live) return;
      const saved = cleanInfoPanelPrefs(value);
      if (Object.keys(saved).length) writeAll({ ...readAll(), ...saved });
    }, () => remoteLoaded.delete(remote.id));
    return () => {
      live = false;
    };
  }, [remote]);
  const update = useCallback((change: (cur: InfoPanelPrefs) => InfoPanelPrefs) => {
    const all = readAll();
    const next = { ...all, [surface]: change(all[surface] ?? NONE) };
    writeAll(next);
    if (remote) void remote.store.save(next).catch(() => undefined);
  }, [surface, remote]);
  const open = prefs.open ?? defaultOpen;
  return useMemo(() => ({
    open,
    setOpen: (value: boolean) => update((cur) => ({ ...cur, open: value })),
    toggle: () => update((cur) => ({ ...cur, open: !(cur.open ?? defaultOpen) })),
    isOpen: (section: string) => !prefs.collapsed.includes(section),
    toggleSection: (section: string) => update((cur) => ({ ...cur, collapsed: cur.collapsed.includes(section) ? cur.collapsed.filter((s) => s !== section) : [...cur.collapsed, section] })),
    reveal: (section: string) => update((cur) => ({ open: true, collapsed: cur.collapsed.filter((s) => s !== section) })),
  }), [open, prefs.collapsed, update, defaultOpen]);
}

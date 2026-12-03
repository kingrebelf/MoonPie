import { useEffect, useId, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import clsx from 'clsx';
import { AnimatePresence, motion, useReducedMotionConfig } from 'motion/react';
import { ArrowDown, ArrowUp, CornerDownLeft, Search, X } from 'lucide-react';
import { Kbd } from './core';

/* ---------------- Tabs ---------------- */
export interface TabItem<T extends string = string> {
  id: T;
  label: ReactNode;
  icon?: ReactNode;
  count?: number;
  /** A tab that can be closed: a small × next to it (out of the Tab order) and the Delete key on the tab. */
  onClose?: () => void;
  /** The × button's name, e.g. "Hide Ada". */
  closeLabel?: string;
  title?: string;
  className?: string;
  testId?: string;
}
export interface TabsProps<T extends string = string> {
  tabs: readonly TabItem<T>[];
  value: T;
  onChange: (id: T) => void;
  className?: string;
  'aria-label'?: string;
  /**
   * Give the tabs ids (`<id>-tab-<tab id>`) and point each at its panel (`<id>-panel-<tab id>`). Render the panel
   * with `{...tabPanelProps(id, value)}`. Leave it out for tabs that navigate instead of switching a panel.
   */
  id?: string;
}
/** Props of the panel that belongs to the selected tab of `<Tabs id={tabsId}>`. */
export function tabPanelProps(tabsId: string, value: string): { role: 'tabpanel'; id: string; 'aria-labelledby': string; tabIndex: 0 } {
  return { role: 'tabpanel', id: `${tabsId}-panel-${value}`, 'aria-labelledby': `${tabsId}-tab-${value}`, tabIndex: 0 };
}
export function Tabs<T extends string = string>({ tabs, value, onChange, className, id: tabsId, ...rest }: TabsProps<T>) {
  const id = useId();
  const onKey = (e: React.KeyboardEvent) => {
    const i = tabs.findIndex((t) => t.id === value);
    const next =
      e.key === 'ArrowRight' ? tabs[(i + 1) % tabs.length]
      : e.key === 'ArrowLeft' ? tabs[(i - 1 + tabs.length) % tabs.length]
      : e.key === 'Home' ? tabs[0]
      : e.key === 'End' ? tabs[tabs.length - 1]
      : undefined;
    if ((e.key === 'Delete' || e.key === 'Backspace') && (e.target as HTMLElement).getAttribute('role') === 'tab') {
      const cur = tabs[i];
      if (cur?.onClose) {
        e.preventDefault();
        cur.onClose();
        return;
      }
    }
    if (next) {
      e.preventDefault();
      onChange(next.id);
      (e.currentTarget.querySelector(`[data-tab="${next.id}"]`) as HTMLElement | null)?.focus();
    }
  };
  return (
    <div className={clsx('mp-tabs', className)} role="tablist" aria-label={rest['aria-label']} onKeyDown={onKey}>
      {tabs.map((t) => {
        const tab = (
          <button
            key={t.id}
            type="button"
            role="tab"
            data-tab={t.id}
            id={tabsId ? `${tabsId}-tab-${t.id}` : undefined}
            // Only the selected tab's panel is in the page, and aria-controls must name an element that exists.
            aria-controls={tabsId && t.id === value ? `${tabsId}-panel-${t.id}` : undefined}
            aria-selected={t.id === value}
            tabIndex={t.id === value ? 0 : -1}
            className={clsx('mp-tab', t.className)}
            title={t.title}
            data-testid={t.testId}
            onClick={() => onChange(t.id)}
          >
            {t.icon}
            {t.label}
            {t.count != null && <span className="mp-tab__count">{t.count}</span>}
            {t.id === value && <motion.span layoutId={`tab-${id}`} className="mp-tab__ink" transition={{ type: 'spring', stiffness: 520, damping: 42 }} />}
          </button>
        );
        if (!t.onClose) return tab;
        const onClose = t.onClose;
        return (
          <span key={t.id} role="presentation" className={clsx('mp-tab__wrap', t.className)}>
            {tab}
            <button type="button" className="mp-tab__close" tabIndex={-1} aria-label={t.closeLabel ?? 'Close'} onClick={onClose}>
              <X size={11} aria-hidden />
            </button>
          </span>
        );
      })}
    </div>
  );
}

/* ---------------- Table ---------------- */
export interface Column<R> {
  id: string;
  header: ReactNode;
  cell: (row: R, index: number) => ReactNode;
  /** Return a comparable value to make the column sortable. */
  sort?: (row: R) => number | string;
  align?: 'left' | 'right';
  width?: number | string;
  wrap?: boolean;
  /** Hide below this width (px): the window's, or the table's container's with `fitTo="container"`. */
  hideBelow?: number;
  /** While hidden, shown as a second line under the first column's cell (e.g. "VRAM 12 GB"). */
  secondary?: (row: R, index: number) => ReactNode;
}

/** The columns shown at this container width, and the hidden ones that fold under the first column. */
export function splitColumns<R>(columns: readonly Column<R>[], width: number): { shown: Column<R>[]; folded: Column<R>[] } {
  const shown: Column<R>[] = [];
  const folded: Column<R>[] = [];
  for (const c of columns) {
    if (!c.hideBelow || width >= c.hideBelow) shown.push(c);
    else if (c.secondary) folded.push(c);
  }
  return { shown, folded };
}

/**
 * The width of an element, followed with a ResizeObserver (the window's width until it is measured, or where there is
 * no ResizeObserver). Put `ref` on the element; it may mount later than the component.
 */
export function useElementWidth(fallback = 1440): { ref: (el: HTMLElement | null) => void; width: number } {
  const [el, setEl] = useState<HTMLElement | null>(null);
  const [w, setW] = useState(() => (typeof window === 'undefined' ? fallback : window.innerWidth));
  useEffect(() => {
    if (!el || typeof ResizeObserver === 'undefined') {
      if (typeof window === 'undefined') return;
      const on = () => setW(window.innerWidth);
      on();
      window.addEventListener('resize', on);
      return () => window.removeEventListener('resize', on);
    }
    const ro = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width;
      if (width) setW(Math.round(width));
    });
    ro.observe(el);
    const now = Math.round(el.getBoundingClientRect().width);
    if (now) setW(now);
    return () => ro.disconnect();
  }, [el, fallback]);
  return { ref: setEl, width: w };
}

export interface DataTableProps<R> {
  columns: readonly Column<R>[];
  rows: readonly R[];
  rowKey: (row: R, index: number) => string | number;
  onRowClick?: (row: R) => void;
  dense?: boolean;
  empty?: ReactNode;
  initialSort?: { id: string; dir: 'asc' | 'desc' };
  caption?: string;
  maxHeight?: number;
  className?: string;
  /**
   * What `hideBelow` compares with: the window (default, what the existing thresholds were chosen for) or the table's
   * own container (right next to a sidebar or in a half-width card).
   */
  fitTo?: 'window' | 'container';
}
export function DataTable<R>({ columns, rows, rowKey, onRowClick, dense, empty, initialSort, caption, maxHeight, className, fitTo = 'window' }: DataTableProps<R>) {
  const [sort, setSort] = useState(initialSort ?? null);
  const { ref: measured, width } = useElementWidth();
  const wrap = fitTo === 'container' ? measured : undefined;
  const { shown: cols, folded } = useMemo(() => splitColumns(columns, width), [columns, width]);
  const sorted = useMemo(() => {
    const col = sort && columns.find((c) => c.id === sort.id);
    if (!sort || !col?.sort) return rows;
    const f = col.sort;
    const dir = sort.dir === 'asc' ? 1 : -1;
    return [...rows].sort((a, b) => {
      const x = f(a);
      const y = f(b);
      return (x < y ? -1 : x > y ? 1 : 0) * dir;
    });
  }, [rows, sort, columns]);
  return (
    <div ref={wrap} className={clsx('mp-tablewrap', className)} style={maxHeight ? { maxHeight, overflowY: 'auto' } : undefined}>
      <table className={clsx('mp-table', dense && 'mp-table--dense', onRowClick && 'mp-table--clickable')}>
        {caption && <caption className="mp-sr-only">{caption}</caption>}
        <thead>
          <tr>
            {cols.map((c) => {
              const active = sort?.id === c.id;
              return (
                <th
                  key={c.id}
                  scope="col"
                  className={clsx(c.align === 'right' && 'mp-th--num')}
                  style={{ width: c.width }}
                  aria-sort={active ? (sort?.dir === 'asc' ? 'ascending' : 'descending') : undefined}
                >
                  {c.sort ? (
                    <button type="button" onClick={() => setSort((s) => (s?.id === c.id ? { id: c.id, dir: s.dir === 'asc' ? 'desc' : 'asc' } : { id: c.id, dir: 'desc' }))}>
                      {c.header}
                      {active && (sort?.dir === 'asc' ? <ArrowUp size={11} /> : <ArrowDown size={11} />)}
                    </button>
                  ) : c.header === '' || c.header == null || c.header === false ? (
                    // A column of buttons has no visible title; screen readers still get one.
                    <span className="mp-sr-only">{c.id === 'actions' || c.id === 'act' ? 'Actions' : c.id.charAt(0).toUpperCase() + c.id.slice(1).replace(/[_-]+/g, ' ')}</span>
                  ) : (
                    c.header
                  )}
                </th>
              );
            })}
          </tr>
        </thead>
        <tbody>
          {sorted.length === 0 ? (
            <tr>
              <td colSpan={cols.length} className="mp-table__empty">
                {empty ?? 'Nothing here yet'}
              </td>
            </tr>
          ) : (
            sorted.map((r, i) => (
              <tr
                key={rowKey(r, i)}
                onClick={onRowClick ? () => onRowClick(r) : undefined}
                tabIndex={onRowClick ? 0 : undefined}
                onKeyDown={onRowClick ? (e) => { if (e.key === 'Enter') onRowClick(r); } : undefined}
              >
                {cols.map((c, ci) => (
                  <td key={c.id} className={clsx(c.align === 'right' && 'mp-td--num', c.wrap && 'mp-td--wrap')}>
                    {c.cell(r, i)}
                    {ci === 0 && folded.length > 0 && (
                      <div className="mp-td__secondary">
                        {folded.map((f) => <span key={f.id}>{f.secondary!(r, i)}</span>)}
                      </div>
                    )}
                  </td>
                ))}
              </tr>
            ))
          )}
        </tbody>
      </table>
    </div>
  );
}

/* ---------------- Command palette ---------------- */
export interface Command {
  id: string;
  label: string;
  group?: string;
  icon?: ReactNode;
  hint?: ReactNode;
  keywords?: string;
  run: () => void;
}
export interface CommandPaletteProps {
  open: boolean;
  onClose: () => void;
  commands: readonly Command[];
  placeholder?: string;
}

/** Subsequence match with a bonus for word starts and contiguous runs. Returns 0 for no match. */
export function fuzzyScore(query: string, text: string): number {
  const q = query.toLowerCase().trim();
  if (!q) return 1;
  const t = text.toLowerCase();
  const direct = t.indexOf(q);
  if (direct >= 0) return 100 - direct + (direct === 0 || t[direct - 1] === ' ' ? 30 : 0);
  let qi = 0;
  let score = 0;
  let run = 0;
  for (let i = 0; i < t.length && qi < q.length; i++) {
    if (t[i] === q[qi]) {
      run++;
      score += 2 + run + (i === 0 || t[i - 1] === ' ' ? 4 : 0);
      qi++;
    } else run = 0;
  }
  return qi === q.length ? score : 0;
}

export function CommandPalette({ open, onClose, commands, placeholder = 'Search pages and actions…' }: CommandPaletteProps) {
  const [q, setQ] = useState('');
  const [active, setActive] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const reduce = useReducedMotionConfig();
  const results = useMemo(() => {
    if (!q.trim()) return [...commands];
    return commands
      .map((c) => ({ c, s: Math.max(fuzzyScore(q, c.label), fuzzyScore(q, `${c.group ?? ''} ${c.keywords ?? ''}`) * 0.6) }))
      .filter((x) => x.s > 0)
      .sort((a, b) => b.s - a.s)
      .map((x) => x.c);
  }, [q, commands]);
  useEffect(() => {
    if (open) {
      setQ('');
      setActive(0);
      const t = window.setTimeout(() => inputRef.current?.focus(), 30);
      return () => window.clearTimeout(t);
    }
  }, [open]);
  useEffect(() => setActive(0), [q]);
  useEffect(() => {
    listRef.current?.querySelector('[data-active="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [active]);
  const run = (c: Command | undefined) => {
    if (!c) return;
    onClose();
    c.run();
  };
  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); setActive((a) => Math.min(results.length - 1, a + 1)); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setActive((a) => Math.max(0, a - 1)); }
    else if (e.key === 'Enter') { e.preventDefault(); run(results[active]); }
    else if (e.key === 'Escape') { e.preventDefault(); onClose(); }
    else if (e.key === 'Tab') { e.preventDefault(); inputRef.current?.focus(); } // modal: focus stays on the search field
  };
  if (typeof document === 'undefined') return null;
  let lastGroup: string | undefined;
  return createPortal(
    <AnimatePresence>
      {open && (
        <>
          <motion.div key="o" className="mp-overlay" style={{ zIndex: 'var(--mp-z-popover)' } as CSSProperties} initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.15 }} onClick={onClose} />
          <div className="mp-cmdkwrap" key="w">
            <motion.div
              className="mp-cmdk"
              role="dialog"
              aria-modal="true"
              aria-label="Command palette"
              onKeyDown={onKey}
              initial={reduce ? { opacity: 0 } : { opacity: 0, y: -14, scale: 0.97 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={reduce ? { opacity: 0 } : { opacity: 0, y: -8, scale: 0.98 }}
              transition={{ type: 'spring', stiffness: 460, damping: 34 }}
            >
              <div className="mp-cmdk__input">
                <Search size={18} aria-hidden />
                <input
                  ref={inputRef}
                  value={q}
                  onChange={(e) => setQ(e.target.value)}
                  placeholder={placeholder}
                  role="combobox"
                  aria-expanded="true"
                  aria-controls="mp-cmdk-list"
                  aria-activedescendant={results[active] ? `mp-cmdk-${results[active].id}` : undefined}
                  aria-label={placeholder}
                />
                <Kbd>Esc</Kbd>
              </div>
              <div className="mp-cmdk__list" id="mp-cmdk-list" role="listbox" ref={listRef}>
                {results.length === 0 && <div className="mp-cmdk__empty">No matches for “{q}”</div>}
                {results.map((c, i) => {
                  const head = c.group !== lastGroup ? c.group : undefined;
                  lastGroup = c.group;
                  return (
                    <div key={c.id}>
                      {head && !q.trim() && <div className="mp-cmdk__group">{head}</div>}
                      <button
                        type="button"
                        id={`mp-cmdk-${c.id}`}
                        role="option"
                        aria-selected={i === active}
                        data-active={i === active}
                        className="mp-cmdk__item"
                        onMouseMove={() => setActive(i)}
                        onClick={() => run(c)}
                      >
                        <span className="mp-cmdk__icon">{c.icon}</span>
                        <span className="mp-truncate">{c.label}</span>
                        <span className="mp-cmdk__hint">{c.hint ?? (q.trim() ? c.group : null)}</span>
                      </button>
                    </div>
                  );
                })}
              </div>
              <div className="mp-cmdk__foot">
                <span><Kbd><ArrowUp size={10} /></Kbd><Kbd><ArrowDown size={10} /></Kbd> move</span>
                <span><Kbd><CornerDownLeft size={10} /></Kbd> open</span>
              </div>
            </motion.div>
          </div>
        </>
      )}
    </AnimatePresence>,
    document.body,
  );
}

/* ---------------- Animated numbers ---------------- */
export interface AnimatedNumberProps {
  value: number;
  format?: (v: number) => string;
  /** ms */
  duration?: number;
  className?: string;
}
/** Tweens to the new value with requestAnimationFrame, writing text directly (no React render per frame). */
export function AnimatedNumber({ value, format = (v) => Math.round(v).toLocaleString('en-US'), duration = 600, className }: AnimatedNumberProps) {
  const ref = useRef<HTMLSpanElement>(null);
  const from = useRef(value);
  const fmt = useRef(format);
  fmt.current = format;
  const reduce = useReducedMotionConfig();
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const start = from.current;
    if (reduce || start === value || !Number.isFinite(start) || document.hidden) {
      from.current = value;
      el.textContent = fmt.current(value);
      return;
    }
    let raf = 0;
    const t0 = performance.now();
    const tick = (t: number) => {
      const p = Math.min(1, (t - t0) / duration);
      const e = 1 - Math.pow(1 - p, 3);
      const v = start + (value - start) * e;
      from.current = v;
      el.textContent = fmt.current(v);
      if (p < 1) raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [value, duration, reduce]);
  return (
    <span ref={ref} className={clsx('mp-num', className)}>
      {format(value)}
    </span>
  );
}

const DIGITS = ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9'];
/** Odometer-style ticker: each digit rolls on its own reel (CSS transform only). */
export function Ticker({ value, className }: { value: string | number; className?: string }) {
  const text = typeof value === 'number' ? Math.round(value).toLocaleString('en-US') : value;
  return (
    <span className={clsx('mp-ticker', className)} role="text" aria-label={text}>
      {text.split('').map((ch, i) => {
        const d = DIGITS.indexOf(ch);
        // Key from the right so digits keep their reel as the number grows.
        const key = text.length - i;
        if (d < 0) return <span key={`s${key}`} aria-hidden>{ch}</span>;
        return (
          <span key={key} className="mp-ticker__col" aria-hidden>
            <span className="mp-ticker__reel" style={{ transform: `translateY(${-d * 1.1}em)` }}>
              {DIGITS.map((n) => (
                <span key={n}>{n}</span>
              ))}
            </span>
          </span>
        );
      })}
    </span>
  );
}

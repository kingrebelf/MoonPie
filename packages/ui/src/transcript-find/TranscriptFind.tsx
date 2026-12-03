/**
 * The find bar over a transcript (UI-F06). The page keeps the rows; each row (or a `display: contents` wrapper around
 * it) carries `data-find-id`. The bar marks the matching rows (`data-find="hit" | "current"` on the row's box), dims
 * the others or hides them ("Only matching"), scrolls to the current one and highlights the words where the browser
 * supports the CSS Custom Highlight API. Nothing in the transcript re-renders while you search.
 */
import { useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { ChevronDown, ChevronUp, Search, X } from 'lucide-react';
import { EMPTY_FILTER, facets, findHits, isActive, stepHit, terms, type FindEntry, type FindFilter, type FindScope } from './find';
import './transcript-find.css';

export interface TranscriptFindProps {
  entries: readonly FindEntry[];
  /** The element that holds the rows (the scroll container or anything inside it). */
  root: RefObject<HTMLElement | null>;
  open: boolean;
  onClose(): void;
  /** Bump to focus and select the query (the page's Ctrl+F while the bar is already open). */
  focusKey?: number;
  /** Before the bar scrolls to a row: a transcript that follows the stream should stop following. */
  onJump?(id: string): void;
  /** "Find in this chat". */
  label?: string;
  /** Offer the "Tool calls" scope and the tool and file filters (agent sessions). */
  tools?: boolean;
  className?: string;
}

const SCOPES: { value: FindScope; label: string }[] = [
  { value: 'all', label: 'Everything' },
  { value: 'user', label: 'Your messages' },
  { value: 'assistant', label: 'Answers' },
  { value: 'tool', label: 'Tool calls' },
];

const CSS_ESC = (s: string): string => (typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(s) : s.replace(/["\\]/g, '\\$&'));

/** The row's box: the element itself, or its first child when it is a `display: contents` wrapper. */
export function boxOf(el: Element): HTMLElement | null {
  if (el instanceof HTMLElement && el.getClientRects().length > 0) return el;
  const child = el.firstElementChild;
  return child instanceof HTMLElement ? child : el instanceof HTMLElement ? el : null;
}

type HighlightsLike = { set(name: string, h: unknown): void; delete(name: string): void };
function highlights(): { reg: HighlightsLike; make: (ranges: Range[]) => unknown } | null {
  const reg = (typeof CSS !== 'undefined' ? (CSS as unknown as { highlights?: HighlightsLike }).highlights : undefined) ?? null;
  const H = (globalThis as unknown as { Highlight?: new (...r: Range[]) => unknown }).Highlight;
  return reg && H ? { reg, make: (ranges) => new H(...ranges) } : null;
}
const MAX_RANGES = 600;

function rangesIn(box: HTMLElement, words: string[], out: Range[]): void {
  if (!words.length || out.length >= MAX_RANGES) return;
  const walker = document.createTreeWalker(box, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n && out.length < MAX_RANGES; n = walker.nextNode()) {
    const text = (n.nodeValue ?? '').toLowerCase();
    for (const w of words) {
      for (let at = text.indexOf(w); at >= 0 && out.length < MAX_RANGES; at = text.indexOf(w, at + w.length)) {
        const r = document.createRange();
        r.setStart(n, at);
        r.setEnd(n, at + w.length);
        out.push(r);
      }
    }
  }
}

export function TranscriptFind({ entries, root, open, onClose, focusKey = 0, onJump, label = 'Find in this transcript', tools = false, className }: TranscriptFindProps) {
  const [filter, setFilter] = useState<FindFilter>(EMPTY_FILTER);
  const [only, setOnly] = useState(false);
  const [current, setCurrent] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const hits = useMemo(() => (open ? findHits(entries, filter) : []), [open, entries, filter]);
  const { tools: toolNames, files } = useMemo(() => (open && tools ? facets(entries) : { tools: [], files: [] }), [open, tools, entries]);
  const active = open && isActive(filter);

  useEffect(() => {
    if (!open) return;
    input.current?.focus();
    input.current?.select();
  }, [open, focusKey]);
  // A new query starts at the first hit at or below the top of the view (else the last one), like browser find.
  const filterKey = JSON.stringify(filter);
  useEffect(() => {
    if (!open || hits.length === 0) {
      setCurrent(null);
      return;
    }
    setCurrent((cur) => {
      if (cur && hits.includes(cur)) return cur;
      const top = root.current?.getBoundingClientRect().top ?? 0;
      for (const id of hits) {
        const el = root.current?.querySelector(`[data-find-id="${CSS_ESC(id)}"]`);
        const box = el ? boxOf(el) : null;
        if (box && box.getBoundingClientRect().bottom >= top) return id;
      }
      return hits[hits.length - 1] ?? null;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, filterKey, hits.length]);

  // Mark the rows (attributes React does not own, so the rows do not re-render) and highlight the words.
  useEffect(() => {
    const el = root.current;
    if (!el) return;
    const hl = highlights();
    const clear = (): void => {
      delete el.dataset['findActive'];
      delete el.dataset['findOnly'];
      for (const b of el.querySelectorAll<HTMLElement>('[data-find]')) delete b.dataset['find'];
      hl?.reg.delete('mp-find');
      hl?.reg.delete('mp-find-current');
    };
    clear();
    if (!active) return clear;
    el.dataset['findActive'] = '1';
    if (only) el.dataset['findOnly'] = '1';
    const hitSet = new Set(hits);
    const words = terms(filter.query);
    const ranges: Range[] = [];
    const currentRanges: Range[] = [];
    for (const row of el.querySelectorAll('[data-find-id]')) {
      const id = row.getAttribute('data-find-id') ?? '';
      const box = boxOf(row);
      if (!box) continue;
      // Rows nested in another row (a sub-agent's transcript) follow their outer row.
      if (row.parentElement?.closest('[data-find-id]') && el.contains(row.parentElement.closest('[data-find-id]'))) continue;
      box.dataset['find'] = id === current ? 'current' : hitSet.has(id) ? 'hit' : 'miss';
      if (hl && hitSet.has(id)) rangesIn(box, words, id === current ? currentRanges : ranges);
    }
    if (hl) {
      if (ranges.length) hl.reg.set('mp-find', hl.make(ranges));
      if (currentRanges.length) hl.reg.set('mp-find-current', hl.make(currentRanges));
    }
    return clear;
  }, [root, active, only, hits, current, filter.query, entries]);

  // Bring the current row into view.
  useEffect(() => {
    if (!open || !current) return;
    const row = root.current?.querySelector(`[data-find-id="${CSS_ESC(current)}"]`);
    const box = row ? boxOf(row) : null;
    if (!box) return;
    onJump?.(current);
    box.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, current]);

  // Closing keeps nothing behind; opening again starts empty.
  useEffect(() => {
    if (open) return;
    setFilter(EMPTY_FILTER);
    setOnly(false);
  }, [open]);

  if (!open) return null;
  const step = (d: 1 | -1): void => setCurrent((cur) => stepHit(hits, cur, d));
  const at = current ? hits.indexOf(current) : -1;
  const set = (patch: Partial<FindFilter>): void => setFilter((f) => ({ ...f, ...patch }));
  const count = !active ? '' : hits.length === 0 ? 'No matches' : `${at + 1} of ${hits.length}`;
  return (
    <div className={`mp-tfind${className ? ` ${className}` : ''}`} role="search" aria-label={label} data-testid="transcript-find">
      <span className="mp-tfind__field">
        <Search size={14} aria-hidden />
        <input
          ref={input}
          data-find-input
          type="search"
          value={filter.query}
          placeholder={label}
          aria-label={label}
          spellCheck={false}
          onChange={(e) => set({ query: e.target.value })}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              step(e.shiftKey ? -1 : 1);
            } else if (e.key === 'Escape') {
              e.preventDefault();
              e.stopPropagation();
              onClose();
            }
          }}
        />
      </span>
      <span className="mp-tfind__count" aria-live="polite" data-testid="transcript-find-count">{count}</span>
      <button type="button" className="mp-tfind__btn" aria-label="Previous match" title="Previous match (Shift+Enter)" disabled={hits.length === 0} onClick={() => step(-1)}><ChevronUp size={15} /></button>
      <button type="button" className="mp-tfind__btn" aria-label="Next match" title="Next match (Enter)" disabled={hits.length === 0} onClick={() => step(1)}><ChevronDown size={15} /></button>
      <select className="mp-tfind__select" aria-label="Look in" value={filter.scope} onChange={(e) => set({ scope: e.target.value as FindScope })}>
        {SCOPES.filter((s) => tools || s.value !== 'tool').map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}
      </select>
      {tools && toolNames.length > 0 && (
        <select className="mp-tfind__select" aria-label="Only turns that used this tool" value={filter.tool ?? ''} onChange={(e) => set({ tool: e.target.value || null })}>
          <option value="">Any tool</option>
          {toolNames.map((t) => <option key={t} value={t}>{t}</option>)}
        </select>
      )}
      {tools && files.length > 0 && (
        <select className="mp-tfind__select mp-tfind__select--file" aria-label="Only turns that touched this file" value={filter.file ?? ''} onChange={(e) => set({ file: e.target.value || null })}>
          <option value="">Any file</option>
          {files.slice(0, 200).map((f) => <option key={f} value={f}>{f.length > 48 ? `…${f.slice(-47)}` : f}</option>)}
        </select>
      )}
      <label className="mp-tfind__only">
        <input type="checkbox" checked={only} onChange={(e) => setOnly(e.target.checked)} /> Only matching
      </label>
      <button type="button" className="mp-tfind__btn" aria-label="Close find" title="Close (Esc)" onClick={onClose}><X size={15} /></button>
    </div>
  );
}

/**
 * Ctrl+F (⌘F) opens the find bar. Pressed again inside the bar's own field it is left to the browser, so the
 * browser's find is one more press away.
 */
export function isFindKey(e: Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'shiftKey' | 'altKey' | 'target'>): boolean {
  if (!(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey || e.key.toLowerCase() !== 'f') return false;
  const t = e.target as HTMLElement | null;
  return !(t && typeof t.hasAttribute === 'function' && t.hasAttribute('data-find-input'));
}

/** Bind Ctrl+F to `onOpen` while `enabled` (pages without their own shortcut table). */
export function useFindKey(onOpen: () => void, enabled = true): void {
  const fn = useRef(onOpen);
  fn.current = onOpen;
  useEffect(() => {
    if (!enabled) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.defaultPrevented || !isFindKey(e)) return;
      // A dialog or drawer on top owns the keyboard.
      if (document.querySelector('[role="dialog"][aria-modal="true"]')) return;
      e.preventDefault();
      fn.current();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [enabled]);
}

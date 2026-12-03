/**
 * Rich help for a setting: an info button (and an underlined label) that opens a popover on hover, on keyboard focus
 * and on click/tap, with what the setting does, when to change it, its risks with misuse examples, the recommended
 * value and related links. Escape or a click outside closes it. The content is plain data (the settings help
 * registry of @moonpie/shared has this shape); this package does not depend on it.
 */
import { Fragment, useCallback, useEffect, useId, useLayoutEffect, useReducer, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import clsx from 'clsx';
import { AlertTriangle, ChevronDown, Info, PanelRightOpen, ShieldAlert, ShieldCheck } from 'lucide-react';
import { Badge, Button, Checkbox } from './core';
import { Dialog, Drawer } from './overlays';

export type HelpRiskLevel = 'safe' | 'caution' | 'danger';

export interface HelpLinkData {
  label: string;
  setting?: string;
  doc?: string;
  page?: string;
}

/** The shape of one help entry (structurally the `SettingHelp` of @moonpie/shared). */
export interface HelpContent {
  title?: string;
  summary: string;
  details: string;
  when: string;
  risk: HelpRiskLevel;
  risks?: readonly string[];
  examples?: readonly string[];
  recommended: string;
  related?: readonly HelpLinkData[];
  range?: { unit: string; typical: string; low: string; high: string };
}

/** Draws a related link. Without one, links are shown as plain text. */
export type HelpLinkRenderer = (link: HelpLinkData) => ReactNode;

export const RISK_TEXT: Record<HelpRiskLevel, string> = { safe: 'Low risk', caution: 'Caution', danger: 'Danger' };

/** `code` spans of help text drawn as code. */
export function HelpText({ text }: { text: string }) {
  const parts = text.split(/(`[^`]+`)/g);
  return <>{parts.map((p, i) => (p.length > 2 && p.startsWith('`') && p.endsWith('`') ? <code key={i}>{p.slice(1, -1)}</code> : <Fragment key={i}>{p}</Fragment>))}</>;
}

/** The small chip beside a risky setting, visible before any hover. Nothing for a safe one. */
export function RiskChip({ risk, className }: { risk: HelpRiskLevel; className?: string }) {
  if (risk === 'safe') return null;
  return (
    <Badge size="sm" tone={risk === 'danger' ? 'danger' : 'warn'} className={clsx('mp-riskchip', className)} icon={risk === 'danger' ? <ShieldAlert size={11} aria-hidden /> : <AlertTriangle size={11} aria-hidden />} data-risk={risk}>
      {RISK_TEXT[risk]}
    </Badge>
  );
}

/** The full text of an entry: summary, details, when, risks and examples, recommended, range, related. */
export function HelpBody({ help, renderLink, full = true }: { help: HelpContent; renderLink?: HelpLinkRenderer; full?: boolean }) {
  const examples = help.examples ?? [];
  const shownExamples = full ? examples : examples.slice(0, 1);
  return (
    <div className="mp-helpbody">
      <p className="mp-helpbody__summary"><HelpText text={help.summary} /></p>
      <p><HelpText text={help.details} /></p>
      <section>
        <h4>When to change it</h4>
        <p><HelpText text={help.when} /></p>
      </section>
      <section className={clsx('mp-helpbody__risk', `mp-helpbody__risk--${help.risk}`)}>
        <h4>
          {help.risk === 'safe' ? <ShieldCheck size={14} aria-hidden /> : help.risk === 'danger' ? <ShieldAlert size={14} aria-hidden /> : <AlertTriangle size={14} aria-hidden />}
          {RISK_TEXT[help.risk]}
        </h4>
        {help.risk === 'safe' && !help.risks?.length && <p>No security or data risk: at worst something is slower or uses more memory.</p>}
        {!!help.risks?.length && (
          <ul>{help.risks.map((r) => <li key={r}><HelpText text={r} /></li>)}</ul>
        )}
        {shownExamples.length > 0 && (
          <div className="mp-helpbody__examples">
            <span className="mp-helpbody__label">{examples.length > 1 ? 'What could go wrong, for example' : 'What could go wrong'}</span>
            {shownExamples.map((e) => <p key={e}><HelpText text={e} /></p>)}
          </div>
        )}
      </section>
      <section>
        <h4>Recommended</h4>
        <p><HelpText text={help.recommended} /></p>
      </section>
      {full && help.range && (
        <section>
          <h4>Values</h4>
          <dl className="mp-helpbody__range">
            <dt>Unit</dt><dd>{help.range.unit}</dd>
            <dt>Usual</dt><dd><HelpText text={help.range.typical} /></dd>
            <dt>Very low</dt><dd><HelpText text={help.range.low} /></dd>
            <dt>Very high</dt><dd><HelpText text={help.range.high} /></dd>
          </dl>
        </section>
      )}
      {full && !!help.related?.length && (
        <section>
          <h4>Related</h4>
          <ul className="mp-helpbody__links">{help.related.map((l) => <li key={`${l.label}-${l.setting ?? l.doc ?? l.page}`}>{renderLink ? renderLink(l) : l.label}</li>)}</ul>
        </section>
      )}
    </div>
  );
}

/* ---------------- open / close logic ---------------- */

export interface HelpTipState {
  open: boolean;
  /** Opened by a click, tap or Enter: stays open when the pointer or focus moves away, until Escape or outside. */
  pinned: boolean;
}
export type HelpTipEvent = 'hover' | 'leave' | 'focus' | 'blur' | 'click' | 'escape' | 'outside';
export const HELP_TIP_CLOSED: HelpTipState = { open: false, pinned: false };

/** What each event does to the popover. Pure, so it can be tested without a browser. */
export function helpTipReducer(s: HelpTipState, e: HelpTipEvent): HelpTipState {
  switch (e) {
    case 'hover':
    case 'focus':
      return s.open ? s : { open: true, pinned: false };
    case 'leave':
    case 'blur':
      return s.pinned ? s : HELP_TIP_CLOSED;
    case 'click':
      return s.open && s.pinned ? HELP_TIP_CLOSED : { open: true, pinned: true };
    case 'escape':
    case 'outside':
      return HELP_TIP_CLOSED;
  }
}

const OPEN_DELAY = 300;
const CLOSE_DELAY = 200;

export interface HelpTipProps {
  help: HelpContent;
  /** The setting's name, for the button's accessible name and the popover's title. */
  label: string;
  renderLink?: HelpLinkRenderer;
  /** Also show the risk chip beside the button (default true). */
  chip?: boolean;
  className?: string;
  /** Test hook on the button. */
  testId?: string;
  /** The label text, drawn before the button with a dotted underline; hovering it previews the help too. */
  children?: ReactNode;
}

/**
 * The info button and its popover. Put it right after a setting's label. Hover shows a preview; a click, tap or
 * Enter pins it open (focus moves into it, so its links can be reached with Tab); Escape closes it and returns focus.
 */
export function HelpTip({ help, label, renderLink, chip = true, className, testId, children }: HelpTipProps) {
  const [state, dispatch] = useReducer(helpTipReducer, HELP_TIP_CLOSED);
  const [more, setMore] = useState(false);
  const [drawer, setDrawer] = useState(false);
  const btn = useRef<HTMLButtonElement>(null);
  const pop = useRef<HTMLDivElement>(null);
  const timer = useRef<number>(0);
  const pointerDown = useRef(false);
  const id = useId();
  const titleId = `${id}-t`;

  const later = useCallback((e: HelpTipEvent, ms: number) => {
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => dispatch(e), ms);
  }, []);
  const now = useCallback((e: HelpTipEvent) => {
    window.clearTimeout(timer.current);
    dispatch(e);
  }, []);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  useEffect(() => { if (!state.open) setMore(false); }, [state.open]);

  // Escape and clicks outside.
  useEffect(() => {
    if (!state.open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      // This Escape is the popover's: a dialog under it (the API key form) must not close too.
      e.stopImmediatePropagation();
      const inside = pop.current?.contains(document.activeElement) ?? false;
      now('escape');
      if (inside) {
        // Back to the button, without its focus handler opening the popover again.
        pointerDown.current = true;
        btn.current?.focus({ preventScroll: true });
        pointerDown.current = false;
      }
    };
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node;
      if (btn.current?.contains(t) || pop.current?.contains(t)) return;
      now('outside');
    };
    // On the window, in the capture phase: before the dialogs' own Escape handlers on the document.
    window.addEventListener('keydown', onKey, true);
    document.addEventListener('pointerdown', onDown);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      document.removeEventListener('pointerdown', onDown);
    };
  }, [state.open, now]);

  // A pinned popover takes the focus so its links and buttons are next in the Tab order.
  useEffect(() => {
    if (state.open && state.pinned) pop.current?.focus({ preventScroll: true });
  }, [state.open, state.pinned]);

  // Place it under the button (or above when there is no room), inside the viewport.
  useLayoutEffect(() => {
    const p = pop.current;
    const b = btn.current;
    if (!state.open || !p || !b) return;
    const place = () => {
      const r = b.getBoundingClientRect();
      const w = p.offsetWidth;
      const h = p.offsetHeight;
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const clampY = (v: number) => Math.max(8, Math.min(vh - h - 8, v));
      let x = Math.max(8, Math.min(vw - w - 8, r.left - 16));
      let y: number;
      if (r.bottom + 8 + h <= vh - 8) y = r.bottom + 8;
      else if (r.top - h - 8 >= 8) y = r.top - h - 8;
      else if (r.left - w - 12 >= 8) { x = r.left - w - 12; y = clampY(r.top - h / 2); }
      else if (r.right + w + 12 <= vw - 8) { x = r.right + 12; y = clampY(r.top - h / 2); }
      // No room anywhere (a phone): as low as it fits, so the top of the page stays visible.
      else y = clampY(r.bottom + 8);
      p.style.left = `${x}px`;
      p.style.top = `${y}px`;
      p.style.visibility = 'visible';
    };
    place();
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => {
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
    };
  }, [state.open, more]);

  const hasMore = (help.examples?.length ?? 0) > 1 || !!help.range || !!help.related?.length;
  return (
    <span className={clsx('mp-help', children != null && 'mp-helplabel', className)}>
      {children != null && <span className="mp-helplabel__text" onMouseEnter={() => later('hover', OPEN_DELAY)} onMouseLeave={() => later('leave', CLOSE_DELAY)}>{children}</span>}
      <button
        ref={btn}
        type="button"
        className={clsx('mp-help__btn', `mp-help__btn--${help.risk}`)}
        aria-label={`About ${label}`}
        aria-expanded={state.open}
        aria-controls={state.open ? id : undefined}
        aria-describedby={state.open && !state.pinned ? id : undefined}
        data-testid={testId}
        onMouseEnter={() => later('hover', OPEN_DELAY)}
        onMouseLeave={() => later('leave', CLOSE_DELAY)}
        onPointerDown={() => { pointerDown.current = true; }}
        onFocus={() => {
          // A click focuses the button too: let the click decide, so it does not open and close at once.
          if (pointerDown.current) return;
          now('focus');
        }}
        onBlur={(e) => {
          pointerDown.current = false;
          if (pop.current?.contains(e.relatedTarget as Node)) return;
          later('blur', CLOSE_DELAY);
        }}
        onClick={() => { pointerDown.current = false; now('click'); }}
      >
        <Info size={14} aria-hidden />
      </button>
      {chip && <RiskChip risk={help.risk} />}
      {state.open && typeof document !== 'undefined' && createPortal(
        <div
          ref={pop}
          id={id}
          role="dialog"
          aria-modal="false"
          aria-labelledby={titleId}
          tabIndex={-1}
          className={clsx('mp-helppop', `mp-helppop--${help.risk}`)}
          style={{ visibility: 'hidden', left: 0, top: 0 }}
          data-testid={testId ? `${testId}-popover` : 'help-popover'}
          onMouseEnter={() => window.clearTimeout(timer.current)}
          onMouseLeave={() => later('leave', CLOSE_DELAY)}
          onBlur={(e) => {
            const to = e.relatedTarget as Node | null;
            if (to && (pop.current?.contains(to) || btn.current === to)) return;
            if (to) now('outside');
          }}
        >
          <div className="mp-helppop__head">
            <strong id={titleId}>{help.title ?? label}</strong>
            <RiskChip risk={help.risk} />
          </div>
          <HelpBody help={help} renderLink={renderLink} full={more} />
          <div className="mp-helppop__foot">
            {hasMore && (
              <button type="button" className="mp-helppop__more" aria-expanded={more} onClick={() => setMore((v) => !v)}>
                <ChevronDown size={14} aria-hidden className={clsx(more && 'mp-helppop__chev--up')} /> {more ? 'Less' : 'Learn more'}
              </button>
            )}
            <button type="button" className="mp-helppop__more" onClick={() => { now('escape'); setDrawer(true); }}>
              <PanelRightOpen size={14} aria-hidden /> Open in a panel
            </button>
          </div>
        </div>,
        document.body,
      )}
      <Drawer open={drawer} onClose={() => setDrawer(false)} title={help.title ?? label} width={480}>
        <div className="mp-helpdrawer"><RiskChip risk={help.risk} /><HelpBody help={help} renderLink={renderLink} /></div>
      </Drawer>
    </span>
  );
}

/** A label with a dotted underline that previews the help on hover, followed by the info button. */
export function HelpLabel(props: HelpTipProps & { children: ReactNode }) {
  return <HelpTip {...props} />;
}

/** The "What do these mean?" overview at the top of a section, closed by default. */
export function HelpIntro({ intro, points, title = 'What do these mean?', defaultOpen = false, children }: { intro: string; points: readonly string[]; title?: string; defaultOpen?: boolean; children?: ReactNode }) {
  return (
    <details className="mp-helpintro" open={defaultOpen || undefined} data-testid="help-intro">
      <summary><Info size={15} aria-hidden /> {title}</summary>
      <div className="mp-helpintro__body">
        <p><HelpText text={intro} /></p>
        {points.length > 0 && <ul>{points.map((p) => <li key={p}><HelpText text={p} /></li>)}</ul>}
        {children}
      </div>
    </details>
  );
}

export interface RiskConfirmItem {
  /** Stable id (the setting path). */
  id: string;
  /** The setting's name and its new value, as the owner should read it ("Allow unsandboxed: on"). */
  label: string;
  help: HelpContent;
}

/** Whether every risky change was ticked. */
export const allConfirmed = (items: readonly RiskConfirmItem[], ticked: ReadonlySet<string>): boolean => items.length > 0 && items.every((i) => ticked.has(i.id));

/**
 * Asks before dangerous settings are saved: what becomes possible, one or two misuse examples, and a box to tick for
 * each one. The confirm button stays off until every box is ticked.
 */
export function RiskConfirmDialog({ open, items, onConfirm, onClose, busy }: { open: boolean; items: readonly RiskConfirmItem[]; onConfirm: () => void; onClose: () => void; busy?: boolean }) {
  const [ticked, setTicked] = useState<Set<string>>(new Set());
  useEffect(() => { if (open) setTicked(new Set()); }, [open]);
  const ok = allConfirmed(items, ticked);
  return (
    <Dialog
      open={open} onClose={onClose} width={560}
      title={items.length === 1 ? 'Turn on a dangerous setting?' : `Turn on ${items.length} dangerous settings?`}
      description="Read what each one makes possible. Nothing is saved until you confirm."
      footer={<>
        <Button variant="ghost" onClick={onClose} data-autofocus>Cancel</Button>
        <Button variant="danger" disabled={!ok} loading={busy} onClick={onConfirm} data-testid="risk-confirm">Save anyway</Button>
      </>}
    >
      <ul className="mp-riskconfirm" data-testid="risk-confirm-list">
        {items.map((item) => (
          <li key={item.id} data-setting={item.id}>
            <div className="mp-riskconfirm__head"><RiskChip risk={item.help.risk} /><strong>{item.label}</strong></div>
            <p><HelpText text={item.help.summary} /></p>
            {!!item.help.risks?.length && (
              <>
                <span className="mp-helpbody__label">What becomes possible</span>
                <ul>{item.help.risks.slice(0, 3).map((r) => <li key={r}><HelpText text={r} /></li>)}</ul>
              </>
            )}
            {!!item.help.examples?.length && (
              <div className="mp-helpbody__examples">
                <span className="mp-helpbody__label">For example</span>
                {item.help.examples.slice(0, 2).map((e) => <p key={e}><HelpText text={e} /></p>)}
              </div>
            )}
            <p className="mp-riskconfirm__rec"><b>Recommended:</b> <HelpText text={item.help.recommended} /></p>
            <Checkbox
              checked={ticked.has(item.id)}
              onChange={(v) => setTicked((cur) => { const next = new Set(cur); if (v) next.add(item.id); else next.delete(item.id); return next; })}
              label={`I understand the risk of "${item.label}"`}
            />
          </li>
        ))}
      </ul>
    </Dialog>
  );
}

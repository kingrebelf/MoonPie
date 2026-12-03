import {
  cloneElement,
  createContext,
  isValidElement,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type ReactElement,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import clsx from 'clsx';
import { AnimatePresence, motion, useReducedMotionConfig } from 'motion/react';
import { AlertTriangle, Check, CheckCircle2, Info, X, XCircle } from 'lucide-react';
import { Button, IconButton, type ButtonProps } from './core';

export const FOCUSABLE =
  'a[href],button:not([disabled]),textarea:not([disabled]),input:not([disabled]):not([type="hidden"]),select:not([disabled]),summary,audio[controls],video[controls],[contenteditable]:not([contenteditable="false"]),[tabindex]:not([tabindex="-1"])';

/**
 * Open overlays, oldest first. Dialogs, drawers and menus register here while they are open; only the last one
 * answers Escape and traps Tab, so Escape in a menu inside a dialog closes the menu, and a confirm dialog over a
 * drawer closes alone.
 */
const layers: symbol[] = [];
export function pushLayer(): symbol {
  const id = Symbol('layer');
  layers.push(id);
  return id;
}
export function popLayer(id: symbol): void {
  const at = layers.indexOf(id);
  if (at >= 0) layers.splice(at, 1);
}
export const isTopLayer = (id: symbol): boolean => layers[layers.length - 1] === id;

/**
 * Modal behaviour for a custom overlay (Dialog and Drawer use it; the Studio phone sheet too): traps Tab inside `ref`,
 * closes on Escape through the layer stack, restores focus on close, and locks page scroll while open.
 */
export function useModal(open: boolean, onClose: () => void, ref: React.RefObject<HTMLElement | null>) {
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    if (!open) return;
    const prev = document.activeElement as HTMLElement | null;
    const el = ref.current;
    const layer = pushLayer();
    const t = window.setTimeout(() => {
      const target = el?.querySelector<HTMLElement>('[data-autofocus]') ?? el?.querySelector<HTMLElement>(FOCUSABLE);
      (target ?? el)?.focus();
    }, 20);
    const onKey = (e: KeyboardEvent) => {
      if (!isTopLayer(layer)) return;
      if (e.key === 'Escape') {
        // One Escape closes one layer: the overlays under this one must not see it.
        e.stopImmediatePropagation();
        closeRef.current();
      } else if (e.key === 'Tab' && el) {
        const items = Array.from(el.querySelectorAll<HTMLElement>(FOCUSABLE)).filter((n) => n.offsetParent !== null);
        const first = items[0];
        const last = items[items.length - 1];
        if (!first || !last) {
          // Nothing focusable inside: keep focus on the dialog itself.
          e.preventDefault();
          el.focus();
          return;
        }
        const active = document.activeElement;
        if (!active || !el.contains(active) || active === el) {
          // Focus is on the dialog container or has escaped (for example to a toast): pull it back in.
          e.preventDefault();
          (e.shiftKey ? last : first).focus();
          return;
        }
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    document.addEventListener('keydown', onKey, true);
    const overflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      window.clearTimeout(t);
      document.removeEventListener('keydown', onKey, true);
      document.body.style.overflow = overflow;
      popLayer(layer);
      // Back to what opened it, unless that has left the page (a row that was deleted, a menu that closed).
      if (prev?.isConnected) prev.focus?.();
    };
  }, [open, ref]);
}

export interface DialogProps {
  open: boolean;
  onClose: () => void;
  title?: ReactNode;
  description?: ReactNode;
  children?: ReactNode;
  footer?: ReactNode;
  width?: number;
  /** Fill the viewport (used for "expand panel"). */
  full?: boolean;
  dismissable?: boolean;
  className?: string;
  /** Accessible name when there is no visible `title`. */
  label?: string;
  /**
   * Unsaved work inside: when truthy, Escape, a backdrop click, the X and `<DialogClose>` buttons ask "Discard
   * changes?" first instead of closing at once. Pass the dialog's `dirty` flag, or an object to change the wording.
   */
  confirmClose?: boolean | ConfirmCloseOptions;
}
export interface ConfirmCloseOptions {
  title?: ReactNode;
  description?: ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
}
const DISCARD_DEFAULTS = {
  title: 'Discard changes?',
  description: 'What you entered here has not been saved and will be lost.',
  confirmLabel: 'Discard',
  cancelLabel: 'Keep editing',
} as const;

export type CloseEvent = 'request' | 'keep' | 'discard';
/**
 * What a close request does to a dialog: with `confirm` (unsaved work) a request opens the "Discard changes?"
 * question, whose Cancel ("keep") goes back to the dialog and whose confirm ("discard") closes it.
 */
export function closeStep(state: 'open' | 'asking', ev: CloseEvent, confirm: boolean): 'open' | 'asking' | 'closed' {
  if (ev === 'request') return confirm ? 'asking' : 'closed';
  if (ev === 'keep') return 'open';
  return state === 'asking' ? 'closed' : state;
}

/** The close path of the dialog this is rendered in (asks first when the dialog has `confirmClose`). */
const DialogCloseCtx = createContext<(() => void) | null>(null);
/** Close the enclosing `Dialog` the same way its X does (with its unsaved-changes question). */
export function useDialogClose(): (() => void) | null {
  return useContext(DialogCloseCtx);
}
/** A footer button ("Cancel") that closes the enclosing dialog through its `confirmClose` question. */
export function DialogClose({ children = 'Cancel', variant = 'ghost', onClick, ...rest }: ButtonProps) {
  const close = useDialogClose();
  return (
    <Button
      variant={variant}
      {...rest}
      onClick={(e) => {
        onClick?.(e);
        if (!e.defaultPrevented) close?.();
      }}
    >
      {children}
    </Button>
  );
}

export function Dialog({ open, onClose, title, description, children, footer, width, full, dismissable = true, className, label, confirmClose }: DialogProps) {
  const ref = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const descId = useId();
  const reduce = useReducedMotionConfig();
  const [asking, setAsking] = useState(false);
  const step = (ev: CloseEvent) => {
    const next = closeStep(asking ? 'asking' : 'open', ev, !!confirmClose);
    setAsking(next === 'asking');
    if (next === 'closed') onClose();
  };
  const requestClose = useCallback(() => {
    // Not through `step`: Escape, the X and the backdrop must see the latest `confirmClose` without re-subscribing.
    if (closeStep('open', 'request', !!confirmClose) === 'asking') setAsking(true);
    else onClose();
  }, [confirmClose, onClose]);
  useEffect(() => {
    if (!open) setAsking(false);
  }, [open]);
  useModal(open, dismissable ? requestClose : () => {}, ref);
  if (typeof document === 'undefined') return null;
  const ask = { ...DISCARD_DEFAULTS, ...(typeof confirmClose === 'object' ? confirmClose : {}) };
  return createPortal(
    <DialogCloseCtx.Provider value={requestClose}>
    <AnimatePresence>
      {open && (
        <>
          <motion.div
            key="o"
            className="mp-overlay"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.18 }}
            onClick={dismissable ? requestClose : undefined}
          />
          <div className="mp-dialogwrap" key="w">
            <motion.div
              ref={ref}
              role="dialog"
              aria-modal="true"
              aria-labelledby={title ? titleId : undefined}
              aria-label={title ? undefined : (label ?? 'Dialog')}
              aria-describedby={description ? descId : undefined}
              tabIndex={-1}
              className={clsx('mp-dialog', full && 'mp-dialog--full', className)}
              style={width ? ({ '--_w': `${width}px` } as CSSProperties) : undefined}
              initial={reduce ? { opacity: 0 } : { opacity: 0, y: 18, scale: 0.96 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={reduce ? { opacity: 0 } : { opacity: 0, y: 10, scale: 0.98 }}
              transition={{ type: 'spring', stiffness: 420, damping: 34 }}
            >
              {(title || dismissable) && (
                <div className="mp-dialog__head">
                  <div className="mp-dialog__title">
                    {title && <h2 id={titleId}>{title}</h2>}
                    {description && <p className="mp-dialog__desc" id={descId}>{description}</p>}
                  </div>
                  {dismissable && (
                    <IconButton label="Close" onClick={requestClose} size="sm">
                      <X size={16} />
                    </IconButton>
                  )}
                </div>
              )}
              <div className="mp-dialog__body">{children}</div>
              {footer && <div className="mp-dialog__foot">{footer}</div>}
            </motion.div>
          </div>
        </>
      )}
    </AnimatePresence>
    {confirmClose ? (
      <ConfirmDialog
        open={open && asking}
        onClose={() => step('keep')}
        onConfirm={() => step('discard')}
        title={ask.title}
        description={ask.description}
        confirmLabel={ask.confirmLabel}
        cancelLabel={ask.cancelLabel}
        danger
      />
    ) : null}
    </DialogCloseCtx.Provider>,
    document.body,
  );
}

export interface ConfirmDialogProps {
  open: boolean;
  onClose: () => void;
  onConfirm: () => void | Promise<void>;
  title: ReactNode;
  description?: ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  /** Destructive: the confirm button is red and focus starts on Cancel, so Enter right after opening is harmless. */
  danger?: boolean;
  /** Keep the confirm button disabled (for example until a "I understand" box is ticked). */
  confirmDisabled?: boolean;
  children?: ReactNode;
}
export interface ConfirmFooterProps {
  onCancel: () => void;
  onConfirm: () => void;
  busy?: boolean;
  confirmLabel: string;
  cancelLabel: string;
  danger?: boolean;
  confirmDisabled?: boolean;
}
/** The two buttons of a confirm. When `danger`, focus starts on Cancel: Enter right after opening must not delete. */
export function ConfirmFooter({ onCancel, onConfirm, busy, confirmLabel, cancelLabel, danger, confirmDisabled }: ConfirmFooterProps) {
  return (
    <>
      <Button variant="ghost" onClick={onCancel} data-autofocus={danger ? true : undefined}>
        {cancelLabel}
      </Button>
      <Button variant={danger ? 'danger' : 'primary'} loading={busy} disabled={confirmDisabled} onClick={onConfirm} data-autofocus={danger ? undefined : true}>
        {confirmLabel}
      </Button>
    </>
  );
}

export function ConfirmDialog({ open, onClose, onConfirm, title, description, confirmLabel = 'Confirm', cancelLabel = 'Cancel', danger, confirmDisabled, children }: ConfirmDialogProps) {
  const [busy, setBusy] = useState(false);
  const go = async () => {
    setBusy(true);
    try {
      await onConfirm();
      onClose();
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={title}
      description={description}
      width={440}
      footer={
        <ConfirmFooter
          onCancel={onClose}
          onConfirm={go}
          busy={busy}
          confirmLabel={confirmLabel}
          cancelLabel={cancelLabel}
          danger={danger}
          confirmDisabled={confirmDisabled}
        />
      }
    >
      {children}
    </Dialog>
  );
}

/* ---------------- useConfirm ---------------- */
export interface ConfirmOptions {
  title: ReactNode;
  description?: ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
  /** Extra content under the description (a callout, a summary of what goes). */
  body?: ReactNode;
}
export type ConfirmFn = (opts: ConfirmOptions) => Promise<boolean>;
const ConfirmCtx = createContext<ConfirmFn | null>(null);

/**
 * Hosts the dialog `useConfirm()` opens. `ToastProvider` mounts one, so apps that have toasts have this too; mount
 * it yourself only where there is no `ToastProvider`.
 */
export interface ConfirmStore {
  ask: ConfirmFn;
  /** Answer the open question (no-op when none is open). */
  answer: (ok: boolean) => void;
  /** The open question, or null. */
  current: () => ConfirmOptions | null;
  subscribe: (fn: () => void) => () => void;
}
/** One question at a time; a new question answers the one still open with "no". */
export function createConfirmStore(): ConfirmStore {
  let open: { opts: ConfirmOptions; resolve: (ok: boolean) => void } | null = null;
  const listeners = new Set<() => void>();
  const emit = () => { for (const fn of [...listeners]) fn(); };
  return {
    ask: (opts) =>
      new Promise<boolean>((resolve) => {
        open?.resolve(false);
        open = { opts, resolve };
        emit();
      }),
    answer(ok) {
      const was = open;
      if (!was) return;
      open = null;
      was.resolve(ok);
      emit();
    },
    current: () => open?.opts ?? null,
    subscribe(fn) {
      listeners.add(fn);
      return () => { listeners.delete(fn); };
    },
  };
}

/**
 * Hosts the dialog `useConfirm()` opens. `ToastProvider` mounts one, so apps that have toasts have this too; mount
 * it yourself only where there is no `ToastProvider`.
 */
export function ConfirmProvider({ children }: { children: ReactNode }) {
  const [store] = useState(createConfirmStore);
  const current = useSyncExternalStore(store.subscribe, store.current, store.current);
  // Keep the last text while the dialog animates out.
  const shown = useRef<ConfirmOptions | null>(null);
  if (current) shown.current = current;
  const req = shown.current;
  useEffect(() => () => store.answer(false), [store]);
  return (
    <ConfirmCtx.Provider value={store.ask}>
      {children}
      <ConfirmDialog
        open={current != null}
        onClose={() => store.answer(false)}
        onConfirm={() => store.answer(true)}
        title={req?.title ?? ''}
        description={req?.description}
        confirmLabel={req?.confirmLabel}
        cancelLabel={req?.cancelLabel}
        danger={req?.danger}
      >
        {req?.body}
      </ConfirmDialog>
    </ConfirmCtx.Provider>
  );
}

const noProvider: ConfirmFn = () => {
  if (typeof console !== 'undefined') console.error('useConfirm needs a <ConfirmProvider> (or <ToastProvider>) above it');
  return Promise.resolve(false);
};

/**
 * Ask before an action, in one line: `if (await confirm({ title: 'Delete this?', danger: true })) remove();`.
 * Resolves true on confirm, false on Cancel, Escape or the backdrop. Use instead of `window.confirm`.
 */
export function useConfirm(): ConfirmFn {
  return useContext(ConfirmCtx) ?? noProvider;
}

export interface DrawerProps {
  open: boolean;
  onClose: () => void;
  title?: ReactNode;
  children?: ReactNode;
  footer?: ReactNode;
  side?: 'right' | 'left';
  width?: number;
  className?: string;
  /** Accessible name when there is no visible `title`. */
  label?: string;
}
export function Drawer({ open, onClose, title, children, footer, side = 'right', width, className, label }: DrawerProps) {
  const ref = useRef<HTMLDivElement>(null);
  const reduce = useReducedMotionConfig();
  const titleId = useId();
  useModal(open, onClose, ref);
  if (typeof document === 'undefined') return null;
  const off = side === 'right' ? '100%' : '-100%';
  return createPortal(
    <AnimatePresence>
      {open && (
        <>
          <motion.div key="o" className="mp-overlay mp-overlay--drawer" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.2 }} onClick={onClose} />
          <motion.aside
            key="d"
            ref={ref}
            role="dialog"
            aria-modal="true"
            aria-labelledby={title ? titleId : undefined}
            aria-label={title ? undefined : (label ?? 'Panel')}
            tabIndex={-1}
            className={clsx('mp-drawer', `mp-drawer--${side}`, className)}
            style={width ? ({ '--_w': `${width}px` } as CSSProperties) : undefined}
            initial={reduce ? { opacity: 0 } : { x: off }}
            animate={reduce ? { opacity: 1 } : { x: 0 }}
            exit={reduce ? { opacity: 0 } : { x: off }}
            transition={{ type: 'spring', stiffness: 380, damping: 38 }}
          >
            <div className="mp-drawer__head">
              {title ? (
                <h2 className="mp-drawer__title" id={titleId}>
                  {title}
                </h2>
              ) : (
                <span className="mp-drawer__title" />
              )}
              <IconButton label="Close" onClick={onClose} size="sm">
                <X size={16} />
              </IconButton>
            </div>
            <div className="mp-drawer__body">{children}</div>
            {footer && <div className="mp-drawer__foot">{footer}</div>}
          </motion.aside>
        </>
      )}
    </AnimatePresence>,
    document.body,
  );
}

/* ---------------- Tooltip ---------------- */
export interface TooltipProps {
  content: ReactNode;
  children: ReactElement;
  side?: 'top' | 'bottom';
  delay?: number;
}
/** Hover and focus tooltip. The child must accept mouse and focus handlers (any DOM element does). */
export function Tooltip({ content, children, side = 'top', delay = 250 }: TooltipProps) {
  const [pos, setPos] = useState<{ x: number; y: number } | null>(null);
  const tipRef = useRef<HTMLDivElement>(null);
  const timer = useRef<number>(0);
  const id = useId();
  const show = (el: HTMLElement) => {
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => {
      const r = el.getBoundingClientRect();
      setPos({ x: r.left + r.width / 2, y: side === 'top' ? r.top - 8 : r.bottom + 8 });
    }, delay);
  };
  const hide = () => {
    window.clearTimeout(timer.current);
    setPos(null);
  };
  useEffect(() => () => window.clearTimeout(timer.current), []);
  // Escape dismisses a visible tooltip without moving focus (WCAG 1.4.13).
  const shown = pos != null;
  useEffect(() => {
    if (!shown) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setPos(null);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [shown]);
  useLayoutEffect(() => {
    const t = tipRef.current;
    if (!t || !pos) return;
    const w = t.offsetWidth;
    const h = t.offsetHeight;
    const x = Math.max(8, Math.min(window.innerWidth - w - 8, pos.x - w / 2));
    const y = side === 'top' ? Math.max(8, pos.y - h) : Math.min(window.innerHeight - h - 8, pos.y);
    t.style.left = `${x}px`;
    t.style.top = `${y}px`;
    t.style.visibility = 'visible';
  }, [pos, side]);
  if (!isValidElement(children) || content == null || content === '') return children;
  const child = children as ReactElement<Record<string, unknown>>;
  const p = child.props;
  const call = (name: string, e: unknown) => {
    const fn = p[name];
    if (typeof fn === 'function') (fn as (e: unknown) => void)(e);
  };
  return (
    <>
      {cloneElement(child, {
        'aria-describedby': pos ? id : (p['aria-describedby'] as string | undefined),
        onMouseEnter: (e: React.MouseEvent<HTMLElement>) => { call('onMouseEnter', e); show(e.currentTarget); },
        onMouseLeave: (e: React.MouseEvent<HTMLElement>) => { call('onMouseLeave', e); hide(); },
        onFocus: (e: React.FocusEvent<HTMLElement>) => { call('onFocus', e); show(e.currentTarget); },
        onBlur: (e: React.FocusEvent<HTMLElement>) => { call('onBlur', e); hide(); },
      })}
      {pos &&
        createPortal(
          <div ref={tipRef} id={id} role="tooltip" className="mp-tip" style={{ visibility: 'hidden', left: 0, top: 0 }}>
            {content}
          </div>,
          document.body,
        )}
    </>
  );
}

/* ---------------- Menu ---------------- */
const ITEM_SELECTOR = '[role="menuitem"]:not(:disabled), [role="menuitemradio"]:not(:disabled)';
/**
 * Typeahead for a list of labels: the index of the next label after `from` (wrapping) that starts with `typed`.
 * A single letter typed again moves on from the current item; a longer prefix may stay on it. -1 when none.
 */
export function nextByPrefix(labels: readonly string[], typed: string, from: number): number {
  const q = typed.trim().toLowerCase();
  if (!q || labels.length === 0) return -1;
  const same = q.length > 1 && q.split('').every((ch) => ch === q[0]);
  const needle = same ? q[0]! : q;
  const start = needle.length === 1 ? from + 1 : Math.max(from, 0);
  for (let step = 0; step < labels.length; step++) {
    const at = (start + step + labels.length) % labels.length;
    if ((labels[at] ?? '').trim().toLowerCase().startsWith(needle)) return at;
  }
  return -1;
}

/** A menu hint longer than a shortcut or a word or two: shown on its own line under the label. */
function longHint(hint: ReactNode): boolean {
  return typeof hint === 'string' && hint.length > 16;
}

export interface MenuItem {
  id: string;
  label: ReactNode;
  icon?: ReactNode;
  danger?: boolean;
  disabled?: boolean;
  onSelect?: () => void;
  hint?: ReactNode;
  /** A second, smaller line under the label. */
  detail?: ReactNode;
  /** A choice of one (role menuitemradio): true marks the current one with a check. */
  checked?: boolean;
  testId?: string;
}
export type MenuEntry = MenuItem | { separator: true } | { heading: string };
export interface MenuProps {
  trigger: ReactElement;
  items: readonly MenuEntry[];
  align?: 'start' | 'end';
  label?: string;
  /** A tooltip on the trigger (a `Tooltip` around the trigger would not get the menu's ref and handlers). */
  tooltip?: ReactNode;
  className?: string;
}
/**
 * Dropdown menu anchored to its trigger. On the trigger: Enter, Space, Down and Up open it (Up on the last item).
 * Inside: Down and Up move (wrapping), Home and End jump, a letter jumps to the next item that starts with it,
 * Enter or Space selects, Escape or Tab closes and returns focus to the trigger.
 */
export function Menu({ trigger, items, align = 'end', label, tooltip, className }: MenuProps) {
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLElement | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  /** Which item gets focus when the menu opens. */
  const startAt = useRef<'first' | 'last'>('first');
  const typed = useRef({ text: '', at: 0 });
  const close = useCallback(() => {
    setOpen(false);
    anchor.current?.focus();
  }, []);
  useLayoutEffect(() => {
    const m = menuRef.current;
    const a = anchor.current;
    if (!open || !m || !a) return;
    const r = a.getBoundingClientRect();
    const w = m.offsetWidth;
    const h = m.offsetHeight;
    let x = align === 'end' ? r.right - w : r.left;
    x = Math.max(8, Math.min(window.innerWidth - w - 8, x));
    let y = r.bottom + 6;
    if (y + h > window.innerHeight - 8) y = Math.max(8, r.top - h - 6);
    m.style.left = `${x}px`;
    m.style.top = `${y}px`;
    const enabled = m.querySelectorAll<HTMLElement>(ITEM_SELECTOR);
    const checked = m.querySelector<HTMLElement>('[aria-checked="true"]:not(:disabled)');
    (startAt.current === 'last' ? enabled[enabled.length - 1] : (checked ?? enabled[0]))?.focus();
    startAt.current = 'first';
  }, [open, align]);
  useEffect(() => {
    if (!open) return;
    const layer = pushLayer();
    return () => popLayer(layer);
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!menuRef.current?.contains(e.target as Node) && !anchor.current?.contains(e.target as Node)) setOpen(false);
    };
    const onResize = () => setOpen(false);
    // The menu is position: fixed: a scroll of the page (or any scroller around the trigger) would leave it floating
    // away from its trigger, so it closes. Scrolling inside the menu itself does not (UI-38).
    const onScroll = (e: Event) => {
      if (!menuRef.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    window.addEventListener('resize', onResize);
    window.addEventListener('scroll', onScroll, true);
    return () => {
      document.removeEventListener('mousedown', onDown);
      window.removeEventListener('resize', onResize);
      window.removeEventListener('scroll', onScroll, true);
    };
  }, [open]);
  const onKey = (e: React.KeyboardEvent) => {
    const list = Array.from(menuRef.current?.querySelectorAll<HTMLElement>(ITEM_SELECTOR) ?? []);
    const i = list.indexOf(document.activeElement as HTMLElement);
    if (e.key === 'ArrowDown') { e.preventDefault(); list[(i + 1) % list.length]?.focus(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); list[(i - 1 + list.length) % list.length]?.focus(); }
    else if (e.key === 'Home') { e.preventDefault(); list[0]?.focus(); }
    else if (e.key === 'End') { e.preventDefault(); list[list.length - 1]?.focus(); }
    else if (e.key === 'Escape' || e.key === 'Tab') { e.preventDefault(); e.stopPropagation(); close(); }
    else if (e.key.length === 1 && e.key !== ' ' && !e.ctrlKey && !e.metaKey && !e.altKey) {
      // Typeahead: letters typed within half a second build a prefix; a single repeated letter cycles.
      const now = Date.now();
      typed.current = { text: now - typed.current.at < 500 ? typed.current.text + e.key.toLowerCase() : e.key.toLowerCase(), at: now };
      const hit = nextByPrefix(list.map((n) => n.textContent ?? ''), typed.current.text, i);
      if (hit >= 0) { e.preventDefault(); list[hit]?.focus(); }
    }
  };
  const t = trigger as ReactElement<Record<string, unknown>>;
  const anchored = cloneElement(t, {
        ref: (el: HTMLElement | null) => { anchor.current = el; },
        'aria-haspopup': 'menu',
        'aria-expanded': open,
        onClick: (e: React.MouseEvent) => {
          e.stopPropagation();
          const fn = t.props.onClick;
          if (typeof fn === 'function') (fn as (e: unknown) => void)(e);
          setOpen((o) => !o);
        },
        onKeyDown: (e: React.KeyboardEvent) => {
          const fn = t.props.onKeyDown;
          if (typeof fn === 'function') (fn as (e: unknown) => void)(e);
          if (!open && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
            e.preventDefault();
            startAt.current = e.key === 'ArrowUp' ? 'last' : 'first';
            setOpen(true);
          }
        },
      });
  return (
    <>
      {tooltip ? <Tooltip content={tooltip}>{anchored}</Tooltip> : anchored}
      {open &&
        createPortal(
          <div ref={menuRef} className={clsx('mp-menu', className)} role="menu" aria-label={label} onKeyDown={onKey} onClick={(e) => e.stopPropagation()}>
            {items.map((it, i) =>
              'separator' in it ? (
                <div key={i} className="mp-menu__sep" role="separator" />
              ) : 'heading' in it ? (
                <div key={i} className="mp-menu__label" role="presentation">{it.heading}</div>
              ) : (
                <button
                  key={it.id}
                  type="button"
                  role={it.checked === undefined ? 'menuitem' : 'menuitemradio'}
                  aria-checked={it.checked}
                  disabled={it.disabled}
                  className={clsx('mp-menu__item', it.danger && 'mp-menu__item--danger')}
                  data-testid={it.testId}
                  onClick={() => { close(); it.onSelect?.(); }}
                >
                  {it.icon}
                  <span className="mp-grow mp-menu__text">
                    {it.label}
                    {it.detail != null && <small className="mp-menu__detail">{it.detail}</small>}
                    {/* A sentence of a hint goes under the label; a short one (a shortcut) stays on the right. */}
                    {it.hint && longHint(it.hint) && <small className="mp-menu__detail">{it.hint}</small>}
                  </span>
                  {it.hint && !longHint(it.hint) && <span className="mp-muted mp-menu__hint">{it.hint}</span>}
                  {it.checked && <Check size={14} aria-hidden className="mp-menu__check" />}
                </button>
              ),
            )}
          </div>,
          document.body,
        )}
    </>
  );
}

/* ---------------- Toasts ---------------- */
export interface ToastOptions {
  title: ReactNode;
  description?: ReactNode;
  tone?: 'info' | 'ok' | 'warn' | 'danger';
  /** ms; 0 keeps it until dismissed. */
  duration?: number;
  action?: { label: string; onClick: () => void };
}
interface ToastItem extends ToastOptions {
  id: number;
}
interface ToastApi {
  toast: (t: ToastOptions | string) => number;
  dismiss: (id: number) => void;
  ok: (title: ReactNode, description?: ReactNode) => number;
  error: (title: ReactNode, description?: ReactNode) => number;
}
const ToastCtx = createContext<ToastApi | null>(null);
const TOAST_ICONS = { info: Info, ok: CheckCircle2, warn: AlertTriangle, danger: XCircle } as const;

/** How long a toast stays (ms; 0 = until dismissed). Danger toasts stay longer: they usually need reading twice. */
export function toastDuration(t: Pick<ToastOptions, 'duration' | 'tone'>): number {
  return t.duration ?? (t.tone === 'danger' ? 8000 : 4500);
}

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([]);
  const seq = useRef(0);
  const reduce = useReducedMotionConfig();
  const timers = useRef(new Map<number, number>());
  /** Toasts the pointer or the keyboard focus is on: their countdown waits (WCAG 2.2.1), and restarts on leaving. */
  const [held, setHeld] = useState<ReadonlySet<number>>(() => new Set());
  const dismiss = useCallback((id: number) => {
    window.clearTimeout(timers.current.get(id));
    timers.current.delete(id);
    setItems((l) => l.filter((t) => t.id !== id));
    setHeld((h) => {
      if (!h.has(id)) return h;
      const next = new Set(h);
      next.delete(id);
      return next;
    });
  }, []);
  const arm = useCallback(
    (id: number, ms: number) => {
      window.clearTimeout(timers.current.get(id));
      if (ms > 0) timers.current.set(id, window.setTimeout(() => dismiss(id), ms));
    },
    [dismiss],
  );
  const hold = (id: number): void => {
    window.clearTimeout(timers.current.get(id));
    timers.current.delete(id);
    setHeld((h) => (h.has(id) ? h : new Set(h).add(id)));
  };
  const release = (id: number, ms: number): void => {
    setHeld((h) => {
      if (!h.has(id)) return h;
      const next = new Set(h);
      next.delete(id);
      return next;
    });
    arm(id, ms);
  };
  useEffect(() => {
    const all = timers.current;
    return () => {
      for (const t of all.values()) window.clearTimeout(t);
    };
  }, []);
  const api = useMemo<ToastApi>(() => {
    const toast = (t: ToastOptions | string) => {
      const id = ++seq.current;
      const item: ToastItem = { id, ...(typeof t === 'string' ? { title: t } : t) };
      setItems((l) => {
        for (const old of l.slice(0, -3)) {
          window.clearTimeout(timers.current.get(old.id));
          timers.current.delete(old.id);
        }
        return [...l.slice(-3), item];
      });
      arm(id, toastDuration(item));
      return id;
    };
    return {
      toast,
      dismiss,
      ok: (title, description) => toast({ title, description, tone: 'ok' }),
      error: (title, description) => toast({ title, description, tone: 'danger' }),
    };
  }, [dismiss, arm]);
  return (
    <ToastCtx.Provider value={api}>
      <ConfirmProvider>{children}</ConfirmProvider>
      {typeof document !== 'undefined' &&
        createPortal(
          // The region is the live region (it is in the page before any toast, which is what screen readers need);
          // a danger toast is an alert of its own, announced at once. Other toasts carry no role, so nothing is read twice.
          <div className="mp-toasts" role="region" aria-label="Notifications" aria-live="polite" aria-relevant="additions text">
            <AnimatePresence initial={false}>
              {items.map((t) => {
                const Icon = TOAST_ICONS[t.tone ?? 'info'];
                const d = toastDuration(t);
                const paused = held.has(t.id);
                return (
                  <motion.div
                    key={t.id}
                    layout={!reduce}
                    className={clsx('mp-toast', `mp-toast--${t.tone ?? 'info'}`)}
                    role={t.tone === 'danger' ? 'alert' : undefined}
                    aria-atomic="true"
                    onMouseEnter={() => hold(t.id)}
                    onMouseLeave={() => release(t.id, d)}
                    onFocus={() => hold(t.id)}
                    onBlur={(e) => {
                      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) release(t.id, d);
                    }}
                    initial={reduce ? { opacity: 0 } : { opacity: 0, y: 24, scale: 0.94 }}
                    animate={{ opacity: 1, y: 0, scale: 1 }}
                    exit={reduce ? { opacity: 0 } : { opacity: 0, x: 60, scale: 0.96 }}
                    transition={{ type: 'spring', stiffness: 440, damping: 34 }}
                  >
                    <Icon size={18} className="mp-toast__icon" aria-hidden />
                    <div className="mp-grow">
                      <div className="mp-toast__title">{t.title}</div>
                      {t.description && <div className="mp-toast__desc">{t.description}</div>}
                    </div>
                    {t.action && (
                      <Button size="sm" onClick={() => { t.action?.onClick(); dismiss(t.id); }}>
                        {t.action.label}
                      </Button>
                    )}
                    <IconButton label="Dismiss" size="sm" onClick={() => dismiss(t.id)}>
                      <X size={14} />
                    </IconButton>
                    {d > 0 && !paused && <span className="mp-toast__bar" style={{ animationDuration: `${d}ms` }} aria-hidden />}
                  </motion.div>
                );
              })}
            </AnimatePresence>
          </div>,
          document.body,
        )}
    </ToastCtx.Provider>
  );
}

export function useToast(): ToastApi {
  const ctx = useContext(ToastCtx);
  if (!ctx) throw new Error('useToast must be used inside <ToastProvider>');
  return ctx;
}

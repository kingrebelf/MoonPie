import {
  cloneElement,
  forwardRef,
  isValidElement,
  useId,
  useState,
  type ButtonHTMLAttributes,
  type CSSProperties,
  type HTMLAttributes,
  type InputHTMLAttributes,
  type KeyboardEvent,
  type ReactElement,
  type ReactNode,
  type SelectHTMLAttributes,
  type TextareaHTMLAttributes,
} from 'react';
import clsx from 'clsx';
import { motion } from 'motion/react';
import { AlertTriangle, Check, CheckCircle2, Info, Loader2, X, XCircle } from 'lucide-react';
import { IconTile, type IconLike } from '../visual/IconTile';
import { toneStyle, type ToneValue } from '../visual/tones';

export type Tone = 'neutral' | 'ok' | 'warn' | 'danger' | 'info' | 'accent' | 'gold';
export type Size = 'sm' | 'md' | 'lg';

/* ---------------- Button ---------------- */
export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: 'default' | 'primary' | 'gold' | 'ghost' | 'outline' | 'danger';
  size?: Size;
  icon?: ReactNode;
  iconRight?: ReactNode;
  loading?: boolean;
  block?: boolean;
  active?: boolean;
}

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { variant = 'default', size = 'md', icon, iconRight, loading, block, active, className, children, disabled, type, ...rest },
  ref,
) {
  return (
    <button
      ref={ref}
      type={type ?? 'button'}
      className={clsx(
        'mp-btn',
        variant !== 'default' && `mp-btn--${variant}`,
        size !== 'md' && `mp-btn--${size}`,
        block && 'mp-btn--block',
        children == null && 'mp-btn--icon',
        className,
      )}
      data-active={active || undefined}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      {...rest}
    >
      {loading ? <Loader2 size={size === 'sm' ? 14 : 16} className="mp-btn__spin" aria-hidden /> : icon}
      {children}
      {iconRight}
    </button>
  );
});

export interface IconButtonProps extends Omit<ButtonProps, 'children' | 'icon'> {
  label: string;
  children: ReactNode;
}
/** Square icon-only button; `label` becomes the accessible name and native tooltip. */
export const IconButton = forwardRef<HTMLButtonElement, IconButtonProps>(function IconButton(
  { label, children, variant = 'ghost', ...rest },
  ref,
) {
  return <Button ref={ref} variant={variant} aria-label={label} title={label} icon={children} {...rest} />;
});

/* ---------------- Field + inputs ---------------- */
export interface FieldProps {
  label?: ReactNode;
  hint?: ReactNode;
  error?: ReactNode;
  optional?: boolean;
  htmlFor?: string;
  className?: string;
  children: ReactNode;
  action?: ReactNode;
}
const isControl = (type: unknown): boolean => type === 'input' || type === 'textarea' || type === 'select' || type === Input || type === Textarea || type === Select;

/**
 * A labelled control. When `children` is one element, the field wires it up: the label points at it (the control
 * gets an id unless it has one or `htmlFor` names another), and the hint or error is its description
 * (`aria-describedby`; an error also sets `aria-invalid`). Several children, or a control that ignores those
 * props, keep working as before: pass `htmlFor` and the control's own id.
 */
export function Field({ label, hint, error, optional, htmlFor, className, children, action }: FieldProps) {
  const auto = useId();
  const noteId = `${auto}-note`;
  const hasNote = Boolean(error) || Boolean(hint);
  let control = children;
  let labelFor = htmlFor;
  if (isValidElement(children) && typeof children.type !== 'symbol') {
    const child = children as ReactElement<Record<string, unknown>>;
    const props = child.props;
    const id = htmlFor ?? (typeof props.id === 'string' ? props.id : `${auto}-control`);
    labelFor = id;
    const described = [typeof props['aria-describedby'] === 'string' ? props['aria-describedby'] : null, hasNote ? noteId : null].filter(Boolean).join(' ');
    control = cloneElement(child, {
      ...(htmlFor === undefined && props.id === undefined ? { id } : {}),
      ...(described ? { 'aria-describedby': described } : {}),
      // `aria-invalid` only where it means something: a form control (a wrapper <div> would just carry a stray attribute).
      ...(error && isControl(child.type) && props['aria-invalid'] === undefined && props.invalid === undefined ? { 'aria-invalid': true } : {}),
    });
  }
  return (
    <div className={clsx('mp-field', className)}>
      {label != null && (
        <label className="mp-field__label" htmlFor={labelFor}>
          <span>
            {label} {optional && <span className="mp-field__opt">optional</span>}
          </span>
          {action}
        </label>
      )}
      {control}
      {error ? (
        <span className="mp-field__error" role="alert" id={noteId}>
          {error}
        </span>
      ) : hint ? (
        <span className="mp-field__hint" id={noteId}>{hint}</span>
      ) : null}
    </div>
  );
}

export interface InputProps extends Omit<InputHTMLAttributes<HTMLInputElement>, 'size' | 'prefix'> {
  size?: Size;
  prefix?: ReactNode;
  suffix?: ReactNode;
  invalid?: boolean;
}
export const Input = forwardRef<HTMLInputElement, InputProps>(function Input(
  { size = 'md', prefix, suffix, invalid, className, ...rest },
  ref,
) {
  const input = (
    <input
      ref={ref}
      className={clsx('mp-input', size !== 'md' && `mp-input--${size}`, !prefix && !suffix && className)}
      aria-invalid={invalid || undefined}
      {...rest}
    />
  );
  if (!prefix && !suffix) return input;
  return (
    <div className={clsx('mp-inputwrap', size !== 'md' && `mp-inputwrap--${size}`, className)}>
      {prefix}
      {input}
      {suffix}
    </div>
  );
});

export interface TextareaProps extends TextareaHTMLAttributes<HTMLTextAreaElement> {
  invalid?: boolean;
}
export const Textarea = forwardRef<HTMLTextAreaElement, TextareaProps>(function Textarea({ invalid, className, ...rest }, ref) {
  return <textarea ref={ref} className={clsx('mp-textarea', className)} aria-invalid={invalid || undefined} {...rest} />;
});

export interface SelectOption<T extends string = string> {
  value: T;
  label: string;
  disabled?: boolean;
}
export interface SelectProps<T extends string = string> extends Omit<SelectHTMLAttributes<HTMLSelectElement>, 'onChange' | 'value' | 'size'> {
  value: T;
  onChange: (value: T) => void;
  options: readonly SelectOption<T>[] | readonly T[];
  size?: 'sm' | 'md';
}
export function Select<T extends string = string>({ value, onChange, options, size = 'md', className, ...rest }: SelectProps<T>) {
  return (
    <select
      className={clsx('mp-select', size === 'sm' && 'mp-select--sm', className)}
      value={value}
      onChange={(e) => onChange(e.target.value as T)}
      {...rest}
    >
      {options.map((o) => {
        const opt = typeof o === 'string' ? { value: o, label: o as string } : o;
        return (
          <option key={opt.value} value={opt.value} disabled={'disabled' in opt ? opt.disabled : undefined}>
            {opt.label}
          </option>
        );
      })}
    </select>
  );
}

export interface SwitchProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label?: ReactNode;
  description?: ReactNode;
  disabled?: boolean;
  className?: string;
  'aria-label'?: string;
}
export function Switch({ checked, onChange, label, description, disabled, className, ...rest }: SwitchProps) {
  return (
    <label className={clsx('mp-switch', className)}>
      <input type="checkbox" role="switch" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} aria-label={rest['aria-label']} />
      <span className="mp-switch__track" aria-hidden>
        <span className="mp-switch__thumb" />
      </span>
      {(label || description) && (
        <span className="mp-grow">
          {label && <span className="mp-switch__label">{label}</span>}
          {description && <span className="mp-switch__desc">{description}</span>}
        </span>
      )}
    </label>
  );
}

export interface CheckboxProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label?: ReactNode;
  disabled?: boolean;
  className?: string;
  /** The name of the box when there is no visible `label`. */
  'aria-label'?: string;
}
export function Checkbox({ checked, onChange, label, disabled, className, ...rest }: CheckboxProps) {
  return (
    <label className={clsx('mp-check', className)}>
      <input type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} aria-label={rest['aria-label']} />
      <span className="mp-check__box" aria-hidden>
        <Check size={13} strokeWidth={3} />
      </span>
      {label && <span>{label}</span>}
    </label>
  );
}

export interface SliderProps {
  value: number;
  onChange: (value: number) => void;
  min: number;
  max: number;
  step?: number;
  label?: ReactNode;
  format?: (v: number) => string;
  disabled?: boolean;
  className?: string;
  /** The name of the slider when there is no visible `label`. */
  'aria-label'?: string;
}
export function Slider({ value, onChange, min, max, step = 1, label, format, disabled, className, ...rest }: SliderProps) {
  const id = useId();
  const pct = max === min ? 0 : ((value - min) / (max - min)) * 100;
  return (
    <div className={clsx('mp-slider', className)}>
      {label != null && (
        <div className="mp-slider__head">
          <label htmlFor={id}>{label}</label>
          <span className="mp-slider__val">{format ? format(value) : value}</span>
        </div>
      )}
      <input
        id={id}
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        disabled={disabled}
        style={{ '--_p': `${pct}%` } as CSSProperties}
        onChange={(e) => onChange(Number(e.target.value))}
        aria-valuetext={format ? format(value) : undefined}
        aria-label={label == null ? rest['aria-label'] : undefined}
      />
    </div>
  );
}

export interface SegmentedOption<T extends string> {
  value: T;
  label: ReactNode;
  icon?: ReactNode;
  title?: string;
}
export interface SegmentedProps<T extends string> {
  value: T;
  onChange: (value: T) => void;
  options: readonly SegmentedOption<T>[];
  size?: 'sm' | 'md';
  'aria-label'?: string;
  className?: string;
}
/** Radio group drawn as a segmented control with a sliding pill. */
export function Segmented<T extends string>({ value, onChange, options, size = 'md', className, ...rest }: SegmentedProps<T>) {
  const id = useId();
  // Radio-group keyboard model: one tab stop (the checked item), arrows move and select, Home/End jump.
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const n = options.length;
    if (!n) return;
    const i = Math.max(0, options.findIndex((o) => o.value === value));
    let j = -1;
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') j = (i + 1) % n;
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') j = (i - 1 + n) % n;
    else if (e.key === 'Home') j = 0;
    else if (e.key === 'End') j = n - 1;
    const next = options[j];
    if (!next) return;
    e.preventDefault();
    if (next.value !== value) onChange(next.value);
    e.currentTarget.querySelectorAll<HTMLElement>('[role="radio"]')[j]?.focus();
  };
  const hasChecked = options.some((o) => o.value === value);
  return (
    <div className={clsx('mp-seg', size === 'sm' && 'mp-seg--sm', className)} role="radiogroup" aria-label={rest['aria-label']} onKeyDown={onKey}>
      {options.map((o, i) => (
        <button
          key={o.value}
          type="button"
          role="radio"
          aria-checked={o.value === value}
          tabIndex={o.value === value || (!hasChecked && i === 0) ? 0 : -1}
          title={o.title}
          className="mp-seg__item"
          onClick={() => onChange(o.value)}
        >
          {o.value === value && (
            <motion.span layoutId={`seg-${id}`} className="mp-seg__pill" transition={{ type: 'spring', stiffness: 520, damping: 40 }} />
          )}
          {o.icon}
          {o.label}
        </button>
      ))}
    </div>
  );
}

export interface ChipInputProps {
  value: string[];
  onChange: (value: string[]) => void;
  placeholder?: string;
  validate?: (v: string) => boolean;
  suggestions?: readonly string[];
  'aria-label'?: string;
}
/** Free-text list editor (CIDRs, hostnames, model ids). Enter, comma or blur commits a chip. */
export function ChipInput({ value, onChange, placeholder, validate, suggestions, ...rest }: ChipInputProps) {
  const [draft, setDraft] = useState('');
  const listId = useId();
  const commit = () => {
    const v = draft.trim().replace(/,$/, '');
    if (!v) return;
    if (validate && !validate(v)) return;
    if (!value.includes(v)) onChange([...value, v]);
    setDraft('');
  };
  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter' || e.key === ',') {
      e.preventDefault();
      commit();
    } else if (e.key === 'Backspace' && !draft && value.length) {
      onChange(value.slice(0, -1));
    }
  };
  return (
    <div className="mp-chips">
      {value.map((v) => (
        <span key={v} className="mp-chip">
          {v}
          <button type="button" aria-label={`Remove ${v}`} onClick={() => onChange(value.filter((x) => x !== v))}>
            <X size={11} />
          </button>
        </span>
      ))}
      <input
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={onKey}
        onBlur={commit}
        placeholder={value.length ? '' : placeholder}
        list={suggestions ? listId : undefined}
        aria-label={rest['aria-label'] ?? placeholder}
      />
      {suggestions && (
        <datalist id={listId}>
          {suggestions.filter((s) => !value.includes(s)).map((s) => (
            <option key={s} value={s} />
          ))}
        </datalist>
      )}
    </div>
  );
}

/* ---------------- Badge, status ---------------- */
export interface BadgeProps extends HTMLAttributes<HTMLSpanElement> {
  tone?: Tone;
  size?: 'sm' | 'md';
  outline?: boolean;
  dot?: boolean;
  pulse?: boolean;
  icon?: ReactNode;
}
export function Badge({ tone = 'neutral', size = 'md', outline, dot, pulse, icon, className, children, ...rest }: BadgeProps) {
  return (
    <span className={clsx('mp-badge', tone !== 'neutral' && `mp-badge--${tone}`, size === 'sm' && 'mp-badge--sm', outline && 'mp-badge--outline', className)} {...rest}>
      {dot && <span className={clsx('mp-dot', pulse && 'mp-dot--pulse')} aria-hidden />}
      {icon}
      {children}
    </span>
  );
}

const STATUS_TONES: Record<string, Tone> = {
  ok: 'ok', healthy: 'ok', online: 'ok', ready: 'ok', loaded: 'ok', succeeded: 'ok', done: 'ok', active: 'ok', enabled: 'ok', live: 'ok', home: 'ok', verified: 'ok',
  running: 'accent', busy: 'accent', generating: 'accent', working: 'accent', borrowed: 'info', reading: 'info',
  loading: 'gold', starting: 'gold', switching: 'gold', queued: 'gold', waiting: 'gold', waiting_permission: 'gold', draining: 'gold', stopping: 'gold',
  reconnecting: 'gold', degraded: 'warn', throttled: 'warn', warn: 'warn', legacy: 'warn', expiring: 'warn', downloading: 'info',
  failed: 'danger', error: 'danger', offline: 'danger', down: 'danger', expired: 'danger', revoked: 'danger', denied: 'danger',
  idle: 'neutral', unloaded: 'neutral', off: 'neutral', disabled: 'neutral', cancelled: 'neutral', stopped: 'neutral', paused: 'neutral', external: 'neutral',
};
const PULSING = new Set(['running', 'busy', 'generating', 'working', 'loading', 'starting', 'switching', 'reconnecting', 'live', 'downloading', 'reading']);

export function statusTone(status: string): Tone {
  // Own-property lookup: a status word such as "constructor" must not resolve through Object.prototype.
  return Object.hasOwn(STATUS_TONES, status) ? (STATUS_TONES[status] ?? 'neutral') : 'neutral';
}
export interface StatusPillProps extends Omit<BadgeProps, 'tone' | 'dot' | 'pulse'> {
  status: string;
  label?: ReactNode;
  tone?: Tone;
}
/** A state word with a dot; tone is derived from the state so the same word looks the same everywhere. */
export function StatusPill({ status, label, tone, ...rest }: StatusPillProps) {
  const text = label ?? status.replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase());
  return (
    <Badge tone={tone ?? statusTone(status)} dot pulse={PULSING.has(status)} {...rest}>
      {text}
    </Badge>
  );
}

export function Kbd({ children }: { children: ReactNode }) {
  return <kbd className="mp-kbd">{children}</kbd>;
}

/* ---------------- Card ---------------- */
export interface CardProps extends Omit<HTMLAttributes<HTMLDivElement>, 'title'> {
  variant?: 'glass' | 'flat' | 'inset';
  pad?: boolean;
  interactive?: boolean;
  glow?: boolean;
  title?: ReactNode;
  subtitle?: ReactNode;
  icon?: ReactNode;
  actions?: ReactNode;
  footer?: ReactNode;
}
export const Card = forwardRef<HTMLDivElement, CardProps>(function Card(
  { variant = 'glass', pad, interactive, glow, title, subtitle, icon, actions, footer, className, children, ...rest },
  ref,
) {
  const hasHead = title != null || actions != null;
  return (
    <div
      ref={ref}
      className={clsx('mp-card', variant !== 'glass' && `mp-card--${variant}`, pad && !hasHead && 'mp-card--pad', interactive && 'mp-card--interactive', glow && 'mp-card--glow', className)}
      {...rest}
    >
      {hasHead && (
        <div className="mp-card__head">
          <div className="mp-grow">
            <h4 className="mp-card__title">
              {icon}
              <span className="mp-truncate">{title}</span>
            </h4>
            {subtitle && <div className="mp-card__sub">{subtitle}</div>}
          </div>
          {actions && <div className="mp-row">{actions}</div>}
        </div>
      )}
      {hasHead ? <div className="mp-card__body">{children}</div> : children}
      {footer && <div className="mp-card__foot">{footer}</div>}
    </div>
  );
});

export interface StatProps {
  label: ReactNode;
  value: ReactNode;
  unit?: ReactNode;
  sub?: ReactNode;
  icon?: ReactNode;
  className?: string;
}
export function Stat({ label, value, unit, sub, icon, className }: StatProps) {
  return (
    <div className={clsx('mp-stat', className)}>
      <div className="mp-stat__label">
        {icon}
        {label}
      </div>
      <div className="mp-stat__value">
        {value}
        {unit && <span className="mp-stat__unit">{unit}</span>}
      </div>
      {sub && <div className="mp-stat__sub">{sub}</div>}
    </div>
  );
}

export function Skeleton({ width, height = 14, radius, className, style }: { width?: number | string; height?: number | string; radius?: number; className?: string; style?: CSSProperties }) {
  return <span className={clsx('mp-skel', className)} style={{ width: width ?? '100%', height, borderRadius: radius, ...style }} aria-hidden />;
}

export function Spinner({ size = 18, className }: { size?: number; className?: string }) {
  return <Loader2 size={size} className={clsx('mp-spinner', className)} role="status" aria-label="Loading" />;
}

export function Divider({ className }: { className?: string }) {
  return <hr className={clsx('mp-divider', className)} />;
}

export function Avatar({ name, size = 32 }: { name: string; size?: number }) {
  const initials = name.split(/\s+/).map((p) => p[0]).slice(0, 2).join('').toUpperCase();
  return (
    <span className="mp-avatar" style={{ width: size, height: size, fontSize: size * 0.4 }} aria-hidden>
      {initials}
    </span>
  );
}

export interface MeterProps {
  /** 0..1; omit for indeterminate. */
  value?: number;
  color?: string;
  size?: 'md' | 'lg';
  label?: string;
  className?: string;
}
export function Meter({ value, color, size = 'md', label, className }: MeterProps) {
  const v = value == null ? undefined : Math.max(0, Math.min(1, value));
  return (
    <div
      className={clsx('mp-meter', size === 'lg' && 'mp-meter--lg', v == null && 'mp-meter--indet', className)}
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={v == null ? undefined : Math.round(v * 100)}
    >
      <span className="mp-meter__fill" style={{ ...(color ? ({ '--_c': color } as CSSProperties) : {}), ...(v == null ? {} : { transform: `scaleX(${v})` }) }} />
    </div>
  );
}

const CALLOUT_ICONS = { info: Info, ok: CheckCircle2, warn: AlertTriangle, danger: XCircle, accent: Info } as const;
export interface CalloutProps {
  tone?: 'info' | 'ok' | 'warn' | 'danger' | 'accent';
  title?: ReactNode;
  children?: ReactNode;
  icon?: ReactNode;
  action?: ReactNode;
  className?: string;
}
export function Callout({ tone = 'info', title, children, icon, action, className }: CalloutProps) {
  const Icon = CALLOUT_ICONS[tone];
  return (
    <div className={clsx('mp-callout', tone !== 'info' && `mp-callout--${tone}`, className)} role={tone === 'danger' ? 'alert' : 'note'}>
      {icon ?? <Icon size={17} aria-hidden />}
      <div className="mp-grow">
        {title && <div className="mp-callout__title">{title}</div>}
        {children}
      </div>
      {action}
    </div>
  );
}

export interface EmptyStateProps {
  /** A scene, e.g. `<EmptyScene name="music" />` or `<EmptyMusic />`. */
  illustration?: ReactNode;
  /** Small alternative to a scene (inside cards, side panels): the icon in a large tinted tile with a halo. */
  icon?: IconLike | ReactNode;
  /** Tone of the icon tile and of the glow behind the art. Default violet. */
  tone?: ToneValue;
  title: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
  compact?: boolean;
  artWidth?: number;
  className?: string;
}
export function EmptyState({ illustration, icon, tone, title, description, action, compact, artWidth, className }: EmptyStateProps) {
  return (
    <div className={clsx('mp-empty', compact && 'mp-empty--compact', className)} style={tone ? toneStyle(tone) : undefined}>
      {illustration ? (
        <div className="mp-empty__art" style={artWidth ? ({ '--_art': `${artWidth}px` } as CSSProperties) : undefined}>
          {illustration}
        </div>
      ) : icon != null ? (
        <div className="mp-empty__icon">
          <IconTile icon={icon} tone={tone ?? 'violet'} size={compact ? 'lg' : 'xl'} />
        </div>
      ) : null}
      <h3 className="mp-empty__title">{title}</h3>
      {description && <p className="mp-empty__desc">{description}</p>}
      {action && <div className="mp-empty__action">{action}</div>}
    </div>
  );
}

export function DescriptionList({ items, className }: { items: readonly (readonly [ReactNode, ReactNode])[]; className?: string }) {
  return (
    <dl className={clsx('mp-dl', className)}>
      {items.map(([k, v], i) => (
        <div key={i} style={{ display: 'contents' }}>
          <dt>{k}</dt>
          <dd>{v}</dd>
        </div>
      ))}
    </dl>
  );
}

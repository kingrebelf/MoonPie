/** Small pieces the Training studio's screens share: method tiles, badges, the VRAM bar, the scheduler curve, hints. */
import { useId, type CSSProperties, type ReactNode } from 'react';
import clsx from 'clsx';
import {
  Award, BookOpen, Bot, CircleHelp, CloudDownload, Dices, GraduationCap, Merge, MessagesSquare, Mountain, PenLine, Ruler, Scale, School, Shuffle, Sparkles, Split, Sprout, ThumbsUp, Upload, User, Zap, type LucideIcon,
} from 'lucide-react';
import { DATASET_FORMAT_LABEL, METHOD_INFO, type Dataset, type DatasetFormat, type TrainingMethod } from '@moonpie/shared';
import { Tooltip } from '../components/overlays';
import { IconTile, type IconTileSize } from '../visual/IconTile';
import { toneStyle } from '../visual/tones';
import { HINTS, type HintId } from './hints';
import { METHOD_VISUAL, schedulerCurve, type MethodVisual, type PresetInfo, type PreviewTurn, type Scheduler } from './model';

export const METHOD_ICON: Record<MethodVisual['icon'], LucideIcon> = {
  graduation: GraduationCap, book: BookOpen, scale: Scale, merge: Merge, ruler: Ruler, thumbs: ThumbsUp, dice: Dices, school: School, sprout: Sprout,
};
export const PRESET_ICON: Record<PresetInfo['icon'], LucideIcon> = { zap: Zap, scale: Scale, mountain: Mountain };
export const SOURCE_ICON: Record<Dataset['source'], LucideIcon> = { upload: Upload, huggingface: CloudDownload, synthetic: Sparkles, mix: Shuffle, manual: PenLine, split: Split, chat: MessagesSquare };

/** The method's icon in its tone. */
export function MethodIcon({ method, size = 'md', variant }: { method: TrainingMethod; size?: IconTileSize; variant?: 'soft' | 'solid' }) {
  const v = METHOD_VISUAL[method];
  return <IconTile icon={METHOD_ICON[v.icon]} tone={v.tone} size={size} variant={variant} />;
}

/** A pill with the method's icon and short name. */
export function MethodTag({ method }: { method: TrainingMethod }) {
  const v = METHOD_VISUAL[method];
  const Icon = METHOD_ICON[v.icon];
  return (
    <span className="mp-vtag mp-vtag--sm" style={toneStyle(v.tone)}>
      <Icon size={12} aria-hidden />
      {method === 'distill' ? 'Distil' : method === 'pretrain' ? 'Scratch' : method === 'cpt' ? 'CPT' : method.toUpperCase()}
    </span>
  );
}

const FORMAT_TONE: Record<DatasetFormat, string> = { chat: 'violet', instruction: 'ice', completion: 'ice', text: 'neutral', preference: 'gold', kto: 'rose', prompt_answer: 'mint' };

export function FormatBadge({ format }: { format: DatasetFormat }) {
  return (
    <span className="mp-vtag mp-vtag--sm tr-format" style={toneStyle(FORMAT_TONE[format])}>
      {DATASET_FORMAT_LABEL[format]}
    </span>
  );
}

/** The plain-English help of a knob: an icon with a tooltip (and the same text for screen readers). */
export function HintIcon({ id, text }: { id?: HintId; text?: string }) {
  const content = text ?? (id ? HINTS[id] : '');
  return (
    <Tooltip content={<span className="tr-tip">{content}</span>}>
      <span className="tr-hint" tabIndex={0} role="note" aria-label={content}>
        <CircleHelp size={13} aria-hidden />
      </span>
    </Tooltip>
  );
}

/** A labelled knob: label + help icon on one line, the control, then the hint as small text (`showHint`). */
export function Knob({ label, hint, hintText, children, showHint = true, wide, className, value }: { label: ReactNode; hint?: HintId; hintText?: string; children: ReactNode; showHint?: boolean; wide?: boolean; className?: string; value?: ReactNode }) {
  const text = hintText ?? (hint ? HINTS[hint] : undefined);
  return (
    <div className={clsx('tr-knob', wide && 'tr-knob--wide', className)}>
      <div className="tr-knob__head">
        <span className="tr-knob__label">{label}</span>
        {text && <HintIcon text={text} />}
        {value != null && <span className="tr-knob__value">{value}</span>}
      </div>
      {children}
      {showHint && text && <p className="tr-knob__hint">{text}</p>}
    </div>
  );
}

/** A number box that keeps its own range. */
export function NumberInput({ value, onChange, min, max, step = 1, label, suffix, disabled, testId }: { value: number; onChange: (v: number) => void; min?: number; max?: number; step?: number; label: string; suffix?: string; disabled?: boolean; testId?: string }) {
  const input = (
    <input
      type="number"
      inputMode="decimal"
      className={clsx('mp-input', 'tr-num__input')}
      aria-label={label}
      value={Number.isFinite(value) ? value : ''}
      min={min}
      max={max}
      step={step}
      disabled={disabled}
      data-testid={testId}
      onChange={(e) => {
        const v = Number(e.target.value);
        if (e.target.value === '' || !Number.isFinite(v)) return;
        onChange(Math.min(max ?? Infinity, Math.max(min ?? -Infinity, v)));
      }}
    />
  );
  if (!suffix) return <span className="tr-num">{input}</span>;
  return (
    <span className="tr-num mp-inputwrap">
      {input}
      <span className="tr-num__suffix">{suffix}</span>
    </span>
  );
}

/** Peak memory against the card: green when it fits, amber when close, red when it does not. */
export function VramBar({ need, capacity, label = 'GPU memory' }: { need: number | null; capacity: number; label?: string }) {
  const share = need == null ? 0 : need / capacity;
  const tone = need == null ? 'neutral' : share > 0.95 ? 'danger' : share > 0.8 ? 'warn' : 'ok';
  const pct = Math.min(100, share * 100);
  return (
    <div className={`tr-vram tr-vram--${tone}`} role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={capacity} aria-valuenow={need ?? undefined} aria-valuetext={need == null ? 'unknown' : `${need} of ${capacity} GB`}>
      <div className="tr-vram__head">
        <span>{label}</span>
        <b>{need == null ? '?' : `${need.toFixed(1)} GB`}</b>
        <span className="tr-vram__cap">of {Math.round(capacity)} GB</span>
      </div>
      <div className="tr-vram__track">
        <span className="tr-vram__fill" style={{ width: `${pct}%` }} />
        {[0.25, 0.5, 0.75].map((t) => (
          <span key={t} className="tr-vram__tick" style={{ left: `${t * 100}%` }} />
        ))}
      </div>
      <div className="tr-vram__verdict">{need == null ? 'Pick a base model to see the memory it needs.' : share > 0.95 ? "Doesn't fit" : share > 0.8 ? 'Fits, but tight' : 'Fits comfortably'}</div>
    </div>
  );
}

/** A small drawing of the learning-rate schedule: warmup ramp, then the decay. */
export function SchedulerCurve({ scheduler, warm, width = 160, height = 54, className }: { scheduler: Scheduler; warm: number; width?: number; height?: number; className?: string }) {
  const id = useId().replace(/[^a-zA-Z0-9]/g, '');
  const pts = schedulerCurve(scheduler, warm, 60);
  const pad = 3;
  const x = (p: number) => pad + p * (width - pad * 2);
  const y = (v: number) => pad + (1 - v) * (height - pad * 2);
  const line = pts.map(([p, v], i) => `${i ? 'L' : 'M'}${x(p).toFixed(1)} ${y(v).toFixed(1)}`).join('');
  const area = `${line}L${x(1).toFixed(1)} ${y(0).toFixed(1)}L${x(0).toFixed(1)} ${y(0).toFixed(1)}Z`;
  return (
    <svg className={clsx('tr-sched', className)} viewBox={`0 0 ${width} ${height}`} width={width} height={height} role="img" aria-label={`Learning rate over the run: ${scheduler.replace(/_/g, ' ')}`}>
      <defs>
        <linearGradient id={`${id}f`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="var(--tr-kind, var(--mp-violet))" stopOpacity="0.35" />
          <stop offset="1" stopColor="var(--tr-kind, var(--mp-violet))" stopOpacity="0" />
        </linearGradient>
      </defs>
      {warm > 0 && <rect x={x(0)} y={pad} width={Math.max(0, x(Math.min(0.5, warm)) - x(0))} height={height - pad * 2} className="tr-sched__warm" />}
      <path d={area} fill={`url(#${id}f)`} />
      <path d={line} className="tr-sched__line" />
    </svg>
  );
}

/** One stored row as the trainer will read it, drawn as chat bubbles. */
export function ChatPreview({ turns, empty = 'No rows to preview yet.' }: { turns: PreviewTurn[]; empty?: string }) {
  if (!turns.length) return <p className="tr-muted">{empty}</p>;
  return (
    <ol className="tr-chat" aria-label="How one row looks to the trainer">
      {turns.map((t, i) => (
        <li key={i} className={`tr-chat__turn tr-chat__turn--${t.role}`}>
          <span className="tr-chat__who">
            {t.role === 'user' ? <User size={12} aria-hidden /> : t.role === 'text' ? <BookOpen size={12} aria-hidden /> : t.role === 'answer' ? <Award size={12} aria-hidden /> : <Bot size={12} aria-hidden />}
            {ROLE_LABEL[t.role]}
            {t.tag && <span className={`tr-chat__tag tr-chat__tag--${t.tag}`}>{t.tag === 'good' ? 'thumbs up' : 'thumbs down'}</span>}
          </span>
          <span className="tr-chat__text">{t.content.length > 1200 ? `${t.content.slice(0, 1200)}…` : t.content || <em className="tr-muted">(empty)</em>}</span>
        </li>
      ))}
    </ol>
  );
}

const ROLE_LABEL: Record<PreviewTurn['role'], string> = { system: 'System', user: 'User', assistant: 'Assistant', text: 'Text', chosen: 'Better answer', rejected: 'Worse answer', answer: 'Reference answer' };

/** A row of choice cards (radio semantics). */
export function ChoiceGrid<T extends string>({ value, onChange, options, label, columns, className }: { value: T | null; onChange: (v: T) => void; options: { value: T; title: ReactNode; body?: ReactNode; icon?: ReactNode; badges?: ReactNode; disabled?: boolean; testId?: string }[]; label: string; columns?: number; className?: string }) {
  return (
    <div className={clsx('tr-choices', className)} role="radiogroup" aria-label={label} style={columns ? ({ '--tr-cols': columns } as CSSProperties) : undefined}>
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          role="radio"
          aria-checked={o.value === value}
          disabled={o.disabled}
          className={clsx('tr-choice', o.value === value && 'is-on')}
          onClick={() => onChange(o.value)}
          data-testid={o.testId}
        >
          {o.icon && <span className="tr-choice__icon">{o.icon}</span>}
          <span className="tr-choice__text">
            <span className="tr-choice__title">{o.title}</span>
            {o.body && <span className="tr-choice__body">{o.body}</span>}
            {o.badges && <span className="tr-choice__badges">{o.badges}</span>}
          </span>
        </button>
      ))}
    </div>
  );
}

export const methodLabel = (m: TrainingMethod): string => METHOD_INFO[m].label;

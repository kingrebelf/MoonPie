/**
 * The "When" part of the schedule editor: six ways to say a time, the zone, the limits, and a live preview. Shared by
 * the web UI and the desktop app (`serverLabel`: what the server's zone is called, "Here" for the desktop's local
 * schedules; `local`: the preview is computed by the app itself).
 */
import { useEffect, useId, useMemo, useState } from 'react';
import clsx from 'clsx';
import { AnimatePresence, motion } from 'motion/react';
import { AlertTriangle, CalendarClock, Check, ChevronDown, Clock, Globe2, Plus, ServerCog, X } from 'lucide-react';
import { MONTH_SHORT, WEEKDAY_NAMES, WEEKDAY_SHORT, cronError, formatRunTime, isValidTimeZone, parseHhmm, systemTimeZone } from '@moonpie/shared';
import type { SchedulePreview } from '@moonpie/shared';
import { Button, Field, Input, Segmented, Select, Switch } from '../components/core';
import { Tabs, tabPanelProps } from '../components/data';
import { WHEN_TABS, addTime, nthLabel, soonLocal, toggle } from './editor';
import type { IntervalUnit, MonthlyKind, Nth, TimingState, WhenState, WhenTab } from './editor';
import { formatCountdown } from './format';

// ---------------------------------------------------------------- small controls

/** Monday first, as people read a week. */
const WEEK_ORDER = [1, 2, 3, 4, 5, 6, 0];

export function WeekdayPicker({ value, onChange, label, allowEmpty = true }: { value: number[]; onChange: (days: number[]) => void; label: string; allowEmpty?: boolean }) {
  const all = value.length === 0 || value.length === 7;
  const set = (days: number[]): void => onChange(days);
  return (
    <div className="sc-days">
      <div className="sc-days__row" role="group" aria-label={label}>
        {WEEK_ORDER.map((d) => {
          const on = allowEmpty ? all || value.includes(d) : value.includes(d);
          return (
            <button
              key={d}
              type="button"
              className={clsx('sc-day', on && 'is-on', (d === 0 || d === 6) && 'is-weekend')}
              aria-pressed={on}
              aria-label={WEEKDAY_NAMES[d]}
              onClick={() => {
                const current = allowEmpty && all ? [...WEEK_ORDER] : value;
                const next = toggle(current, d);
                set(allowEmpty && next.length === 7 ? [] : next);
              }}
            >
              {WEEKDAY_SHORT[d]?.slice(0, 2)}
            </button>
          );
        })}
      </div>
      <div className="sc-quick" aria-label="Quick picks">
        {allowEmpty && <button type="button" className={clsx('sc-quick__item', all && 'is-on')} onClick={() => set([])}>Every day</button>}
        <button type="button" className={clsx('sc-quick__item', value.join() === '1,2,3,4,5' && 'is-on')} onClick={() => set([1, 2, 3, 4, 5])}>Weekdays</button>
        <button type="button" className={clsx('sc-quick__item', [...value].sort().join() === '0,6' && 'is-on')} onClick={() => set([0, 6])}>Weekends</button>
      </div>
    </div>
  );
}

/** A list of `HH:MM` chips with an add field; at least one stays. */
export function TimeChips({ value, onChange, label }: { value: string[]; onChange: (times: string[]) => void; label: string }) {
  const [draft, setDraft] = useState('12:00');
  const id = useId();
  const add = (): void => {
    if (parseHhmm(draft) === null) return;
    onChange(addTime(value, draft));
  };
  return (
    <div className="sc-times">
      <ul className="sc-times__list" aria-label={label}>
        <AnimatePresence initial={false}>
          {value.map((t) => (
            <motion.li key={t} layout initial={{ opacity: 0, scale: 0.8 }} animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0, scale: 0.8 }} transition={{ duration: 0.16 }} className="sc-time">
              <Clock size={13} aria-hidden />
              <span className="mp-num">{t}</span>
              <button type="button" aria-label={`Remove ${t}`} disabled={value.length <= 1} onClick={() => onChange(value.filter((v) => v !== t))}>
                <X size={12} />
              </button>
            </motion.li>
          ))}
        </AnimatePresence>
      </ul>
      <div className="sc-times__add">
        <label className="mp-sr-only" htmlFor={id}>Time to add</label>
        <Input id={id} type="time" size="sm" value={draft} onChange={(e) => setDraft(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); add(); } }} className="sc-times__input" />
        <Button size="sm" icon={<Plus size={14} />} onClick={add} disabled={value.includes(draft) || parseHhmm(draft) === null}>Add time</Button>
      </div>
    </div>
  );
}

function NumberInput({ value, onChange, min, max, label, className, suffix }: { value: number; onChange: (n: number) => void; min: number; max: number; label: string; className?: string; suffix?: string }) {
  const [text, setText] = useState(String(value));
  useEffect(() => setText(String(value)), [value]);
  return (
    <Input
      type="number"
      inputMode="numeric"
      min={min}
      max={max}
      aria-label={label}
      className={className}
      value={text}
      {...(suffix ? { suffix: <span className="sc-suffix">{suffix}</span> } : {})}
      onChange={(e) => {
        setText(e.target.value);
        const n = Number(e.target.value);
        if (e.target.value !== '' && Number.isInteger(n)) onChange(Math.max(min, Math.min(max, n)));
      }}
      onBlur={() => setText(String(value))}
    />
  );
}

// ---------------------------------------------------------------- the tabs

const CRON_EXAMPLES: { expr: string; text: string }[] = [
  { expr: '0 9 * * 1-5', text: 'weekdays 09:00' },
  { expr: '*/15 8-18 * * *', text: 'every 15 min, 8-18' },
  { expr: '30 2 1 * *', text: '1st of month 02:30' },
  { expr: '0 12 * * 5L', text: 'last Friday noon' },
];

function TabBody({ when, set, zone, nowMs }: { when: WhenState; set: (patch: Partial<WhenState>) => void; zone: string; nowMs: number }) {
  switch (when.tab) {
    case 'once':
      return (
        <div className="sc-when__grid">
          <Field label="Date and time" hint={`On the clock of ${zone}.`}>
            <Input type="datetime-local" step={60} value={when.onceAt} onChange={(e) => set({ onceAt: e.target.value.slice(0, 16) })} />
          </Field>
          <div className="sc-quick sc-quick--end" aria-label="Quick picks">
            <button type="button" className="sc-quick__item" onClick={() => set({ onceAt: soonLocal(nowMs, zone, 60) })}>In an hour</button>
            <button type="button" className="sc-quick__item" onClick={() => set({ onceAt: `${soonLocal(nowMs, zone, 0).slice(0, 10)}T22:00` })}>Tonight 22:00</button>
            <button type="button" className="sc-quick__item" onClick={() => set({ onceAt: `${soonLocal(nowMs, zone, 24 * 60).slice(0, 10)}T09:00` })}>Tomorrow 09:00</button>
          </div>
        </div>
      );
    case 'interval':
      return (
        <div className="sc-when__stack">
          <div className="sc-inline">
            <span className="sc-inline__word">Every</span>
            <NumberInput value={when.every} onChange={(every) => set({ every })} min={1} max={100_000} label="How many" className="sc-num" />
            <Select<IntervalUnit>
              aria-label="Unit"
              value={when.unit}
              onChange={(unit) => set({ unit })}
              options={[{ value: 'minutes', label: when.every === 1 ? 'minute' : 'minutes' }, { value: 'hours', label: when.every === 1 ? 'hour' : 'hours' }, { value: 'days', label: when.every === 1 ? 'day' : 'days' }]}
            />
          </div>
          {when.unit === 'days' ? (
            <div className="sc-when__grid">
              <Field label="First day"><Input type="date" value={when.intervalDate} onChange={(e) => set({ intervalDate: e.target.value })} /></Field>
              <Field label="At"><Input type="time" value={when.intervalTime} onChange={(e) => set({ intervalTime: e.target.value })} /></Field>
            </div>
          ) : (
            <>
              <Field label="Starting" optional hint={when.intervalStart ? 'Runs fall on this time plus whole steps.' : 'Empty: from the next whole minute after you save.'}>
                <Input type="datetime-local" step={60} value={when.intervalStart} onChange={(e) => set({ intervalStart: e.target.value.slice(0, 16) })} />
              </Field>
              <div className="sc-between">
                <Switch checked={when.betweenOn} onChange={(betweenOn) => set({ betweenOn })} label="Only between" description="Office hours, say. 22:00 to 06:00 spans midnight." />
                {when.betweenOn && (
                  <div className="sc-inline">
                    <Input type="time" aria-label="From" value={when.betweenStart} onChange={(e) => set({ betweenStart: e.target.value })} />
                    <span className="sc-inline__word">and</span>
                    <Input type="time" aria-label="Until" value={when.betweenEnd} onChange={(e) => set({ betweenEnd: e.target.value })} />
                  </div>
                )}
              </div>
              <Field label="On these days">
                <WeekdayPicker value={when.intervalDays} onChange={(intervalDays) => set({ intervalDays })} label="Days of the week" />
              </Field>
            </>
          )}
        </div>
      );
    case 'daily':
      return (
        <div className="sc-when__stack">
          <Field label="At these times">
            <TimeChips value={when.dailyTimes} onChange={(dailyTimes) => set({ dailyTimes })} label="Times of day" />
          </Field>
          <Field label="On these days">
            <WeekdayPicker value={when.dailyDays} onChange={(dailyDays) => set({ dailyDays })} label="Days of the week" />
          </Field>
        </div>
      );
    case 'weekly':
      return (
        <div className="sc-when__stack">
          <Field label="On">
            <WeekdayPicker value={when.weeklyDays} onChange={(weeklyDays) => set({ weeklyDays })} label="Days of the week" allowEmpty={false} />
          </Field>
          <Field label="At">
            <TimeChips value={when.weeklyTimes} onChange={(weeklyTimes) => set({ weeklyTimes })} label="Times of day" />
          </Field>
        </div>
      );
    case 'monthly':
      return (
        <div className="sc-when__stack">
          <Segmented<MonthlyKind>
            aria-label="Which day of the month"
            value={when.monthlyKind}
            onChange={(monthlyKind) => set({ monthlyKind })}
            options={[{ value: 'day', label: 'Day number' }, { value: 'last', label: 'Last day' }, { value: 'nth', label: 'A weekday' }]}
          />
          {when.monthlyKind === 'day' && (
            <div className="sc-inline">
              <span className="sc-inline__word">On day</span>
              <Select aria-label="Day of the month" value={String(when.monthlyDay)} onChange={(v) => set({ monthlyDay: Number(v) })} options={Array.from({ length: 31 }, (_, i) => String(i + 1))} />
              {when.monthlyDay > 28 && <span className="sc-hint">Shorter months run on their last day.</span>}
            </div>
          )}
          {when.monthlyKind === 'nth' && (
            <div className="sc-inline">
              <span className="sc-inline__word">On the</span>
              <Select<string>
                aria-label="Which one"
                value={String(when.monthlyNth)}
                onChange={(v) => set({ monthlyNth: (v === 'last' ? 'last' : Number(v)) as Nth })}
                options={(['1', '2', '3', '4', '5', 'last'] as const).map((v) => ({ value: v, label: nthLabel(v === 'last' ? 'last' : (Number(v) as Nth)) }))}
              />
              <Select aria-label="Weekday" value={String(when.monthlyWeekday)} onChange={(v) => set({ monthlyWeekday: Number(v) })} options={WEEK_ORDER.map((d) => ({ value: String(d), label: WEEKDAY_NAMES[d] as string }))} />
              {when.monthlyNth === 5 && <span className="sc-hint">Months without a fifth one are skipped.</span>}
            </div>
          )}
          <Field label="At">
            <TimeChips value={when.monthlyTimes} onChange={(monthlyTimes) => set({ monthlyTimes })} label="Times of day" />
          </Field>
          <Field label="In these months" hint={when.months.length === 0 ? 'Every month.' : undefined}>
            <div className="sc-months" role="group" aria-label="Months">
              {MONTH_SHORT.map((m, i) => {
                const on = when.months.length === 0 || when.months.includes(i + 1);
                return (
                  <button key={m} type="button" className={clsx('sc-day sc-day--month', on && 'is-on')} aria-pressed={on} onClick={() => {
                    const current = when.months.length === 0 ? Array.from({ length: 12 }, (_, k) => k + 1) : when.months;
                    const next = toggle(current, i + 1);
                    set({ months: next.length === 12 || next.length === 0 ? [] : next });
                  }}>{m}</button>
                );
              })}
            </div>
          </Field>
        </div>
      );
    case 'cron': {
      const problem = when.cron.trim() ? cronError(when.cron.trim()) : null;
      return (
        <div className="sc-when__stack">
          <Field
            label="Cron expression"
            error={problem ? problem : undefined}
            hint={!problem && when.cron.trim() ? <span className="sc-ok"><Check size={13} /> Five fields read fine.</span> : 'minute hour day-of-month month day-of-week'}
          >
            <Input className="mp-mono sc-cron" value={when.cron} spellCheck={false} autoCapitalize="off" autoCorrect="off" placeholder="0 9 * * 1-5" invalid={!!problem} onChange={(e) => set({ cron: e.target.value })} />
          </Field>
          <div className="sc-cronlegend" aria-hidden>
            {['minute', 'hour', 'day', 'month', 'weekday'].map((f, i) => <span key={f}><b className="mp-mono">{when.cron.trim().split(/\s+/)[i] ?? '·'}</b>{f}</span>)}
          </div>
          <div className="sc-quick" aria-label="Examples">
            {CRON_EXAMPLES.map((ex) => (
              <button key={ex.expr} type="button" className={clsx('sc-quick__item', when.cron.trim() === ex.expr && 'is-on')} onClick={() => set({ cron: ex.expr })}>
                <code className="mp-mono">{ex.expr}</code> {ex.text}
              </button>
            ))}
          </div>
        </div>
      );
    }
    default:
      return null;
  }
}

// ---------------------------------------------------------------- time zone

let zonesCache: string[] | null = null;
function allZones(): string[] {
  if (zonesCache) return zonesCache;
  try {
    const intl = Intl as unknown as { supportedValuesOf?: (key: string) => string[] };
    zonesCache = intl.supportedValuesOf?.('timeZone') ?? [];
  } catch {
    zonesCache = [];
  }
  if (!zonesCache.includes('UTC')) zonesCache = ['UTC', ...zonesCache];
  return zonesCache;
}

export function ZonePicker({ value, onChange, serverZone, error, serverLabel = 'Server', myZoneHint = 'Your browser’s zone.' }: { value: string; onChange: (zone: string) => void; serverZone: string; error?: string | undefined; serverLabel?: string; myZoneHint?: string }) {
  const listId = useId();
  const mine = systemTimeZone();
  const zones = useMemo(allZones, []);
  return (
    <Field label="Time zone" error={error} hint={value === serverZone ? (serverLabel === 'Here' ? 'This computer’s zone.' : 'The server’s zone.') : value === mine ? myZoneHint : undefined}>
      <div className="sc-zone">
        <Input list={listId} value={value} prefix={<Globe2 size={15} className="sc-zone__icon" aria-hidden />} spellCheck={false} autoCapitalize="off" onChange={(e) => onChange(e.target.value)} invalid={!!error} />
        <datalist id={listId}>
          {[...new Set([serverZone, mine, 'UTC', ...zones])].map((z) => <option key={z} value={z} />)}
        </datalist>
        <div className="sc-quick">
          {serverZone !== value && <button type="button" className="sc-quick__item" onClick={() => onChange(serverZone)}><ServerCog size={12} /> {serverLabel}: {serverZone}</button>}
          {mine !== value && mine !== serverZone && <button type="button" className="sc-quick__item" onClick={() => onChange(mine)}>Mine: {mine}</button>}
          {value !== 'UTC' && <button type="button" className="sc-quick__item" onClick={() => onChange('UTC')}>UTC</button>}
        </div>
      </div>
    </Field>
  );
}

// ---------------------------------------------------------------- preview

const JITTER: { value: string; label: string }[] = [
  { value: '0', label: 'On the dot' }, { value: '30', label: 'Up to 30 s late' }, { value: '60', label: 'Up to 1 min late' }, { value: '300', label: 'Up to 5 min late' },
  { value: '900', label: 'Up to 15 min late' }, { value: '1800', label: 'Up to 30 min late' }, { value: '3600', label: 'Up to 1 hour late' },
];

export function PreviewPanel({ preview, nowMs, checking, confirmed, zone, local = false }: { preview: SchedulePreview; nowMs: number; checking: boolean; confirmed: boolean; zone: string; local?: boolean }) {
  const mine = systemTimeZone();
  return (
    <aside className="sc-preview" aria-label="Preview">
      <div className="sc-preview__head">
        <CalendarClock size={16} aria-hidden />
        <span>Preview</span>
        <span className={clsx('sc-preview__check', confirmed && 'is-ok')}>
          {local ? 'Runs in this app' : checking ? 'Checking with the server…' : confirmed ? <><Check size={12} aria-hidden /> Server agrees</> : 'Computed here'}
        </span>
      </div>
      <p className="sc-preview__desc">{preview.description || 'Fill in the timing to see it in words.'}</p>
      <div aria-live="polite">
        {preview.issues.length > 0 && (
          <ul className="sc-issues">
            {preview.issues.map((issue) => <li key={issue}><AlertTriangle size={14} aria-hidden /> <span>{issue[0]?.toUpperCase()}{issue.slice(1)}.</span></li>)}
          </ul>
        )}
      </div>
      {preview.times.length > 0 && (
        <ol className="sc-next">
          {preview.times.map((t, i) => (
            <motion.li key={t.at} initial={{ opacity: 0, x: -6 }} animate={{ opacity: 1, x: 0 }} transition={{ delay: i * 0.04, duration: 0.2 }}>
              <span className="sc-next__dot" aria-hidden />
              <span className="sc-next__label mp-num">{t.label}</span>
              <span className="sc-next__in mp-num">{formatCountdown(t.fires_at * 1000 - nowMs)}</span>
              {mine !== zone && <span className="sc-next__mine mp-num">{formatRunTime(t.at * 1000, mine).split(', ')[1]} your time</span>}
            </motion.li>
          ))}
        </ol>
      )}
      {preview.times.length === 0 && preview.issues.length === 0 && <p className="sc-hint">No runs ahead.</p>}
    </aside>
  );
}

// ---------------------------------------------------------------- the section

export function WhenEditor({ timing, onChange, serverZone, nowMs, errors, serverLabel = 'Server', myZoneHint }: {
  /** The hint when the zone is this device's own (default "Your browser's zone."). */
  myZoneHint?: string;
  /** What the server's zone is called in the zone picker ("Here" on the desktop's local schedules). */
  serverLabel?: string;
  timing: TimingState;
  onChange: (next: TimingState) => void;
  serverZone: string;
  nowMs: number;
  errors: { when?: string | undefined; timezone?: string | undefined; window?: string | undefined; maxRuns?: string | undefined };
}) {
  const when = timing.when;
  const setWhen = (patch: Partial<WhenState>): void => onChange({ ...timing, when: { ...when, ...patch } });
  const zone = isValidTimeZone(timing.timezone) ? timing.timezone : serverZone;
  const [more, setMore] = useState(!!(timing.windowStart || timing.windowEnd || timing.maxRuns || timing.jitterS));
  const tabsId = useId().replace(/:/g, '');
  return (
    <div className="sc-when">
      <Tabs<WhenTab> id={tabsId} className="sc-when__tabs" aria-label="Kind of timing" value={when.tab} onChange={(tab) => setWhen({ tab })} tabs={WHEN_TABS} />
      <div {...tabPanelProps(tabsId, when.tab)} className="sc-when__panel">
        <AnimatePresence mode="wait" initial={false}>
          <motion.div key={when.tab} initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -4 }} transition={{ duration: 0.16 }}>
            <TabBody when={when} set={setWhen} zone={zone} nowMs={nowMs} />
          </motion.div>
        </AnimatePresence>
        {errors.when && when.tab !== 'cron' && <p className="mp-field__error" role="alert">{errors.when}</p>}
      </div>
      <ZonePicker value={timing.timezone} onChange={(timezone) => onChange({ ...timing, timezone })} serverZone={serverZone} error={errors.timezone} serverLabel={serverLabel} {...(myZoneHint ? { myZoneHint } : {})} />
      <button type="button" className="sc-disclose" aria-expanded={more} onClick={() => setMore((m) => !m)}>
        <ChevronDown size={15} className={clsx(more && 'is-open')} aria-hidden /> Start, end, run limit and jitter
      </button>
      {more && (
        <motion.div className="sc-when__grid" initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: 'auto' }} transition={{ duration: 0.2 }}>
          <Field label="Not before" optional>
            <Input type="datetime-local" step={60} value={timing.windowStart} onChange={(e) => onChange({ ...timing, windowStart: e.target.value.slice(0, 16) })} />
          </Field>
          <Field label="Not after" optional error={errors.window}>
            <Input type="datetime-local" step={60} value={timing.windowEnd} onChange={(e) => onChange({ ...timing, windowEnd: e.target.value.slice(0, 16) })} />
          </Field>
          <Field label="Stop after" optional error={errors.maxRuns} hint="Runs; manual runs do not count.">
            <Input type="number" inputMode="numeric" min={1} placeholder="no limit" value={timing.maxRuns} onChange={(e) => onChange({ ...timing, maxRuns: e.target.value })} suffix={<span className="sc-suffix">runs</span>} />
          </Field>
          <Field label="Jitter" hint="Spreads runs a little so many schedules do not start in the same second.">
            <Select value={String(timing.jitterS)} onChange={(v) => onChange({ ...timing, jitterS: Number(v) })} options={JITTER.some((j) => j.value === String(timing.jitterS)) ? JITTER : [...JITTER, { value: String(timing.jitterS), label: `Up to ${timing.jitterS} s late` }]} />
          </Field>
        </motion.div>
      )}
    </div>
  );
}

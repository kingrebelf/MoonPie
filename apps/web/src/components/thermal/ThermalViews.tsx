/**
 * The pieces both thermal views draw from one `ThermalStatus`: a card per GPU (temperatures against the target, the
 * power limit the governor set against its ceiling), the chassis fans, the BMC temperatures and the governor's timeline.
 */
import clsx from 'clsx';
import { Fan, Thermometer } from 'lucide-react';
import { Badge, formatClock } from '@moonpie/ui';
import type { ThermalAction, ThermalHelperGpu, ThermalStatus } from '../../api';
import {
  STATE_WORDS, TEMP_SCALE, bmcName, durationText, fanAverage, groupBmcTemps, isThermalReason, powerBar, reasonLabel, sortActions, tempPct, tempTone, wattsText,
} from './logic';
import './thermal.css';

const deg = (v: number | null): string => (v == null ? '--' : `${Math.round(v)} °C`);
const watts = (v: number | null): string => (v == null ? '--' : `${Math.round(v)} W`);

function TempBar({ label, temp, target, testId }: { label: string; temp: number | null; target: number; testId?: string }) {
  const pct = tempPct(temp);
  const at = tempPct(target) ?? 0;
  const tone = tempTone(temp, target);
  return (
    <div className="th-meter" data-testid={testId}>
      <span className="th-meter__label">{label}</span>
      <span className="th-meter__bar" role="img" aria-label={`${label} ${deg(temp)}, target ${deg(target)}`} title={`${TEMP_SCALE.min} to ${TEMP_SCALE.max} °C; the line is the target`}>
        <span className={`th-meter__fill th-meter__fill--${tone}`} style={{ width: `${pct ?? 0}%` }} />
        <span className="th-meter__mark" style={{ left: `${at}%` }} />
      </span>
      <span className="th-meter__value mp-num"><b className={`th-tone--${tone}`}>{deg(temp)}</b> <small>/ {deg(target)}</small></span>
    </div>
  );
}

function PowerBar({ g, testId }: { g: ThermalHelperGpu; testId?: string }) {
  const b = powerBar(g);
  const held = g.capped || (g.limit_w != null && g.ceiling_w != null && g.limit_w < g.ceiling_w);
  return (
    <div className="th-meter" data-testid={testId}>
      <span className="th-meter__label">Power</span>
      <span
        className="th-meter__bar th-meter__bar--power" role="img"
        aria-label={`Drawing ${watts(g.power_w)}, limit ${watts(g.limit_w)}, ceiling ${watts(g.ceiling_w)}, maximum ${watts(b.max)}`}
        title={`Bar: 0 to ${b.max} W. Fill: drawing now. Solid line: the limit the governor set. Dashed line: the most it may give this card now.`}
      >
        {b.limit != null && <span className={clsx('th-meter__allow', held && 'th-meter__allow--held')} style={{ width: `${b.limit}%` }} />}
        {b.power != null && <span className="th-meter__fill th-meter__fill--power" style={{ width: `${b.power}%` }} />}
        {b.ceiling != null && <span className="th-meter__mark th-meter__mark--ceiling" style={{ left: `${b.ceiling}%` }} />}
        {b.limit != null && <span className="th-meter__mark th-meter__mark--limit" style={{ left: `${b.limit}%` }} />}
      </span>
      <span className="th-meter__value mp-num"><b className={held ? 'th-tone--warn' : undefined}>{watts(g.limit_w)}</b> <small>/ {watts(g.ceiling_w)}</small></span>
    </div>
  );
}

/** One card per GPU. */
export function GpuThermalCard({ g, target, memTarget }: { g: ThermalHelperGpu; target: number; memTarget: number }) {
  const st = STATE_WORDS[g.state] ?? STATE_WORDS.error;
  // "Idle" is already the state badge.
  const reasons = g.reasons.filter((r) => r !== 'gpu_idle');
  return (
    <article className={clsx('th-gpu', `th-gpu--${g.state}`)} data-testid={`thermal-gpu-${g.index}`} data-state={g.state}>
      <header className="th-gpu__head">
        <strong>GPU {g.index}</strong>
        <span className="th-gpu__name mp-muted mp-truncate" title={g.uuid}>{g.name.replace(/^Tesla /, '')}</span>
        <Badge size="sm" tone={st.tone} title={st.title} data-testid={`thermal-state-${g.index}`}>{st.label}</Badge>
      </header>
      <TempBar label="Core" temp={g.temp_c} target={target} testId={`thermal-temp-${g.index}`} />
      <TempBar label="Memory" temp={g.mem_temp_c} target={memTarget} />
      <PowerBar g={g} testId={`thermal-power-${g.index}`} />
      <div className="th-gpu__foot">
        <span className="mp-num mp-muted">drawing {watts(g.power_w)}{g.util_pct != null ? ` · ${Math.round(g.util_pct)}% busy` : ''}{g.sm_clock_mhz != null ? ` · ${g.sm_clock_mhz} MHz` : ''}</span>
        {g.over_target_s > 0 && <span className="th-over mp-num" data-testid={`thermal-over-${g.index}`}>Over target for {durationText(g.over_target_s)}</span>}
      </div>
      {(reasons.length > 0 || g.thermal_throttled) && (
        <div className="th-reasons" data-testid={`thermal-reasons-${g.index}`}>
          {reasons.map((r) => (
            <Badge key={r} size="sm" tone={isThermalReason(r) ? 'danger' : 'neutral'} outline={!isThermalReason(r)} data-thermal={isThermalReason(r) ? '' : undefined}>{reasonLabel(r)}</Badge>
          ))}
          {g.thermal_throttled && !reasons.some(isThermalReason) && <Badge size="sm" tone="danger">Slowed for heat</Badge>}
        </div>
      )}
    </article>
  );
}

export function GpuThermalGrid({ status }: { status: ThermalStatus }) {
  if (status.gpus.length === 0) return <p className="th-empty">No GPU readings: the helper reports them once it runs.</p>;
  return (
    <div className="th-gpuwrap">
      <div className="th-gpus" data-testid="thermal-gpus">
        {status.gpus.map((g) => <GpuThermalCard key={g.index} g={g} target={status.profile.values.target_c} memTarget={status.profile.values.memory_target_c} />)}
      </div>
    </div>
  );
}

/** The chassis fans and their redundancy. */
export function FanList({ fans }: { fans: ThermalStatus['fans'] }) {
  const avg = fanAverage(fans.units);
  if (fans.status === 'unavailable' || fans.units.length === 0) return <p className="th-empty">No fan readings: the sensors file has none.</p>;
  return (
    <div className="th-fans" data-testid="thermal-fans">
      <div className="th-fans__head">
        <span className="mp-num"><Fan size={14} aria-hidden /> <b>{avg == null ? '--' : `${avg}%`}</b> average</span>
        {fans.redundancy && <Badge size="sm" tone={/fully/i.test(fans.redundancy) ? 'ok' : 'warn'} data-testid="thermal-redundancy">{fans.redundancy}</Badge>}
        {fans.status === 'stale' && <Badge size="sm" tone="warn">Stale</Badge>}
      </div>
      <ul className="th-fans__list">
        {fans.units.map((f) => (
          <li key={f.name} title={f.status ?? undefined}>
            <span className="th-fans__name">{f.name}</span>
            <span className="th-fans__bar" aria-hidden><span style={{ width: `${Math.max(0, Math.min(100, f.pct ?? 0))}%` }} /></span>
            <span className="mp-num th-fans__pct">{f.pct == null ? '--' : `${Math.round(f.pct)}%`}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Inlet, CPU and exhaust first, then the rest (PCI zones and so on). */
export function BmcTemps({ temps }: { temps: ThermalStatus['bmc_temps'] }) {
  if (temps.length === 0) return <p className="th-empty">No BMC temperatures: the sensors file has none.</p>;
  const g = groupBmcTemps(temps);
  const rows = [...g.inlet, ...g.cpu, ...g.exhaust, ...g.other];
  return (
    <ul className="th-bmc" data-testid="thermal-bmc">
      {rows.map((t) => (
        <li key={t.name} className={clsx(g.inlet.includes(t) && 'th-bmc--inlet')}>
          <span className="mp-truncate" title={t.name}><Thermometer size={12} aria-hidden /> {bmcName(t.name)}</span>
          <b className="mp-num">{Math.round(t.temp_c)} °C</b>
        </li>
      ))}
    </ul>
  );
}

const KIND_TONE: Record<ThermalAction['kind'], 'neutral' | 'ok' | 'warn' | 'danger' | 'info' | 'gold'> = {
  limit: 'neutral', profile: 'info', failsafe: 'danger', restore: 'ok', bios: 'gold', error: 'danger', start: 'ok', stop: 'neutral',
};
const KIND_LABEL: Record<ThermalAction['kind'], string> = {
  limit: 'Limit', profile: 'Profile', failsafe: 'Failsafe', restore: 'Restore', bios: 'BIOS', error: 'Error', start: 'Start', stop: 'Stop',
};

/** The governor's actions, newest first, compact. */
export function ThermalTimeline({ actions, limit = 15 }: { actions: readonly ThermalAction[]; limit?: number }) {
  const rows = sortActions(actions).slice(0, limit);
  if (rows.length === 0) return <p className="th-empty">The governor has not changed anything yet.</p>;
  return (
    <ol className="th-timeline" data-testid="thermal-timeline">
      {rows.map((a) => {
        const w = wattsText(a);
        const down = a.from_w != null && a.to_w != null && a.to_w < a.from_w;
        return (
          <li key={a.seq} className={clsx(`th-timeline--${a.kind}`)} data-kind={a.kind}>
            <time className="mp-num mp-muted">{formatClock(a.time * 1000)}</time>
            <span className="th-timeline__what">
              {a.gpu != null ? <Badge size="sm" tone="neutral" outline>GPU {a.gpu}</Badge> : <Badge size="sm" tone={KIND_TONE[a.kind]}>{KIND_LABEL[a.kind]}</Badge>}
              {w && <b className={clsx('mp-num', down ? 'th-tone--warn' : 'th-tone--ok')}>{w}</b>}
              {a.temp_c != null && <span className="mp-num mp-muted">{Math.round(a.temp_c * 10) / 10} °C</span>}
            </span>
            <span className="th-timeline__msg">{a.message}</span>
          </li>
        );
      })}
    </ol>
  );
}

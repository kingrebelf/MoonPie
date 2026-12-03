import { memo, type ReactNode } from 'react';
import clsx from 'clsx';
import { Activity, Coins, Timer } from 'lucide-react';
import { AnimatedNumber, IconGpu, IconPower, IconQueue, IconTokens, Stagger, StaggerItem, formatCurrency, formatDateTime, formatMb, formatNumber, formatSeconds, formatTokPerSec, formatWatts } from '@moonpie/ui';
import { Sparkline } from '@moonpie/ui/charts';
import { DASH, getMonitor, lineOf, ms, useMetric, useMon, useSummed } from './store';

interface TileProps {
  label: string;
  icon: ReactNode;
  tone: 'violet' | 'gold' | 'info' | 'ok' | 'rose' | 'neutral';
  /** `null`: the server does not know. Shown as a dash, never as 0. */
  value: number | null;
  format: (v: number) => string;
  unit?: ReactNode;
  sub: ReactNode;
  hero?: boolean;
  /**
   * Count up or down to a new value. Only for numbers that change now and then (a queue length): a reading that moves
   * with every frame would keep a 700 ms tween running all the time, and every tween frame costs the whole page a
   * main-thread frame.
   */
  tween?: boolean;
  spark?: ReactNode;
  extra?: ReactNode;
}

const Tile = memo(function Tile({ label, icon, tone, value, format, unit, sub, hero, tween, spark, extra }: TileProps) {
  return (
    <div className={clsx('mon-tile', `mon-tile--${tone}`, hero && 'mon-tile--hero')}>
      <div className="mon-tile__top">
        <span className="mon-tile__icon" aria-hidden>{icon}</span>
        <span className="mon-tile__label">{label}</span>
      </div>
      <div className="mon-tile__value mp-num">
        {value == null ? <span className="mon-tile__dash" title="This server does not report it">{DASH}</span> : tween ? <AnimatedNumber value={value} format={format} duration={500} /> : <span className="mp-num">{format(value)}</span>}
        {unit && value != null && <span className="mon-tile__unit">{unit}</span>}
      </div>
      <div className="mon-tile__sub">{sub}</div>
      {spark && <div className="mon-tile__spark" aria-hidden>{spark}</div>}
      {extra}
    </div>
  );
});

/** A tile's trend line. A leaf with its own subscription: the tile around it does not re-render per frame. */
function Spark({ metric, sum, color, hero, min, max }: { metric: string; sum?: boolean; color: string; hero?: boolean; min?: number; max?: number }) {
  const d = useMetric(metric);
  const summed = useSummed(d);
  const data = sum ? summed : lineOf(d, metric);
  return <Sparkline data={data} length={data.length} version={d.version} color={color} height={hero ? 54 : 34} area dot pulse min={min} max={max} maxPoints={240} />;
}

const fInt = (v: number): string => Math.max(0, Math.round(v)).toLocaleString('en-US');
const fGb = (v: number): string => (v / 1024).toFixed(1);
const fTok = (v: number): string => formatTokPerSec(Math.max(0, v), false);
const fW = (v: number): string => formatWatts(v).replace(/\s*k?W$/, '');
const wUnit = (v: number): string => (formatWatts(v).endsWith('kW') ? 'kW' : 'W');

function TokensTile() {
  const out = useMon((m) => m.snapshot?.llm.tokens_out_per_s ?? null);
  const inn = useMon((m) => m.snapshot?.llm.tokens_in_per_s ?? null);
  const busy = useMon((m) => m.snapshot?.llm.slots_busy ?? 0);
  const total = useMon((m) => m.snapshot?.llm.slots_total ?? 0);
  return (
    <Tile
      hero
      label="Tokens per second"
      tone="violet"
      icon={<IconTokens size={22} />}
      value={out}
      format={fTok}
      unit="tok/s out"
      sub={<><b className="mp-num">{formatTokPerSec(inn)}</b> prompt in · {total ? `${busy} of ${total} slots busy` : 'no language model is loaded'}</>}
      spark={<Spark metric="llm.tokens_out_per_s" color="var(--mp-series-1)" hero min={0} />}
    />
  );
}

/** What the headline power number is made of, in words. */
export const POWER_BASIS: Record<string, { label: string; note: string }> = {
  wall: { label: 'Wall power', note: 'measured at the wall' },
  components: { label: 'System power', note: 'GPUs + CPU + memory, no wall meter' },
  gpus: { label: 'GPU power', note: 'GPUs only: no wall-power meter' },
  none: { label: 'Power', note: 'no power sensor on this machine' },
};

function PowerTile() {
  const total = useMon((m) => m.snapshot?.power.total_w ?? null);
  const basis = useMon((m) => m.snapshot?.power.basis ?? 'none');
  const b = POWER_BASIS[basis] ?? POWER_BASIS['none']!;
  return (
    <Tile
      label={b.label}
      tone="gold"
      icon={<IconPower size={20} />}
      value={total}
      format={fW}
      unit={total == null ? undefined : wUnit(total)}
      sub={b.note}
      spark={total == null ? undefined : <Spark metric="power.total_w" color="var(--mp-series-6)" />}
    />
  );
}

function CostTile() {
  const cost = useMon((m) => m.snapshot?.power.cost_per_hour ?? null);
  const price = useMon((m) => m.snapshot?.power.price_per_kwh ?? null);
  const cur = useMon((m) => m.snapshot?.power.currency ?? 'USD');
  const basis = useMon((m) => m.snapshot?.power.basis ?? 'none');
  return (
    <Tile
      label="Cost per hour"
      tone="ok"
      icon={<Coins size={18} />}
      value={cost}
      format={(v) => formatCurrency(v, cur)}
      sub={cost == null ? 'needs a power reading' : <>{price == null ? DASH : formatCurrency(price, cur)} per kWh{basis === 'gpus' ? ' · GPUs only' : ''}</>}
    />
  );
}

function VramTile() {
  // Sums as primitives: the tile re-renders when a number changes, not on every frame.
  const used = useMon((m) => {
    const g = m.snapshot?.gpus;
    if (!g || g.length === 0 || g.some((x) => x.vram_used_mb == null)) return null;
    return g.reduce((a, x) => a + (x.vram_used_mb ?? 0), 0);
  });
  const total = useMon((m) => m.snapshot?.gpus.reduce((a, x) => a + (x.vram_total_mb ?? 0), 0) ?? 0);
  const foreign = useMon((m) => m.snapshot?.gpus.reduce((a, x) => a + x.foreign_vram_mb, 0) ?? 0);
  const cards = useMon((m) => m.snapshot?.gpus.length ?? 0);
  return (
    <Tile
      label="VRAM in use"
      tone="info"
      icon={<IconGpu size={20} />}
      value={cards ? used : null}
      format={fGb}
      unit={<>/ {Math.round(total / 1024)} GiB</>}
      sub={
        cards === 0 ? 'no GPU was found'
        : used == null ? `${cards} cards`
        : <>{formatNumber((used / Math.max(1, total)) * 100, 0)}% of {cards} {cards === 1 ? 'card' : 'cards'}{foreign > 256 ? <> · <b className="mp-num">{formatMb(foreign)}</b> other software</> : null}</>
      }
      spark={cards ? <Spark metric="gpu.vram_used_mb" sum color="var(--mp-series-3)" min={0} max={total || undefined} /> : undefined}
    />
  );
}

function ActiveTile() {
  const active = useMon((m) => m.snapshot?.queues.reduce((a, q) => a + q.running, 0) ?? null);
  const rpm = useMon((m) => m.snapshot?.llm.requests_per_min ?? null);
  return (
    <Tile
      label="Running now"
      tween
      tone="violet"
      icon={<Activity size={18} />}
      value={active}
      format={fInt}
      sub={<>{rpm == null ? DASH : formatNumber(rpm, rpm < 10 ? 1 : 0)} LLM requests a minute</>}
      spark={<Spark metric="queue.running" sum color="var(--mp-series-1)" min={0} />}
    />
  );
}

function WaitingTile() {
  const waiting = useMon((m) => m.snapshot?.queues.reduce((a, q) => a + q.waiting, 0) ?? null);
  const oldest = useMon((m) => Math.round(m.snapshot?.queues.reduce((a, q) => Math.max(a, q.oldest_wait_s), 0) ?? 0));
  return (
    <Tile
      label="Queue"
      tween
      tone={(waiting ?? 0) > 8 ? 'rose' : 'gold'}
      icon={<IconQueue size={20} />}
      value={waiting}
      format={fInt}
      unit="waiting"
      sub={waiting ? <>oldest has waited {formatSeconds(oldest)}</> : <>nothing is waiting</>}
      spark={<Spark metric="queue.waiting" sum color="var(--mp-series-6)" min={0} />}
    />
  );
}

function UptimeTile() {
  // Rounded to the minute so this tile renders once a minute, not on every frame.
  const upMin = useMon((m) => (m.snapshot?.host.uptime_s == null ? null : Math.floor(m.snapshot.host.uptime_s / 60)));
  const hostname = useMon((m) => m.snapshot?.host.hostname ?? '');
  const up = upMin == null ? null : upMin * 60;
  const days = up == null ? 0 : Math.floor(up / 86400);
  const since = up == null ? null : ms((getNow() ?? Date.now() / 1000) - up);
  return (
    <Tile
      label="Host uptime"
      tone="neutral"
      icon={<Timer size={18} />}
      value={up == null ? null : days >= 2 ? up / 86400 : up / 3600}
      format={(v) => v.toFixed(1)}
      unit={days >= 2 ? 'days' : 'hours'}
      sub={<span className="mp-truncate">{hostname || DASH}</span>}
      extra={
        since != null ? (
          <div className="mon-tile__since">
            <span className="mon-orbit" aria-hidden><i /></span>
            <span>up since {formatDateTime(since)}</span>
          </div>
        ) : undefined
      }
    />
  );
}

const getNow = (): number | null => getMonitor().snapshot?.time ?? null;

/** Hero row: the seven numbers the owner looks at first. Each tile subscribes to its own numbers. */
export function Overview() {
  return (
    <Stagger className="mon-overview" id="overview">
      <StaggerItem className="mon-overview__hero"><TokensTile /></StaggerItem>
      <StaggerItem><PowerTile /></StaggerItem>
      <StaggerItem><CostTile /></StaggerItem>
      <StaggerItem><VramTile /></StaggerItem>
      <StaggerItem><ActiveTile /></StaggerItem>
      <StaggerItem><WaitingTile /></StaggerItem>
      <StaggerItem><UptimeTile /></StaggerItem>
    </Stagger>
  );
}

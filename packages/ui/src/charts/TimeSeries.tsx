import './charts.css';
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { formatClock, formatNumber, formatTimeTick } from '../lib/format';
import { bisectLeft, clamp, downsampleMinMax, monotoneTangents, nearestIndex, niceMax, niceTicks, timeTicks } from './math';
import { ChartLegend, SrOnly, cx, type LegendItem } from './shared';
import { onThemeChange, readTokens, resolveColor, seriesColor, useIsoLayoutEffect, withAlpha, type ChartTokens } from './theme';

export interface TimeSeriesSeries {
  id: string;
  label: string;
  /** CSS colour (may be `var(--token)`). Defaults to the categorical slot of its index. */
  color?: string;
  /** Values aligned with `times`. May be mutated in place; bump `version` when it changes. */
  data: ArrayLike<number>;
}

export interface TimeRange {
  from: number;
  to: number;
}

export interface TimeSeriesProps {
  series: TimeSeriesSeries[];
  /** Epoch ms, ascending, aligned with every series' data. */
  times: ArrayLike<number>;
  /** Number of valid samples when the arrays are over-allocated (defaults to times.length). */
  length?: number;
  /** Redraw key for arrays mutated in place. */
  version?: number;
  /** Scroll continuously: x domain is [now - windowMs, now], redrawn on animation frames. */
  live?: boolean;
  windowMs?: number;
  /** Explicit x domain for non-live charts (defaults to the data extent). */
  from?: number;
  to?: number;
  mode?: 'line' | 'area' | 'stacked';
  yMin?: number;
  /** Fixed y maximum; otherwise a nice value above the visible data, eased as it changes. */
  yMax?: number;
  /** Floor for the automatic y maximum (keeps a quiet series from filling the plot with noise). */
  yFloor?: number;
  yFormat?: (v: number) => string;
  unit?: string;
  height?: number;
  /** Drag to select a time range; double-click clears. */
  brush?: boolean;
  onBrush?: (range: TimeRange | null) => void;
  /** Highlighted range (for example the current brush selection owned by the parent). */
  selection?: TimeRange | null;
  legend?: boolean;
  /** Smooth lines with monotone cubic interpolation when samples are sparse. */
  smooth?: boolean;
  /** Hide axes and labels (for dense small multiples). */
  bare?: boolean;
  ariaLabel?: string;
  className?: string;
  style?: CSSProperties;
}

const M = { l: 44, r: 10, t: 10, b: 22 };
const MB = { l: 0, r: 0, t: 4, b: 2 };

interface Internals {
  props: TimeSeriesProps;
  hidden: Set<string>;
  tokens: ChartTokens;
  colors: string[];
  w: number;
  h: number;
  dpr: number;
  hover: { x: number; y: number } | null;
  drag: { x0: number; x1: number; moved: boolean } | null;
  yMaxShown: number;
  lastFrame: number;
  raf: number;
  visible: boolean;
  running: boolean;
  tipKey: string;
  reduced: boolean;
  lag: number;
  /** Left margin, grown to fit the widest y label. */
  ml: number;
  /** Something changed since the last paint (data, hover, an easing scale). */
  dirty: boolean;
  /** Milliseconds between paints of the live loop when nothing is dirty. */
  framePeriod: number;
  /** The live loop's sleep between paints, and how to cut it short. */
  timer: ReturnType<typeof setTimeout> | 0;
  wake: () => void;
}

/**
 * Canvas time-series chart for live telemetry. All drawing is imperative from refs: streaming updates and the
 * scrolling time axis never re-render React.
 */
export function TimeSeries(props: TimeSeriesProps) {
  const {
    series,
    height = 180,
    legend = series.length >= 2,
    live = false,
    version,
    unit,
    yFormat,
    ariaLabel,
    className,
    style,
    brush,
    bare,
  } = props;

  const wrapRef = useRef<HTMLDivElement | null>(null);
  const plotRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const tipRef = useRef<HTMLDivElement | null>(null);
  const [hidden, setHidden] = useState<Set<string>>(() => new Set());

  const st = useRef<Internals | null>(null);
  if (st.current === null) {
    st.current = {
      props,
      hidden,
      tokens: readTokens(null),
      colors: [],
      w: 0,
      h: 0,
      dpr: 1,
      hover: null,
      drag: null,
      yMaxShown: 0,
      lastFrame: 0,
      raf: 0,
      visible: true,
      running: false,
      tipKey: '',
      reduced: false,
      lag: 1100,
      dirty: true,
      framePeriod: 16,
      timer: 0,
      wake: () => {},
      ml: M.l,
    };
  }
  const S = st.current;
  S.props = props;
  S.hidden = hidden;

  const fmt = useCallback(
    (v: number) => {
      const f = S.props.yFormat;
      return f ? f(v) : formatNumber(v) + (S.props.unit ? ` ${S.props.unit}` : '');
    },
    [S],
  );

  /* ------------------------------------------------------------- drawing */

  const draw = useCallback(
    (frameTime: number) => {
      const canvas = canvasRef.current;
      if (!canvas || S.w <= 0 || S.h <= 0) return;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      const p = S.props;
      const tk = S.tokens;
      const times = p.times;
      const n = Math.min(p.length ?? times.length, times.length);
      const m = p.bare ? MB : { ...M, l: S.ml };
      const pw = Math.max(1, S.w - m.l - m.r);
      const ph = Math.max(1, S.h - m.t - m.b);
      const mode = p.mode ?? 'line';

      // X domain
      let t0: number;
      let t1: number;
      if (p.live) {
        if (n >= 2) {
          const step = (times[n - 1] as number) - (times[n - 2] as number);
          if (step > 0) S.lag = clamp(step * 1.15, 250, 6000);
        }
        t1 = Date.now() - S.lag;
        t0 = t1 - (p.windowMs ?? 120_000);
      } else {
        t0 = p.from ?? (n ? (times[0] as number) : Date.now() - 60_000);
        t1 = p.to ?? (n ? (times[n - 1] as number) : Date.now());
        if (t1 <= t0) t1 = t0 + 1;
      }
      const xOf = (t: number) => m.l + ((t - t0) / (t1 - t0)) * pw;

      // Visible sample range (one sample of padding either side so lines run off the edges)
      const i0 = Math.max(0, bisectLeft(times, t0, 0, n) - 1);
      const i1 = Math.min(n, bisectLeft(times, t1, 0, n) + 2);

      const shown = p.series.map((s, i) => ({ s, i })).filter(({ s }) => !S.hidden.has(s.id));

      // Y domain
      const yMin = p.yMin ?? 0;
      let target = p.yMax ?? 0;
      if (p.yMax == null) {
        let mx = 0;
        if (mode === 'stacked') {
          for (let i = i0; i < i1; i++) {
            let sum = 0;
            for (const { s } of shown) {
              const v = s.data[i] as number;
              if (v > 0) sum += v;
            }
            if (sum > mx) mx = sum;
          }
        } else {
          for (const { s } of shown) {
            for (let i = i0; i < i1; i++) {
              const v = s.data[i] as number;
              if (v > mx) mx = v;
            }
          }
        }
        target = niceMax(Math.max(mx * 1.08, p.yFloor ?? 0, yMin + 1e-9), 4);
      }
      if (S.yMaxShown <= 0 || S.reduced || !p.live) S.yMaxShown = target;
      else {
        const dt = clamp((frameTime - S.lastFrame) / 1000, 0, 0.1);
        S.yMaxShown += (target - S.yMaxShown) * (1 - Math.exp(-dt * 7));
        if (Math.abs(target - S.yMaxShown) < target * 0.002) S.yMaxShown = target;
      }
      S.lastFrame = frameTime;
      // While the scale is still easing, the live loop keeps drawing every frame; otherwise it idles (see `syncLoop`).
      S.dirty = p.live === true && S.yMaxShown !== target;
      S.framePeriod = p.live ? clamp((p.windowMs ?? 120_000) / pw / 2, 16, 500) : 16;
      const yMax = S.yMaxShown;
      const yOf = (v: number) => m.t + ph - ((v - yMin) / (yMax - yMin || 1)) * ph;

      ctx.setTransform(S.dpr, 0, 0, S.dpr, 0, 0);
      ctx.clearRect(0, 0, S.w, S.h);

      // Grid + y labels (ticks from the target so labels do not shimmer while the scale eases)
      if (!p.bare) {
        ctx.font = `500 11px ${tk.fontUi}`;
        ctx.textBaseline = 'middle';
        ctx.textAlign = 'right';
        ctx.lineWidth = 1;
        const ticks = niceTicks(yMin, target, 4);
        let widest = 0;
        for (const tv of ticks) widest = Math.max(widest, ctx.measureText(fmt(tv)).width);
        const want = clamp(Math.ceil(widest) + 14, 30, Math.max(30, S.w * 0.3));
        if (Math.abs(want - S.ml) > 1) S.ml = want; // takes effect on the next frame
        for (const tv of ticks) {
          const y = Math.round(yOf(tv)) + 0.5;
          if (y < m.t - 1 || y > m.t + ph + 1) continue;
          ctx.strokeStyle = tk.grid;
          ctx.beginPath();
          ctx.moveTo(m.l, y);
          ctx.lineTo(m.l + pw, y);
          ctx.stroke();
          ctx.fillStyle = tk.axis;
          ctx.fillText(fmt(tv), m.l - 8, y);
        }
        // X ticks
        const tz = new Date(t1).getTimezoneOffset();
        const { ticks: xt, step } = timeTicks(t0, t1, clamp(Math.floor(pw / 96), 2, 8), tz);
        ctx.textAlign = 'center';
        ctx.textBaseline = 'alphabetic';
        for (const t of xt) {
          const x = xOf(t);
          if (x < m.l + 18 || x > m.l + pw - 18) continue;
          ctx.fillStyle = tk.axis;
          ctx.fillText(formatTimeTick(t, step), x, S.h - 5);
          ctx.strokeStyle = tk.grid;
          ctx.beginPath();
          ctx.moveTo(Math.round(x) + 0.5, m.t + ph);
          ctx.lineTo(Math.round(x) + 0.5, m.t + ph + 4);
          ctx.stroke();
        }
      }

      // Selection band from the parent
      if (p.selection) {
        const a = clamp(xOf(p.selection.from), m.l, m.l + pw);
        const b = clamp(xOf(p.selection.to), m.l, m.l + pw);
        ctx.fillStyle = withAlpha(tk.ink1, 0.06);
        ctx.fillRect(a, m.t, b - a, ph);
      }

      // Series
      ctx.save();
      ctx.beginPath();
      ctx.rect(m.l, m.t - 2, pw, ph + 4);
      ctx.clip();
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';

      const count = i1 - i0;
      const idx = count > pw * 2 ? downsampleMinMax(shown[0]?.s.data ?? [], Math.floor(pw / 2), i0, i1) : null;
      const len = idx ? idx.length : Math.max(0, count);
      const at = (k: number) => (idx ? (idx[k] as number) : i0 + k);
      const smooth = (p.smooth ?? true) && len >= 3 && len < pw / 3;
      const xs = new Float64Array(len);
      for (let k = 0; k < len; k++) xs[k] = xOf(times[at(k)] as number);

      const trace = (ys: Float64Array, move: boolean, reverse = false) => {
        if (len === 0) return;
        if (!smooth) {
          if (!reverse) {
            for (let k = 0; k < len; k++) {
              if (k === 0 && move) ctx.moveTo(xs[k] as number, ys[k] as number);
              else ctx.lineTo(xs[k] as number, ys[k] as number);
            }
          } else {
            for (let k = len - 1; k >= 0; k--) ctx.lineTo(xs[k] as number, ys[k] as number);
          }
          return;
        }
        const tg = monotoneTangents(xs, ys, len);
        if (!reverse) {
          if (move) ctx.moveTo(xs[0] as number, ys[0] as number);
          else ctx.lineTo(xs[0] as number, ys[0] as number);
          for (let k = 0; k < len - 1; k++) {
            const h = ((xs[k + 1] as number) - (xs[k] as number)) / 3;
            ctx.bezierCurveTo(
              (xs[k] as number) + h,
              (ys[k] as number) + (tg[k] as number) * h,
              (xs[k + 1] as number) - h,
              (ys[k + 1] as number) - (tg[k + 1] as number) * h,
              xs[k + 1] as number,
              ys[k + 1] as number,
            );
          }
        } else {
          ctx.lineTo(xs[len - 1] as number, ys[len - 1] as number);
          for (let k = len - 1; k > 0; k--) {
            const h = ((xs[k] as number) - (xs[k - 1] as number)) / 3;
            ctx.bezierCurveTo(
              (xs[k] as number) - h,
              (ys[k] as number) - (tg[k] as number) * h,
              (xs[k - 1] as number) + h,
              (ys[k - 1] as number) + (tg[k - 1] as number) * h,
              xs[k - 1] as number,
              ys[k - 1] as number,
            );
          }
        }
      };

      const baseY = yOf(yMin);
      if (len > 0) {
        if (mode === 'stacked') {
          let lower = new Float64Array(len).fill(baseY);
          const acc = new Float64Array(len);
          const layers: { ys: Float64Array; lower: Float64Array; color: string }[] = [];
          for (const { s, i } of shown) {
            const ys = new Float64Array(len);
            for (let k = 0; k < len; k++) {
              const v = s.data[at(k)] as number;
              acc[k] = (acc[k] as number) + (v > 0 ? v : 0);
              ys[k] = yOf(acc[k] as number);
            }
            layers.push({ ys, lower, color: S.colors[i] ?? tk.other });
            lower = ys;
          }
          for (const L of layers) {
            ctx.beginPath();
            trace(L.ys, true);
            trace(L.lower, false, true);
            ctx.closePath();
            ctx.fillStyle = withAlpha(L.color, 0.5);
            ctx.fill();
          }
          for (const L of layers) {
            // 2px surface gap under each band's top edge, then the edge itself
            ctx.beginPath();
            trace(L.ys, true);
            ctx.strokeStyle = tk.surface;
            ctx.lineWidth = 3.5;
            ctx.stroke();
            ctx.strokeStyle = L.color;
            ctx.lineWidth = 1.5;
            ctx.stroke();
          }
        } else {
          for (const { s, i } of shown) {
            const color = S.colors[i] ?? tk.other;
            const ys = new Float64Array(len);
            let gaps = false;
            for (let k = 0; k < len; k++) {
              const v = s.data[at(k)] as number;
              if (Number.isFinite(v)) ys[k] = yOf(v);
              else {
                ys[k] = NaN;
                gaps = true;
              }
            }
            if (gaps) {
              // A missing sample is a gap: each run of real samples is drawn on its own, never joined through zero.
              const g = mode === 'area' ? ctx.createLinearGradient(0, m.t, 0, m.t + ph) : null;
              if (g) {
                g.addColorStop(0, withAlpha(color, shown.length > 1 ? 0.22 : 0.34));
                g.addColorStop(1, withAlpha(color, 0));
              }
              let a = 0;
              while (a < len) {
                while (a < len && (ys[a] as number) !== (ys[a] as number)) a++;
                let b = a;
                while (b < len && (ys[b] as number) === (ys[b] as number)) b++;
                if (b - a === 1) {
                  ctx.beginPath();
                  ctx.arc(xs[a] as number, ys[a] as number, 1.5, 0, Math.PI * 2);
                  ctx.fillStyle = color;
                  ctx.fill();
                } else if (b - a > 1) {
                  if (g) {
                    ctx.beginPath();
                    ctx.moveTo(xs[a] as number, ys[a] as number);
                    for (let k = a + 1; k < b; k++) ctx.lineTo(xs[k] as number, ys[k] as number);
                    ctx.lineTo(xs[b - 1] as number, baseY);
                    ctx.lineTo(xs[a] as number, baseY);
                    ctx.closePath();
                    ctx.fillStyle = g;
                    ctx.fill();
                  }
                  ctx.beginPath();
                  ctx.moveTo(xs[a] as number, ys[a] as number);
                  for (let k = a + 1; k < b; k++) ctx.lineTo(xs[k] as number, ys[k] as number);
                  ctx.strokeStyle = color;
                  ctx.lineWidth = 2;
                  ctx.stroke();
                }
                a = b;
              }
              continue;
            }
            if (mode === 'area') {
              const g = ctx.createLinearGradient(0, m.t, 0, m.t + ph);
              g.addColorStop(0, withAlpha(color, shown.length > 1 ? 0.22 : 0.34));
              g.addColorStop(1, withAlpha(color, 0));
              ctx.beginPath();
              trace(ys, true);
              ctx.lineTo(xs[len - 1] as number, baseY);
              ctx.lineTo(xs[0] as number, baseY);
              ctx.closePath();
              ctx.fillStyle = g;
              ctx.fill();
            }
            ctx.beginPath();
            trace(ys, true);
            ctx.strokeStyle = color;
            ctx.lineWidth = 2;
            ctx.stroke();
          }
        }
      }
      ctx.restore();

      // Baseline
      if (!p.bare) {
        ctx.strokeStyle = tk.grid;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(m.l, Math.round(m.t + ph) + 0.5);
        ctx.lineTo(m.l + pw, Math.round(m.t + ph) + 0.5);
        ctx.stroke();
      }

      // Brush in progress
      if (S.drag && S.drag.moved) {
        const a = clamp(Math.min(S.drag.x0, S.drag.x1), m.l, m.l + pw);
        const b = clamp(Math.max(S.drag.x0, S.drag.x1), m.l, m.l + pw);
        ctx.fillStyle = withAlpha(tk.ink1, 0.1);
        ctx.fillRect(a, m.t, b - a, ph);
        ctx.strokeStyle = tk.cross;
        ctx.lineWidth = 1;
        ctx.strokeRect(Math.round(a) + 0.5, m.t + 0.5, Math.round(b - a), ph - 1);
      }

      // Hover crosshair + tooltip
      const tip = tipRef.current;
      if (S.hover && n > 0 && !(S.drag && S.drag.moved) && S.hover.x >= m.l - 4 && S.hover.x <= m.l + pw + 4) {
        const tHover = t0 + ((S.hover.x - m.l) / pw) * (t1 - t0);
        const hi = nearestIndex(times, tHover, n);
        const hx = xOf(times[hi] as number);
        if (hi >= 0 && hx >= m.l - 1 && hx <= m.l + pw + 1) {
          ctx.strokeStyle = tk.cross;
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(Math.round(hx) + 0.5, m.t);
          ctx.lineTo(Math.round(hx) + 0.5, m.t + ph);
          ctx.stroke();
          let accv = 0;
          for (const { s, i } of shown) {
            const v = s.data[hi] as number;
            if (!Number.isFinite(v)) continue;
            accv += v > 0 ? v : 0;
            const y = yOf(mode === 'stacked' ? accv : v);
            ctx.beginPath();
            ctx.arc(hx, y, 4.5, 0, Math.PI * 2);
            ctx.fillStyle = tk.surface;
            ctx.fill();
            ctx.beginPath();
            ctx.arc(hx, y, 3, 0, Math.PI * 2);
            ctx.fillStyle = S.colors[i] ?? tk.other;
            ctx.fill();
          }
          if (tip) {
            const key = `${hi}:${times[hi]}:${shown.length}:${p.version ?? 0}`;
            if (key !== S.tipKey) {
              S.tipKey = key;
              fillTip(tip, times[hi] as number, shown, hi, fmt, S.colors, mode === 'stacked');
            }
            const flip = hx > m.l + pw * 0.58;
            tip.classList.toggle('is-flipped', flip);
            tip.classList.add('is-visible');
            tip.style.transform = `translate3d(${Math.round(hx)}px, ${Math.round(clamp(S.hover.y, m.t + 8, m.t + ph - 8))}px, 0)`;
          }
        } else tip?.classList.remove('is-visible');
      } else if (tip) {
        tip.classList.remove('is-visible');
        S.tipKey = '';
      }
      if (!p.bare && Math.abs(S.ml - m.l) > 1 && S.running) S.dirty = true;
      if (!p.bare && Math.abs(S.ml - m.l) > 1 && !S.running && !S.raf) {
        S.raf = requestAnimationFrame((t) => {
          S.raf = 0;
          draw(t);
        });
      }
    },
    [S, fmt],
  );

  /* ---------------------------------------------------------- scheduling */

  const requestDraw = useCallback(() => {
    if (S.running) {
      S.dirty = true;
      S.wake(); // the live loop draws on the next frame instead of waiting out its sleep
      return;
    }
    if (S.raf) return;
    S.raf = requestAnimationFrame((t) => {
      S.raf = 0;
      draw(t);
    });
  }, [S, draw]);

  const syncLoop = useCallback(() => {
    const should = !!S.props.live && S.visible && !document.hidden && !S.reduced;
    if (should && !S.running) {
      S.running = true;
      if (S.raf) cancelAnimationFrame(S.raf);
      // The live loop does not hold an animation frame open: a pending frame makes the browser run its whole
      // main-thread pipeline 60 times a second even when nothing is drawn. The time axis moves a pixel every
      // `windowMs / width`, so the loop sleeps for half of that (a ten-minute window repaints twice a second) and
      // asks for one frame when it wakes. New data, a hover or an easing scale (`dirty`) ask for a frame at once.
      const tick = (t: number) => {
        S.raf = 0;
        if (!S.running) return;
        draw(t);
        if (S.dirty) S.raf = requestAnimationFrame(tick);
        else S.timer = setTimeout(wake, S.framePeriod);
      };
      const wake = () => {
        S.timer = 0;
        if (S.running && !S.raf) S.raf = requestAnimationFrame(tick);
      };
      S.wake = () => {
        if (S.timer) clearTimeout(S.timer);
        wake();
      };
      S.raf = requestAnimationFrame(tick);
    } else if (!should && S.running) {
      S.running = false;
      cancelAnimationFrame(S.raf);
      if (S.timer) clearTimeout(S.timer);
      S.timer = 0;
      S.raf = 0;
    }
  }, [S, draw]);

  const resolveColors = useCallback(() => {
    const el = wrapRef.current;
    S.tokens = readTokens(el);
    S.colors = S.props.series.map((s, i) => resolveColor(s.color ?? seriesColor(i), el));
  }, [S]);

  // Size, theme, visibility, reduced motion
  useIsoLayoutEffect(() => {
    const plot = plotRef.current;
    const canvas = canvasRef.current;
    if (!plot || !canvas) return;
    const resize = (w: number, h: number) => {
      const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
      if (w === S.w && h === S.h && dpr === S.dpr) return;
      S.w = w;
      S.h = h;
      S.dpr = dpr;
      canvas.width = Math.max(1, Math.round(w * dpr));
      canvas.height = Math.max(1, Math.round(h * dpr));
      if (S.running) draw(performance.now());
      else requestDraw();
    };
    const r = plot.getBoundingClientRect();
    resolveColors();
    resize(Math.floor(r.width), Math.floor(r.height));
    const ro = typeof ResizeObserver !== 'undefined'
      ? new ResizeObserver((es) => {
          const e = es[0];
          if (e) resize(Math.floor(e.contentRect.width), Math.floor(e.contentRect.height));
        })
      : null;
    ro?.observe(plot);
    const io = typeof IntersectionObserver !== 'undefined'
      ? new IntersectionObserver((es) => {
          const e = es[es.length - 1];
          if (!e) return;
          S.visible = e.isIntersecting;
          syncLoop();
          if (S.visible) requestDraw();
        })
      : null;
    io?.observe(plot);
    const onVis = () => {
      syncLoop();
      if (!document.hidden) requestDraw();
    };
    document.addEventListener('visibilitychange', onVis);
    const mq = window.matchMedia?.('(prefers-reduced-motion: reduce)');
    const onMq = () => {
      S.reduced = !!mq?.matches;
      syncLoop();
      requestDraw();
    };
    onMq();
    mq?.addEventListener?.('change', onMq);
    const offTheme = onThemeChange(() => {
      resolveColors();
      requestDraw();
    });
    return () => {
      ro?.disconnect();
      io?.disconnect();
      document.removeEventListener('visibilitychange', onVis);
      mq?.removeEventListener?.('change', onMq);
      offTheme();
      S.running = false;
      if (S.raf) cancelAnimationFrame(S.raf);
      if (S.timer) clearTimeout(S.timer);
      S.timer = 0;
      S.raf = 0;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Redraw on any prop/data change
  const colorKey = series.map((s) => `${s.id}:${s.color ?? ''}`).join('|');
  useEffect(() => {
    resolveColors();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [colorKey]);
  useEffect(() => {
    S.tipKey = '';
    syncLoop();
    requestDraw();
  });

  /* -------------------------------------------------------- interactions */

  const local = (e: React.PointerEvent) => {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };
  const timeAt = (x: number): number => {
    const p = S.props;
    const m = p.bare ? MB : { ...M, l: S.ml };
    const pw = Math.max(1, S.w - m.l - m.r);
    const n = Math.min(p.length ?? p.times.length, p.times.length);
    let t0: number;
    let t1: number;
    if (p.live) {
      t1 = Date.now() - S.lag;
      t0 = t1 - (p.windowMs ?? 120_000);
    } else {
      t0 = p.from ?? (n ? (p.times[0] as number) : 0);
      t1 = p.to ?? (n ? (p.times[n - 1] as number) : 1);
    }
    return t0 + (clamp(x - m.l, 0, pw) / pw) * (t1 - t0);
  };

  const onPointerMove = (e: React.PointerEvent) => {
    const pt = local(e);
    S.hover = pt;
    if (S.drag) {
      S.drag.x1 = pt.x;
      if (Math.abs(S.drag.x1 - S.drag.x0) > 4) S.drag.moved = true;
    }
    requestDraw();
  };
  const onPointerLeave = () => {
    S.hover = null;
    requestDraw();
  };
  const onPointerDown = (e: React.PointerEvent) => {
    if (!brush || e.button !== 0) return;
    const pt = local(e);
    S.drag = { x0: pt.x, x1: pt.x, moved: false };
    (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
  };
  const onPointerUp = (e: React.PointerEvent) => {
    const d = S.drag;
    S.drag = null;
    (e.currentTarget as HTMLElement).releasePointerCapture?.(e.pointerId);
    if (d && d.moved) {
      const a = timeAt(Math.min(d.x0, d.x1));
      const b = timeAt(Math.max(d.x0, d.x1));
      if (b > a) S.props.onBrush?.({ from: a, to: b });
    }
    requestDraw();
  };
  const onDoubleClick = () => {
    if (brush) S.props.onBrush?.(null);
  };

  /* ------------------------------------------------------------- render */

  const n = Math.min(props.length ?? props.times.length, props.times.length);
  const legendItems: LegendItem[] = useMemo(
    () =>
      series.map((s, i) => ({
        id: s.id,
        label: s.label,
        color: s.color ?? seriesColor(i),
        hidden: hidden.has(s.id),
        variant: 'line' as const,
      })),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [colorKey, hidden, series.map((s) => s.label).join('|')],
  );
  const toggle = useCallback((id: string) => {
    setHidden((h) => {
      const next = new Set(h);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const latest = (s: TimeSeriesSeries) => (n > 0 ? (s.data[n - 1] as number) : NaN);
  const f = (v: number) => (Number.isFinite(v) ? (yFormat ? yFormat(v) : formatNumber(v) + (unit ? ` ${unit}` : '')) : 'no data');
  const summary =
    (ariaLabel ? `${ariaLabel}. ` : '') +
    (n === 0 ? 'No data yet.' : series.map((s) => `${s.label}: ${f(latest(s))}`).join(', ') + '.');
  void version;

  return (
    <div ref={wrapRef} className={cx('mp-ch-root mp-ch-ts', className)} style={style}>
      {legend && <ChartLegend items={legendItems} onToggle={toggle} compact />}
      <div
        ref={plotRef}
        className={cx('mp-ch-ts-plot', brush && 'is-brushable')}
        style={{ height }}
        role="img"
        aria-label={summary}
        onPointerMove={onPointerMove}
        onPointerLeave={onPointerLeave}
        onPointerDown={onPointerDown}
        onPointerUp={onPointerUp}
        onDoubleClick={onDoubleClick}
      >
        <canvas ref={canvasRef} className="mp-ch-canvas" aria-hidden />
        <div ref={tipRef} className="mp-ch-tip" role="presentation">
          <div className="mp-ch-tip-body" />
        </div>
      </div>
      <SrOnly>
        <table>
          <caption>{ariaLabel ?? 'Latest values'}{live ? ` at ${n ? formatClock(props.times[n - 1] as number) : 'now'}` : ''}</caption>
          <tbody>
            {series.map((s) => (
              <tr key={s.id}>
                <th scope="row">{s.label}</th>
                <td>{f(latest(s))}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </SrOnly>
    </div>
  );
}

function fillTip(
  tip: HTMLDivElement,
  time: number,
  shown: { s: TimeSeriesSeries; i: number }[],
  hi: number,
  fmt: (v: number) => string,
  colors: string[],
  showTotal: boolean,
) {
  const body = tip.firstElementChild as HTMLElement | null;
  if (!body) return;
  body.textContent = '';
  const title = document.createElement('div');
  title.className = 'mp-ch-tip-title';
  title.textContent = formatClock(time);
  body.appendChild(title);
  let total = 0;
  const row = (label: string, value: string, color?: string, emphasis?: boolean) => {
    const r = document.createElement('div');
    r.className = 'mp-ch-tip-row' + (emphasis ? ' is-emphasis' : '');
    if (color) {
      const sw = document.createElement('span');
      sw.className = 'mp-ch-swatch mp-ch-swatch--line';
      sw.style.setProperty('--mp-ch-c', color);
      r.appendChild(sw);
    }
    const l = document.createElement('span');
    l.className = 'mp-ch-tip-label';
    l.textContent = label;
    const v = document.createElement('span');
    v.className = 'mp-ch-tip-value';
    v.textContent = value;
    r.append(l, v);
    body.appendChild(r);
  };
  for (const { s, i } of shown) {
    const v = s.data[hi] as number;
    if (Number.isFinite(v)) total += v;
    row(s.label, Number.isFinite(v) ? fmt(v) : '–', colors[i]);
  }
  if (showTotal && shown.length > 1) row('Total', fmt(total), undefined, true);
}

import { Agent, request } from 'node:http';
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https';
import type { MonitorLlmSlot } from '@moonpie/shared';
import { round } from './types.js';

/** GET a small text body; null on any failure, a non-200 answer, or after `timeoutMs`. */
export type TextFetcher = (url: string, timeoutMs: number, headers?: Record<string, string>) => Promise<string | null>;

/** A replica to poll; `authorization` is the header its llama-server takes (our replicas have a key of their own). */
export interface ScrapeTarget {
  id: string;
  url: string;
  authorization?: string | null;
}

// Replicas are polled every few seconds for as long as they live: keep the connection instead of opening two per poll.
const keepAlive = new Agent({ keepAlive: true, maxSockets: 4, keepAliveMsecs: 30_000 });
const keepAliveTls = new HttpsAgent({ keepAlive: true, maxSockets: 4, keepAliveMsecs: 30_000 });

export const fetchText: TextFetcher = (url, timeoutMs, headers = {}) =>
  new Promise((resolve) => {
    let settled = false;
    const done = (value: string | null): void => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    try {
      const secure = url.startsWith('https:');
      const req = (secure ? httpsRequest : request)(url, { method: 'GET', timeout: timeoutMs, agent: secure ? keepAliveTls : keepAlive, headers }, (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          return done(null);
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > 2 * 1024 * 1024) {
            req.destroy();
            return done(null);
          }
          chunks.push(chunk);
        });
        res.on('end', () => done(Buffer.concat(chunks).toString('utf8')));
        res.on('error', () => done(null));
      });
      req.on('timeout', () => req.destroy());
      req.on('error', () => done(null));
      req.end();
    } catch {
      done(null);
    }
  });

/** llama-server `/metrics` (Prometheus text): `llamacpp:name value` lines to a map without the prefix. */
export function parseLlamaMetrics(text: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const line of text.split('\n')) {
    if (line.startsWith('#')) continue;
    const match = /^llamacpp:([A-Za-z0-9_]+)(?:\{[^}]*\})?\s+([-+0-9.eE]+|NaN|[-+]?Inf)\s*$/.exec(line);
    if (!match) continue;
    const value = Number(match[2]);
    if (Number.isFinite(value)) out[match[1] as string] = value;
  }
  return out;
}

/** llama-server `/slots`: only counts leave this function, never sampling parameters or prompt text. */
export function parseLlamaSlots(text: string): MonitorLlmSlot[] | null {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    return null;
  }
  if (!Array.isArray(doc)) return null;
  const slots: MonitorLlmSlot[] = [];
  for (const raw of doc) {
    if (typeof raw !== 'object' || raw === null) continue;
    const slot = raw as Record<string, unknown>;
    const n = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0);
    const next = Array.isArray(slot.next_token) ? (slot.next_token[0] as Record<string, unknown> | undefined) : (slot.next_token as Record<string, unknown> | undefined);
    const decoded = n(next?.n_decoded);
    const processing = slot.is_processing === true;
    const ctxMax = n(slot.n_ctx);
    slots.push({
      id: n(slot.id),
      state: !processing ? 'idle' : decoded > 0 ? 'generating' : 'reading',
      // An idle slot still holds its last conversation (the prompt cache); report what a busy one is using.
      ctx_used: Math.min(ctxMax || Infinity, n(slot.n_prompt_tokens) + (processing ? decoded : 0)),
      ctx_max: ctxMax,
    });
  }
  return slots;
}

export interface ReplicaStats {
  tokens_in_per_s: number | null;
  tokens_out_per_s: number | null;
  slots: MonitorLlmSlot[] | null;
  /** Fresh and cached prompt tokens over the window, for the cache hit ratio. */
  window_prompt: number;
  window_cached: number;
  /** Seconds since the upstream last answered `/metrics`; null when it never did. */
  metrics_age_s: number | null;
}

interface Counters {
  time: number;
  prompt: number;
  cached: number;
  predicted: number;
}

interface ReplicaState {
  history: Counters[];
  stats: ReplicaStats;
  lastMetricsAt: number | null;
}

const WINDOW_S = 300;

/**
 * Polls each replica's `/metrics` and `/slots`. Token rates are counter deltas between two polls, so they show a
 * generation while it runs (the `requests` table only knows it once it has finished).
 */
export class LlamaScraper {
  private readonly replicas = new Map<string, ReplicaState>();
  private polling = false;

  constructor(private readonly fetch: TextFetcher = fetchText) {}

  /** Poll every target once. A poll still running from the previous tick is not started again. */
  async poll(targets: readonly ScrapeTarget[], now: number, timeoutMs = 1500): Promise<void> {
    if (this.polling) return;
    this.polling = true;
    try {
      const ids = new Set(targets.map((target) => target.id));
      for (const id of this.replicas.keys()) if (!ids.has(id)) this.replicas.delete(id);
      await Promise.all(targets.map((target) => this.pollOne(target, now, timeoutMs)));
    } finally {
      this.polling = false;
    }
  }

  private async pollOne(target: ScrapeTarget, now: number, timeoutMs: number): Promise<void> {
    const base = target.url.replace(/\/+$/, '');
    const headers = target.authorization ? { authorization: target.authorization } : undefined;
    const [metricsText, slotsText] = await Promise.all([this.fetch(`${base}/metrics`, timeoutMs, headers), this.fetch(`${base}/slots`, timeoutMs, headers)]);
    const state = this.replicas.get(target.id) ?? { history: [], stats: { tokens_in_per_s: null, tokens_out_per_s: null, slots: null, window_prompt: 0, window_cached: 0, metrics_age_s: null }, lastMetricsAt: null };
    const stats: ReplicaStats = { tokens_in_per_s: null, tokens_out_per_s: null, slots: slotsText ? parseLlamaSlots(slotsText) : null, window_prompt: 0, window_cached: 0, metrics_age_s: null };
    if (metricsText) {
      const metrics = parseLlamaMetrics(metricsText);
      const current: Counters = { time: now, prompt: metrics.prompt_tokens_total ?? 0, cached: metrics.prompt_tokens_cached_total ?? 0, predicted: metrics.tokens_predicted_total ?? 0 };
      const previous = state.history[state.history.length - 1];
      // Counters start again from zero when a replica restarts: drop the history instead of reporting a negative rate.
      if (previous && (current.prompt < previous.prompt || current.predicted < previous.predicted || current.cached < previous.cached)) state.history = [];
      const last = state.history[state.history.length - 1];
      if (last && now > last.time) {
        stats.tokens_in_per_s = round((current.prompt - last.prompt) / (now - last.time), 1);
        stats.tokens_out_per_s = round((current.predicted - last.predicted) / (now - last.time), 1);
      }
      state.history.push(current);
      while (state.history.length > 2 && now - (state.history[0] as Counters).time > WINDOW_S) state.history.shift();
      const first = state.history[0] as Counters;
      stats.window_prompt = current.prompt - first.prompt;
      stats.window_cached = current.cached - first.cached;
      state.lastMetricsAt = now;
    }
    stats.metrics_age_s = state.lastMetricsAt === null ? null : now - state.lastMetricsAt;
    state.stats = stats;
    this.replicas.set(target.id, state);
  }

  get(id: string): ReplicaStats | null {
    return this.replicas.get(id)?.stats ?? null;
  }
}

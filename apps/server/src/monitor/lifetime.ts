import { readFileSync } from 'node:fs';
import type { MonitorLifetime, MonitorPrices, MonitorUsageCounts } from '@moonpie/shared';
import type { Database, Row } from '../db/database.js';
import type { EnergyState } from './collectors/power.js';
import { EVENT_COUNTED_SQL, addEvent, zeroCounts } from './usage.js';

const LEDGER_KEY = 'monitor.lifetime';
export const ENERGY_KEY = 'monitor.energy';

interface Baseline {
  imported_at: number;
  source: string;
  tokens: { input_tokens: number; cached_tokens: number; output_tokens: number; requests: number; first: number | null };
  generators: { images: number; assets_3d: number; sounds: number; videos: number; video_seconds: number; generation_seconds: number; first: number | null };
  energy_kwh: number;
  energy_since: number | null;
}

/**
 * Running totals that outlive the 400-day pruning of `usage_events`. `cursor` is the last usage event folded in;
 * `request_cursor` and `job_cursor` do the same for the durations held in `requests` and `jobs`.
 */
interface Ledger {
  since: number;
  cursor: number;
  request_cursor: number;
  job_cursor: number;
  llm_requests: number;
  /**
   * Failed generator jobs. Kept apart from `totals.failed`, which also counts failed LLM requests (it feeds the
   * usage tables, where one column serves both).
   */
  generator_failed: number;
  /** Seconds generator jobs ran. `totals.generation_seconds` also holds the duration of LLM requests. */
  generator_seconds: number;
  first_generator: number | null;
  totals: MonitorUsageCounts;
  baseline: Baseline | null;
}

export function readSetting<T>(db: Database, key: string): T | null {
  const row = db.get<{ value: string }>('SELECT value FROM settings WHERE key = ?', key);
  if (!row) return null;
  try {
    return JSON.parse(row.value) as T;
  } catch {
    return null;
  }
}

export function writeSetting(db: Database, key: string, value: unknown, now: number): void {
  db.run('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at', key, JSON.stringify(value), now);
}

function loadLedger(db: Database, now: number): Ledger {
  const stored = readSetting<Ledger>(db, LEDGER_KEY);
  if (stored && typeof stored.cursor === 'number' && stored.totals) {
    // Ledgers written before `generator_failed` existed reported `totals.failed` (LLM failures included) as failed
    // generator jobs. Count the real figure once from the events already folded in.
    const generatorFailed =
      typeof stored.generator_failed === 'number'
        ? stored.generator_failed
        : (db.get<{ n: number | null }>('SELECT SUM(failed) AS n FROM usage_events WHERE jobs > 0 AND id <= ? AND import_ref IS NULL', stored.cursor)?.n ?? 0);
    const generatorSeconds =
      typeof stored.generator_seconds === 'number'
        ? stored.generator_seconds
        : (db.get<{ s: number | null }>('SELECT SUM(finished_at - started_at) AS s FROM jobs WHERE finished_at <= ? AND started_at IS NOT NULL', stored.job_cursor ?? 0)?.s ?? 0);
    return { ...stored, generator_failed: generatorFailed, generator_seconds: generatorSeconds, totals: { ...zeroCounts(), ...stored.totals } };
  }
  // A new ledger starts with what is already recorded, so installing the monitor late loses nothing still on disk.
  const first = db.get<{ t: number | null }>('SELECT MIN(time) AS t FROM usage_events WHERE import_ref IS NULL')?.t;
  return { since: first ?? now, cursor: 0, request_cursor: 0, job_cursor: 0, llm_requests: 0, generator_failed: 0, generator_seconds: 0, first_generator: null, totals: zeroCounts(), baseline: null };
}

/** Fold new usage into the ledger. Cheap when nothing happened (three indexed lookups). */
export function foldLifetime(db: Database, now: number): void {
  const ledger = loadLedger(db, now);
  const stored = readSetting<Partial<Ledger>>(db, LEDGER_KEY);
  let changed = stored === null || typeof stored.generator_failed !== 'number' || typeof stored.generator_seconds !== 'number';
  const events = db.all<Row & { kind: string; n: number; failed: number; prompt: number; cached: number; output: number; jobs: number; units: number; counted: number; last: number; first: number }>(
    `SELECT kind, COUNT(*) AS n, SUM(failed) AS failed, SUM(prompt_tokens) AS prompt, SUM(cached_tokens) AS cached, SUM(output_tokens) AS output,
            SUM(jobs) AS jobs, SUM(units) AS units, ${EVENT_COUNTED_SQL} AS counted, MAX(id) AS last, MIN(time) AS first
     FROM usage_events WHERE id > ? AND import_ref IS NULL GROUP BY kind`,
    ledger.cursor,
  );
  for (const row of events) {
    addEvent(ledger.totals, row.kind, row);
    if (row.jobs === 0) ledger.llm_requests += row.n;
    else {
      ledger.generator_failed += row.failed;
      if (ledger.first_generator === null || row.first < ledger.first_generator) ledger.first_generator = row.first;
    }
    ledger.cursor = Math.max(ledger.cursor, row.last);
    changed = true;
  }
  const requests = db.get<{ s: number | null; last: number | null }>('SELECT SUM(duration_ms) / 1000.0 AS s, MAX(rowid) AS last FROM requests WHERE rowid > ?', ledger.request_cursor);
  if (requests?.last) {
    ledger.totals.generation_seconds += requests.s ?? 0;
    ledger.request_cursor = requests.last;
    changed = true;
  }
  // Jobs are folded once they are a few seconds finished, so a row being written right now is not missed.
  const until = now - 5;
  const jobs = db.get<{ s: number | null; n: number }>(
    'SELECT SUM(finished_at - started_at) AS s, COUNT(*) AS n FROM jobs WHERE finished_at > ? AND finished_at <= ? AND started_at IS NOT NULL',
    ledger.job_cursor,
    until,
  );
  if (jobs && jobs.n > 0) {
    ledger.totals.generation_seconds += jobs.s ?? 0;
    ledger.generator_seconds += jobs.s ?? 0;
    changed = true;
  }
  if (until > ledger.job_cursor && jobs && jobs.n > 0) ledger.job_cursor = until;
  if (changed) writeSetting(db, LEDGER_KEY, ledger, now);
}

const money = (value: number): number => Math.round(value * 100) / 100;

/**
 * Lifetime totals and what the same work would have cost at a hosted API. The formula is the legacy one
 * (the legacy stack's savings estimate): tokens by the million at three prices, a flat price per image, 3D asset and
 * sound, and a price per second of video. Energy is reported beside the savings, not subtracted from them.
 */
export function lifetimeReport(db: Database, prices: MonitorPrices, energy: EnergyState, now: number): MonitorLifetime {
  const ledger = loadLedger(db, now);
  const base = ledger.baseline;
  const t = ledger.totals;
  const tokens = {
    input_tokens: t.input_tokens + (base?.tokens.input_tokens ?? 0),
    cached_tokens: t.cached_tokens + (base?.tokens.cached_tokens ?? 0),
    output_tokens: t.output_tokens + (base?.tokens.output_tokens ?? 0),
  };
  const firsts = [ledger.first_generator, base?.generators.first ?? null].filter((value): value is number => value !== null);
  const generators = {
    images: t.images + (base?.generators.images ?? 0),
    cutouts: t.cutouts,
    assets_3d: t.assets_3d + (base?.generators.assets_3d ?? 0),
    sounds: t.sounds + (base?.generators.sounds ?? 0),
    videos: t.videos + (base?.generators.videos ?? 0),
    video_seconds: money(t.video_seconds + (base?.generators.video_seconds ?? 0)),
    speech: t.speech,
    jobs: t.jobs,
    failed: ledger.generator_failed,
    generation_seconds: money(ledger.generator_seconds + (base?.generators.generation_seconds ?? 0)),
    first: firsts.length ? Math.min(...firsts) : null,
  };
  const savings = {
    llm: money((tokens.input_tokens / 1e6) * prices.llm_input_per_m + (tokens.cached_tokens / 1e6) * prices.llm_cached_input_per_m + (tokens.output_tokens / 1e6) * prices.llm_output_per_m),
    images: money(generators.images * prices.image_each),
    assets_3d: money(generators.assets_3d * prices.asset_3d_each),
    sounds: money(generators.sounds * prices.sound_each),
    video: money(generators.video_seconds * prices.video_per_second),
  };
  const kwh = energy.kwh + (base?.energy_kwh ?? 0);
  return {
    tokens: {
      ...tokens,
      total_tokens: tokens.input_tokens + tokens.cached_tokens + tokens.output_tokens,
      requests: ledger.llm_requests + (base?.tokens.requests ?? 0),
      since: Math.min(ledger.since, base?.tokens.first ?? ledger.since),
      exact_since: ledger.since,
    },
    generators,
    savings: { ...savings, total: money(savings.llm + savings.images + savings.assets_3d + savings.sounds + savings.video) },
    energy: { kwh: money(kwh), since: Math.min(energy.since, base?.energy_since ?? energy.since), cost: money(kwh * prices.electricity_per_kwh) },
    prices,
    baseline: base
      ? { imported_at: base.imported_at, source: base.source, tokens: base.tokens.input_tokens + base.tokens.cached_tokens + base.tokens.output_tokens, requests: base.tokens.requests, energy_kwh: money(base.energy_kwh) }
      : null,
  };
}

function readJson(file: string): Record<string, unknown> | null {
  try {
    const doc: unknown = JSON.parse(readFileSync(file, 'utf8'));
    return typeof doc === 'object' && doc !== null && !Array.isArray(doc) ? (doc as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const int = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : 0);
const float = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0);
const timeOrNull = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null);

export interface LegacyImportOptions {
  /** The legacy ledger, `/var/lib/ai3d-power/lifetime.json`: token totals and energy. */
  ledgerFile: string;
  /** Optional: the legacy `power.json`, whose `lifetime.generators` holds the image, 3D, sound and video totals. */
  powerFile?: string;
  /** Optional: the generator usage log (`usage.jsonl`), used when `powerFile` is absent or has no totals. */
  generatorUsageFile?: string;
  now?: number;
}

/**
 * Take the old stack's lifetime totals as this server's baseline (the cutover script calls this once, after the old
 * services have stopped). It replaces any earlier baseline, so running it twice does not count anything twice.
 * Returns the baseline that was stored; throws when the ledger file cannot be read.
 */
export function importLegacyLifetime(db: Database, options: LegacyImportOptions): NonNullable<MonitorLifetime['baseline']> & { generators: Baseline['generators'] } {
  const now = options.now ?? Date.now() / 1000;
  const doc = readJson(options.ledgerFile);
  const old = (doc?.baseline ?? null) as Record<string, unknown> | null;
  const live = (doc?.live ?? null) as Record<string, unknown> | null;
  if (!doc || !old || !live) throw new Error(`${options.ledgerFile} is not a legacy lifetime ledger`);
  const both = (key: string): number => int(old[key]) + int(live[key]);

  const generators: Baseline['generators'] = { images: 0, assets_3d: 0, sounds: 0, videos: 0, video_seconds: 0, generation_seconds: 0, first: null };
  const fromPower = options.powerFile ? ((readJson(options.powerFile)?.lifetime as Record<string, unknown> | undefined)?.generators as Record<string, unknown> | undefined) : undefined;
  if (fromPower) {
    generators.images = int(fromPower.images);
    generators.assets_3d = int(fromPower.assets_3d);
    generators.sounds = int(fromPower.sounds);
    generators.videos = int(fromPower.videos);
    generators.video_seconds = float(fromPower.video_seconds);
    generators.generation_seconds = float(fromPower.generation_seconds);
    generators.first = timeOrNull(fromPower.first);
  } else if (options.generatorUsageFile) {
    let text = '';
    try {
      text = readFileSync(options.generatorUsageFile, 'utf8');
    } catch {
      text = '';
    }
    for (const line of text.split('\n')) {
      let event: Record<string, unknown>;
      try {
        event = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (!event || event.source_type !== 'generator') continue;
      generators.images += int(event.image_count);
      generators.assets_3d += int(event.assets_3d);
      generators.sounds += int(event.sounds);
      generators.videos += int(event.videos);
      generators.video_seconds += float(event.video_seconds);
      generators.generation_seconds += float(event.generation_seconds);
      const time = timeOrNull(event.time);
      if (time !== null && (generators.first === null || time < generators.first)) generators.first = time;
    }
  }

  const baseline: Baseline = {
    imported_at: now,
    source: options.ledgerFile,
    tokens: { input_tokens: both('input_tokens'), cached_tokens: both('cached_tokens'), output_tokens: both('output_tokens'), requests: both('requests'), first: timeOrNull(old.first) ?? timeOrNull(doc.since) },
    generators,
    energy_kwh: float(doc.energy_kwh),
    energy_since: timeOrNull(doc.energy_since),
  };
  const ledger = loadLedger(db, now);
  ledger.baseline = baseline;
  writeSetting(db, LEDGER_KEY, ledger, now);
  return {
    imported_at: now,
    source: baseline.source,
    tokens: baseline.tokens.input_tokens + baseline.tokens.cached_tokens + baseline.tokens.output_tokens,
    requests: baseline.tokens.requests,
    energy_kwh: baseline.energy_kwh,
    generators,
  };
}

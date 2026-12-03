import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Database } from '../db/database.js';

/**
 * `key_id` of imported rows that could not be attributed to an imported key (no map, or a key that was revoked
 * before the cutover and therefore never imported), and of every generator row (the old generator log has no key).
 */
export const LEGACY_USAGE_BUCKET = 'legacy';

const GENERATOR_SOURCES: Record<string, { kind: string; model: (legacyModel: string) => string }> = {
  'flux-image-api': { kind: 'image', model: () => 'image' },
  'trellis-3d-api': { kind: '3d', model: () => '3d' },
  'sound-api': { kind: 'sound', model: (legacyModel) => (/stable\s*audio/i.test(legacyModel) ? 'sound-sa3' : 'sound') },
  'video-api': { kind: 'video', model: () => 'video' },
};

export interface LegacyUsageImportOptions {
  /** The old per-key LLM usage log (`api-usage.jsonl`): `{time, key_id, cached_tokens, output_tokens}` per line. */
  strataUsageFile?: string;
  /** The old generator usage log (`usage.jsonl`): one line per finished job, `source_type: "generator"`. */
  generatorUsageFile?: string;
  /**
   * Legacy `key_id` -> Moon-Pie key id or key name. `auto` derives it from the names `import-legacy-keys` gave the
   * imported keys (`legacy-strata-primary`, `legacy-strata-<label>-<first 6 of the old id>`). Without a map every
   * row goes to the `legacy` bucket.
   */
  keyMap?: Record<string, string> | 'auto';
  /** Model id recorded on the imported LLM rows (the old log has none). Default: none (`unknown` in the tables). */
  llmModel?: string | null;
  /** Rows older than this many days are skipped (they would be pruned at once anyway). */
  retentionDays?: number;
  /** Parse and count only; write nothing. */
  dryRun?: boolean;
  now?: number;
}

export interface LegacyUsageSourceResult {
  file: string | null;
  lines: number;
  imported: number;
  /** Already present from an earlier import. */
  duplicates: number;
  /** Not JSON, no usable time, or (generator log) not a generator row / an unknown source. */
  skipped: number;
  /** Older than the retention period. */
  too_old: number;
  first_time: number | null;
  last_time: number | null;
}

export interface LegacyUsageImportResult {
  dry_run: boolean;
  strata: LegacyUsageSourceResult & {
    mapped: number;
    unmapped: number;
    /** Rows of an earlier import moved from the `legacy` bucket to a key this run could map. */
    remapped: number;
    legacy_key_ids: number;
    mapped_key_ids: number;
  };
  generators: LegacyUsageSourceResult & { by_kind: Record<string, number>; failed: number };
  totals: { imported: number; duplicates: number; cached_tokens: number; output_tokens: number };
}

const emptySource = (file: string | null): LegacyUsageSourceResult => ({ file, lines: 0, imported: 0, duplicates: 0, skipped: 0, too_old: 0, first_time: null, last_time: null });
const num = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0);
const whole = (value: unknown): number => Math.round(num(value));

function lines(file: string): string[] {
  return readFileSync(file, 'utf8').split('\n').map((line) => line.trim()).filter(Boolean);
}

/** A reference that is the same every time the same file is read: the line's hash and which copy of that line it is. */
function referencer(source: string): (line: string) => string {
  const seen = new Map<string, number>();
  return (line) => {
    const hash = createHash('sha256').update(line).digest('hex').slice(0, 24);
    const copy = seen.get(hash) ?? 0;
    seen.set(hash, copy + 1);
    return `${source}:${hash}:${copy}`;
  };
}

function resolveKeyMap(db: Database, keyMap: LegacyUsageImportOptions['keyMap']): (legacyId: string) => string | null {
  if (!keyMap) return () => null;
  const keys = db.all<{ id: string; name: string; legacy: number }>('SELECT id, name, legacy FROM api_keys');
  const byId = new Map(keys.map((key) => [key.id, key.id]));
  const byName = new Map(keys.map((key) => [key.name, key.id]));
  if (keyMap === 'auto') {
    const strata = keys.filter((key) => key.legacy === 1 && key.name.startsWith('legacy-strata-'));
    return (legacyId) => {
      if (legacyId === 'primary') return byName.get('legacy-strata-primary') ?? null;
      // legacy-keys.jq: the name ends with the first six letters and digits of the old row id.
      const suffix = legacyId.replace(/[^A-Za-z0-9]/g, '').slice(0, 6);
      if (suffix.length < 4) return null;
      const matches = strata.filter((key) => key.name.endsWith(`-${suffix}`));
      return matches.length === 1 ? (matches[0] as { id: string }).id : null;
    };
  }
  const resolved = new Map<string, string>();
  for (const [legacyId, target] of Object.entries(keyMap)) {
    const id = byId.get(target) ?? byName.get(target);
    if (id) resolved.set(legacyId, id);
  }
  return (legacyId) => resolved.get(legacyId) ?? null;
}

/**
 * Bring the old stack's usage history into `usage_events`, so the Monitor's 1h / 24h / 7d / 30d usage tables keep
 * their history after the cutover (the cutover script calls this after the old services have stopped).
 *
 * - LLM rows: one event per line of the Strata log, kind `chat`, `cached_tokens` and `output_tokens` as logged (the
 *   old log never held fresh input tokens), attributed through `keyMap` or to the `legacy` bucket.
 * - Generator rows: kind `image` / `3d` / `sound` / `video`, `jobs: 1`, the count or the seconds of video in
 *   `units`, the generation time in `duration_s`, `key_id` = `legacy`.
 *
 * Idempotent: every row carries `import_ref` (source, hash of the line, which copy of that line), which is unique in
 * the table, so a second run adds only lines that are new. Imported rows keep their original time, never count
 * against a key's quota or rate, and are left out of the lifetime ledger (its baseline already holds them).
 * The files hold no secrets (ids, counts and times); nothing of their content is logged.
 */
export function importLegacyUsage(db: Database, options: LegacyUsageImportOptions): LegacyUsageImportResult {
  const now = options.now ?? Date.now() / 1000;
  const horizon = now - (options.retentionDays ?? 400) * 86400;
  const dryRun = options.dryRun === true;
  const mapKey = resolveKeyMap(db, options.keyMap);
  const result: LegacyUsageImportResult = {
    dry_run: dryRun,
    strata: { ...emptySource(options.strataUsageFile ?? null), mapped: 0, unmapped: 0, remapped: 0, legacy_key_ids: 0, mapped_key_ids: 0 },
    generators: { ...emptySource(options.generatorUsageFile ?? null), by_kind: {}, failed: 0 },
    totals: { imported: 0, duplicates: 0, cached_tokens: 0, output_tokens: 0 },
  };

  const insert = (source: LegacyUsageSourceResult, time: number, ref: string, row: { key_id: string; kind: string; model: string | null; cached: number; output: number; jobs: number; units: number; failed: boolean; duration: number }): boolean => {
    const fresh = dryRun
      ? db.get('SELECT 1 FROM usage_events WHERE import_ref = ?', ref) === undefined
      : db.run(
          `INSERT OR IGNORE INTO usage_events (time, key_id, kind, model, request_id, prompt_tokens, cached_tokens, output_tokens, jobs, units, failed, import_ref, duration_s)
           VALUES (?,?,?,?,NULL,0,?,?,?,?,?,?,?)`,
          time, row.key_id, row.kind, row.model, row.cached, row.output, row.jobs, row.units, row.failed ? 1 : 0, ref, row.duration,
        ).changes > 0;
    if (fresh) {
      source.imported += 1;
      source.first_time = source.first_time === null ? time : Math.min(source.first_time, time);
      source.last_time = source.last_time === null ? time : Math.max(source.last_time, time);
    } else source.duplicates += 1;
    return fresh;
  };
  const usableTime = (source: LegacyUsageSourceResult, value: unknown): number | null => {
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > now + 86400) {
      source.skipped += 1;
      return null;
    }
    if (value < horizon) {
      source.too_old += 1;
      return null;
    }
    return value;
  };
  const parse = (source: LegacyUsageSourceResult, line: string): Record<string, unknown> | null => {
    source.lines += 1;
    try {
      const doc: unknown = JSON.parse(line);
      if (typeof doc === 'object' && doc !== null && !Array.isArray(doc)) return doc as Record<string, unknown>;
    } catch {
      // Counted below.
    }
    source.skipped += 1;
    return null;
  };

  db.transaction(() => {
    if (options.strataUsageFile) {
      const refOf = referencer('strata');
      const legacyIds = new Set<string>();
      const mappedIds = new Set<string>();
      for (const line of lines(options.strataUsageFile)) {
        const ref = refOf(line);
        const event = parse(result.strata, line);
        if (!event) continue;
        const time = usableTime(result.strata, event.time);
        if (time === null) continue;
        const legacyId = typeof event.key_id === 'string' && event.key_id ? event.key_id : 'primary';
        const keyId = mapKey(legacyId);
        legacyIds.add(legacyId);
        if (keyId) mappedIds.add(legacyId);
        const cached = whole(event.cached_tokens);
        const output = whole(event.output_tokens);
        if (insert(result.strata, time, ref, { key_id: keyId ?? LEGACY_USAGE_BUCKET, kind: 'chat', model: options.llmModel ?? null, cached, output, jobs: 0, units: 0, failed: false, duration: 0 })) {
          if (keyId) result.strata.mapped += 1;
          else result.strata.unmapped += 1;
          result.totals.cached_tokens += cached;
          result.totals.output_tokens += output;
        } else if (keyId && !dryRun) {
          // Imported earlier without a map (or before the key was imported): attribute it now.
          result.strata.remapped += db.run('UPDATE usage_events SET key_id = ? WHERE import_ref = ? AND key_id = ?', keyId, ref, LEGACY_USAGE_BUCKET).changes;
        }
      }
      result.strata.legacy_key_ids = legacyIds.size;
      result.strata.mapped_key_ids = mappedIds.size;
    }
    if (options.generatorUsageFile) {
      const refOf = referencer('generator');
      for (const line of lines(options.generatorUsageFile)) {
        const ref = refOf(line);
        const event = parse(result.generators, line);
        if (!event) continue;
        const source = event.source_type === 'generator' && typeof event.source_id === 'string' ? GENERATOR_SOURCES[event.source_id] : undefined;
        if (!source) {
          // LLM rows of the old dashboard, and services this server does not know.
          result.generators.skipped += 1;
          continue;
        }
        const time = usableTime(result.generators, event.time);
        if (time === null) continue;
        const failed = num(event.failed_requests) > 0;
        const units = source.kind === 'image' ? whole(event.image_count) : source.kind === 'video' ? num(event.video_seconds) : 0;
        const model = source.model(typeof event.model === 'string' ? event.model : '');
        if (insert(result.generators, time, ref, { key_id: LEGACY_USAGE_BUCKET, kind: source.kind, model, cached: 0, output: 0, jobs: 1, units: failed ? 0 : units, failed, duration: num(event.generation_seconds) })) {
          result.generators.by_kind[source.kind] = (result.generators.by_kind[source.kind] ?? 0) + 1;
          if (failed) result.generators.failed += 1;
        }
      }
    }
  });
  result.totals.imported = result.strata.imported + result.generators.imported;
  result.totals.duplicates = result.strata.duplicates + result.generators.duplicates;
  return result;
}

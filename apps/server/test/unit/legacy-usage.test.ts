import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { KeyStore } from '../../src/auth/keys.js';
import { Database } from '../../src/db/database.js';
import { foldLifetime, lifetimeReport } from '../../src/monitor/lifetime.js';
import { usageReport } from '../../src/monitor/usage.js';
import { RateLimits } from '../../src/ratelimit/limits.js';
import { LEGACY_USAGE_BUCKET, importLegacyUsage } from '../../src/usage/legacy-import.js';
import { UsageRecorder } from '../../src/usage/recorder.js';
import { validateConfig } from '../../src/config/store.js';

// Shapes of the old Strata API usage log and the old studios' usage.jsonl (see test/generators/CONFORMANCE.md).
const NOW = 1_795_000_000;
const strataLine = (ago: number, keyId: string, cached: number, output: number): string => JSON.stringify({ time: NOW - ago + 0.123, key_id: keyId, cached_tokens: cached, output_tokens: output });
const generatorLine = (ago: number, sourceId: string, extra: Record<string, unknown>): string =>
  JSON.stringify({ time: NOW - ago, source_type: 'generator', source_id: sourceId, source_label: 'x', model: 'm', input_tokens: 0, output_tokens: 0, total_tokens: 0, requests: 1, image_count: 0, assets_3d: 0, generation_seconds: 12.5, failed_requests: 0, ...extra });

describe('importLegacyUsage', () => {
  let dir: string;
  let db: Database;
  let keys: KeyStore;
  let strata: string;
  let generators: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'moonpie-usage-import-'));
    db = new Database(join(dir, 'db.sqlite'));
    db.migrate();
    keys = new KeyStore(db);
    strata = join(dir, 'api-usage.jsonl');
    generators = join(dir, 'usage.jsonl');
    writeFileSync(
      strata,
      [
        strataLine(600, 'primary', 1000, 50),
        strataLine(500, 'primary', 2000, 60),
        strataLine(400, 'a1b2c3d4e5f6', 300, 7),
        strataLine(300, 'gone-key-99', 10, 1),
        strataLine(300, 'gone-key-99', 10, 1).replace('0.123', '0.5'),
        'not json',
        JSON.stringify({ key_id: 'primary', cached_tokens: 1 }), // no time
        strataLine(500 * 86400, 'primary', 9, 9), // older than the retention period
      ].join('\n') + '\n',
    );
    const image = generatorLine(900, 'flux-image-api', { image_count: 1, image_seconds: 12.5 });
    writeFileSync(
      generators,
      [
        image,
        image, // two identical lines are two jobs
        generatorLine(800, 'flux-image-api', { failed_requests: 1 }),
        generatorLine(700, 'trellis-3d-api', { assets_3d: 1 }),
        generatorLine(650, 'sound-api', { sounds: 1, model: 'Stable Audio 3 Small SFX' }),
        generatorLine(640, 'sound-api', { sounds: 1, model: 'MOSS-SoundEffect v2.0' }),
        generatorLine(600, 'video-api', { videos: 1, video_seconds: 5.06, generation_seconds: 300 }),
        JSON.stringify({ time: NOW - 100, source_type: 'llm', source_id: 'dashboard', input_tokens: 5, output_tokens: 5 }),
        generatorLine(100, 'something-else', {}),
      ].join('\n') + '\n',
    );
  });

  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('imports both logs into usage_events, to the legacy bucket when no map is given', () => {
    const result = importLegacyUsage(db, { strataUsageFile: strata, generatorUsageFile: generators, now: NOW });
    expect(result.strata).toMatchObject({ lines: 8, imported: 5, duplicates: 0, skipped: 2, too_old: 1, mapped: 0, unmapped: 5, legacy_key_ids: 3 });
    expect(result.generators).toMatchObject({ lines: 9, imported: 7, skipped: 2, failed: 1, by_kind: { image: 3, '3d': 1, sound: 2, video: 1 } });
    expect(result.totals).toMatchObject({ imported: 12, cached_tokens: 3320, output_tokens: 119 });
    const rows = db.all<{ key_id: string; kind: string; model: string | null; n: number }>('SELECT key_id, kind, model, COUNT(*) AS n FROM usage_events GROUP BY key_id, kind, model ORDER BY kind, model');
    expect(rows).toEqual([
      { key_id: 'legacy', kind: '3d', model: '3d', n: 1 },
      { key_id: 'legacy', kind: 'chat', model: null, n: 5 },
      { key_id: 'legacy', kind: 'image', model: 'image', n: 3 },
      { key_id: 'legacy', kind: 'sound', model: 'sound', n: 1 },
      { key_id: 'legacy', kind: 'sound', model: 'sound-sa3', n: 1 },
      { key_id: 'legacy', kind: 'video', model: 'video', n: 1 },
    ]);
    // Original times are kept.
    expect(db.get<{ t: number }>("SELECT MIN(time) AS t FROM usage_events WHERE kind = 'image'")?.t).toBe(NOW - 900);
  });

  it('is idempotent, and a later run adds only the lines appended since', () => {
    const first = importLegacyUsage(db, { strataUsageFile: strata, generatorUsageFile: generators, now: NOW });
    const again = importLegacyUsage(db, { strataUsageFile: strata, generatorUsageFile: generators, now: NOW });
    expect(again.totals).toMatchObject({ imported: 0, duplicates: first.totals.imported });
    appendFileSync(strata, `${strataLine(10, 'primary', 5, 5)}\n`);
    const third = importLegacyUsage(db, { strataUsageFile: strata, generatorUsageFile: generators, now: NOW });
    expect(third.totals.imported).toBe(1);
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM usage_events')?.n).toBe(13);
  });

  it('a dry run counts and writes nothing', () => {
    const result = importLegacyUsage(db, { strataUsageFile: strata, generatorUsageFile: generators, now: NOW, dryRun: true });
    expect(result.dry_run).toBe(true);
    expect(result.totals.imported).toBe(12);
    expect(db.get<{ n: number }>('SELECT COUNT(*) AS n FROM usage_events')?.n).toBe(0);
  });

  it('maps legacy key ids to imported keys: by an explicit map (id or name) and by the import naming convention', () => {
    const imported = keys.importLegacy([
      { plaintext: 'strata_primary_key_000000000000', scopes: ['llm'], name: 'legacy-strata-primary' },
      { plaintext: 'strata_extra_key_0000000000000', scopes: ['llm'], name: 'legacy-strata-laptop-a1b2c3' },
    ]).imported;
    const primary = imported[0]!.id;
    const extra = imported[1]!.id;

    const explicit = importLegacyUsage(db, { strataUsageFile: strata, keyMap: { primary, a1b2c3d4e5f6: 'legacy-strata-laptop-a1b2c3', 'gone-key-99': 'no-such-key' }, now: NOW, dryRun: true });
    expect(explicit.strata).toMatchObject({ mapped: 3, unmapped: 2, mapped_key_ids: 2, legacy_key_ids: 3 });

    // First without a map (everything in the bucket), then again with one: the rows move to their keys.
    importLegacyUsage(db, { strataUsageFile: strata, now: NOW });
    const auto = importLegacyUsage(db, { strataUsageFile: strata, keyMap: 'auto', now: NOW });
    expect(auto.strata).toMatchObject({ imported: 0, duplicates: 5, remapped: 3 });
    const byKey = Object.fromEntries(db.all<{ key_id: string; n: number }>('SELECT key_id, COUNT(*) AS n FROM usage_events GROUP BY key_id').map((row) => [row.key_id, row.n]));
    expect(byKey).toEqual({ [primary]: 2, [extra]: 1, [LEGACY_USAGE_BUCKET]: 2 });
  });

  it('shows up in the monitor usage tables with its generation time, and never in quotas or the lifetime ledger', () => {
    const imported = keys.importLegacy([{ plaintext: 'strata_primary_key_000000000000', scopes: ['llm'], name: 'legacy-strata-primary' }]).imported;
    const primary = imported[0]!.id;
    importLegacyUsage(db, { strataUsageFile: strata, generatorUsageFile: generators, keyMap: 'auto', now: NOW });

    const byKey = usageReport(db, '1h', 'key', NOW);
    const legacy = byKey.rows.find((row) => row.id === LEGACY_USAGE_BUCKET)!;
    expect(legacy.label).toMatch(/imported/i);
    expect(legacy.totals).toMatchObject({ images: 2, assets_3d: 1, sounds: 2, videos: 1, video_seconds: 5.06, failed: 1, jobs: 7 });
    expect(legacy.totals.generation_seconds).toBeCloseTo(6 * 12.5 + 300, 2);
    const mine = byKey.rows.find((row) => row.id === primary)!;
    expect(mine.totals).toMatchObject({ requests: 2, cached_tokens: 3000, output_tokens: 110 });
    expect(usageReport(db, '1h', 'kind', NOW).rows.map((row) => row.id).sort()).toEqual(['3d', 'chat', 'image', 'sound', 'video']);

    // Quotas count live usage only.
    const settings = validateConfig({}).settings;
    const limits = new RateLimits(() => settings);
    const recorder = new UsageRecorder(db, limits, () => settings);
    db.run('UPDATE usage_events SET time = ?', Date.now() / 1000);
    expect(recorder.monthTokens(primary)).toBe(0);
    expect(recorder.dayJobs(LEGACY_USAGE_BUCKET)).toBe(0);
    limits.close();

    // The lifetime baseline already holds the old totals: imported rows must not be added to them.
    foldLifetime(db, NOW);
    const lifetime = lifetimeReport(db, { llm_input_per_m: 0, llm_cached_input_per_m: 0, llm_output_per_m: 0, image_each: 0, asset_3d_each: 0, sound_each: 0, video_per_second: 0, electricity_per_kwh: 0 } as never, { kwh: 0, since: NOW } as never, NOW);
    expect(lifetime.tokens.total_tokens).toBe(0);
    expect(lifetime.generators.images).toBe(0);
    expect(lifetime.generators.failed).toBe(0);
  });
});

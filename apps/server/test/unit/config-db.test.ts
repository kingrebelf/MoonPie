import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ApiKeyCreateSchema, ConfigSchema, LlmModelSchema, ProfileSchema, ROUTES, path } from '@moonpie/shared';
import { ensureLayout, pathsFor } from '../../src/config/paths.js';
import { Secrets } from '../../src/config/secrets.js';
import { ConfigError, ConfigStore, validateConfig } from '../../src/config/store.js';
import { Database } from '../../src/db/database.js';
import { MIGRATIONS } from '../../src/db/migrations.js';
import { RouteRegistry, profileMatches } from '../../src/http/registry.js';
import { packTar, unpackTar } from '../../src/util/tar.js';
import { deepMerge } from '../../src/util/misc.js';

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'moonpie-unit-'));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('settings validation', () => {
  it('fills every default from an empty document', () => {
    const config = validateConfig({});
    expect(config.listeners).toEqual([{ name: 'main', host: '127.0.0.1', port: 7700, profile: 'full' }]);
    expect(config.settings.queue.max_wait_s).toEqual({ interactive: 300, standard: 900, batch: 86400 });
    expect(config.settings.logging.store_bodies).toBe(false);
    expect(config.settings.web_tools.enabled).toBe(false);
    expect(config.settings.cors.origins).toEqual([]);
    expect(config.models.llm).toEqual([]);
  });

  it('rejects bad values with the path of the problem', () => {
    const attempt = (raw: unknown): string[] => {
      try {
        validateConfig(raw);
      } catch (error) {
        return (error as ConfigError).issues;
      }
      return [];
    };
    expect(attempt({ listeners: [{ name: 'x', port: 99999, profile: 'full' }] }).join()).toMatch(/listeners\.0\.port/);
    expect(attempt({ listeners: [{ name: 'x', port: 7700, profile: 'studio:nope' }] }).join()).toMatch(/listeners\.0\.profile/);
    expect(attempt({ settings: { queue: { max_length: 0 } } }).join()).toMatch(/settings\.queue\.max_length/);
    expect(attempt({ settings: { logging: { level: 'loud' } } }).join()).toMatch(/settings\.logging\.level/);
    expect(attempt({ listeners: [{ name: 'a', port: 7700, profile: 'full' }, { name: 'b', port: 7700, profile: 'public-api' }] }).join()).toMatch(/bound twice/);
    expect(attempt({ models: { default_llm: 'ghost' } }).join()).toMatch(/not a model id/);
    expect(
      attempt({
        models: {
          llm: [
            { id: 'a', type: 'external', url: 'http://127.0.0.1:1', aliases: ['shared'] },
            { id: 'b', type: 'external', url: 'http://127.0.0.1:2', aliases: ['Shared'] },
          ],
        },
      }).join(),
    ).toMatch(/used by both a and b/);
    expect(attempt({ models: { llm: [{ id: 'm', type: 'llama-server', gguf: '/m.gguf', min_replicas: 3, max_replicas: 1 }] } }).join()).toMatch(/max_replicas/);
  });

  it('accepts every listener profile and both model types', () => {
    for (const profile of ['full', 'public-api', 'studio:images', 'studio:3d', 'studio:sound', 'studio:video']) {
      expect(ProfileSchema.safeParse(profile).success).toBe(true);
    }
    expect(ProfileSchema.safeParse('studio:avatar').success).toBe(false);
    const managed = LlmModelSchema.parse({ id: 'qwen', type: 'llama-server', gguf: '/models/q.gguf', draft: { spec_type: 'draft-mtp', model: '/models/mtp.gguf' } });
    expect(managed).toMatchObject({ parallel: 1, gpu_layers: 999, min_replicas: 1, idle_ttl_s: 900 });
    expect(LlmModelSchema.safeParse({ id: 'x', type: 'llama-server' }).success).toBe(false);
    expect(LlmModelSchema.safeParse({ id: 'x', type: 'external', url: 'not a url' }).success).toBe(false);
    expect(LlmModelSchema.safeParse({ id: 'bad id', type: 'external', url: 'http://a' }).success).toBe(false);
  });

  it('keeps sections owned by other teams as open objects', () => {
    const config = validateConfig({ pool: { gpus: [{ index: 0, vram_mb: 32768 }], min_residency_s: 30 }, monitor: { sample_s: 2 } });
    expect(config.pool).toMatchObject({ min_residency_s: 30 });
    expect(config.monitor).toEqual({ sample_s: 2 });
  });

  it('produces a JSON schema with defaults for the settings form', () => {
    const schema = z.toJSONSchema(ConfigSchema, { io: 'input', unrepresentable: 'any' }) as { properties: Record<string, unknown> };
    expect(Object.keys(schema.properties)).toEqual(expect.arrayContaining(['listeners', 'hosts', 'models', 'settings']));
    expect(JSON.stringify(schema)).toContain('"store_bodies"');
  });

  it('validates API key input', () => {
    expect(ApiKeyCreateSchema.safeParse({ name: 'k', scopes: ['llm'] }).success).toBe(true);
    expect(ApiKeyCreateSchema.safeParse({ name: 'k', scopes: [] }).success).toBe(false);
    expect(ApiKeyCreateSchema.safeParse({ name: 'k', scopes: ['root'] }).success).toBe(false);
    expect(ApiKeyCreateSchema.safeParse({ name: '', scopes: ['llm'] }).success).toBe(false);
    expect(ApiKeyCreateSchema.safeParse({ name: 'k', scopes: ['llm'], rpm: -1 }).success).toBe(false);
    expect(ApiKeyCreateSchema.safeParse({ name: 'k', scopes: ['llm'], priority: 'urgent' }).success).toBe(false);
  });
});

describe('ConfigStore', () => {
  it('writes defaults on first load, patches atomically and reports restart-only sections', () => {
    const file = join(tempDir(), 'config.json');
    const store = new ConfigStore(file);
    expect(existsSync(file)).toBe(true);
    const changes: string[][] = [];
    store.on('change', (change) => changes.push(change.restartRequired));

    store.patch({ settings: { queue: { max_length: 9 } } });
    expect(store.settings.queue.max_length).toBe(9);
    expect(store.settings.queue.heartbeat_s).toBe(10); // siblings survive the merge
    expect(changes).toEqual([[]]);
    expect(store.restartRequired).toEqual([]);

    store.patch({ listeners: [{ name: 'main', port: 7711, profile: 'full' }] });
    expect(changes[1]).toEqual(['listeners']);
    expect(store.restartRequired).toEqual(['listeners']);
    expect(JSON.parse(readFileSync(file, 'utf8')).settings.queue.max_length).toBe(9);

    expect(() => store.patch({ settings: { queue: { max_length: -1 } } })).toThrow(ConfigError);
    expect(store.settings.queue.max_length).toBe(9); // a refused patch changes nothing
    expect(() => store.patch('nope')).toThrow(ConfigError);
    store.close();
  });

  it('hot-reloads a valid edit of the file and ignores an invalid one', () => {
    const file = join(tempDir(), 'config.json');
    const store = new ConfigStore(file);
    const errors: Error[] = [];
    store.on('error', (error) => errors.push(error));
    const edited = { ...store.value, settings: { ...store.value.settings, cors: { origins: ['https://app.example'] } } };
    writeFileSync(file, JSON.stringify(edited));
    store.reloadFromDisk();
    expect(store.settings.cors.origins).toEqual(['https://app.example']);

    writeFileSync(file, '{ not json');
    store.reloadFromDisk();
    expect(errors).toHaveLength(1);
    expect(store.settings.cors.origins).toEqual(['https://app.example']);
    store.close();
  });

  it('still picks up a hand edit after the server saved the file itself (atomic replace)', async () => {
    const file = join(tempDir(), 'config.json');
    const store = new ConfigStore(file);
    store.watch();
    const inodeBefore = statSync(file).ino;
    store.patch({ settings: { queue: { max_length: 7 } } }); // API save: write-temp-then-rename
    expect(statSync(file).ino).not.toBe(inodeBefore);
    await new Promise((resolve) => setTimeout(resolve, 400)); // let the save's own watch event settle
    const edited = JSON.parse(readFileSync(file, 'utf8'));
    edited.settings.cors = { origins: ['https://hand.example'] };
    writeFileSync(file, JSON.stringify(edited, null, 2)); // hand edit in place
    await expect.poll(() => store.settings.cors.origins, { timeout: 3000 }).toEqual(['https://hand.example']);
    expect(store.settings.queue.max_length).toBe(7);
    store.close();
  });

  it('refuses to start on an invalid file', () => {
    const file = join(tempDir(), 'config.json');
    writeFileSync(file, JSON.stringify({ listeners: [] }));
    expect(() => new ConfigStore(file)).toThrow(ConfigError);
  });

  it('deepMerge merges objects, replaces arrays and ignores prototype keys', () => {
    expect(deepMerge({ a: { b: 1, c: [1, 2] }, d: 1 }, { a: { c: [3] }, e: 2 })).toEqual({ a: { b: 1, c: [3] }, d: 1, e: 2 });
    const merged = deepMerge({}, JSON.parse('{"__proto__": {"polluted": true}}')) as Record<string, unknown>;
    expect(merged.polluted).toBeUndefined();
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});

describe('secrets', () => {
  it('creates a 32-byte master key with mode 0600 in a 0700 directory, and seals values', () => {
    const paths = pathsFor(tempDir());
    ensureLayout(paths);
    const secrets = new Secrets(paths);
    const keyFile = join(paths.secrets, 'master.key');
    expect(statSync(keyFile).size).toBe(32);
    expect(statSync(keyFile).mode & 0o777).toBe(0o600);
    expect(statSync(paths.secrets).mode & 0o777).toBe(0o700);
    const sealed = secrets.seal('totp-secret');
    expect(new Secrets(paths).open(sealed)).toBe('totp-secret'); // the key persists
    secrets.write('tunnel-token', 'abc\n');
    expect(statSync(join(paths.secrets, 'tunnel-token')).mode & 0o777).toBe(0o600);
    expect(secrets.read('tunnel-token')).toBe('abc');
    expect(secrets.has('missing')).toBe(false);
    expect(() => secrets.read('../config.json')).toThrow(/invalid secret name/);
  });
});

describe('migrations', () => {
  it('creates every table from scratch and records the version', () => {
    const db = new Database(':memory:');
    expect(db.schemaVersion()).toBe(0);
    expect(db.migrate()).toEqual(MIGRATIONS.map((_, index) => index + 1));
    expect(db.schemaVersion()).toBe(MIGRATIONS.length);
    const tables = db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'").map((row) => row.name);
    for (const table of ['users', 'sessions', 'api_keys', 'usage_events', 'requests', 'batches', 'batch_items', 'audit_log', 'settings', 'switches', 'jobs']) {
      expect(tables, table).toContain(table);
    }
    // The monitor's tables of migration 2 are dropped again by migration 5: its data lives in db/metrics.sqlite.
    expect(tables.filter((name) => name.startsWith('metric_'))).toEqual([]);
    expect(db.migrate()).toEqual([]); // idempotent
    db.close();
  });

  it('upgrades an older database step by step and keeps its data', () => {
    const file = join(tempDir(), 'db', 'old.sqlite');
    const old = new Database(file);
    old.exec(MIGRATIONS[0] as string);
    old.exec('PRAGMA user_version = 1');
    old.run("INSERT INTO settings (key, value, updated_at) VALUES ('kept', 'yes', 0)");
    old.close();
    const db = new Database(file);
    expect(db.migrate()).toEqual(Array.from({ length: MIGRATIONS.length - 1 }, (_, index) => index + 2));
    expect(db.get<{ value: string }>("SELECT value FROM settings WHERE key = 'kept'")?.value).toBe('yes');
    expect(db.get("SELECT name FROM sqlite_master WHERE name = 'jobs'")).toBeTruthy();
    db.close();
  });

  it('refuses a database from a newer server, and rolls a failed transaction back', () => {
    const db = new Database(':memory:');
    db.migrate();
    db.exec(`PRAGMA user_version = ${MIGRATIONS.length + 5}`);
    expect(() => db.migrate()).toThrow(/newer than this server/);
    db.exec(`PRAGMA user_version = ${MIGRATIONS.length}`);
    expect(() =>
      db.transaction(() => {
        db.run("INSERT INTO settings (key, value, updated_at) VALUES ('a', '1', 0)");
        throw new Error('boom');
      }),
    ).toThrow('boom');
    expect(db.get("SELECT 1 FROM settings WHERE key = 'a'")).toBeUndefined();
    db.close();
  });

  it('enforces the job states and key priority at the schema level', () => {
    const db = new Database(':memory:');
    db.migrate();
    expect(() => db.run("INSERT INTO jobs (id, kind, model, state, created_at) VALUES ('img_1', 'image', 'flux', 'bogus', 0)")).toThrow();
    db.run("INSERT INTO jobs (id, kind, model, state, created_at) VALUES ('img_1', 'image', 'flux', 'queued', 0)");
    expect(() => db.run("INSERT INTO api_keys (id, key_hash, prefix, last_four, name, scopes, priority, created_at) VALUES ('k', 'h', 'p', 'l', 'n', '[]', 'urgent', 0)")).toThrow();
    db.close();
  });
});

describe('route registry and helpers', () => {
  const handler = (): null => null;

  it('exposes a route only on the profiles it names', () => {
    const registry = new RouteRegistry();
    registry.add({ method: 'GET', path: '/api/keys', profiles: ['full'], auth: { scope: 'admin' }, handler });
    registry.add({ method: 'POST', path: '/v1/chat/completions', profiles: ['full', 'public-api'], auth: { scope: 'llm' }, handler });
    registry.add({ method: 'GET', path: '/', profiles: ['studio:*'], auth: 'public', handler });
    expect(registry.forProfile('public-api').map((def) => def.path)).toEqual(['/v1/chat/completions']);
    expect(registry.forProfile('full').map((def) => def.path)).toEqual(['/api/keys', '/v1/chat/completions']);
    expect(registry.forProfile('studio:video').map((def) => def.path)).toEqual(['/']);
    expect(profileMatches(['studio:*'], 'studio:3d')).toBe(true);
    expect(profileMatches(['studio:images'], 'studio:3d')).toBe(false);
  });

  it('refuses duplicates, /internal routes, and late registration', () => {
    const registry = new RouteRegistry();
    registry.add({ method: 'GET', path: '/x', profiles: ['full'], auth: 'public', handler });
    expect(() => registry.add({ method: 'GET', path: '/x', profiles: ['full', 'public-api'], auth: 'public', handler })).toThrow(/twice/);
    registry.add({ method: 'GET', path: '/x', profiles: ['studio:images'], auth: 'public', handler }); // same path, another profile
    expect(() => registry.add({ method: 'GET', path: '/x', profiles: ['studio:*'], auth: 'public', handler })).toThrow(/twice/);
    expect(() => registry.add({ method: 'POST', path: '/internal/gpu-pool/offload', profiles: ['full'], auth: 'public', handler })).toThrow(/internal/);
    expect(() => registry.add({ method: 'GET', path: '/y', profiles: [], auth: 'public', handler })).toThrow(/no profile/);
    registry.seal();
    expect(() => registry.add({ method: 'GET', path: '/z', profiles: ['full'], auth: 'public', handler })).toThrow(/after the listeners/);
  });

  it('fills route parameters and round-trips tar archives', () => {
    expect(path(ROUTES.keyUsage, { id: 'a b' })).toBe('/api/keys/a%20b/usage');
    expect(() => path(ROUTES.key)).toThrow(/missing route parameter/);
    const entries = [
      { name: 'manifest.json', data: Buffer.from('{"a":1}') },
      { name: 'db/moonpie.sqlite', data: Buffer.alloc(1500, 7) },
      { name: 'empty', data: Buffer.alloc(0) },
    ];
    const unpacked = unpackTar(packTar(entries));
    expect(unpacked.map((entry) => entry.name)).toEqual(entries.map((entry) => entry.name));
    expect(unpacked[1]!.data.equals(entries[1]!.data)).toBe(true);
    expect(() => unpackTar(packTar(entries).subarray(0, 2000))).toThrow(/truncated/);
  });
});

describe('audit log retention', () => {
  it('prunes entries older than the retention period and keeps the rest', async () => {
    const { AuditLog } = await import('../../src/auth/audit.js');
    const db = new Database(':memory:');
    db.migrate();
    const audit = new AuditLog(db);
    audit.record({ action: 'old.thing', actor: 'system' });
    audit.record({ action: 'new.thing', actor: 'system' });
    db.run("UPDATE audit_log SET time = time - 500 * 86400 WHERE action = 'old.thing'");
    expect(audit.prune(400)).toBe(1);
    expect(audit.list().entries.map((entry) => entry.action)).toEqual(['new.thing']);
    db.close();
  });
});

describe('timer settings', () => {
  it('refuses waits a server timer cannot hold (setTimeout fires at once above 2^31-1 ms)', () => {
    expect(ConfigSchema.safeParse({ settings: { queue: { max_wait_s: { batch: 2_147_483 } } } }).success).toBe(true);
    expect(ConfigSchema.safeParse({ settings: { queue: { max_wait_s: { batch: 30 * 86_400 } } } }).success).toBe(false);
    expect(ConfigSchema.safeParse({ settings: { queue: { aging_s: { standard: 3_000_000 } } } }).success).toBe(false);
    expect(ConfigSchema.safeParse({ settings: { queue: { heartbeat_s: 3601 } } }).success).toBe(false);
    expect(ConfigSchema.parse({}).settings.queue.heartbeat_s).toBe(10);
    // Body limits above the HTTP layer's hard ceiling would do nothing: refused.
    expect(ConfigSchema.safeParse({ settings: { limits: { llm_body_bytes: 536_870_912 } } }).success).toBe(true);
    expect(ConfigSchema.safeParse({ settings: { limits: { llm_body_bytes: 1_073_741_824 } } }).success).toBe(false);
    expect(ConfigSchema.safeParse({ settings: { limits: { body_bytes: 600_000_000 } } }).success).toBe(false);
  });
});

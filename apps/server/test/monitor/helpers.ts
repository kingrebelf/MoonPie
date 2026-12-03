import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import type { ApiKey, ApiKeyCreate, ConfigInput } from '@moonpie/shared';
import { createApp, type App } from '../../src/app.js';
import { Database } from '../../src/db/database.js';
import { MIGRATIONS } from '../../src/db/migrations.js';
import { FakeGpuCollector, fakeGpu } from '../../src/monitor/collectors/gpu.js';
import { openMetricsDb } from '../../src/monitor/metrics-db.js';
import { createMonitorExtension, monitorService, type MonitorDeps, type MonitorService } from '../../src/monitor/index.js';
import { startFakeLlama, type FakeLlama } from '../fake-llama.mjs';
import { rawRequest, tempHome, type CallOptions, type TestResponse } from '../helpers.js';

export const fixture = (name: string): string => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');

function portFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = createServer();
    probe.once('error', () => resolve(false));
    probe.listen(port, '127.0.0.1', () => probe.close(() => resolve(true)));
  });
}

/** Monitor tests bind inside 7760-7779. */
export async function monitorPort(taken: Set<number>): Promise<number> {
  for (let port = 7760; port <= 7779; port += 1) {
    if (!taken.has(port) && (await portFree(port))) {
      taken.add(port);
      return port;
    }
  }
  throw new Error('no free port in 7760-7779');
}

/** A migrated in-memory database. */
export function memoryDb(): Database {
  const db = new Database(':memory:');
  db.migrate();
  return db;
}

/** The monitor's tables as migration 2 created them in the main database (dropped again by migration 5 and the carry-over). */
const LEGACY_METRICS_DDL = `
  CREATE TABLE metric_samples (time REAL NOT NULL, metric TEXT NOT NULL, labels TEXT NOT NULL DEFAULT '', value REAL NOT NULL, PRIMARY KEY (metric, labels, time)) WITHOUT ROWID;
  CREATE INDEX metric_samples_time ON metric_samples(time);
  CREATE TABLE metric_rollup_1m (time INTEGER NOT NULL, metric TEXT NOT NULL, labels TEXT NOT NULL DEFAULT '', count INTEGER NOT NULL, sum REAL NOT NULL, min REAL NOT NULL, max REAL NOT NULL, PRIMARY KEY (metric, labels, time)) WITHOUT ROWID;
  CREATE INDEX metric_rollup_1m_time ON metric_rollup_1m(time);
  CREATE TABLE metric_rollup_1h (time INTEGER NOT NULL, metric TEXT NOT NULL, labels TEXT NOT NULL DEFAULT '', count INTEGER NOT NULL, sum REAL NOT NULL, min REAL NOT NULL, max REAL NOT NULL, PRIMARY KEY (metric, labels, time)) WITHOUT ROWID;
  CREATE INDEX metric_rollup_1h_time ON metric_rollup_1h(time);
`;

/** A main database as a server from before migration 5 left it: schema version 4, the monitor's tables inside. */
export function legacyMainDb(file = ':memory:'): Database {
  const db = new Database(file);
  db.transaction(() => {
    for (const migration of MIGRATIONS.slice(0, 4)) db.exec(migration as string);
    db.exec('PRAGMA user_version = 4');
  });
  return db;
}

/** Turn an up-to-date main database back into one of schema version 4 (what restoring an older backup does). */
export function restoreLegacyMetricTables(db: Database): void {
  db.exec(LEGACY_METRICS_DDL);
  db.exec('PRAGMA user_version = 4');
}

/** The old metric tables a main database still has. */
export function legacyMetricTables(db: Database): string[] {
  return db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'metric_%' ORDER BY name").map((row) => row.name);
}

/** A private in-memory metrics database (the schema of `db/metrics.sqlite`). */
export function metricsMemoryDb(): Database {
  return openMetricsDb(':memory:');
}

export interface MonitorServer {
  app: App;
  home: string;
  port: number;
  publicPort: number;
  fake: FakeLlama;
  gpu: FakeGpuCollector;
  service: MonitorService;
  call(path: string, options?: CallOptions): Promise<TestResponse>;
  createKey(input: Partial<ApiKeyCreate>): { key: string; api_key: ApiKey };
  close(): Promise<void>;
}

export async function startMonitorServer(options: { monitor?: Record<string, unknown>; deps?: MonitorDeps; settings?: NonNullable<ConfigInput['settings']> } = {}): Promise<MonitorServer> {
  const taken = new Set<number>();
  const port = await monitorPort(taken);
  const publicPort = await monitorPort(taken);
  const fake = await startFakeLlama();
  const home = tempHome();
  const config: ConfigInput = {
    listeners: [
      { name: 'main', host: '127.0.0.1', port, profile: 'full' },
      { name: 'public', host: '127.0.0.1', port: publicPort, profile: 'public-api' },
    ],
    models: { llm: [{ id: 'test-model', type: 'external', url: fake.url, slots: fake.state.config.slots, upstream_model: 'fake-model' }] },
    // The sensors file of this home only: never the machine's own /run/moonpie-sensors (a real helper may be running).
    monitor: { fast_interval_s: 1, idle_interval_s: 1, slow_interval_s: 2, store_interval_s: 1, slow_store_interval_s: 5, sensors_file: join(home, 'state', 'sensors.json'), ...options.monitor },
    // The owner of these servers has no recovery email; its warning would sit beside every alert under test.
    settings: { ...options.settings, auth: { require_owner_email: false, ...options.settings?.auth }, limits: { ip_auth_failures_per_min: 100_000, ip_rpm: 0, ...options.settings?.limits } },
  };
  writeFileSync(join(home, 'config.json'), JSON.stringify(config, null, 2));
  const gpu = new FakeGpuCollector();
  gpu.gpus = [fakeGpu(0), fakeGpu(1, { util_pct: 80, temp_c: 61, power_w: 150 })];
  gpu.slowdown = [87, 87];
  const app = await createApp({ home, log: { destination: 'silent' }, extensions: [createMonitorExtension({ gpu, ...options.deps })] });
  app.ctx.setup.complete();
  await app.start();
  const service = monitorService(app.ctx);
  if (!service) throw new Error('the monitor extension did not register');
  return {
    app,
    home,
    port,
    publicPort,
    fake,
    gpu,
    service,
    call: (path, callOptions = {}) => rawRequest(callOptions.port ?? port, path, callOptions),
    createKey: (input) => app.ctx.keys.create({ name: 'test', scopes: ['llm'], ...input }, 'system'),
    close: async () => {
      await app.stop();
      await fake.close();
      rmSync(home, { recursive: true, force: true });
    },
  };
}

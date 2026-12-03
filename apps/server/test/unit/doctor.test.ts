import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openCore } from '../../src/app.js';
import { MIGRATIONS } from '../../src/db/migrations.js';
import { formatDoctorReport, runDoctor } from '../../src/doctor.js';

/** Every file below `dir` with its size and mtime: what "read-only" has to leave untouched. */
function fingerprint(dir: string): string[] {
  if (!existsSync(dir)) return ['<absent>'];
  const out: string[] = [];
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const path = join(current, entry.name);
      const stat = statSync(path);
      out.push(`${path} ${entry.isDirectory() ? 'dir' : stat.size} ${stat.mtimeMs} ${stat.mode}`);
      if (entry.isDirectory()) walk(path);
    }
  };
  walk(dir);
  return out;
}

describe('doctor', () => {
  const homes: string[] = [];
  const home = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'moonpie-doctor-'));
    homes.push(dir);
    return dir;
  };
  afterEach(() => {
    for (const dir of homes.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('creates nothing on a home that does not exist, and says so with exit code 2', async () => {
    const missing = join(home(), 'not-there');
    const report = await runDoctor({ home: missing, network: false });
    expect(existsSync(missing)).toBe(false);
    expect(report.exitCode).toBe(2);
    expect(report.initialised).toBe(false);
    expect(formatDoctorReport(report)).toMatch(/does not exist/);
  });

  it('creates no database, key or config on an empty home', async () => {
    const dir = home();
    const report = await runDoctor({ home: dir, network: false });
    expect(readdirSync(dir)).toEqual([]);
    expect(report.exitCode).toBe(2);
    expect(report.findings.filter((finding) => finding.level === 'fail')).toEqual([]);
    expect(report.findings.map((finding) => finding.what)).toEqual(expect.arrayContaining(['config.json', 'secrets/', 'database']));
  });

  it('inspects an initialised home without touching a single file (no -wal / -shm, no migration, no staged restore applied)', async () => {
    const dir = home();
    const core = openCore(dir);
    await core.users.create('owner', 'a-long-password', 'owner');
    core.setup.complete();
    core.db.close();
    writeFileSync(join(dir, 'config.json.restore'), '{}');
    const before = fingerprint(dir);
    const report = await runDoctor({ home: dir, network: false });
    expect(fingerprint(dir)).toEqual(before);
    expect(report.exitCode).toBe(0);
    expect(report.initialised).toBe(true);
    const what = (name: string) => report.findings.find((finding) => finding.what === name);
    expect(what('database')).toMatchObject({ level: 'ok', detail: `schema version ${MIGRATIONS.length}` });
    expect(what('owner account')).toMatchObject({ level: 'ok' });
    expect(what('first-run setup')).toMatchObject({ level: 'ok' });
    expect(what('staged restore')).toMatchObject({ level: 'warn' });
    expect(formatDoctorReport(report)).toMatch(/no problems found/);
  });

  it('checks the tunnel token, or the config file of a locally managed tunnel instead', async () => {
    const dir = home();
    const core = openCore(dir);
    core.db.close();
    const cfg = join(dir, 'tunnel-config.yml');
    writeFileSync(cfg, 'tunnel: x\n');
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ settings: { tunnel: { enabled: true, config_file: cfg } } }));
    const what = (report: Awaited<ReturnType<typeof runDoctor>>, name: string) => report.findings.find((finding) => finding.what === name);
    let report = await runDoctor({ home: dir, network: false });
    expect(what(report, 'tunnel token')).toBeUndefined();
    expect(what(report, 'tunnel config file')).toMatchObject({ level: 'ok' });
    rmSync(cfg);
    report = await runDoctor({ home: dir, network: false });
    expect(what(report, 'tunnel config file')).toMatchObject({ level: 'fail' });
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ settings: { tunnel: { enabled: true } } }));
    report = await runDoctor({ home: dir, network: false });
    expect(what(report, 'tunnel token')).toMatchObject({ level: 'fail' });
  });

  it('names enabled keys that stopped with the key that made them', async () => {
    const dir = home();
    const core = openCore(dir);
    const maker = core.keys.create({ name: 'maker', scopes: ['llm', 'keys:manage'] }, null);
    core.keys.create({ name: 'minted', scopes: ['llm'] }, `key:${maker.api_key.id}`);
    const what = (report: Awaited<ReturnType<typeof runDoctor>>) => report.findings.find((finding) => finding.what === 'API keys stopped with their maker');
    core.db.close();
    expect(what(await runDoctor({ home: dir, network: false }))).toBeUndefined();
    const again = openCore(dir);
    again.keys.delete(maker.api_key.id);
    again.db.close();
    expect(what(await runDoctor({ home: dir, network: false }))).toMatchObject({ level: 'warn', detail: expect.stringContaining('minted') });
  });

  it('reads the database of a running server (WAL present) and reports a pending migration without applying it', async () => {
    const dir = home();
    const core = openCore(dir);
    core.db.exec(`PRAGMA user_version = ${MIGRATIONS.length - 1}`);
    const report = await runDoctor({ home: dir, network: false });
    expect(report.findings.find((finding) => finding.what === 'database')).toMatchObject({ level: 'warn' });
    expect(core.db.schemaVersion()).toBe(MIGRATIONS.length - 1);
    core.db.exec(`PRAGMA user_version = ${MIGRATIONS.length}`);
    core.db.close();
  });

  it('fails with exit code 1 on a bad config, loose permissions, a missing master key or a newer schema', async () => {
    const dir = home();
    const core = openCore(dir);
    core.db.exec(`PRAGMA user_version = ${MIGRATIONS.length + 3}`);
    core.db.close();
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ listeners: [{ name: 'a', port: 99999, profile: 'full' }] }));
    chmodSync(join(dir, 'secrets'), 0o755);
    rmSync(join(dir, 'secrets', 'master.key'));
    const report = await runDoctor({ home: dir, network: false });
    expect(report.exitCode).toBe(1);
    const failed = report.findings.filter((finding) => finding.level === 'fail').map((finding) => finding.what);
    expect(failed).toEqual(expect.arrayContaining(['config.json', 'secrets/ is private', 'secrets/master.key', 'database']));
    expect(existsSync(join(dir, 'secrets', 'master.key'))).toBe(false);
  });

  it('the CLI command exits 2 on a fresh home and leaves it empty (built binary, when present)', () => {
    const bin = new URL('../../bin/moonpie-server', import.meta.url).pathname;
    if (!existsSync(new URL('../../dist/doctor.js', import.meta.url).pathname)) return;
    const dir = home();
    const result = spawnSync(process.execPath, [bin, 'doctor', '--home', dir, '--json'], { encoding: 'utf8' });
    expect(result.status).toBe(2);
    expect(JSON.parse(result.stdout).initialised).toBe(false);
    expect(readdirSync(dir)).toEqual([]);
  });
});

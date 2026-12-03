/**
 * `/api/thermal*` end to end: a real server, the real root helper (sensors/moonpie-thermal.py, run unprivileged here)
 * over its real Unix socket, with stand-ins for nvidia-smi and ilorest. Nothing touches a GPU or the iLO.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { THERMAL_REBOOT_PHRASE, type ThermalStatus } from '@moonpie/shared';
import { createThermalExtension } from '../../src/thermal/index.js';
import { startTestServer, waitFor, type TestServer } from '../helpers.js';

const HERE = import.meta.dirname;
const HELPER = resolve(HERE, '../../../../sensors/moonpie-thermal.py');
const hasPython = spawnSync('/usr/bin/python3', ['-c', 'import sys; sys.exit(sys.version_info < (3, 9))']).status === 0;

interface FakeGpu { temp: number; draw: number; limit: number; util: number; reasons?: string; writes?: number[] }

describe.skipIf(!hasPython || typeof process.getuid !== 'function')('thermal routes with the real helper', () => {
  let dir: string;
  let run: string;
  let helper: ChildProcess;
  let server: TestServer;
  let admin: string;
  let viewer: string;
  const gpusFile = (): string => join(dir, 'gpus.json');
  const gpus = (): FakeGpu[] => JSON.parse(readFileSync(gpusFile(), 'utf8')) as FakeGpu[];
  const setGpus = (list: FakeGpu[]): void => {
    // Written whole and renamed in, so the fake nvidia-smi never reads half a file.
    writeFileSync(`${gpusFile()}.new`, JSON.stringify(list));
    renameSync(`${gpusFile()}.new`, gpusFile());
  };
  const status = async (): Promise<ThermalStatus> => (await server.call('/api/thermal', { key: viewer })).json as ThermalStatus;

  beforeAll(async () => {
    // Unix socket paths are limited to 108 bytes: keep the directory short.
    dir = mkdtempSync('/tmp/mpth-');
    run = join(dir, 'run');
    mkdirSync(run, { mode: 0o755 });
    chmodSync(run, 0o755);
    for (const name of ['fake-nvidia-smi.py', 'fake-ilorest.py']) {
      copyFileSync(join(HERE, name), join(dir, name));
      chmodSync(join(dir, name), 0o755);
    }
    writeFileSync(gpusFile(), JSON.stringify([0, 1, 2, 3].map(() => ({ temp: 45, draw: 45, limit: 185, util: 0 }))));
    writeFileSync(join(dir, 'bios.json'), JSON.stringify({ current: 'IncreasedCooling', pending: 'IncreasedCooling' }));
    helper = spawn('/usr/bin/python3', [
      '-I', HELPER, '--socket', join(run, 'control.sock'), '--state', join(run, 'state.json'), '--workdir', join(dir, 'lib'),
      '--allow-user', String(process.getuid?.()), '--nvidia-smi', join(dir, 'fake-nvidia-smi.py'), '--ilorest', join(dir, 'fake-ilorest.py'),
      '--interval', '0.3', '--bios-read-at-start',
    ], { stdio: ['ignore', 'ignore', 'inherit'] });
    await waitFor(() => existsSync(join(run, 'state.json')) && existsSync(join(run, 'control.sock')), 15_000, 'the helper to start');
    server = await startTestServer({
      config: { thermal: { helper: { socket: join(run, 'control.sock'), state_file: join(run, 'state.json'), sensors_file: resolve(HERE, '../../../../sensors/fixtures/moonpie-sensors.json') } } } as never,
      app: { extensions: [createThermalExtension(null, { rootUid: process.getuid?.() ?? 0, tickMs: 200 })] },
    });
    admin = server.createKey({ name: 'admin', scopes: ['admin', 'monitor:read'] }).key;
    viewer = server.createKey({ name: 'viewer', scopes: ['monitor:read'] }).key;
  }, 60_000);

  afterAll(async () => {
    await server?.close();
    if (helper && helper.exitCode === null) helper.kill('SIGKILL');
    rmSync(dir, { recursive: true, force: true });
  });

  it('shows the helper, puts it on the configured profile, and reads the BIOS profile', async () => {
    await waitFor(async () => (await status()).helper.in_sync, 15_000, 'the helper to take the profile');
    const s = await status();
    expect(s.helper).toMatchObject({ status: 'ok', version: '1.0', limits: { max_total_w: 740, restore_w: 185 } });
    expect(s.profile).toMatchObject({ active: 'balanced', source: 'setting', applied: { name: 'balanced', source: 'request' } });
    expect(s.gpus.map((g) => g.index)).toEqual([0, 1, 2, 3]);
    expect(s.fans.units.length).toBe(8);
    await waitFor(async () => (await status()).bios.current === 'IncreasedCooling', 15_000, 'the BIOS read');
    expect((await status()).bios).toMatchObject({ pending: null, allow_reboot: false, helper_allows_reboot: false });
  });

  it('the governor lowers a hot, busy card and logs it', async () => {
    const list = gpus();
    list[1] = { ...list[1]!, temp: 84, draw: 185, util: 100, reasons: '0x0000000000000020' };
    setGpus(list);
    await waitFor(() => (gpus()[1]?.limit ?? 185) < 170, 15_000, 'the limit to come down');
    const s = await status();
    const g1 = s.gpus.find((g) => g.index === 1);
    expect(g1).toMatchObject({ state: 'limiting', capped: true, thermal_throttled: true });
    expect(s.actions.some((a) => a.kind === 'limit' && a.gpu === 1)).toBe(true);
    // The other cards are untouched.
    expect(gpus().filter((_, i) => i !== 1).every((g) => g.limit === 185)).toBe(true);
  });

  it('an override changes the helper\'s profile; viewers cannot', async () => {
    expect((await server.call('/api/thermal/override', { method: 'PUT', key: viewer, body: { profile: 'quiet', minutes: 60 } })).status).toBe(403);
    expect((await server.call('/api/thermal/override', { method: 'PUT', key: admin, body: { profile: 'turbo' } })).status).toBe(400);
    const res = await server.call('/api/thermal/override', { method: 'PUT', key: admin, body: { profile: 'quiet', minutes: 60 } });
    expect(res.status).toBe(200);
    expect((res.json as ThermalStatus).profile).toMatchObject({ active: 'quiet', source: 'override' });
    await waitFor(async () => (await status()).profile.applied?.name === 'quiet', 15_000, 'quiet applied');
    // Every card's ceiling is now the quiet cap.
    await waitFor(async () => (await status()).gpus.every((g) => (g.ceiling_w ?? 0) <= 145), 15_000, 'quiet ceilings');
    await server.call('/api/thermal/override', { method: 'PUT', key: admin, body: { profile: null } });
    await waitFor(async () => (await status()).profile.applied?.name === 'balanced', 15_000, 'back to balanced');
  });

  it('stages and withdraws a BIOS fan profile, with acknowledgement and audit', async () => {
    expect((await server.call('/api/thermal/bios/stage', { key: admin, body: { value: 'MaxCooling' } })).status).toBe(400);
    expect((await server.call('/api/thermal/bios/stage', { key: admin, body: { value: 'FullBlast', acknowledge: true } })).status).toBe(400);
    expect((await server.call('/api/thermal/bios/stage', { key: viewer, body: { value: 'MaxCooling', acknowledge: true } })).status).toBe(403);
    expect((await server.call('/api/thermal/bios/stage', { key: admin, body: { value: 'MaxCooling', acknowledge: true } })).status).toBe(202);
    await waitFor(async () => (await status()).bios.pending === 'MaxCooling', 15_000, 'staged');
    const calls = readFileSync(join(dir, 'ilorest-calls.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { argv: string[]; cwd: string });
    // Only rawget of the two BIOS resources and rawpatch of exactly ThermalConfig: nothing else is ever sent to the iLO.
    expect(new Set(calls.map((c) => c.argv.find((a) => a === 'rawget' || a === 'rawpatch')))).toEqual(new Set(['rawget', 'rawpatch']));
    expect(calls.every((c) => c.cwd === dir)).toBe(true);
    expect((await server.call('/api/thermal/bios/stage', { method: 'DELETE', key: admin })).status).toBe(202);
    await waitFor(async () => (await status()).bios.pending === null, 15_000, 'withdrawn');
    const { entries } = server.app.ctx.audit.list({ limit: 50 });
    expect(entries.map((e) => e.action)).toEqual(expect.arrayContaining(['thermal.bios.stage', 'thermal.bios.unstage', 'thermal.override']));
  });

  it('refuses to reboot: wrong phrase, setting off, helper without --allow-reboot', async () => {
    expect((await server.call('/api/thermal/reboot', { key: admin, body: { confirm: 'yes' } })).status).toBe(400);
    const off = await server.call('/api/thermal/reboot', { key: admin, body: { confirm: THERMAL_REBOOT_PHRASE } });
    expect(off.status).toBe(403);
    expect(off.text).toMatch(/allow_reboot/);
    server.app.ctx.config.patch({ thermal: { bios: { allow_reboot: true } } });
    const helperSays = await server.call('/api/thermal/reboot', { key: admin, body: { confirm: THERMAL_REBOOT_PHRASE } });
    expect(helperSays.status).toBe(403);
    expect(helperSays.text).toMatch(/--allow-reboot/);
    server.app.ctx.config.patch({ thermal: { bios: { allow_reboot: false } } });
    const refused = server.app.ctx.audit.list({ action: 'thermal.reboot.refused' }).entries;
    expect(refused.length).toBe(3);
  });

  it('the helper puts every card back to 185 W when it stops', async () => {
    helper.kill('SIGTERM');
    await waitFor(() => helper.exitCode !== null, 15_000, 'the helper to stop');
    expect(gpus().map((g) => g.limit)).toEqual([185, 185, 185, 185]);
    const state = JSON.parse(readFileSync(join(run, 'state.json'), 'utf8')) as { governor: { status: string } };
    expect(state.governor.status).toBe('off');
  });
});

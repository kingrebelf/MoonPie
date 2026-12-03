/** UI-F02: owner-only "Restart server" with a preview, a password, the setting and a supervisor that restarts it. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RESTART_COMMANDS, RESTART_EXIT_CODE, RestartPreviewSchema } from '@moonpie/shared';
import { RestartControl, parseShow, probeSupervisor, systemdRestartsOn, unitFromCgroup, type SupervisorProbeEnv } from '../../src/admin/restart.js';
import { login, startTestServer, type TestServer } from '../helpers.js';

const PASSWORD = 'correct horse battery staple';
const USER_CGROUP = '0::/user.slice/user-1001.slice/user@1001.service/app.slice/moonpie-server.service\n';
const fakeProbe = (over: Partial<SupervisorProbeEnv> & { show?: string } = {}): SupervisorProbeEnv => ({
  env: { INVOCATION_ID: 'abc' },
  readCgroup: () => USER_CGROUP,
  systemctlShow: async () => over.show ?? 'Restart=on-failure\nRestartPreventExitStatus=\nRestartForceExitStatus=\nSuccessExitStatus=\nLoadState=loaded\n',
  ...over,
});

describe('finding the supervisor', () => {
  it('reads the unit and its scope from the cgroup', () => {
    expect(unitFromCgroup(USER_CGROUP)).toEqual({ unit: 'moonpie-server.service', scope: 'user' });
    expect(unitFromCgroup('0::/system.slice/moonpie-server.service\n')).toEqual({ unit: 'moonpie-server.service', scope: 'system' });
    expect(unitFromCgroup('0::/user.slice/user-1001.slice/session-2.scope\n')).toBeNull();
  });

  it('knows which Restart= policies start the server again after exit code 75', () => {
    expect(systemdRestartsOn(parseShow('Restart=on-failure'))).toBe(true);
    expect(systemdRestartsOn(parseShow('Restart=always'))).toBe(true);
    expect(systemdRestartsOn(parseShow('Restart=no'))).toBe(false);
    expect(systemdRestartsOn(parseShow('Restart=on-abnormal'))).toBe(false);
    expect(systemdRestartsOn(parseShow('Restart=on-failure\nRestartPreventExitStatus=75 SIGTERM'))).toBe(false);
    expect(systemdRestartsOn(parseShow('Restart=on-failure\nSuccessExitStatus=75'))).toBe(false);
    expect(systemdRestartsOn(parseShow('Restart=no\nRestartForceExitStatus=75'))).toBe(true);
  });

  it('says none when started by hand, and honours MOONPIE_RESTART_ON_EXIT', async () => {
    expect((await probeSupervisor(fakeProbe({ env: {} }))).kind).toBe('none');
    expect(await probeSupervisor(fakeProbe({ env: { MOONPIE_RESTART_ON_EXIT: '1' } }))).toMatchObject({ kind: 'env', restarts_on_exit: true });
    expect(await probeSupervisor(fakeProbe())).toMatchObject({ kind: 'systemd', unit: 'moonpie-server.service', scope: 'user', restart_policy: 'on-failure', restarts_on_exit: true });
    expect(await probeSupervisor(fakeProbe({ show: 'Restart=no' }))).toMatchObject({ kind: 'systemd', restarts_on_exit: false });
    expect(await probeSupervisor(fakeProbe({ systemctlShow: async () => { throw new Error('no bus'); } }))).toMatchObject({ kind: 'systemd', restarts_on_exit: false });
  });
});

describe('POST /api/system/restart', () => {
  let server: TestServer;
  let owner: { cookie: string; csrf: string };
  let operator: { cookie: string; csrf: string };
  let adminKey: string;
  const restarts: number[] = [];
  const setRestart = (on: boolean) => server.app.ctx.config.patch({ settings: { server: { allow_ui_restart: on } } });
  const post = (who: { cookie: string; csrf: string }, body: unknown) => server.call('/api/system/restart', { method: 'POST', session: who, body });

  beforeAll(async () => {
    server = await startTestServer();
    await server.app.ctx.users.create('boss', PASSWORD, 'owner');
    await server.app.ctx.users.create('ops', PASSWORD, 'operator');
    owner = await login(server, 'boss', PASSWORD);
    operator = await login(server, 'ops', PASSWORD);
    adminKey = server.createKey({ name: 'admin', scopes: ['admin'] }).key;
    server.app.ctx.restartControl = new RestartControl(fakeProbe());
    server.app.ctx.requestRestart = (code) => restarts.push(code);
  });
  afterAll(() => server.close());

  it('previews what is running, for the owner only', async () => {
    const res = await server.call('/api/system/restart', { session: owner });
    expect(res.status).toBe(200);
    const preview = RestartPreviewSchema.parse(res.json);
    expect(preview).toMatchObject({ allowed: false, setting_on: false, supervisor: { kind: 'systemd', restarts_on_exit: true }, commands: RESTART_COMMANDS });
    expect(preview.blocked).toMatch(/allow_ui_restart/);
    expect(preview.running.jobs).toEqual({ running: 0, queued: 0 });
    expect((await server.call('/api/system/restart', { key: adminKey })).status).toBe(403);
    expect((await server.call('/api/system/restart', { session: operator })).status).toBe(403);
    expect((await server.call('/api/system/restart', { key: adminKey, port: server.publicPort })).status).toBe(404);
  });

  it('refuses while the setting is off, without a password, and for keys', async () => {
    expect((await post(owner, { current_password: PASSWORD })).status).toBe(403);
    setRestart(true);
    expect((await post(owner, {})).status).toBe(400);
    expect((await server.call('/api/system/restart', { method: 'POST', key: adminKey, body: { current_password: PASSWORD } })).status).toBe(403);
    const wrong = await post(owner, { current_password: 'not it' });
    expect(wrong.status).toBe(403);
    expect(restarts).toEqual([]);
    const refused = server.app.ctx.db.get<{ ok: number }>("SELECT ok FROM audit_log WHERE action = 'system.restart' ORDER BY id DESC LIMIT 1");
    expect(refused?.ok).toBe(0);
  });

  it('refuses when nothing would start the server again, and shows the commands', async () => {
    server.app.ctx.restartControl = new RestartControl(fakeProbe({ show: 'Restart=no' }));
    const res = await post(owner, { current_password: PASSWORD });
    expect(res.status).toBe(409);
    expect(res.json.commands).toEqual(RESTART_COMMANDS);
    expect(restarts).toEqual([]);
    server.app.ctx.restartControl = new RestartControl(fakeProbe());
  });

  it('restarts with the exit code the unit restarts on, and audits it', async () => {
    const res = await post(owner, { current_password: PASSWORD });
    expect(res.status).toBe(202);
    expect(res.json).toMatchObject({ restarting: true, exit_code: RESTART_EXIT_CODE });
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(restarts).toEqual([75]);
    const row = server.app.ctx.db.get<{ ok: number; detail: string }>("SELECT ok, detail FROM audit_log WHERE action = 'system.restart' ORDER BY id DESC LIMIT 1");
    expect(row?.ok).toBe(1);
    expect(JSON.parse(row?.detail ?? '{}')).toMatchObject({ supervisor: 'systemd' });
  });

  it('cannot restart an app that was not started by the CLI', async () => {
    const hook = server.app.ctx.requestRestart;
    server.app.ctx.requestRestart = undefined;
    const res = await post(owner, { current_password: PASSWORD });
    expect(res.status).toBe(409);
    server.app.ctx.requestRestart = hook;
  });
});

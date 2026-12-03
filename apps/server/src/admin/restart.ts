/**
 * Owner-only "Restart server" (UI-F02): what a restart would interrupt, and whether this server can restart itself.
 *
 * The server never restarts anything by itself: it drains, stops its children and exits with `RESTART_EXIT_CODE`,
 * and only when a supervisor will start it again. That is read, never changed: a systemd unit is asked for its
 * `Restart=` policy with `systemctl show` (read-only), and `MOONPIE_RESTART_ON_EXIT=1` stands for any other
 * supervisor that restarts on a non-zero exit (a container restart policy, runit, ...).
 */
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { RESTART_COMMANDS, RESTART_EXIT_CODE, type RestartPreview, type RestartSupervisor } from '@moonpie/shared';
import type { AppContext } from '../context.js';
import { minimalEnv } from '../supervisor/child.js';
import { pendingRestore } from './backup.js';

/** The systemd unit this process runs in, from `/proc/self/cgroup` (cgroup v2: `0::/…/<unit>.service`). */
export function unitFromCgroup(text: string): { unit: string; scope: 'user' | 'system' } | null {
  const line = text.split('\n').find((l) => l.startsWith('0::')) ?? text.split('\n').find((l) => l.includes('.service'));
  if (!line) return null;
  const path = line.slice(line.indexOf('/'));
  const parts = path.split('/').filter(Boolean);
  const unit = [...parts].reverse().find((part) => part.endsWith('.service') && !/^user@\d+\.service$/.test(part));
  if (!unit) return null;
  return { unit, scope: parts.some((part) => /^user@\d+\.service$/.test(part)) ? 'user' : 'system' };
}

/** `Key=value` lines of `systemctl show` into a map. */
export function parseShow(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split('\n')) {
    const at = line.indexOf('=');
    if (at > 0) out[line.slice(0, at).trim()] = line.slice(at + 1).trim();
  }
  return out;
}

/**
 * Does exiting with `code` make systemd start the unit again? `Restart=on-failure` and `always` restart on a non-zero
 * exit unless the code is in `RestartPreventExitStatus` or `SuccessExitStatus`; `RestartForceExitStatus` always does.
 */
export function systemdRestartsOn(show: Record<string, string>, code = RESTART_EXIT_CODE): boolean {
  const listed = (key: string) => (show[key] ?? '').split(/\s+/).filter(Boolean).includes(String(code));
  if (listed('RestartForceExitStatus')) return true;
  if (listed('RestartPreventExitStatus') || listed('SuccessExitStatus')) return false;
  return show.Restart === 'on-failure' || show.Restart === 'always';
}

export interface SupervisorProbeEnv {
  env: NodeJS.ProcessEnv;
  readCgroup: () => string;
  systemctlShow: (unit: string, scope: 'user' | 'system') => Promise<string>;
}

const realEnv: SupervisorProbeEnv = {
  env: process.env,
  readCgroup: () => readFileSync('/proc/self/cgroup', 'utf8'),
  systemctlShow: (unit, scope) =>
    new Promise((resolve, reject) => {
      const args = [...(scope === 'user' ? ['--user'] : []), 'show', unit, '--property=Restart', '--property=RestartPreventExitStatus', '--property=RestartForceExitStatus', '--property=SuccessExitStatus', '--property=LoadState'];
      // `systemctl --user` finds the user manager through these two; nothing else of the server's environment goes along.
      const bus: Record<string, string> = {};
      for (const name of ['XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS'] as const) if (process.env[name]) bus[name] = process.env[name] as string;
      execFile('systemctl', args, { env: minimalEnv({ ...bus, LC_ALL: 'C' }), timeout: 3000, maxBuffer: 64 * 1024 }, (error, stdout) => (error ? reject(error) : resolve(stdout)));
    }),
};

/** Who would start the server again after it exits for a restart. Reads only; never fails (unknown = `none`). */
export async function probeSupervisor(probe: SupervisorProbeEnv = realEnv): Promise<RestartSupervisor> {
  const optIn = probe.env.MOONPIE_RESTART_ON_EXIT === '1';
  // systemd sets INVOCATION_ID for every service it starts.
  if (probe.env.INVOCATION_ID) {
    let where: ReturnType<typeof unitFromCgroup> = null;
    try {
      where = unitFromCgroup(probe.readCgroup());
    } catch {
      where = null;
    }
    if (where) {
      try {
        const show = parseShow(await probe.systemctlShow(where.unit, where.scope));
        const restarts = systemdRestartsOn(show);
        return {
          kind: 'systemd', unit: where.unit, scope: where.scope, restart_policy: show.Restart ?? null, restarts_on_exit: restarts || optIn,
          detail: restarts
            ? `The ${where.scope} unit ${where.unit} has Restart=${show.Restart}: systemd starts the server again a few seconds after it exits.`
            : optIn
              ? `The unit ${where.unit} has Restart=${show.Restart ?? '?'}, but MOONPIE_RESTART_ON_EXIT=1 says something else restarts it.`
              : `The unit ${where.unit} has Restart=${show.Restart ?? '?'}: nothing would start the server again after it exits.`,
        };
      } catch {
        return { kind: 'systemd', unit: where.unit, scope: where.scope, restart_policy: null, restarts_on_exit: optIn, detail: `Runs as ${where.unit}, but its restart policy could not be read (systemctl show failed).` };
      }
    }
  }
  if (optIn) return { kind: 'env', unit: null, scope: null, restart_policy: null, restarts_on_exit: true, detail: 'MOONPIE_RESTART_ON_EXIT=1: the supervisor that started the server starts it again after it exits.' };
  return { kind: 'none', unit: null, scope: null, restart_policy: null, restarts_on_exit: false, detail: 'Not started by a supervisor that restarts it (started by hand, or a unit without Restart=).' };
}

/** The supervisor, probed once per process (it does not change while the server runs). */
export class RestartControl {
  private supervisor: Promise<RestartSupervisor> | null = null;
  constructor(private readonly probe: SupervisorProbeEnv = realEnv) {}
  supervisorInfo(): Promise<RestartSupervisor> {
    this.supervisor ??= probeSupervisor(this.probe);
    return this.supervisor;
  }
}

/** Count rows of a table by a column, 0 when the table or column does not exist (its module is off). */
function countIn(ctx: AppContext, table: string, column: string, values: readonly string[]): number {
  if (!ctx.db.get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", table)) return 0;
  const columns = new Set(ctx.db.all<{ name: string }>(`PRAGMA table_info(${table})`).map((row) => row.name));
  if (!columns.has(column)) return 0;
  return ctx.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table} WHERE ${column} IN (${values.map(() => '?').join(',')})`, ...values)?.n ?? 0;
}

/** What a restart would interrupt, and whether the owner may restart from the UI now (`blocked` says why not). */
export async function restartPreview(ctx: AppContext, control: RestartControl): Promise<RestartPreview> {
  const supervisor = await control.supervisorInfo();
  const settingOn = ctx.config.settings.server.allow_ui_restart;
  const queues = ctx.queue.snapshot([]);
  const generatorModels = new Set(ctx.db.all<{ model: string }>("SELECT DISTINCT model FROM jobs WHERE state IN ('queued', 'loading', 'running')").map((row) => row.model));
  const llm = queues.filter((q) => !generatorModels.has(q.model));
  const jobs = {
    running: countIn(ctx, 'jobs', 'state', ['running', 'loading']),
    queued: countIn(ctx, 'jobs', 'state', ['queued']),
  };
  const blocked = !settingOn
    ? 'Restarting from the web UI is off (settings.server.allow_ui_restart).'
    : !supervisor.restarts_on_exit
      ? `${supervisor.detail} Run the command on the machine instead.`
      : !ctx.requestRestart
        ? 'This server was not started with `moonpie-server start`, so it cannot restart itself.'
        : null;
  return {
    allowed: blocked === null,
    blocked,
    setting_on: settingOn,
    supervisor,
    commands: { user: RESTART_COMMANDS.user, system: RESTART_COMMANDS.system },
    running: {
      jobs,
      llm_requests: { running: llm.reduce((n, q) => n + q.running, 0), waiting: llm.reduce((n, q) => n + q.waiting, 0) },
      services: ctx.supervisor.list().filter((s) => s.state !== 'stopped').map((s) => ({ id: s.id, kind: s.kind, state: s.state })),
      agent_sessions: countIn(ctx, 'agent_sessions', 'state', ['queued', 'running', 'awaiting_permission', 'awaiting_input']),
    },
    pending: { sections: [...ctx.config.restartRequired], restore: pendingRestore(ctx.paths) !== null },
  };
}

import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { Answers, Layout } from './answers.js';
import { AnswersSchema, layoutOf, loadAnswers } from './answers.js';
import type { Ui } from './apply.js';
import type { Catalog } from './catalog.js';
import { fitGenerator, fitLlm } from './catalog.js';
import { resolveInstall } from './config.js';
import type { Machine } from './hardware.js';
import { exposedSockets, listSockets, readSshdConfig, sshPasswordAuth } from './network.js';
import { renderUnits, unitChange } from './units.js';
import { diskSpace, errorMessage, expandHome, formatBytes, formatMb, run, table, which } from './util.js';

export interface Finding {
  level: 'ok' | 'warn' | 'fail';
  what: string;
  detail: string;
}

/** The answers of the last install, or defaults for a data directory that was set up by hand. */
export function answersFor(home: string, repo: string): Answers {
  const file = join(expandHome(home), 'install', 'answers.json');
  // The directory named on the command line always wins over the path recorded in the answers: a data directory
  // that was moved or copied must never make a command act on the place it came from.
  if (existsSync(file)) return { ...loadAnswers(file), home };
  return AnswersSchema.parse({ home, repo });
}

/** Re-validate an install. Read-only. */
export async function doctor(home: string, repo: string, catalog: Catalog, machine: Machine): Promise<Finding[]> {
  const findings: Finding[] = [];
  const add = (level: Finding['level'], what: string, detail = ''): void => void findings.push({ level, what, detail });
  const answers = answersFor(home, repo);
  const layout = layoutOf(answers, repo);

  const [major = 0, minor = 0] = process.versions.node.split('.').map(Number);
  add(major > 22 || (major === 22 && minor >= 5) ? 'ok' : 'fail', 'Node.js 22.5 or newer', process.version);
  add(existsSync(join(layout.repo, 'apps', 'server', 'dist', 'index.js')) ? 'ok' : 'fail', 'server is built', join(layout.repo, 'apps', 'server', 'dist'));
  add(existsSync(join(layout.repo, 'apps', 'web', 'dist', 'index.html')) ? 'ok' : 'warn', 'web UI is built', join(layout.repo, 'apps', 'web', 'dist'));
  if (!existsSync(layout.home)) {
    add('fail', 'data directory', `${layout.home} does not exist: run moonpie-setup`);
    return findings;
  }
  const space = diskSpace(layout.home);
  if (space) add(space.free_mb < 10_240 ? 'warn' : 'ok', 'disk space', `${formatMb(space.free_mb)} free under ${space.measured}`);

  // The server's own checks (config schema, database, secrets, listeners, model files, tunnel).
  if (existsSync(layout.server_bin) && existsSync(layout.config)) {
    const result = await run(process.execPath, [layout.server_bin, 'doctor', '--home', layout.home], { timeoutMs: 60_000 });
    for (const line of result.stdout.split('\n')) {
      const match = /^\s*(ok|WARN|FAIL)\s+(.*)$/.exec(line);
      if (!match?.[1] || !match[2]) continue;
      const [what = '', ...rest] = match[2].split(': ');
      add(match[1] === 'ok' ? 'ok' : match[1] === 'WARN' ? 'warn' : 'fail', `server: ${what}`, rest.join(': '));
    }
    if (!result.ok && !findings.some((finding) => finding.level === 'fail')) add('fail', 'moonpie-server doctor', (result.stderr || result.stdout).trim().split('\n').pop() ?? 'failed');
  } else add('warn', 'config.json', `${layout.config} is missing: run moonpie-setup`);

  // Hardware against the config.
  let config: { pool?: { gpus?: { index: number; vram_mb: number }[]; simulate?: boolean; models?: Record<string, { enabled?: boolean; spawn?: { cmd?: string } }> } } = {};
  try {
    config = JSON.parse(readFileSync(layout.config, 'utf8')) as typeof config;
  } catch {
    // reported above
  }
  const configured = config.pool?.gpus ?? [];
  if (config.pool?.simulate) add('warn', 'GPU pool', 'pool.simulate is on: no real GPU is used (a rehearsal install)');
  else if (configured.length !== machine.gpus.length) add('warn', 'GPUs', `the config lists ${configured.length}, nvidia-smi reports ${machine.gpus.length}${machine.nvidia.error ? ` (${machine.nvidia.error})` : ''}`);
  else add('ok', 'GPUs', machine.gpus.map((gpu) => `${gpu.index}: ${gpu.name} ${formatMb(gpu.vram_mb)}`).join('; ') || 'none');

  // Workers: environment, weights, source trees.
  const resolved = resolveInstall(answers, catalog, machine, layout);
  for (const env of resolved.envs) add(env.action === 'reuse' ? 'ok' : 'fail', `worker ${env.model}: Python environment`, env.action === 'reuse' ? env.path : `${env.path} is missing. Build it:\n        ${env.commands.join('\n        ')}`);
  for (const source of resolved.sources) add(source.present ? 'ok' : 'fail', `worker ${source.model}: source tree ${source.name}`, source.dest);
  for (const id of resolved.selected.generators) {
    const model = catalog.generators.find((item) => item.id === id);
    if (!model) continue;
    const relocate = (path: string): string => path.split(catalog.legacy_hf_home).join(layout.hf_home).split(catalog.legacy_root).join(layout.runtime);
    const missing = (model.manifest.model_paths ?? []).map((item) => (typeof item === 'string' ? { path: item, required: true } : item)).filter((item) => item.required !== false && !existsSync(relocate(item.path)));
    add(missing.length === 0 ? 'ok' : 'fail', `worker ${id}: weights`, missing.length === 0 ? 'all required files are present' : `missing: ${missing.map((item) => relocate(item.path)).join(', ')}`);
    const fit = fitGenerator(model, machine);
    if (fit.fit !== 'fits' && !config.pool?.simulate) add('warn', `worker ${id}: fit`, fit.reason);
  }
  for (const download of resolved.downloads) add('warn', `not downloaded yet: ${download.model}`, download.dest);
  for (const warning of resolved.warnings) add('warn', 'plan', warning);
  for (const error of resolved.errors) add('fail', 'answers', error);

  // Tools.
  const bwrap = which('bwrap');
  const sandbox = bwrap ? (await run(bwrap, ['--unshare-user', '--unshare-pid', '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', 'true'], { timeoutMs: 8000 })).ok : false;
  add(sandbox ? 'ok' : 'warn', 'agent sandbox (bubblewrap)', sandbox ? (bwrap ?? '') : bwrap ? 'installed, but it cannot create a user namespace' : 'not installed: sudo apt install bubblewrap');
  if (answers.network.public.mode === 'cloudflare') add(existsSync(join(layout.secrets, 'tunnel-token')) ? 'ok' : 'warn', 'tunnel token', 'secrets/tunnel-token');

  // Units.
  try {
    for (const unit of renderUnits(answers, layout)) {
      const change = unitChange(unit);
      add(change.state === 'same' ? 'ok' : 'warn', `unit ${unit.name}`, change.state === 'same' ? `installed at ${unit.target}` : change.state === 'new' ? `not installed (${unit.target})` : `the installed unit differs from what the answers render; run moonpie-setup render-units`);
    }
  } catch (error) {
    add('warn', 'units', errorMessage(error));
  }

  // Exposure.
  const ownPorts = (resolved.config.listeners ?? []).map((listener) => listener.port);
  const open = exposedSockets(await listSockets(), ownPorts);
  if (open.length > 0) add('warn', 'other services listen on the network', open.map((socket) => `${socket.proto}/${socket.port}${socket.process ? ` (${socket.process})` : ''}`).join(', '));
  if (sshPasswordAuth(readSshdConfig()) === true) add('warn', 'SSH accepts passwords', 'keys only is safer (PasswordAuthentication no)');

  // Is it running?
  const main = resolved.config.listeners.find((listener) => listener.profile === 'full') ?? resolved.config.listeners[0];
  if (main) {
    const up = await fetch(`http://127.0.0.1:${main.port}/health`, { signal: AbortSignal.timeout(2500) }).then((res) => res.ok, () => false);
    add(up ? 'ok' : 'warn', 'server', up ? `answering on port ${main.port}` : `not answering on port ${main.port} (not started?)`);
  }
  return findings;
}

export function printFindings(findings: Finding[], write: (line: string) => void): number {
  for (const finding of findings) write(`${finding.level === 'ok' ? ' ok ' : finding.level === 'warn' ? 'WARN' : 'FAIL'}  ${finding.what}${finding.detail ? `: ${finding.detail}` : ''}`);
  const failed = findings.filter((finding) => finding.level === 'fail').length;
  const warned = findings.filter((finding) => finding.level === 'warn').length;
  write(`\n${failed === 0 ? 'no failures' : `${failed} failure(s)`}, ${warned} warning(s)`);
  return failed;
}

export function catalogText(catalog: Catalog, machine: Machine): string {
  const rows: string[][] = [];
  for (const entry of catalog.llm) {
    const fit = fitLlm(entry, machine);
    const variant = entry.variants.find((item) => item.id === fit.variant) ?? entry.variants.find((item) => item.recommended) ?? entry.variants[0]!;
    rows.push([entry.id, 'llm', entry.title, entry.license.name, entry.license.commercial_use, formatBytes(variant.file.size_bytes), formatMb(variant.min_gpu_vram_mb), '-', `${fit.fit}: ${fit.reason}`]);
  }
  for (const model of catalog.generators) {
    const fit = fitGenerator(model, machine);
    rows.push([model.id, model.group, model.title, model.license.name, model.license.commercial_use, formatBytes(model.download_bytes), formatMb(model.min_gpu_vram_mb), formatMb(model.host_ram_mb), `${fit.fit}: ${fit.reason}`]);
  }
  return table(['Id', 'Kind', 'Model', 'Licence', 'Commercial', 'Download', 'Min VRAM', 'RAM', 'On this machine'], rows);
}

function timestamp(): string {
  return new Date().toISOString().replace(/[:.]/g, '-').replace('T', '_').slice(0, 19);
}

/** Copy the small, irreplaceable parts of an install: config, answers, units, and a consistent snapshot of the database. */
export async function backupInstall(layout: Layout, dryRun: boolean, ui: Ui): Promise<string> {
  const dest = join(layout.home, 'backups', `upgrade-${timestamp()}`);
  ui.info(`${dryRun ? 'would back up' : 'backing up'} config.json, install/ and the database to ${dest} (secrets are not copied; they do not change in an upgrade)`);
  if (dryRun) return dest;
  mkdirSync(dest, { recursive: true, mode: 0o700 });
  if (existsSync(layout.config)) cpSync(layout.config, join(dest, 'config.json'));
  if (existsSync(layout.install)) cpSync(layout.install, join(dest, 'install'), { recursive: true });
  const db = join(layout.home, 'db', 'moonpie.sqlite');
  if (existsSync(db)) {
    // VACUUM INTO writes a consistent copy even while the server is running.
    const sqlite = await import('node:sqlite');
    const handle = new sqlite.DatabaseSync(db);
    try {
      handle.exec(`VACUUM INTO '${join(dest, 'moonpie.sqlite').replace(/'/g, "''")}'`);
    } finally {
      handle.close();
    }
  }
  return dest;
}

export interface UpgradeOptions {
  dryRun: boolean;
  skipPull?: boolean;
  skipBuild?: boolean;
  restart?: boolean;
}

/** Backup, pull, build, migrate, restart. Every step is shown; the restart asks first. */
export async function upgrade(home: string, repo: string, ui: Ui, options: UpgradeOptions): Promise<string[]> {
  const answers = answersFor(home, repo);
  const layout = layoutOf(answers, repo);
  const problems: string[] = [];
  const step = async (title: string, command: string[], cwd: string, timeoutMs: number): Promise<boolean> => {
    ui.info(`${options.dryRun ? 'would run' : 'running'}: ${command.join(' ')}   (in ${cwd})`);
    if (options.dryRun) return true;
    const done = await run(command[0]!, command.slice(1), { cwd, timeoutMs });
    if (!done.ok) problems.push(`${title} failed: ${(done.stderr || done.stdout).trim().split('\n').slice(-4).join(' | ')}`);
    return done.ok;
  };
  ui.step('Backup');
  try {
    const dest = await backupInstall(layout, options.dryRun, ui);
    if (!options.dryRun) ui.ok(`backup written to ${dest}`);
  } catch (error) {
    problems.push(`backup failed: ${errorMessage(error)}`);
    return problems;
  }
  ui.step('Update the code');
  if (options.skipPull) ui.info('skipped (--skip-pull)');
  else if (!existsSync(join(layout.repo, '.git'))) ui.warn(`${layout.repo} is not a git checkout; update the files yourself, then run this again with --skip-pull`);
  else {
    const dirty = await run('git', ['-C', layout.repo, 'status', '--porcelain', '--untracked-files=no']);
    if (dirty.stdout.trim() && options.dryRun) ui.warn(`the checkout has local changes (${dirty.stdout.trim().split('\n').length} file(s)): a real run stops here until they are committed or stashed`);
    else if (dirty.stdout.trim()) {
      problems.push(`the checkout has local changes (${dirty.stdout.trim().split('\n').length} file(s)); commit or stash them first. Nothing was pulled.`);
      return problems;
    }
    if (!(await step('git pull', ['git', 'pull', '--ff-only'], layout.repo, 300_000))) return problems;
  }
  ui.step('Build');
  if (options.skipBuild) ui.info('skipped (--skip-build)');
  else {
    if (!(await step('npm install', ['npm', 'install', '--no-audit', '--no-fund'], layout.repo, 1_800_000))) return problems;
    if (!(await step('npm run build', ['npm', 'run', 'build'], layout.repo, 1_800_000))) return problems;
  }
  ui.step('Database');
  if (!(await step('migrate', [process.execPath, layout.server_bin, 'migrate', '--home', layout.home], layout.repo, 120_000))) return problems;
  ui.step('Restart');
  const unit = answers.service.mode === 'none' ? null : renderUnits(answers, layout)[0];
  if (!unit || !existsSync(unit.target)) ui.info('No installed unit was found. Restart the server yourself.');
  else {
    const command = unit.root ? ['sudo', 'systemctl', 'restart', 'moonpie-server'] : ['systemctl', '--user', 'restart', 'moonpie-server'];
    if (options.dryRun || !options.restart) ui.info(`${options.dryRun ? 'would ask, then run' : 'not restarted (pass --restart, or run)'}: ${command.join(' ')}`);
    else if (await ui.confirm(`Restart the service now (${command.join(' ')})? Running requests are drained first; models reload afterwards.`, false)) await step('restart', command, layout.repo, 180_000);
  }
  return problems;
}

function ask(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((done) => rl.question(question, (answer) => (rl.close(), done(answer.trim()))));
}

const dirSize = (path: string): number => {
  let total = 0;
  try {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const full = join(path, entry.name);
      if (entry.isSymbolicLink()) continue;
      total += entry.isDirectory() ? dirSize(full) : statSync(full).size;
    }
  } catch {
    // unreadable: count nothing
  }
  return total;
};

export const UNINSTALL_PHRASE = 'delete my models and outputs';

/**
 * Remove an install. Settings, the database, secrets, logs and state go after a yes. Model weights, generated
 * outputs and agent projects are only deleted after the phrase above is typed; `--yes` never deletes them.
 */
export async function uninstall(home: string, repo: string, ui: Ui, options: { dryRun: boolean; yes: boolean; interactive: boolean }): Promise<string[]> {
  const answers = answersFor(home, repo);
  const layout = layoutOf(answers, repo);
  const problems: string[] = [];
  if (!existsSync(layout.home)) {
    ui.info(`${layout.home} does not exist; nothing to remove`);
    return problems;
  }
  if (!existsSync(join(layout.home, 'config.json')) && !existsSync(join(layout.home, 'db'))) {
    problems.push(`${layout.home} does not look like a Moon-Pie data directory (no config.json, no db/); refusing to touch it`);
    return problems;
  }
  ui.step('Services');
  const units = answers.service.mode === 'none' ? [] : renderUnits(answers, layout).filter((unit) => existsSync(unit.target));
  if (units.length === 0) ui.info('no installed unit found');
  for (const unit of units) {
    const name = unit.name.replace(/\.service$/, '');
    const commands = unit.root ? [`sudo systemctl disable --now ${name}`, `sudo rm ${unit.target}`, 'sudo systemctl daemon-reload'] : [`systemctl --user disable --now ${name}`, `rm ${unit.target}`, 'systemctl --user daemon-reload'];
    if (options.dryRun) ui.info(`would ask, then run:\n      ${commands.join('\n      ')}`);
    else if (await ui.confirm(`Stop, disable and remove ${unit.name}?\n      ${commands.join('\n      ')}\n`, false)) {
      for (const command of commands) {
        const done = await run('bash', ['-c', command], { timeoutMs: 120_000 });
        if (!done.ok) problems.push(`"${command}" failed: ${(done.stderr || done.stdout).trim()}`);
      }
    }
  }

  const small = ['config.json', 'db', 'secrets', 'logs', 'state', 'install', 'agents', 'skills', 'cache', 'backups'].filter((name) => existsSync(join(layout.home, name)));
  const precious = ['models', 'outputs', 'projects', 'projects-trash', 'runtime'].filter((name) => existsSync(join(layout.home, name)));
  ui.step('Settings, database, secrets, logs');
  ui.info(`${small.map((name) => join(layout.home, name)).join('\n   ') || 'nothing'}`);
  let removeSmall = false;
  if (options.dryRun) ui.info('would remove these after a yes');
  else removeSmall = options.yes ? true : await ui.confirm('Remove them? API keys, the owner account, usage history and settings are lost.', false);
  if (removeSmall) for (const name of small) rmSync(join(layout.home, name), { recursive: true, force: true });

  ui.step('Model weights, generated outputs, agent projects');
  if (precious.length === 0) ui.info('none present');
  else {
    for (const name of precious) ui.info(`${join(layout.home, name)}  (${formatBytes(dirSize(join(layout.home, name)))}; links are not followed, the files they point to are never touched)`);
    if (options.dryRun) ui.info(`would keep them unless the phrase "${UNINSTALL_PHRASE}" is typed`);
    else if (!options.interactive) ui.info('kept: these are only deleted in an interactive run, after you type a confirmation phrase');
    else {
      const typed = await ask(`\nTo delete these for good, type: ${UNINSTALL_PHRASE}\nAnything else keeps them.\n> `);
      if (typed === UNINSTALL_PHRASE) {
        for (const name of precious) rmSync(join(layout.home, name), { recursive: true, force: true });
        ui.ok('deleted');
      } else ui.info('kept');
    }
  }
  ui.info(`The Moon-Pie checkout (${layout.repo}) is not removed.`);
  return problems;
}

import { spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Answers, Layout } from './answers.js';
import { ownerMustChange, readSecretInput, saveAnswers } from './answers.js';
import { ninferBinaryPath, type Resolved } from './config.js';
import { NINFER_FLAVORS } from '@moonpie/shared';
import { downloadAll, type DownloadProgress } from './download.js';
import { ufwCommands } from './network.js';
import { installCommands, renderUnits, unitChange, type RenderedUnit } from './units.js';
import { WORKER_PATH_DEFAULTS } from './worker-paths.js';
import { diskSpace, errorMessage, formatBytes, run, sleep, writeFileAtomic } from './util.js';

/** How the apply step talks to the person (or to nobody, in `--yes` mode). */
export interface Ui {
  step(title: string): void;
  info(line: string): void;
  warn(line: string): void;
  ok(line: string): void;
  /** Ask before something that changes the system outside the data directory. */
  confirm(question: string, fallback: boolean): Promise<boolean>;
  progress(progress: DownloadProgress): void;
  /** Show a secret once (the first API key). */
  secret(label: string, value: string): void;
}

export interface ApplyOptions {
  dryRun: boolean;
  /** Leave the server running after the smoke test (when it was started here and not by systemd). */
  keepServer?: boolean;
  /** Skip starting a server at all (and so the key-less smoke test). */
  noServer?: boolean;
  /** `add-model`: links, downloads, environments and config.json only; no owner, key, units, firewall or smoke test. */
  modelsOnly?: boolean;
}

export interface SmokeCheck {
  name: string;
  ok: boolean;
  detail: string;
}

export interface ApplyResult {
  ok: boolean;
  dryRun: boolean;
  config_file: string;
  units: { name: string; rendered: string; target: string; state: string; installed: boolean }[];
  downloads: { dest: string; ok: boolean; error?: string }[];
  owner: 'created' | 'exists' | 'skipped' | 'failed';
  /** The owner created here must choose a new password at first sign-in (so two-factor is set up in the browser). */
  owner_must_change: boolean;
  /** Outgoing mail: `off`, password `stored`, `no-password` (none given), `failed`, or `planned` (dry run). */
  mail: 'off' | 'stored' | 'no-password' | 'failed' | 'planned';
  key: { created: boolean; id: string | null; saved_to: string | null };
  smoke: SmokeCheck[];
  server: { started: boolean; pid: number | null; url: string; left_running: boolean };
  problems: string[];
}

function ensureDir(path: string, mode?: number): void {
  mkdirSync(path, { recursive: true, ...(mode === undefined ? {} : { mode }) });
  if (mode !== undefined) chmodSync(path, mode);
}

/**
 * With `storage.models_dir`, `<home>/models` is a link to `<models_dir>/models`, so the server and every tool keep
 * using `<home>/models` while the files live on the chosen drive. An empty `<home>/models` is replaced by the link;
 * one with files in it is never moved or deleted: that is a problem for the owner to resolve.
 */
export function modelsLinkState(layout: Layout): { state: 'none' | 'ok' | 'make' | 'replace-empty' | 'clash'; target: string | null; detail?: string } {
  if (!layout.storage) return { state: 'none', target: null };
  const target = join(layout.storage, 'models');
  try {
    const stat = lstatSync(layout.models);
    if (stat.isSymbolicLink()) {
      const current = readlinkSync(layout.models);
      return current === target ? { state: 'ok', target } : { state: 'clash', target, detail: `${layout.models} is a link to ${current}` };
    }
    if (stat.isDirectory() && readdirSync(layout.models).every((name) => name === 'llm' && readdirSync(join(layout.models, 'llm')).length === 0)) return { state: 'replace-empty', target };
    return { state: 'clash', target, detail: `${layout.models} already holds files` };
  } catch {
    return { state: 'make', target };
  }
}

function writeSecret(layout: Layout, name: string, value: string): void {
  ensureDir(layout.secrets, 0o700);
  writeFileAtomic(join(layout.secrets, name), `${value}\n`, 0o600);
}

/**
 * What a `moonpie-server` started by the installer sees of the installer's environment. The wizard keeps the
 * passwords and tokens it was given in its own `process.env` (MOONPIE_OWNER_PASSWORD, MOONPIE_SMTP_PASSWORD,
 * MOONPIE_TUNNEL_TOKEN, HF_TOKEN); a server left running with `--keep-server` must not carry them in
 * `/proc/<pid>/environ` or hand them to its children. Secrets reach the server on stdin or as files in `secrets/`.
 */
const SERVER_ENV_NAMES = ['PATH', 'HOME', 'LANG', 'LC_ALL', 'TMPDIR', 'USER', 'LD_LIBRARY_PATH', 'MOONPIE_HOME', ...Object.keys(WORKER_PATH_DEFAULTS)];

export function serverEnv(extra: Record<string, string> = {}, from: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of SERVER_ENV_NAMES) {
    const value = from[name];
    if (value !== undefined) env[name] = value;
  }
  return { ...env, ...extra };
}

async function server(layout: Layout, args: string[], input?: string): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  const result = await run(process.execPath, [layout.server_bin, ...args, '--home', layout.home], { timeoutMs: 120_000, input, env: serverEnv() });
  return { ok: result.ok, stdout: result.stdout, stderr: result.stderr };
}

async function waitHealthy(url: string, child: ChildProcess | null, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child && child.exitCode !== null) return false;
    const ok = await fetch(`${url}/health`, { signal: AbortSignal.timeout(2000) }).then((res) => res.ok, () => false);
    if (ok) return true;
    await sleep(500);
  }
  return false;
}

/** Health, the model list, one short chat completion (when an LLM is configured) and the pool's queue snapshot. */
export async function smokeTest(url: string, key: string | null, options: { chatModel: string | null; expectModels: number; keyExpected?: boolean }): Promise<SmokeCheck[]> {
  const checks: SmokeCheck[] = [];
  const headers: Record<string, string> = key ? { authorization: `Bearer ${key}` } : {};
  const attempt = async (name: string, action: () => Promise<string>): Promise<void> => {
    try {
      checks.push({ name, ok: true, detail: await action() });
    } catch (error) {
      checks.push({ name, ok: false, detail: errorMessage(error) });
    }
  };
  await attempt('health', async () => {
    const res = await fetch(`${url}/health`, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error(`GET /health answered ${res.status}`);
    return 'GET /health 200';
  });
  if (!key) {
    checks.push({ name: 'api key', ok: options.keyExpected === false, detail: 'no API key is at hand, so the model list, chat and queue checks were skipped' });
    return checks;
  }
  await attempt('models', async () => {
    const res = await fetch(`${url}/v1/models`, { headers, signal: AbortSignal.timeout(8000) });
    if (!res.ok) throw new Error(`GET /v1/models answered ${res.status}`);
    const body = (await res.json()) as { data?: { id: string }[] };
    const ids = (body.data ?? []).map((model) => model.id);
    if (ids.length < options.expectModels) throw new Error(`expected ${options.expectModels} model(s), the server lists ${ids.length}`);
    return `GET /v1/models: ${ids.join(', ') || 'none'}`;
  });
  if (options.chatModel) {
    await attempt('chat completion', async () => {
      const res = await fetch(`${url}/v1/chat/completions`, {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({ model: options.chatModel, max_tokens: 24, reasoning_effort: 'none', messages: [{ role: 'user', content: 'Reply with the single word: pie' }] }),
        signal: AbortSignal.timeout(180_000),
      });
      const text = await res.text();
      if (!res.ok) throw new Error(`POST /v1/chat/completions answered ${res.status}: ${text.slice(0, 200)}`);
      const body = JSON.parse(text) as { model?: string; choices?: { message?: { content?: string; reasoning_content?: string } }[]; usage?: { completion_tokens?: number } };
      const reply = (body.choices?.[0]?.message?.content ?? '').trim();
      const tokens = body.usage?.completion_tokens ?? 0;
      if (!reply && tokens === 0) throw new Error('the model answered with no text and no tokens');
      return `model ${body.model ?? options.chatModel} replied "${reply.slice(0, 40)}" (${tokens} tokens), request id ${res.headers.get('x-moonpie-request-id') ?? 'n/a'}`;
    });
  }
  await attempt('queue snapshot', async () => {
    const res = await fetch(`${url}/api/pool`, { headers, signal: AbortSignal.timeout(8000) });
    if (!res.ok) throw new Error(`GET /api/pool answered ${res.status}`);
    const body = (await res.json()) as { gpus?: unknown[]; queues?: unknown[]; models?: unknown[]; replicas?: unknown[]; problems?: unknown[] };
    return `GET /api/pool: ${body.gpus?.length ?? 0} GPU(s), ${body.models?.length ?? 0} model(s), ${body.queues?.length ?? 0} queue(s), ${body.replicas?.length ?? 0} replica(s) loaded, ${body.problems?.length ?? 0} problem(s)`;
  });
  return checks;
}

/** Carry out a resolved install. Idempotent: a second run changes nothing that is already right. */
export async function applyInstall(answers: Answers, layout: Layout, resolved: Resolved, ui: Ui, options: ApplyOptions): Promise<ApplyResult> {
  const dry = options.dryRun;
  const problems: string[] = [];
  const mainListener = resolved.config.listeners.find((listener) => listener.profile === 'full') ?? resolved.config.listeners[0]!;
  const url = `http://127.0.0.1:${mainListener.port}`;
  const result: ApplyResult = {
    ok: false,
    dryRun: dry,
    config_file: layout.config,
    units: [],
    downloads: [],
    owner: 'skipped',
    owner_must_change: false,
    mail: answers.mail.enabled ? 'no-password' : 'off',
    key: { created: false, id: null, saved_to: null },
    smoke: [],
    server: { started: false, pid: null, url, left_running: false },
    problems,
  };
  if (resolved.errors.length > 0) {
    problems.push(...resolved.errors);
    return result;
  }
  const would = (line: string): void => ui.info(`${dry ? 'would ' : ''}${line}`);

  // 1. Directories.
  ui.step('Data directory');
  would(`create ${layout.home} (config, secrets, database, models, outputs, logs)`);
  const link = modelsLinkState(layout);
  if (link.state === 'clash') {
    problems.push(`model files should go to ${link.target}, but ${link.detail}. Move what is in ${layout.models} to ${link.target} (or remove storage.models_dir from the answers) and run again`);
    return result;
  }
  if (link.target && link.state !== 'ok') would(`put model files on ${link.target}: link ${layout.models} -> ${link.target}`);
  if (!dry) {
    for (const dir of [layout.home, layout.install, join(layout.home, 'logs'), join(layout.home, 'state'), join(layout.home, 'outputs')]) ensureDir(dir);
    if (link.target) {
      ensureDir(link.target);
      if (link.state === 'replace-empty') {
        if (existsSync(layout.llm_dir)) rmdirSync(layout.llm_dir);
        rmdirSync(layout.models);
      }
      if (link.state !== 'ok') symlinkSync(link.target, layout.models);
    }
    for (const dir of [layout.models, layout.llm_dir]) ensureDir(dir);
    ensureDir(layout.secrets, 0o700);
  }

  // 2. Links to weights that are already on disk.
  if (resolved.links.length > 0) ui.step('Existing model files');
  for (const item of resolved.links) {
    let state: 'ok' | 'make' | 'clash' = 'make';
    try {
      const stat = lstatSync(item.link);
      state = stat.isSymbolicLink() && readlinkSync(item.link) === item.target ? 'ok' : 'clash';
    } catch {
      state = 'make';
    }
    if (state === 'clash') {
      problems.push(`${item.link} already exists and is not a link to ${item.target}; it was left alone`);
      continue;
    }
    if (state === 'ok') ui.info(`link ${item.link} is already in place`);
    else {
      would(`link ${item.link} -> ${item.target}`);
      if (!dry) {
        ensureDir(dirname(item.link));
        symlinkSync(item.target, item.link);
      }
    }
  }

  // 3. Downloads.
  if (resolved.downloads.length > 0) {
    ui.step('Downloads');
    const known = resolved.downloads.reduce((sum, item) => sum + (item.size_bytes ?? 0), 0);
    const space = diskSpace(layout.storage ? join(layout.storage, 'models') : layout.models);
    ui.info(`${resolved.downloads.length} file(s), at least ${formatBytes(known)}; ${space ? `${formatBytes(space.free_mb * 1048576)} free under ${space.measured}` : 'free space unknown'}`);
    const token = readSecretInput('HF_TOKEN', answers.runtime.hf_token_file) ?? (existsSync(join(layout.secrets, 'hf-token')) ? readFileSync(join(layout.secrets, 'hf-token'), 'utf8').trim() : null);
    const gated = resolved.downloads.filter((item) => item.gated);
    if (space && known > (space.free_mb - 2048) * 1048576) {
      problems.push(`not enough disk space for the downloads: ${formatBytes(known)} needed, ${formatBytes(space.free_mb * 1048576)} free under ${space.measured}`);
    } else if (dry) {
      for (const item of resolved.downloads) ui.info(`would download ${item.url}\n      -> ${item.dest}${item.size_bytes ? ` (${formatBytes(item.size_bytes)})` : ''}${item.sha256 ? ', sha256 checked' : ''}${item.gated ? ', GATED: needs a Hugging Face token' : ''}`);
    } else {
      if (gated.length > 0 && !token) ui.warn(`${gated.length} file(s) come from gated repositories and no Hugging Face token was given (HF_TOKEN or runtime.hf_token_file); they will fail with "access denied"`);
      if (token && !existsSync(join(layout.secrets, 'hf-token'))) writeSecret(layout, 'hf-token', token);
      const done = await downloadAll(resolved.downloads, answers.runtime.download_concurrency, { token, onProgress: (progress) => ui.progress(progress) });
      for (const item of done) {
        result.downloads.push({ dest: item.spec.dest, ok: item.ok, ...(item.error ? { error: item.error } : {}) });
        if (!item.ok) problems.push(`download failed: ${item.error}`);
      }
      // Tell huggingface_hub which snapshot is "main" for every repo fetched into the cache.
      for (const item of resolved.downloads) {
        const match = /^(.*\/hub\/models--[^/]+)\/snapshots\/([^/]+)\//.exec(item.dest);
        if (match?.[1] && match[2] && existsSync(item.dest)) {
          ensureDir(join(match[1], 'refs'));
          writeFileSync(join(match[1], 'refs', 'main'), match[2]);
        }
      }
    }
  }

  // 4. Python environments and source checkouts.
  const toBuild = resolved.envs.filter((env) => env.action === 'build');
  if (resolved.envs.length > 0) ui.step('Python environments');
  for (const env of resolved.envs) {
    if (env.action === 'reuse') ui.info(`${env.model}: using the existing environment ${env.path}`);
    if (env.action === 'missing') ui.warn(`${env.model}: no environment at ${env.path}. Build it with:\n      ${env.commands.join('\n      ')}`);
  }
  for (const env of toBuild) {
    ui.info(`${env.model}: build ${env.path} with ${env.tool} (Python ${env.python}):\n      ${env.commands.join('\n      ')}`);
    for (const line of env.special) ui.warn(`${env.model}: ${line}`);
    if (dry) continue;
    if (!(await ui.confirm(`Build the ${env.name} environment now? It downloads several GB of Python packages.`, true))) continue;
    for (const command of env.commands) {
      const done = await run('bash', ['-c', command], { timeoutMs: 3 * 3600_000 });
      if (!done.ok) {
        problems.push(`${env.model}: "${command}" failed: ${(done.stderr || done.stdout).trim().split('\n').slice(-3).join(' | ')}`);
        break;
      }
    }
  }

  // 4b. Native GPU engines (docs/GPU-SUPPORT.md): NInfer for the cards it suits, stable-diffusion.cpp for image-vulkan.
  await buildEngines(answers, layout, resolved, ui, dry, problems);

  // 5. config.json.
  ui.step('Configuration');
  const configText = `${JSON.stringify(resolved.configInput, null, 2)}\n`;
  if (existsSync(layout.config) && readFileSync(layout.config, 'utf8') === configText) ui.info(`${layout.config} is already up to date`);
  else {
    if (existsSync(layout.config)) {
      const backup = `${layout.config}.before-setup-${new Date().toISOString().replace(/[:.]/g, '-')}`;
      would(`keep the current config as ${backup}`);
      if (!dry) copyFileSync(layout.config, backup);
    }
    would(`write ${layout.config}`);
    if (!dry) writeFileAtomic(layout.config, configText, 0o600);
  }

  // What runs where, for the GPU pool and Settings → Hardware (state/hardware.json).
  if (resolved.hardware_state) {
    const stateFile = join(layout.home, 'state', 'hardware.json');
    would(`write ${stateFile} (the GPU scan: ${resolved.hardware_state.gpus.length} card(s), llama.cpp ${resolved.hardware_state.llm_backend ?? 'unknown'})`);
    if (!dry) {
      ensureDir(join(layout.home, 'state'), 0o700);
      writeFileAtomic(stateFile, `${JSON.stringify(resolved.hardware_state, null, 2)}\n`, 0o600);
    }
    for (const [id, reason] of Object.entries(resolved.hardware_state.auto_disabled)) ui.warn(`${id} is switched off: ${reason}. Settings → Hardware can switch it on again after a card change.`);
  }

  if (options.modelsOnly) {
    result.ok = problems.length === 0;
    return result;
  }

  // 6. Secrets.
  if (answers.network.public.mode === 'cloudflare') {
    const token = readSecretInput('MOONPIE_TUNNEL_TOKEN', answers.network.public.token_file);
    if (token) {
      would('store the Cloudflare Tunnel token in secrets/tunnel-token (mode 0600)');
      if (!dry) writeSecret(layout, 'tunnel-token', token);
    } else if (!existsSync(join(layout.secrets, 'tunnel-token'))) ui.warn('no tunnel token was given (MOONPIE_TUNNEL_TOKEN or network.public.token_file); the tunnel stays off until secrets/tunnel-token exists');
  }

  // 7. Units: always rendered, installed only on request and confirmation.
  ui.step('Services');
  let units: RenderedUnit[] = [];
  try {
    units = renderUnits(answers, layout);
  } catch (error) {
    problems.push(`could not render the systemd units: ${errorMessage(error)}`);
  }
  for (const unit of units) {
    const rendered = join(layout.units, unit.name);
    const change = unitChange(unit);
    would(`render ${rendered} (${change.state === 'same' ? 'identical to the installed unit' : change.state === 'new' ? `not installed yet; target ${unit.target}` : `differs from ${unit.target}`})`);
    if (change.state === 'changed') ui.info(change.diff);
    if (!dry) writeFileAtomic(rendered, unit.content, 0o644);
    result.units.push({ name: unit.name, rendered, target: unit.target, state: change.state, installed: false });
  }
  const unitCommands = installCommands(units, layout.units, answers, layout.repo);
  let serviceStarted = false;
  if (units.length > 0) {
    if (!answers.service.install) ui.info(`The units were not installed. To install them later:\n      ${unitCommands.join('\n      ')}`);
    else if (dry) ui.info(`would run:\n      ${unitCommands.join('\n      ')}`);
    else if (await ui.confirm(`Install and enable the systemd unit(s) now? This runs:\n      ${unitCommands.join('\n      ')}\n`, false)) {
      for (const command of unitCommands) {
        const done = await run('bash', ['-c', command], { timeoutMs: 120_000 });
        if (!done.ok) {
          problems.push(`"${command}" failed: ${(done.stderr || done.stdout).trim()}`);
          break;
        }
      }
      for (const unit of result.units) unit.installed = !problems.some((problem) => problem.includes('systemctl') || problem.includes('install '));
      serviceStarted = answers.service.start && result.units.every((unit) => unit.installed);
    }
  }

  // 8. Firewall: shown; applied only when asked and confirmed.
  if (answers.security.firewall !== 'none') {
    const commands = ufwCommands(resolved.config.listeners).map((command) => `sudo ${command}`);
    ui.step('Firewall');
    ui.info(`ufw profile for this install (nothing is changed unless you run it):\n      ${commands.join('\n      ')}`);
    if (answers.security.firewall === 'apply' && !dry && (await ui.confirm('Apply these firewall rules now? Make sure you can still reach SSH.', false))) {
      for (const command of commands) {
        const done = await run('bash', ['-c', command], { timeoutMs: 60_000 });
        if (!done.ok) {
          problems.push(`"${command}" failed: ${(done.stderr || done.stdout).trim()}`);
          break;
        }
      }
    }
  }

  if (dry) {
    ui.step('Owner, API key and smoke test');
    ui.info(`would create the database, the owner "${answers.security.owner_username}"${answers.first_key.create ? `, the API key "${answers.first_key.name}"` : ''}, start the server on ${url} and run the smoke test`);
    if (answers.mail.enabled) {
      ui.step('Outgoing mail');
      const password = readSecretInput('MOONPIE_SMTP_PASSWORD', answers.mail.password_file);
      if (password) ui.info('would store the SMTP password sealed in secrets/smtp-password (moonpie-server mail-password --password-stdin)');
      else if (answers.mail.username.trim() || answers.mail.preset === 'gmail' || answers.mail.preset === 'microsoft365') ui.warn('no SMTP password was given (MOONPIE_SMTP_PASSWORD or mail.password_file); mail cannot send until one is set (Settings → Mail, or moonpie-server mail-password)');
      if (answers.mail.test_to) ui.info(`would send a test email to ${answers.mail.test_to} (moonpie-server mail-test)`);
      result.mail = 'planned';
    }
    saveNothing();
    result.ok = problems.length === 0;
    return result;
  }

  // 9. Database and owner.
  ui.step('Database and owner account');
  const migrated = await server(layout, ['migrate']);
  if (!migrated.ok) problems.push(`moonpie-server migrate failed: ${migrated.stderr.trim()}`);
  else ui.ok(migrated.stdout.trim());
  const password = readSecretInput('MOONPIE_OWNER_PASSWORD', answers.security.owner_password_file);
  if (!password) {
    ui.warn(`no owner password was given (MOONPIE_OWNER_PASSWORD or security.owner_password_file). Create the owner in the browser: open ${url}/setup and paste the one-time token from ${join(layout.secrets, 'setup-token')}`);
  } else {
    const fromEnv = Boolean(process.env.MOONPIE_OWNER_PASSWORD?.trim());
    const mustChange = ownerMustChange(fromEnv ? 'env' : 'file', answers.security.owner_must_change_password);
    const created = await server(layout, ['create-owner', '--username', answers.security.owner_username, '--password-stdin', mustChange ? '--must-change-password' : '--no-must-change-password'], password);
    if (created.ok) {
      result.owner = 'created';
      result.owner_must_change = mustChange;
      ui.ok(`owner "${answers.security.owner_username}" created${mustChange ? '; they choose their own password at first sign-in' : ''}`);
    } else if (/already exists/.test(created.stderr)) {
      result.owner = 'exists';
      ui.info(`owner "${answers.security.owner_username}" already exists; left as it is`);
    } else {
      result.owner = 'failed';
      problems.push(`create-owner failed: ${created.stderr.trim()}`);
    }
  }

  // 9b. Outgoing mail: the SMTP password goes into secrets/smtp-password sealed by the server (never into a file here).
  if (answers.mail.enabled && migrated.ok) {
    ui.step('Outgoing mail');
    const smtpPassword = readSecretInput('MOONPIE_SMTP_PASSWORD', answers.mail.password_file);
    const needsPassword = Boolean(answers.mail.username.trim()) || answers.mail.preset === 'gmail' || answers.mail.preset === 'microsoft365';
    if (smtpPassword) {
      const stored = await server(layout, ['mail-password', '--password-stdin'], smtpPassword);
      if (stored.ok) {
        result.mail = 'stored';
        ui.ok('SMTP password stored, sealed with the master key, in secrets/smtp-password');
      } else {
        result.mail = 'failed';
        problems.push(`mail-password failed: ${stored.stderr.trim()}`);
      }
    } else if (needsPassword) {
      ui.warn('no SMTP password was given (MOONPIE_SMTP_PASSWORD or mail.password_file); mail cannot send until one is set (Settings → Mail, or moonpie-server mail-password)');
    }
    if (answers.mail.test_to && (smtpPassword || !needsPassword)) {
      const tested = await server(layout, ['mail-test', '--to', answers.mail.test_to]);
      if (tested.ok) ui.ok(`test email sent to ${answers.mail.test_to}`);
      else ui.warn(`the test email could not be sent: ${tested.stderr.trim().replace(/^moonpie-server: /, '')}. Check Settings → Mail; the install itself is fine.`);
    }
  }

  // 10. First API key.
  let key: string | null = null;
  let keyExpected = answers.first_key.create;
  const lastRun = join(layout.install, 'last-run.json');
  const madeBefore = existsSync(lastRun) && /"created":\s*true/.test(readFileSync(lastRun, 'utf8'));
  if (answers.first_key.create && madeBefore) {
    // A second run does not pile up keys.
    ui.step('First API key');
    const saved = answers.first_key.save_to && existsSync(answers.first_key.save_to) ? readFileSync(answers.first_key.save_to, 'utf8').trim() : '';
    key = saved || null;
    keyExpected = Boolean(saved);
    result.key.saved_to = saved ? (answers.first_key.save_to ?? null) : null;
    ui.info(`the key "${answers.first_key.name}" was created by an earlier run; no new key is made${saved ? '' : ' (create more in the web UI, or with moonpie-server create-key)'}`);
  } else if (answers.first_key.create && migrated.ok) {
    ui.step('First API key');
    const defaults = answers.security.key_defaults;
    const made = await server(layout, ['create-key', '--name', answers.first_key.name, '--scopes', answers.first_key.scopes.join(','), '--rpm', String(defaults.rpm), '--tpm', String(defaults.tpm), '--max-concurrent', String(defaults.max_concurrent)]);
    if (made.ok && made.stdout.trim()) {
      key = made.stdout.trim().split('\n').pop() ?? null;
      result.key.created = true;
      result.key.id = /created key (\S+)/.exec(made.stderr)?.[1] ?? null;
      if (answers.first_key.save_to && key) {
        writeFileAtomic(answers.first_key.save_to, `${key}\n`, 0o600);
        result.key.saved_to = answers.first_key.save_to;
        ui.ok(`key ${result.key.id ?? ''} written to ${answers.first_key.save_to} (mode 0600)`);
      } else if (key) ui.secret(`API key "${answers.first_key.name}" (shown once, store it now)`, key);
    } else problems.push(`create-key failed: ${made.stderr.trim()}`);
  }

  // 11. Server and smoke test.
  let child: ChildProcess | null = null;
  if (answers.smoke_test && !options.noServer) {
    ui.step('Smoke test');
    let up = await waitHealthy(url, null, serviceStarted ? 60_000 : 1500);
    if (!up && !serviceStarted) {
      ui.info(`starting the server for the test: ${layout.server_bin} start --home ${layout.home}`);
      child = spawn(process.execPath, [layout.server_bin, 'start', '--home', layout.home, '--log', 'file'], { stdio: 'ignore', detached: true, env: serverEnv({ MOONPIE_HOME: layout.home }) });
      child.unref();
      result.server.started = true;
      result.server.pid = child.pid ?? null;
      up = await waitHealthy(url, child, 90_000);
    }
    if (!up) {
      problems.push(`the server did not answer ${url}/health; see ${join(layout.home, 'logs', 'server.log')}`);
    } else {
      const chatModel = resolved.config.models.default_llm ?? resolved.config.models.llm.find((model) => model.enabled)?.id ?? null;
      result.smoke = await smokeTest(url, key, { chatModel, expectModels: resolved.config.models.llm.filter((model) => model.enabled).length, keyExpected });
      for (const check of result.smoke) {
        if (check.ok) ui.ok(`${check.name}: ${check.detail}`);
        else {
          ui.warn(`${check.name}: ${check.detail}`);
          problems.push(`smoke test "${check.name}" failed: ${check.detail}`);
        }
      }
    }
    if (child && !options.keepServer) {
      try {
        process.kill(-(child.pid ?? 0), 'SIGTERM');
      } catch {
        child.kill('SIGTERM');
      }
      for (let waited = 0; waited < 60 && child.exitCode === null && child.signalCode === null; waited += 1) await sleep(500);
      ui.info('the test server was stopped');
    } else if (child) result.server.left_running = true;
  }

  saveAnswers(layout.answers, answers);
  result.ok = problems.length === 0;
  writeFileAtomic(lastRun, `${JSON.stringify({ time: new Date().toISOString(), ...result, key: { ...result.key, created: result.key.created || madeBefore } }, null, 2)}\n`, 0o600);
  return result;

  function saveNothing(): void {
    // Dry run: nothing is written, not even the answers file.
  }
}

/** Build NInfer and sd-cli when the answers ask for them and they are not there yet. Long builds: each is confirmed. */
async function buildEngines(answers: Answers, layout: Layout, resolved: Resolved, ui: Ui, dry: boolean, problems: string[]): Promise<void> {
  const jobs: { title: string; target: string; command: string[]; confirm: string }[] = [];
  const flavor = answers.hardware.ninfer;
  if (flavor && !answers.hardware.ninfer_binary) {
    const target = ninferBinaryPath(layout, flavor);
    const card = resolved.hardware_state?.gpus.find((gpu) => NINFER_FLAVORS[flavor].compute_capabilities.includes(gpu.compute_capability ?? ''));
    const arch = flavor === 'ampere' && card?.compute_capability ? ['--arch', card.compute_capability.replace('.', '')] : [];
    jobs.push({
      title: `NInfer (${NINFER_FLAVORS[flavor].title})`,
      target,
      command: [join(layout.repo, 'scripts', 'install-ninfer.sh'), '--flavor', flavor, ...arch, '--dest', join(layout.runtime, 'src', `ninfer-${flavor}`), '--link', target],
      confirm: `Build NInfer for your ${card?.name ?? 'GPU'} now? It needs CUDA ${NINFER_FLAVORS[flavor].cuda} and takes 20 to 60 minutes.`,
    });
  }
  if (resolved.selected.generators.includes('image-vulkan')) {
    const target = join(layout.runtime, 'bin', 'sd-cli');
    const backend = answers.hardware.sdcpp_backend ?? 'vulkan';
    jobs.push({
      title: `stable-diffusion.cpp (${backend})`,
      target,
      command: [join(layout.repo, 'scripts', 'install-sdcpp.sh'), '--backend', backend, '--dest', join(layout.runtime, 'src', 'stable-diffusion.cpp'), '--home', layout.home],
      confirm: `Build stable-diffusion.cpp's sd-cli (${backend}) for image generation now? About 10 minutes.`,
    });
  }
  if (jobs.length === 0) return;
  ui.step('GPU engines');
  for (const job of jobs) {
    if (existsSync(job.target)) {
      ui.info(`${job.title}: ${job.target} is already there`);
      continue;
    }
    ui.info(`${job.title}:\n      ${job.command.join(' ')}`);
    if (dry || !(await ui.confirm(job.confirm, true))) {
      if (!dry) ui.warn(`${job.title} is not built: run the command above later; until then the models that need it cannot start.`);
      continue;
    }
    const done = await run(job.command[0]!, job.command.slice(1), { timeoutMs: 3 * 3600_000 });
    if (done.ok) ui.ok(`${job.title}: built (${job.target})`);
    else problems.push(`${job.title}: the build failed: ${(done.stderr || done.stdout).trim().split('\n').slice(-3).join(' | ')}. Run the command above by hand to see why.`);
  }
}

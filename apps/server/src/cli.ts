/**
 * The command line of `moonpie-server` (`src/index.ts` is only the entry point that calls `runCli`).
 *
 * `COMMANDS` is the one table of what exists: the dispatcher, the overview of `--help`, the per-command help and the
 * option parser are all built from it, so a command cannot be added without its help, and an option cannot be
 * accepted without being declared by the command that reads it.
 */
import { closeSync, createReadStream, createWriteStream, existsSync, openSync, readFileSync, readSync, rmSync, statSync } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { ApiKeyCreateSchema, BackupsConfigSchema, LegacyKeyImportItemSchema, PRIORITY_CLASSES, SCOPES, UserCreateSchema } from '@moonpie/shared';
import { VERSION, createApp, openCore } from './app.js';
import { extensions, schedulerPolicy } from './extensions.js';
import { formatImportReport, importLegacyOutputs } from './generators/import-legacy.js';
import { ConfigError } from './config/store.js';
import { createBackupStream, stageRestore } from './admin/backup.js';
import { publishDesktop } from './admin/publish-cli.js';
import { formatDoctorReport, runDoctor } from './doctor.js';
import { setupBriefCommand } from './admin/setup-brief-cli.js';
import { importLegacyUsage } from './usage/legacy-import.js';
import { importLegacyLifetime } from './monitor/lifetime.js';
import { MIGRATIONS } from './db/migrations.js';
import { testMessage } from './mail/message.js';
import { AgeEncryptStream, ageDecrypt, looksLikeAge, parseIdentityFile, type AgeIdentity } from './util/age.js';
import { errorMessage } from './util/misc.js';
import { defaultWorkersDir } from './pool/registry.js';
import { readWorkerPathsOverlay, resolveWorkerPaths } from './pool/worker-paths.js';


function fail(message: string): never {
  process.stderr.write(`moonpie-server: ${message}\n`);
  process.exit(1);
}

function list(value: string | undefined): string[] {
  return (value ?? '').split(',').map((item) => item.trim()).filter(Boolean);
}

function int(value: string | undefined, name: string): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) fail(`--${name} must be a whole number`);
  return parsed;
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

/** Prompt without echoing what is typed. */
function promptHidden(question: string): Promise<string> {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    const output = process.stdout;
    const write = output.write.bind(output);
    let muted = false;
    output.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => (muted ? true : (write as (...args: unknown[]) => boolean)(chunk, ...rest))) as typeof output.write;
    rl.question(question, (answer) => {
      output.write = write;
      output.write('\n');
      rl.close();
      resolve(answer);
    });
    muted = true;
  });
}

function zodMessage(error: z.ZodError): string {
  return error.issues.map((issue) => `${issue.path.join('.') || 'value'}: ${issue.message}`).join('; ');
}

async function start(home: string | undefined, destination: string | undefined): Promise<void> {
  if (destination !== undefined && destination !== 'stdout' && destination !== 'file') fail('--log must be stdout or file');
  const app = await createApp({ home, log: { destination: destination ?? 'stdout' }, extensions: extensions(), schedulerPolicy: schedulerPolicy() });
  let stopping = false;
  const shutdown = (signal: string, code = 0): void => {
    if (stopping) return;
    stopping = true;
    app.ctx.log.info({ signal }, 'shutting down');
    // If a child refuses to die, do not hang forever.
    setTimeout(() => process.exit(1), 45_000).unref();
    void app.stop().then(() => process.exit(code), (error: unknown) => {
      process.stderr.write(`shutdown failed: ${errorMessage(error)}\n`);
      process.exit(1);
    });
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  // The owner's "Restart server" (UI-F02): the same drain and stop, then an exit code the supervisor restarts on.
  app.ctx.requestRestart = (code) => shutdown('restart', code);
  process.on('unhandledRejection', (reason) => app.ctx.log.error({ err: reason }, 'unhandled rejection'));
  // A throw nobody caught (in a stream listener, a timer) leaves the process in an unknown state: log it, stop the
  // children and exit 1 so the supervisor restarts the server cleanly, instead of dying with children left behind.
  process.on('uncaughtException', (error) => {
    try {
      app.ctx.log.fatal({ err: error }, 'uncaught exception: stopping');
    } catch {
      process.stderr.write(`uncaught exception: ${errorMessage(error)}\n`);
    }
    shutdown('uncaughtException', 1);
  });
  try {
    await app.start();
  } catch (error) {
    app.ctx.log.fatal({ err: error }, 'could not start');
    await app.stop().catch(() => undefined);
    process.exit(1);
  }
}

function migrate(home: string | undefined): void {
  const core = openCore(home);
  process.stdout.write(`database ${core.paths.dbFile} is at schema version ${core.db.schemaVersion()} of ${MIGRATIONS.length}\n`);
  core.db.close();
}

/**
 * `create-owner`. A password from stdin or the environment was produced by a script (an installer, a generator), so
 * by default the owner must replace it at first sign-in; one typed at the prompt was chosen by the owner, so not.
 * `--must-change-password` / `--no-must-change-password` decide it either way.
 */
async function createOwner(home: string | undefined, username: string | undefined, passwordStdin: boolean, mustChange: boolean | undefined): Promise<void> {
  if (!username) fail('create-owner needs --username');
  let password: string;
  let chosenHere = false;
  if (passwordStdin) password = (await readStdin()).replace(/\r?\n$/, '');
  else if (process.env.MOONPIE_OWNER_PASSWORD) password = process.env.MOONPIE_OWNER_PASSWORD;
  else if (process.stdin.isTTY) {
    password = await promptHidden('Password (10 characters or more): ');
    if ((await promptHidden('Again: ')) !== password) fail('the passwords do not match');
    chosenHere = true;
  } else fail('no password: use --password-stdin or set MOONPIE_OWNER_PASSWORD');
  const parsed = UserCreateSchema.safeParse({ username, password, role: 'owner' });
  if (!parsed.success) fail(zodMessage(parsed.error));
  const mustChangePassword = mustChange ?? !chosenHere;
  const core = openCore(home);
  try {
    const user = await core.users.create(parsed.data.username, parsed.data.password, 'owner', { mustChangePassword });
    core.setup.complete();
    core.audit.record({ action: 'cli.create_owner', actor: 'system', target: user.id, detail: { username: user.username, must_change: mustChangePassword } });
    process.stdout.write(`created owner ${user.username} (${user.id}); setup is complete${mustChangePassword ? '\nThe owner chooses a new password at first sign-in (the one given here works once, to sign in).' : ''}\n`);
  } catch (error) {
    fail(errorMessage(error));
  } finally {
    core.db.close();
  }
}

/**
 * `reset-password`: the way back in when everything else is lost (forgotten password, no recovery email, no
 * authenticator, no backup codes). Only someone who can run commands as the service user on the machine can use it.
 * Sets the new password (to be changed at the next sign-in), turns two-factor sign-in off, ends every session.
 */
async function resetPassword(home: string | undefined, username: string | undefined, passwordStdin: boolean, keepTotp: boolean): Promise<void> {
  if (!username) fail('reset-password needs --username');
  let password: string;
  if (passwordStdin) password = (await readStdin()).replace(/\r?\n$/, '');
  else if (process.stdin.isTTY) {
    password = await promptHidden(`New password for ${username} (10 characters or more; to be changed at the next sign-in): `);
    if ((await promptHidden('Again: ')) !== password) fail('the passwords do not match');
  } else fail('no password: run it in a terminal, or use --password-stdin');
  if (password.length < 10) fail('the password needs 10 characters or more');
  if (password.length > 1024) fail('the password is longer than 1024 characters');
  const core = openCore(home);
  try {
    const user = core.users.getByUsername(username);
    if (!user) fail(`no user named ${username}`);
    await core.users.setPassword(user.id, password, { mustChange: true });
    const hadTotp = user.totp_enabled;
    if (hadTotp && !keepTotp) core.users.disableTotp(user.id);
    const sessions = core.db.run('DELETE FROM sessions WHERE user_id = ?', user.id).changes;
    core.emailCodes.voidAll(user.id);
    core.audit.record({ action: 'cli.reset_password', actor: 'system', target: user.id, detail: { username: user.username, totp_disabled: hadTotp && !keepTotp, sessions_ended: sessions } });
    process.stdout.write(`reset the password of ${user.username}; ${sessions} session(s) ended${hadTotp ? (keepTotp ? '; two-factor sign-in left on' : '; two-factor sign-in turned off (turn it on again under Settings → Account)') : ''}.\nSign in with the new password; you will be asked to choose your own right away.\nA running server picks this up immediately (a sign-in lockout of this account, if any, ends when the server restarts or its time runs out).\n`);
  } catch (error) {
    fail(errorMessage(error));
  } finally {
    core.db.close();
  }
}

/** `mail-password`: store the SMTP password sealed in secrets/smtp-password (from stdin or a hidden prompt). */
async function mailPassword(home: string | undefined, values: Values): Promise<void> {
  const core = openCore(home);
  try {
    if (values.remove === true) {
      core.mailer.removePassword();
      core.audit.record({ action: 'cli.mail_password_removed', actor: 'system' });
      process.stdout.write('removed secrets/smtp-password\n');
      return;
    }
    let password: string;
    if (values['password-stdin'] === true) password = (await readStdin()).replace(/\r?\n$/, '');
    else if (process.stdin.isTTY) password = await promptHidden('SMTP password (an app password for Gmail and Microsoft 365): ');
    else fail('no password: run it in a terminal, or use --password-stdin');
    if (!password) fail('the password is empty');
    core.mailer.setPassword(password);
    core.audit.record({ action: 'cli.mail_password_set', actor: 'system' });
    process.stdout.write('stored the SMTP password, sealed with the master key, in secrets/smtp-password\n');
  } finally {
    core.db.close();
  }
}

/** `mail-test`: send a test message with the current `settings.mail`. */
async function mailTest(home: string | undefined, to: string | undefined): Promise<void> {
  if (!to || !/^[^\s@<>]+@[^\s@<>]+$/.test(to)) fail('mail-test needs --to <address>');
  const core = openCore(home);
  try {
    const sent = await core.mailer.send(to, testMessage({ server: core.config.settings.mail.base_url.trim().replace(/^https?:\/\//, '').replace(/\/+$/, '') || 'your Moon-Pie server', requestedBy: 'moonpie-server mail-test' }));
    core.audit.record({ action: 'cli.mail_test', actor: 'system' });
    process.stdout.write(`sent (${sent.messageId})\n`);
  } catch (error) {
    core.audit.record({ action: 'cli.mail_test', actor: 'system', ok: false });
    fail(errorMessage(error));
  } finally {
    core.db.close();
  }
}

function createKey(home: string | undefined, values: Record<string, string | boolean | undefined>): void {
  const text = (name: string): string | undefined => (typeof values[name] === 'string' ? (values[name] as string) : undefined);
  const expiresDays = int(text('expires-in-days'), 'expires-in-days');
  const parsed = ApiKeyCreateSchema.safeParse({
    name: text('name'),
    scopes: list(text('scopes')),
    priority: text('priority'),
    models: list(text('models')),
    rpm: int(text('rpm'), 'rpm'),
    tpm: int(text('tpm'), 'tpm'),
    max_concurrent: int(text('max-concurrent'), 'max-concurrent'),
    monthly_token_quota: int(text('monthly-token-quota'), 'monthly-token-quota'),
    daily_job_quota: int(text('daily-job-quota'), 'daily-job-quota'),
    ip_allow: list(text('ip-allow')),
    expires_at: expiresDays === undefined ? null : Date.now() / 1000 + expiresDays * 86400,
    note: text('note'),
  });
  if (!parsed.success) fail(zodMessage(parsed.error));
  const core = openCore(home);
  try {
    const created = core.keys.create(parsed.data, 'system');
    core.audit.record({ action: 'cli.create_key', actor: 'system', target: created.api_key.id, detail: { name: created.api_key.name, scopes: created.api_key.scopes } });
    process.stderr.write(`created key ${created.api_key.id} "${created.api_key.name}" (${created.api_key.scopes.join(', ')}). It is shown once:\n`);
    process.stdout.write(`${created.key}\n`);
  } catch (error) {
    fail(errorMessage(error));
  } finally {
    core.db.close();
  }
}

async function importLegacyKeys(home: string | undefined, file: string | undefined): Promise<void> {
  if (!file) fail('import-legacy-keys needs --file <path> (or - for stdin)');
  let raw: unknown;
  try {
    raw = JSON.parse(file === '-' ? await readStdin() : readFileSync(file, 'utf8'));
  } catch (error) {
    fail(`could not read ${file}: ${errorMessage(error)}`);
  }
  const parsed = z.array(LegacyKeyImportItemSchema).safeParse(raw);
  // Never echo the input: an error message names the position and field only.
  if (!parsed.success) fail(`the import file is not valid: ${parsed.error.issues.map((issue) => `item ${issue.path.join('.')}: ${issue.code}`).join('; ')}`);
  const core = openCore(home);
  try {
    const result = core.keys.importLegacy(parsed.data);
    core.audit.record({ action: 'cli.import_legacy_keys', actor: 'system', detail: { imported: result.imported.length, skipped: result.skipped.length } });
    for (const item of result.imported) process.stdout.write(`imported  ${item.id}  ${item.name}\n`);
    for (const name of result.skipped) process.stdout.write(`skipped   (already present)  ${name}\n`);
    process.stdout.write(`${result.imported.length} imported, ${result.skipped.length} skipped\n`);
  } finally {
    core.db.close();
  }
}

/** `import-legacy-outputs`: the work is `generators/import-legacy.ts`; this only reads the flags and prints the report. */
async function importOutputs(home: string | undefined, values: Record<string, string | boolean | undefined>): Promise<void> {
  const apply = values.apply === true;
  if (apply === (values['dry-run'] === true)) fail('import-legacy-outputs needs exactly one of --dry-run and --apply');
  // Default: `outputs/` under the worker runtime root of an existing install (MOONPIE_RUNTIME or workers/paths.local.json).
  const root = typeof values.root === 'string' ? values.root : join(resolveWorkerPaths({ home: home ?? process.env.MOONPIE_HOME ?? '', env: process.env, overlay: readWorkerPathsOverlay(defaultWorkersDir()) }).MOONPIE_RUNTIME!, 'outputs');
  const avatarData = values['avatar-data'] === 'none' ? null : typeof values['avatar-data'] === 'string' ? values['avatar-data'] : join(root, '..', 'avatar', 'data');
  const link = values.link === undefined ? 'auto' : String(values.link);
  if (link !== 'auto' && link !== 'hard' && link !== 'symlink') fail('--link must be auto, hard or symlink');
  const allKinds = ['images', '3d', 'sound', 'video', 'avatar'] as const;
  const kinds = values.kinds === undefined ? [...allKinds] : list(String(values.kinds));
  const unknown = kinds.filter((kind) => !(allKinds as readonly string[]).includes(kind));
  if (unknown.length) fail(`unknown kind ${unknown.join(', ')}; use ${allKinds.join(', ')}`);
  const core = openCore(home);
  try {
    let owner: { userId?: string; keyId?: string } | null = null;
    if (typeof values['key-id'] === 'string') {
      if (!core.keys.get(values['key-id'])) fail(`no API key with id ${values['key-id']}`);
      owner = { keyId: values['key-id'] };
    } else {
      const users = core.users.list();
      const user = typeof values.owner === 'string' ? users.find((entry) => entry.username === values.owner) : users.find((entry) => entry.role === 'owner');
      if (user) owner = { userId: user.id };
      else if (typeof values.owner === 'string') fail(`no user named ${values.owner}`);
      else if (apply) fail('there is no owner account yet; run create-owner first, or pass --owner or --key-id');
    }
    const report = importLegacyOutputs({ db: core.db, paths: core.paths }, { root, avatarData, apply, owner, link, kinds: kinds as (typeof allKinds)[number][] });
    if (apply) core.audit.record({ action: 'cli.import_legacy_outputs', actor: 'system', detail: { images: report.images.imported, assets_3d: report['3d'].imported, sounds: report.sound.imported, videos: report.video.imported, avatar: report.avatar?.imported ?? 0 } });
    process.stdout.write(formatImportReport(report));
  } finally {
    core.db.close();
  }
}

async function backup(home: string | undefined, values: Record<string, string | boolean | undefined>): Promise<void> {
  const out = typeof values.out === 'string' ? values.out : undefined;
  if (!out) fail('backup needs --out <file.tar.gz>');
  if (existsSync(out)) fail(`${out} already exists`);
  const core = openCore(home);
  try {
    const { stream, manifest } = createBackupStream(core.paths, core.db, VERSION, {
      includeSecrets: values['include-secrets'] === true,
      includeMetrics: values['include-metrics'] === true,
      includeProjects: values['include-projects'] === true,
      includeVoices: values['include-voices'] === true,
      includeFavourites: values['include-favourites'] === true,
    });
    // `backups.encrypt_to`: the archive is encrypted to the owner's age keys, unless --plain asks for a clear one.
    const parsed = BackupsConfigSchema.safeParse((core.config.value as Record<string, unknown>).backups ?? {});
    const recipients = values.plain === true || !parsed.success ? [] : parsed.data.encrypt_to;
    // 0600: the archive holds password and key hashes, and the master key when asked for.
    if (recipients.length > 0) await pipeline(stream, new AgeEncryptStream(recipients), createWriteStream(out, { mode: 0o600, flags: 'wx' }));
    else await pipeline(stream, createWriteStream(out, { mode: 0o600, flags: 'wx' }));
    if (recipients.length > 0) process.stdout.write(`encrypted to ${recipients.length} age key${recipients.length === 1 ? '' : 's'} (backups.encrypt_to): open it with age -d -i <your key file>\n`);
    core.audit.record({ action: 'cli.backup', actor: 'system', detail: { with_master_key: manifest.includes_secrets, with_metrics: manifest.includes_metrics, with_projects: manifest.includes_projects, with_voices: manifest.includes_voices, favourites: manifest.includes_favourites ? manifest.favourites : null } });
    process.stdout.write(
      `wrote ${out} (${statSync(out).size} bytes; master key ${manifest.includes_secrets ? 'included' : 'not included'}, metrics ${manifest.includes_metrics ? 'included' : 'not included'}, projects ${manifest.includes_projects ? 'included' : 'not included'}` +
        `${manifest.includes_voices ? ', voice library included' : ''}${manifest.includes_favourites ? `, ${manifest.favourites} starred results included` : ''})\n`,
    );
  } catch (error) {
    fail(errorMessage(error));
  } finally {
    core.db.close();
  }
}

async function restore(home: string | undefined, values: Record<string, string | boolean | undefined>): Promise<void> {
  const file = typeof values.file === 'string' ? values.file : undefined;
  if (!file || !existsSync(file)) fail('restore needs --file <archive.tar.gz>');
  const config = values.config === undefined ? 'keep' : String(values.config);
  if (config !== 'keep' && config !== 'replace') fail('--config must be keep or replace');
  let source: AsyncIterable<Buffer> = createReadStream(file);
  if (isAgeFile(file)) {
    if (typeof values.identity !== 'string') fail(`${file} is encrypted (age): add --identity <your key file>, or decrypt it first with backup-decrypt`);
    source = ageDecrypt(createReadStream(file), readIdentities(values.identity));
  }
  const core = openCore(home);
  try {
    const result = await stageRestore(core.paths, source, { schemaVersion: MIGRATIONS.length, config, projects: values.projects === true, metrics: values.metrics === true, voices: values.voices === true, favourites: values.favourites === true });
    core.audit.record({ action: 'cli.restore', actor: 'system', detail: { ...result } });
    process.stdout.write(`staged: ${result.restored.join(', ')}\n`);
    if (result.skipped.length) process.stdout.write(`left out: ${result.skipped.join(', ')}\n`);
    process.stdout.write('It takes effect at the next start of the server (the replaced files are kept as *.before-restore-<time>).\n');
  } catch (error) {
    fail(errorMessage(error));
  } finally {
    core.db.close();
  }
}

/** Does the file start like an age file? */
function isAgeFile(file: string): boolean {
  const head = Buffer.alloc(32);
  const fd = openSync(file, 'r');
  try {
    return looksLikeAge(head.subarray(0, readSync(fd, head, 0, head.length, 0)));
  } finally {
    closeSync(fd);
  }
}

/** The identities of an identity file the owner points at. Read only; never copied anywhere. */
function readIdentities(path: string): AgeIdentity[] {
  if (!existsSync(path)) fail(`${path} does not exist`);
  try {
    return parseIdentityFile(readFileSync(path, 'utf8'));
  } catch (error) {
    return fail(`${path}: ${errorMessage(error)}`);
  }
}

/** Decrypt an encrypted backup (`backups.encrypt_to`) with the owner's own age identity file. Opens no data directory. */
async function backupDecrypt(values: Record<string, string | boolean | undefined>): Promise<void> {
  const input = typeof values.in === 'string' ? values.in : undefined;
  const out = typeof values.out === 'string' ? values.out : undefined;
  if (!input || !out || typeof values.identity !== 'string') fail('backup-decrypt needs --identity <key file> --in <archive.tar.gz.age> --out <archive.tar.gz>');
  if (!existsSync(input)) fail(`${input} does not exist`);
  if (existsSync(out)) fail(`${out} already exists`);
  if (!isAgeFile(input)) fail(`${input} is not an age-encrypted file`);
  const identities = readIdentities(values.identity);
  try {
    await pipeline(ageDecrypt(createReadStream(input), identities), createWriteStream(out, { mode: 0o600, flags: 'wx' }));
  } catch (error) {
    // A damaged or altered file: nothing half-decrypted is left behind.
    rmSync(out, { force: true });
    fail(errorMessage(error));
  }
  process.stdout.write(`wrote ${out} (${statSync(out).size} bytes)\n`);
}

async function doctor(home: string | undefined, json: boolean, workers: boolean): Promise<void> {
  if (workers && !json) process.stdout.write('Running each model worker\'s self-check (CPU only, no GPU, up to a few minutes)...\n');
  const report = await runDoctor({ home, workers: workers ? 'self-check' : 'inspect' });
  process.stdout.write(json ? `${JSON.stringify(report, null, 2)}\n` : formatDoctorReport(report));
  process.exit(report.exitCode);
}

async function importUsage(home: string | undefined, values: Record<string, string | boolean | undefined>): Promise<void> {
  const text = (name: string): string | undefined => (typeof values[name] === 'string' ? (values[name] as string) : undefined);
  const strata = text('strata-usage');
  const generator = text('generator-usage');
  if (!strata && !generator) fail('import-legacy-usage needs --strata-usage <file> and / or --generator-usage <file>');
  for (const file of [strata, generator]) if (file && !existsSync(file)) fail(`${file} does not exist`);
  let keyMap: Record<string, string> | 'auto' | undefined;
  const mapArg = text('key-map');
  if (mapArg === 'auto') keyMap = 'auto';
  else if (mapArg) {
    const parsed = z.record(z.string(), z.string()).safeParse((() => {
      try {
        return JSON.parse(existsSync(mapArg) ? readFileSync(mapArg, 'utf8') : mapArg) as unknown;
      } catch {
        return null;
      }
    })());
    if (!parsed.success) fail('--key-map must be `auto`, a JSON object {"<old key id>": "<Moon-Pie key id or name>"}, or a file holding one');
    keyMap = parsed.data;
  }
  const core = openCore(home);
  try {
    const result = importLegacyUsage(core.db, {
      strataUsageFile: strata,
      generatorUsageFile: generator,
      keyMap,
      llmModel: text('llm-model') ?? null,
      retentionDays: core.config.settings.logging.retention_days,
      dryRun: values['dry-run'] === true,
    });
    if (!result.dry_run) core.audit.record({ action: 'cli.import_legacy_usage', actor: 'system', detail: { imported: result.totals.imported, duplicates: result.totals.duplicates } });
    if (values.json === true) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    else {
      const day = (time: number | null): string => (time === null ? '-' : new Date(time * 1000).toISOString().slice(0, 10));
      const s = result.strata;
      const g = result.generators;
      if (s.file) process.stdout.write(`LLM usage      ${s.lines} lines: ${s.imported} imported (${s.mapped} to ${s.mapped_key_ids} of ${s.legacy_key_ids} keys, ${s.unmapped} to the legacy bucket), ${s.duplicates} already present${s.remapped ? ` (${s.remapped} of them now attributed to a key)` : ''}, ${s.too_old} too old, ${s.skipped} skipped; ${day(s.first_time)} to ${day(s.last_time)}\n`);
      if (g.file) process.stdout.write(`generator jobs ${g.lines} lines: ${g.imported} imported (${Object.entries(g.by_kind).map(([kind, n]) => `${kind} ${n}`).join(', ') || 'none'}; ${g.failed} failed), ${g.duplicates} already present, ${g.too_old} too old, ${g.skipped} skipped; ${day(g.first_time)} to ${day(g.last_time)}\n`);
      process.stdout.write(`${result.dry_run ? 'dry run, nothing written: would import' : 'imported'} ${result.totals.imported} events (${result.totals.cached_tokens} cached and ${result.totals.output_tokens} output tokens)\n`);
    }
  } catch (error) {
    fail(errorMessage(error));
  } finally {
    core.db.close();
  }
}

/** `import-legacy-lifetime`: the old stack's lifetime totals become the baseline of `GET /api/monitor/lifetime`. */
function importLifetime(home: string | undefined, values: Values): void {
  const text = (name: string): string | undefined => (typeof values[name] === 'string' ? (values[name] as string) : undefined);
  const ledger = text('ledger');
  if (!ledger) fail('import-legacy-lifetime needs --ledger <file>');
  for (const name of ['ledger', 'power', 'generator-usage']) {
    const file = text(name);
    if (file && !existsSync(file)) fail(`${file} does not exist`);
  }
  const core = openCore(home);
  try {
    const stored = importLegacyLifetime(core.db, { ledgerFile: ledger, powerFile: text('power'), generatorUsageFile: text('generator-usage') });
    core.audit.record({ action: 'cli.import_legacy_lifetime', actor: 'system', detail: { source: stored.source, tokens: stored.tokens, requests: stored.requests } });
    if (values.json === true) process.stdout.write(`${JSON.stringify(stored, null, 2)}\n`);
    else {
      const g = stored.generators;
      process.stdout.write(`baseline stored from ${stored.source}\n`);
      process.stdout.write(`  tokens ${stored.tokens}  requests ${stored.requests}  energy ${stored.energy_kwh.toFixed(2)} kWh\n`);
      process.stdout.write(`  images ${g.images}  3D assets ${g.assets_3d}  sounds ${g.sounds}  videos ${g.videos}  video seconds ${Math.round(g.video_seconds * 100) / 100}  generation seconds ${Math.round(g.generation_seconds)}\n`);
    }
  } catch (error) {
    fail(errorMessage(error));
  } finally {
    core.db.close();
  }
}

type Values = Record<string, string | boolean | undefined>;
/**
 * `revoke-access`: the break-glass step of docs/OPERATIONS.md#break-glass. Ends web sessions (everyone's, or one
 * user's) and/or disables API keys, straight in the database, so it works while the server runs (both are looked up
 * per request) or is stopped. Disabled keys stay listed and can be turned on again one by one in Settings → Keys.
 */
function revokeAccess(home: string | undefined, values: Values): void {
  const sessions = values.sessions === true;
  const keys = values.keys === true;
  const username = typeof values.username === 'string' ? values.username : undefined;
  if (!sessions && !keys) fail('say what to revoke: --sessions, --keys, or both');
  if (keys && username) fail('--username applies to --sessions only; --keys disables every API key');
  const core = openCore(home);
  try {
    let ended = 0;
    let disabled = 0;
    if (sessions) {
      if (username) {
        const user = core.users.getByUsername(username);
        if (!user) fail(`no user named ${username}`);
        ended = core.db.run('DELETE FROM sessions WHERE user_id = ?', user.id).changes;
      } else ended = core.db.run('DELETE FROM sessions').changes;
    }
    if (keys) disabled = core.db.run('UPDATE api_keys SET enabled = 0 WHERE enabled = 1').changes;
    core.audit.record({ action: 'cli.revoke_access', actor: 'system', detail: { sessions_ended: sessions ? ended : null, keys_disabled: keys ? disabled : null, username: username ?? null } });
    const parts: string[] = [];
    if (sessions) parts.push(`${ended} session(s) ended${username ? ` for ${username}` : ''}`);
    if (keys) parts.push(`${disabled} API key(s) disabled`);
    process.stdout.write(`${parts.join('; ')}.\nA running server picks this up with the next request. Sign in again in the web UI; turn needed keys back on (or rotate them) under Settings → Keys.\n`);
  } catch (error) {
    fail(errorMessage(error));
  } finally {
    core.db.close();
  }
}

type OptionSpec = { type: 'string' | 'boolean'; short?: string };

export interface Command {
  /** One line for the overview. */
  summary: string;
  /** The options this command reads, besides the common ones. Any other option is refused. */
  options: Record<string, OptionSpec>;
  /** The lines under `<name>:` in the help: every option above, with what it takes and means. */
  help: string;
  run(home: string | undefined, values: Values, positionals: string[]): void | Promise<void>;
}

/** Options every command takes. */
export const COMMON_OPTIONS: Record<string, OptionSpec> = {
  home: { type: 'string' },
  help: { type: 'boolean', short: 'h' },
  version: { type: 'boolean', short: 'v' },
};

const str: OptionSpec = { type: 'string' };
const flag: OptionSpec = { type: 'boolean' };

/** Every command, in the order `--help` lists them. */
export const COMMANDS: Record<string, Command> = {
  start: {
    summary: 'Run the server (listeners from config.json)',
    options: { log: str },
    help: `  --log <stdout|file>    Where the server log goes (default stdout; file = logs/server.log)
  Runs until SIGINT or SIGTERM, then drains requests, stops its children and exits 0 (1 when it could not start).`,
    run: (home, values) => start(home, typeof values.log === 'string' ? values.log : undefined),
  },
  migrate: {
    summary: 'Create or upgrade the database, then exit',
    options: {},
    help: `  No options of its own. Creates the data directory and the database when they are missing, applies every
  pending schema migration and prints the schema version.`,
    run: (home) => migrate(home),
  },
  'create-owner': {
    summary: 'Create the owner account and finish setup',
    options: { username: str, 'password-stdin': flag, 'must-change-password': flag, 'no-must-change-password': flag },
    help: `  --username <name>      Required
  --password-stdin       Read the password from stdin (otherwise $MOONPIE_OWNER_PASSWORD, otherwise a prompt)
  --must-change-password / --no-must-change-password
                         Whether the owner must choose a new password at first sign-in. Default: yes when the
                         password came from stdin or $MOONPIE_OWNER_PASSWORD (a script or a generator made it),
                         no when it was typed at the prompt`,
    run: (home, values) => {
      if (values['must-change-password'] === true && values['no-must-change-password'] === true) fail('give --must-change-password or --no-must-change-password, not both');
      const mustChange = values['must-change-password'] === true ? true : values['no-must-change-password'] === true ? false : undefined;
      return createOwner(home, typeof values.username === 'string' ? values.username : undefined, values['password-stdin'] === true, mustChange);
    },
  },
  'reset-password': {
    summary: 'Reset a user\'s password on the machine (the last way back in); turns two-factor off, ends sessions',
    options: { username: str, 'password-stdin': flag, 'keep-totp': flag },
    help: `  --username <name>      Required
  --password-stdin       Read the new password from stdin (otherwise a hidden prompt, asked twice)
  --keep-totp            Leave two-factor sign-in on (default: turned off, with its backup codes, since a lost
                         authenticator is usually why this is run)
  The user must choose a new password at the next sign-in. Every session of the user ends. Audited.`,
    run: (home, values) => resetPassword(home, typeof values.username === 'string' ? values.username : undefined, values['password-stdin'] === true, values['keep-totp'] === true),
  },
  'revoke-access': {
    summary: 'Break-glass: end web sessions and/or disable every API key (docs/OPERATIONS.md#break-glass)',
    options: { sessions: flag, keys: flag, username: str },
    help: `  --sessions             End web sign-in sessions: everyone's, or only --username's
  --username <name>      With --sessions: only this user's sessions
  --keys                 Disable every enabled API key (they stay listed; turn them on or rotate them one by one)
  Works with the server running or stopped. Audited as cli.revoke_access.`,
    run: (home, values) => revokeAccess(home, values),
  },
  'mail-password': {
    summary: 'Store the SMTP password for outgoing mail (sealed in secrets/smtp-password)',
    options: { 'password-stdin': flag, remove: flag },
    help: `  --password-stdin       Read it from stdin (otherwise a hidden prompt)
  --remove               Delete the stored password
  The rest of the mail setup is settings.mail in config.json (or Settings → Mail in the web UI).`,
    run: (home, values) => mailPassword(home, values),
  },
  'mail-test': {
    summary: 'Send a test email with the current mail settings',
    options: { to: str },
    help: `  --to <address>         Required. Exit code 1 (with the SMTP server's reason) when it cannot be sent.`,
    run: (home, values) => mailTest(home, typeof values.to === 'string' ? values.to : undefined),
  },
  'publish-desktop': {
    summary: 'Publish desktop app builds from a folder into web.downloads_dir (served at /downloads)',
    options: { dir: str, keep: str },
    help: `  --dir <folder>         Required. Release files in it: Moon-Pie-<version>-<win|mac|linux>-<arch>[-setup|-portable].<ext>,
                         their .blockmap, latest*.yml, SHA256SUMS. Anything else is left out
  --keep <n>             Versions to keep (default 2: this one and the previous one); older ones are removed
  Same rules as PUT /api/system/downloads/{name}: atomic replace, SHA256SUMS merged with what is there.`,
    run: async (home, values) => {
      try {
        process.exitCode = await publishDesktop(home, typeof values.dir === 'string' ? values.dir : undefined, typeof values.keep === 'string' ? values.keep : undefined);
      } catch (error) {
        fail(errorMessage(error));
      }
    },
  },
  'create-key': {
    summary: 'Create an API key and print it once',
    options: {
      name: str, scopes: str, priority: str, models: str, rpm: str, tpm: str, 'max-concurrent': str, 'monthly-token-quota': str,
      'daily-job-quota': str, 'ip-allow': str, 'expires-in-days': str, note: str,
    },
    help: `  --name <name>          Required
  --scopes <a,b,...>     Required. One or more of: ${SCOPES.join(', ')}
  --priority <class>     ${PRIORITY_CLASSES.join(' | ')} (default standard)
  --models <a,b,...>     Model allow-list (default: all)
  --rpm <n> --tpm <n> --max-concurrent <n> --monthly-token-quota <n> --daily-job-quota <n>
                         Limits; 0 or absent = unlimited
  --ip-allow <cidr,...>  Addresses the key may be used from
  --expires-in-days <n>
  --note <text>
  The key goes to stdout (it is shown this once), its description to stderr.`,
    run: (home, values) => createKey(home, values),
  },
  'import-legacy-keys': {
    summary: 'Import keys of the stack being replaced (JSON array of {plaintext, scopes, name})',
    options: { file: str },
    help: `  --file <path>          JSON file, or - for stdin. The file is read once; plaintext keys are never stored or printed.
  Safe to run twice: keys already present are skipped.`,
    run: (home, values, positionals) => importLegacyKeys(home, typeof values.file === 'string' ? values.file : positionals[1]),
  },
  'import-legacy-usage': {
    summary: "Import the usage history of the stack being replaced into the Monitor's usage tables",
    options: { 'strata-usage': str, 'generator-usage': str, 'key-map': str, 'llm-model': str, 'dry-run': flag, json: flag },
    help: `  --strata-usage <file>     The old per-key LLM log (api-usage.jsonl)
  --generator-usage <file>  The old generator job log (usage.jsonl)
  --key-map <json|file|auto>  {"<old key id>": "<Moon-Pie key id or name>"}; auto = match the names import-legacy-keys
                            gave the keys. Rows of unmapped keys, and every generator row, go to the "legacy" bucket
  --llm-model <id>          Model id to record on the LLM rows (the old log has none)
  --dry-run                 Count only, write nothing
  --json                    Print the result as JSON
  At least one of the two files is required. Safe to run twice: rows already imported are skipped.`,
    run: (home, values) => importUsage(home, values),
  },
  'import-legacy-outputs': {
    summary: 'Register the legacy output libraries (images, 3D, sound, video, avatar) as jobs',
    options: { 'dry-run': flag, apply: flag, root: str, 'avatar-data': str, owner: str, 'key-id': str, link: str, kinds: str },
    help: `  --dry-run | --apply    Count what would be registered, or register it (one of the two is required)
  --root <dir>           Legacy outputs directory (default \$MOONPIE_RUNTIME/outputs: workers/paths.local.json)
  --avatar-data <dir>    Legacy avatar data directory (default <root>/../avatar/data; "none" to skip)
  --owner <username>     User who will own the imported items (default: the owner account)
  --key-id <id>          Own them with this API key instead (its Studio pages then list them)
  --link <auto|hard|symlink>  How files are referenced (default auto: hard link, symbolic across file systems)
  --kinds <a,b,...>      images, 3d, sound, video, avatar (default: all)
  Legacy files are never moved, changed or deleted. Repeating the import skips what is already there.`,
    run: (home, values) => importOutputs(home, values),
  },
  'import-legacy-lifetime': {
    summary: "Take the old stack's lifetime totals (tokens, generator counts, energy) as the Monitor's baseline",
    options: { ledger: str, power: str, 'generator-usage': str, json: flag },
    help: `  --ledger <file>           Required. The old lifetime ledger (lifetime.json): token totals and energy
  --power <file>            The old power.json; its lifetime.generators holds the image, 3D, sound and video totals
  --generator-usage <file>  The old generator job log (usage.jsonl), summed when --power is absent or has no totals
  --json                    Print the stored baseline as JSON
  Replaces any earlier baseline, so running it twice counts nothing twice. Run it once the old services have stopped.`,
    run: (home, values) => importLifetime(home, values),
  },
  backup: {
    summary: 'Write a backup archive (database, config; optionally master key, metrics, projects)',
    options: { out: str, 'include-secrets': flag, 'include-metrics': flag, 'include-projects': flag, 'include-voices': flag, 'include-favourites': flag, plain: flag },
    help: `  --out <file.tar.gz>    Required; must not exist. Written 0600
  --include-secrets      Add secrets/master.key (guard the archive like the key)
  --include-metrics      Add db/metrics.sqlite (the monitor's charts)
  --include-projects     Add projects/, agents/ and skills/ (can be many gigabytes; links are left out)
  --include-voices       Add the voice library (outputs/avatar/voices/: cloned voices and blends)
  --include-favourites   Add the files of starred studio results (no other generated files)
  --plain                Do not encrypt, even when backups.encrypt_to names age keys (by default the archive is
                         then encrypted to them, and only their private keys can open it)`,
    run: (home, values) => backup(home, values),
  },
  'backup-decrypt': {
    summary: 'Decrypt a backup archive encrypted to your age key (backups.encrypt_to)',
    options: { identity: str, in: str, out: str },
    help: `  --identity <file>      Required. Your age identity file (AGE-SECRET-KEY-1..., from age-keygen). Read only, never
                         copied; keep it off the server
  --in <file.tar.gz.age> Required. The encrypted archive
  --out <file.tar.gz>    Required; must not exist. Written 0600
  The same as: age -d -i <file> -o <out> <in>`,
    run: (_home, values) => backupDecrypt(values),
  },
  restore: {
    summary: 'Stage a backup archive; it is applied at the next start',
    options: { file: str, config: str, projects: flag, metrics: flag, voices: flag, favourites: flag, identity: str },
    help: `  --file <archive>       Required. Any size (the HTTP route takes up to 512 MB)
  --identity <file>      For an encrypted archive (.age): your age identity file; it is read, never copied
  --config <keep|replace>  keep (default) leaves config.json alone; replace takes the archive's, unless config.json
                         is changed again before the restart
  --projects             Replace projects/, agents/ and skills/ with the archive's
  --metrics              Replace db/metrics.sqlite with the archive's
  --voices               Add the archive's voice library files that are missing (existing ones are kept)
  --favourites           Add the archive's starred-result files that are missing (existing ones are kept)`,
    run: (home, values) => restore(home, values),
  },
  doctor: {
    summary: 'Inspect the installation and report problems. Read-only: it creates and changes nothing',
    options: { json: flag, workers: flag },
    help: `  --json                 Print the findings as JSON
  --workers              Also run each enabled model worker's self-check (CPU only: no GPU is visible to it, no
                         model is loaded; two at a time, 4 minutes at most each). Without it the doctor only looks
                         for each worker's Python, script and weight files.
  Exit code 0: nothing wrong (warnings allowed). 1: problems found. 2: the data directory is not initialised yet.`,
    run: (home, values) => doctor(home, values.json === true, values.workers === true),
  },
  'setup-brief': {
    summary: 'Print a sanitised brief of this install for an AI assistant (state, checklist, next step). Read-only',
    options: { json: flag, full: flag, out: str },
    help: `  --full                 Append the whole guide (docs/AI-SETUP-BRIEF.md) after the state
  --json                 Print {markdown, checklist, next_step} as JSON
  --out <file>           Write it to this file (mode 0600, must not exist) instead of stdout
  Never contains a key, token, password, TOTP or SMTP secret: it is built from an allow-list of fields. Probes the
  listeners on loopback and runs the doctor; changes nothing. Give the output to your AI assistant together with
  docs/AI-SETUP-BRIEF.md.`,
    run: (home, values) => setupBriefCommand(home, { json: values.json === true, full: values.full === true, out: typeof values.out === 'string' ? values.out : undefined }, VERSION),
  },
  help: {
    summary: 'Show this help, or the help of one command (the same as <command> --help)',
    options: {},
    help: '  help [command]         No options of its own.',
    run: (_home, _values, positionals) => {
      const name = positionals[1];
      if (name !== undefined && !Object.hasOwn(COMMANDS, name)) fail(`unknown command "${name}"; run moonpie-server --help`);
      process.stdout.write(name === undefined ? usage() : commandUsage(name));
    },
  },
};

const COMMON_HELP = `Common options:
  --home <dir>           Data directory (default: $MOONPIE_HOME, then ~/moonpie-data)
  -h, --help             Show this help; after a command, the help of that command
  -v, --version          Print the version and exit`;

const EXIT_HELP = `Exit code: 0 on success, 1 on any error (the message goes to stderr), unless the command says otherwise.`;

/** The whole help: the overview, then every command's options. */
export function usage(): string {
  const names = Object.keys(COMMANDS);
  const width = Math.max(21, ...names.map((name) => name.length)) + 2;
  const overview = names.map((name) => `  ${name.padEnd(width)}${(COMMANDS[name] as Command).summary}`).join('\n');
  const sections = names.map((name) => `${name}:\n${(COMMANDS[name] as Command).help}`).join('\n\n');
  return `moonpie-server ${VERSION}\n\nUsage: moonpie-server <command> [options]\n       moonpie-server <command> --help\n\nCommands:\n${overview}\n\n${COMMON_HELP}\n\n${EXIT_HELP}\n\n${sections}\n`;
}

/** The help of one command. */
export function commandUsage(name: string): string {
  const command = COMMANDS[name] as Command;
  return `moonpie-server ${name}: ${command.summary}\n\nUsage: moonpie-server ${name} [options]\n\n${name}:\n${command.help}\n\n${COMMON_HELP}\n`;
}

/** Run the command line. `argv` is what follows the program name. */
export async function runCli(argv: string[]): Promise<void> {
  // Every option of every command is known to the parser, so `--home dir` before or after the command reads the
  // same; which of them the command at hand accepts is checked below.
  const options: Record<string, OptionSpec> = { ...COMMON_OPTIONS };
  for (const command of Object.values(COMMANDS)) Object.assign(options, command.options);
  let parsed: { values: Values; positionals: string[] };
  try {
    parsed = parseArgs({ args: argv, allowPositionals: true, options }) as { values: Values; positionals: string[] };
  } catch (error) {
    fail(`${errorMessage(error).split('. ')[0]}; run moonpie-server --help`);
  }
  const { values, positionals } = parsed;
  if (values.version) {
    process.stdout.write(`${VERSION}\n`);
    return;
  }
  const name = positionals[0];
  if (name === undefined) {
    process.stdout.write(usage());
    // Asked for with --help it is an answer; a bare `moonpie-server` is a mistake.
    process.exit(values.help ? 0 : 1);
  }
  if (!Object.hasOwn(COMMANDS, name)) fail(`unknown command "${name}"; run moonpie-server --help`);
  const command = COMMANDS[name] as Command;
  if (values.help) {
    process.stdout.write(commandUsage(name));
    return;
  }
  const foreign = Object.keys(values).filter((option) => !Object.hasOwn(command.options, option) && !Object.hasOwn(COMMON_OPTIONS, option));
  if (foreign.length) fail(`${name} does not take ${foreign.map((option) => `--${option}`).join(', ')}; run moonpie-server ${name} --help`);
  const home = typeof values.home === 'string' ? values.home : undefined;
  await command.run(home, values, positionals);
}

/** What the entry point does with a rejection of `runCli`: the message on stderr, exit code 1. */
export function cliFailure(error: unknown): never {
  fail(error instanceof ConfigError ? [error.message, ...error.issues].join('\n  ') : errorMessage(error));
}

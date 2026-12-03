import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { COMMANDS, COMMON_OPTIONS, cliFailure, commandUsage, runCli, usage } from '../../src/cli.js';
import { VERSION } from '../../src/app.js';
import { MIGRATIONS } from '../../src/db/migrations.js';

const REPO = fileURLToPath(new URL('../../../../', import.meta.url));
const ENTRY = fileURLToPath(new URL('../../src/index.ts', import.meta.url));
const NO_HOME = '/nonexistent/moonpie-cli-test';
const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

interface Outcome {
  status: number | null;
  stdout: string;
  stderr: string;
}

/** Run the real entry point (`src/index.ts`, what `bin/moonpie-server` loads once built) as its own process. */
function spawned(...args: string[]): Promise<Outcome> {
  return new Promise((resolve) => {
    execFile(join(REPO, 'node_modules/.bin/vite-node'), [ENTRY, ...args], { encoding: 'utf8', env: { ...process.env, NODE_NO_WARNINGS: '1', MOONPIE_HOME: NO_HOME }, timeout: 60_000 }, (error, stdout, stderr) => {
      resolve({ status: error ? (typeof error.code === 'number' ? error.code : null) : 0, stdout, stderr });
    });
  });
}

class Exit extends Error {
  constructor(readonly code: number) {
    super(`exit ${code}`);
  }
}

/** The same call the entry point makes, in this process: `process.exit` and the two output streams are captured. */
async function cli(...args: string[]): Promise<Outcome> {
  const out: string[] = [];
  const err: string[] = [];
  const home = process.env.MOONPIE_HOME;
  process.env.MOONPIE_HOME = NO_HOME;
  const exit = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
    throw new Exit(code ?? 0);
  }) as never);
  const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array) => (out.push(String(chunk)), true)) as never);
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => (err.push(String(chunk)), true)) as never);
  let status = 0;
  try {
    // As in `src/index.ts`; an exit that already happened inside the command is not a failure to report again.
    await runCli(args).catch((error: unknown) => (error instanceof Exit ? Promise.reject(error) : cliFailure(error)));
  } catch (error) {
    if (!(error instanceof Exit)) throw error;
    status = error.code;
  } finally {
    exit.mockRestore();
    stdout.mockRestore();
    stderr.mockRestore();
    if (home === undefined) delete process.env.MOONPIE_HOME;
    else process.env.MOONPIE_HOME = home;
  }
  return { status, stdout: out.join(''), stderr: err.join('') };
}

/** The lines of one command's section in the full help (from `<name>:` to the next blank line). */
function section(help: string, name: string): string {
  const start = help.indexOf(`\n${name}:\n`);
  expect(start, `--help has no section "${name}:"`).toBeGreaterThanOrEqual(0);
  const end = help.indexOf('\n\n', start + 1);
  return help.slice(start + 1, end < 0 ? undefined : end);
}

describe('the command line', () => {
  const names = Object.keys(COMMANDS);

  it('has the commands the documentation and the scripts rely on', () => {
    for (const name of ['start', 'migrate', 'create-owner', 'create-key', 'import-legacy-keys', 'import-legacy-usage', 'import-legacy-outputs', 'import-legacy-lifetime', 'backup', 'restore', 'doctor', 'help']) {
      expect(names, name).toContain(name);
    }
  });

  it('--help lists every command of the table, with every option the command reads', async () => {
    const help = await cli('--help');
    expect(help.status).toBe(0);
    expect(help.stderr).toBe('');
    expect(help.stdout).toBe(usage());
    expect(help.stdout.startsWith(`moonpie-server ${VERSION}\n`)).toBe(true);
    expect((await cli('-h')).stdout).toBe(help.stdout);

    const overview = help.stdout.slice(help.stdout.indexOf('\nCommands:\n'), help.stdout.indexOf('\nCommon options:\n'));
    const listed = overview.split('\n').map((line) => /^ {2}(\S+) {2,}\S/.exec(line)?.[1]).filter((name): name is string => Boolean(name));
    // The same commands, in the same order, and nothing listed that does not exist.
    expect(listed).toEqual(names);
    for (const name of names) {
      const command = COMMANDS[name]!;
      expect(command.summary.length, `${name} has no summary`).toBeGreaterThan(10);
      const own = section(help.stdout, name);
      for (const option of Object.keys(command.options)) expect(own, `the help of ${name} does not mention --${option}`).toMatch(new RegExp(`--${option}(?![a-z-])`));
      // ...and no option is documented for a command that would then refuse it.
      for (const mentioned of own.matchAll(/(?<![\w-])--([a-z][a-z-]*)/g)) {
        expect(Object.keys({ ...command.options, ...COMMON_OPTIONS }), `the help of ${name} mentions --${mentioned[1]}, which it does not take`).toContain(mentioned[1]);
      }
    }
    for (const option of Object.keys(COMMON_OPTIONS)) expect(section(help.stdout, 'Common options')).toContain(`--${option}`);
  });

  it('answers <command> --help and help <command> with that command only', async () => {
    for (const name of names) expect(commandUsage(name), name).toContain(`moonpie-server ${name} [options]`);
    const one = await cli('create-key', '--help');
    expect(one.status).toBe(0);
    expect(one.stdout).toBe(commandUsage('create-key'));
    expect(one.stdout).toContain('--scopes <a,b,...>');
    expect(one.stdout).toContain('--home <dir>');
    expect(one.stdout).not.toContain('--include-secrets');
    // --help never runs the command: no data directory is needed (or created) for it.
    const before = await cli('--help', 'start');
    expect(before.status).toBe(0);
    expect(before.stdout).toBe(commandUsage('start'));
    expect((await cli('help', 'doctor')).stdout).toBe(commandUsage('doctor'));
    expect((await cli('help')).stdout).toBe(usage());
    expect((await cli('help', 'nope')).status).toBe(1);
    expect(existsSync(NO_HOME)).toBe(false);
  });

  it('exits non-zero with a pointer to --help for an unknown command, an unknown option, or no command', async () => {
    const unknown = await cli('frobnicate');
    expect(unknown.status).toBe(1);
    expect(unknown.stdout).toBe('');
    expect(unknown.stderr).toBe('moonpie-server: unknown command "frobnicate"; run moonpie-server --help\n');

    const option = await cli('migrate', '--no-such-option');
    expect(option.status).toBe(1);
    expect(option.stderr).toMatch(/^moonpie-server: Unknown option '--no-such-option'; run moonpie-server --help\n$/);

    // An option of another command is refused before anything is opened or written.
    const foreign = await cli('migrate', '--include-secrets');
    expect(foreign.status).toBe(1);
    expect(foreign.stderr).toBe('moonpie-server: migrate does not take --include-secrets; run moonpie-server migrate --help\n');

    const bare = await cli();
    expect(bare.status).toBe(1);
    expect(bare.stdout).toBe(usage());

    const version = await cli('--version');
    expect(version).toMatchObject({ status: 0, stdout: `${VERSION}\n` });
  });

  it('runs commands from the table: migrate, doctor exit codes, import-legacy-lifetime', async () => {
    const home = mkdtempSync(join(tmpdir(), 'moonpie-cli-'));
    dirs.push(home);
    const fresh = join(home, 'data');
    // Not initialised yet: doctor says so with exit code 2, and creates nothing.
    expect((await cli('doctor', '--home', fresh)).status).toBe(2);
    expect(existsSync(fresh)).toBe(false);

    const migrated = await cli('migrate', '--home', fresh);
    expect(migrated.status, migrated.stderr).toBe(0);
    expect(migrated.stdout).toBe(`database ${join(fresh, 'db', 'moonpie.sqlite')} is at schema version ${MIGRATIONS.length} of ${MIGRATIONS.length}\n`);
    // --home may come before the command as well.
    expect((await cli('--home', fresh, 'migrate')).status).toBe(0);

    const report = await cli('doctor', '--home', fresh, '--json');
    expect([0, 1]).toContain(report.status);
    expect(JSON.parse(report.stdout)).toMatchObject({ exitCode: report.status });

    const ledger = join(home, 'lifetime.json');
    writeFileSync(ledger, JSON.stringify({ since: 1_700_000_000, baseline: { input_tokens: 100, cached_tokens: 10, output_tokens: 50, requests: 3 }, live: { input_tokens: 1, cached_tokens: 2, output_tokens: 3, requests: 1 }, energy_kwh: 12.5 }));
    const missing = await cli('import-legacy-lifetime', '--home', fresh);
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain('needs --ledger <file>');
    expect((await cli('import-legacy-lifetime', '--home', fresh, '--ledger', join(home, 'nope.json'))).status).toBe(1);
    const imported = await cli('import-legacy-lifetime', '--home', fresh, '--ledger', ledger, '--json');
    expect(imported.status, imported.stderr).toBe(0);
    expect(JSON.parse(imported.stdout)).toMatchObject({ source: ledger, tokens: 166, requests: 4, energy_kwh: 12.5 });
    const text = await cli('import-legacy-lifetime', '--home', fresh, '--ledger', ledger);
    expect(text.stdout).toContain(`baseline stored from ${ledger}`);
    expect(text.stdout).toContain('tokens 166  requests 4  energy 12.50 kWh');
  });

  it('behaves the same as a real process: output, streams and exit codes of the entry point', async () => {
    const [help, unknown, one, bare] = await Promise.all([spawned('--help'), spawned('frobnicate'), spawned('backup', '--help'), spawned()]);
    expect(help).toEqual({ status: 0, stdout: usage(), stderr: '' });
    for (const name of names) expect(help.stdout, name).toContain(`\n  ${name} `);
    expect(unknown).toEqual({ status: 1, stdout: '', stderr: 'moonpie-server: unknown command "frobnicate"; run moonpie-server --help\n' });
    expect(one).toEqual({ status: 0, stdout: commandUsage('backup'), stderr: '' });
    expect(bare).toMatchObject({ status: 1, stdout: usage() });
  }, 60_000);

  it('the README lists every command', () => {
    const readme = readFileSync(fileURLToPath(new URL('../../README.md', import.meta.url)), 'utf8');
    const cliSection = readme.slice(readme.indexOf('\n## CLI\n'), readme.indexOf('\n## Data directory\n'));
    for (const name of names) expect(cliSection, `README "CLI" does not list ${name}`).toMatch(new RegExp(`\\| \`${name}[ \`]`));
  });
});

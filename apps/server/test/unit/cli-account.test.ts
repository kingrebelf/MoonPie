import { spawn } from 'node:child_process';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { openCore } from '../../src/app.js';
import { tempHome } from '../helpers.js';

const REPO = fileURLToPath(new URL('../../../../', import.meta.url));
const ENTRY = fileURLToPath(new URL('../../src/index.ts', import.meta.url));
const homes: string[] = [];
afterAll(() => {
  for (const home of homes) rmSync(home, { recursive: true, force: true });
});

/** Run `moonpie-server` (from source) with `input` on stdin. */
function run(args: string[], input = '', env: Record<string, string> = {}): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const { MOONPIE_OWNER_PASSWORD: _drop, ...base } = process.env;
    const child = spawn(join(REPO, 'node_modules/.bin/vite-node'), [ENTRY, ...args], { env: { ...base, NODE_NO_WARNINGS: '1', ...env } });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
    child.on('close', (status) => resolve({ status, stdout, stderr }));
    child.stdin.end(input);
  });
}

function home(): string {
  const dir = tempHome();
  homes.push(dir);
  return dir;
}

describe('create-owner', () => {
  it('a password from stdin or the environment must be changed at first sign-in, unless told otherwise', async () => {
    const fromStdin = home();
    const made = await run(['create-owner', '--home', fromStdin, '--username', 'owner', '--password-stdin'], 'generated-password-123\n');
    expect(made.status, made.stderr).toBe(0);
    expect(made.stdout).toMatch(/chooses a new password at first sign-in/);
    let core = openCore(fromStdin);
    expect(core.users.getByUsername('owner')?.must_change_password).toBe(true);
    expect(core.audit.list({ action: 'cli.create_owner' }).entries[0]?.detail).toMatchObject({ must_change: true });
    core.db.close();

    const fromEnv = home();
    expect((await run(['create-owner', '--home', fromEnv, '--username', 'owner'], '', { MOONPIE_OWNER_PASSWORD: 'generated-password-123' })).status).toBe(0);
    core = openCore(fromEnv);
    expect(core.users.getByUsername('owner')?.must_change_password).toBe(true);
    core.db.close();

    const keep = home();
    const kept = await run(['create-owner', '--home', keep, '--username', 'owner', '--password-stdin', '--no-must-change-password'], 'chosen-password-1234\n');
    expect(kept.status, kept.stderr).toBe(0);
    expect(kept.stdout).not.toMatch(/chooses a new password/);
    core = openCore(keep);
    expect(core.users.getByUsername('owner')?.must_change_password).toBe(false);
    core.db.close();

    const both = await run(['create-owner', '--home', home(), '--username', 'x1', '--password-stdin', '--must-change-password', '--no-must-change-password'], 'chosen-password-1234\n');
    expect(both.status).toBe(1);
  }, 60_000);
});

describe('reset-password', () => {
  it('sets a new password to be changed, turns two-factor off, ends the sessions and audits it', async () => {
    const dir = home();
    let core = openCore(dir);
    const user = await core.users.create('owner', 'the-old-password-1', 'owner');
    core.users.beginTotp(user.id);
    core.db.run('UPDATE users SET totp_enabled = 1 WHERE id = ?', user.id);
    core.users.regenerateBackupCodes(user.id);
    core.db.run('INSERT INTO sessions (id_hash, user_id, csrf, created_at, expires_at, last_seen_at) VALUES (?,?,?,?,?,?)', 'h1', user.id, 'c', 0, 9e12, 0);
    core.users.setVerifiedEmail(user.id, 'owner@inbox.example');
    core.db.close();

    const unknown = await run(['reset-password', '--home', dir, '--username', 'nobody', '--password-stdin'], 'a-new-password-123\n');
    expect(unknown.status).toBe(1);
    expect(unknown.stderr).toMatch(/no user named nobody/);
    expect((await run(['reset-password', '--home', dir, '--username', 'owner', '--password-stdin'], 'short\n')).status).toBe(1);

    const done = await run(['reset-password', '--home', dir, '--username', 'owner', '--password-stdin'], 'a-new-password-123\n');
    expect(done.status, done.stderr).toBe(0);
    expect(done.stdout).toMatch(/1 session\(s\) ended; two-factor sign-in turned off/);
    core = openCore(dir);
    const after = core.users.get(user.id)!;
    expect(after).toMatchObject({ must_change_password: true, totp_enabled: false, backup_codes_left: 0, email: 'owner@inbox.example' });
    expect(await core.users.checkPassword(user.id, 'a-new-password-123')).toBe(true);
    expect(core.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?', user.id)?.n).toBe(0);
    const entry = core.audit.list({ action: 'cli.reset_password' }).entries[0];
    expect(entry).toMatchObject({ actor: 'system', target: user.id, detail: { username: 'owner', totp_disabled: true, sessions_ended: 1 } });
    expect(JSON.stringify(entry)).not.toContain('a-new-password-123');
    core.db.close();
  }, 60_000);
});

describe('mail-password', () => {
  it('stores the SMTP password sealed, and removes it', async () => {
    const dir = home();
    const set = await run(['mail-password', '--home', dir, '--password-stdin'], 'smtp-app-password\n');
    expect(set.status, set.stderr).toBe(0);
    const stored = readFileSync(join(dir, 'secrets', 'smtp-password'), 'utf8');
    expect(stored).not.toContain('smtp-app-password');
    const core = openCore(dir);
    expect(core.secrets.open(stored.trim())).toBe('smtp-app-password');
    expect(core.mailer.passwordSet()).toBe(true);
    core.db.close();
    expect((await run(['mail-password', '--home', dir, '--remove'])).status).toBe(0);
    const again = openCore(dir);
    expect(again.mailer.passwordSet()).toBe(false);
    again.db.close();
    const test = await run(['mail-test', '--home', dir, '--to', 'a@b.example']);
    expect(test.status).toBe(1);
    expect(test.stderr).toMatch(/outgoing mail is not set up/);
  }, 60_000);
});

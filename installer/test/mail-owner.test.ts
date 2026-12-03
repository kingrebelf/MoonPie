import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ConfigSchema } from '@moonpie/shared';
import { AnswersSchema, generateOwnerPassword, loadAnswers, ownerMustChange } from '../src/answers.js';
import { applyInstall } from '../src/apply.js';
import { MAIL_PRESETS, resolveMail } from '../src/config.js';
import { plainUi } from '../src/ui.js';
import { repo, resolveFor, tempDir } from './helpers.js';

const SECRET = 'smtp-secret-never-in-config-123';

afterEach(() => {
  delete process.env.MOONPIE_SMTP_PASSWORD;
});

describe('the owner password decision', () => {
  it('typed in the wizard: kept; generated: changed at first sign-in; handed over: changed unless the answers say no', () => {
    expect(ownerMustChange('typed')).toBe(false);
    expect(ownerMustChange('typed', true)).toBe(false);
    expect(ownerMustChange('generated')).toBe(true);
    expect(ownerMustChange('generated', false)).toBe(true);
    expect(ownerMustChange('env')).toBe(true);
    expect(ownerMustChange('file')).toBe(true);
    expect(ownerMustChange('env', false)).toBe(false);
    expect(ownerMustChange('file', false)).toBe(false);
  });

  it('generates long passwords without look-alike characters, different every time', () => {
    const a = generateOwnerPassword();
    expect(a.length).toBeGreaterThanOrEqual(20);
    expect(a).not.toMatch(/[01lIoO]/);
    expect(generateOwnerPassword()).not.toBe(a);
  });

  it('the answers field is optional and carries no secret', () => {
    expect(AnswersSchema.parse({}).security.owner_must_change_password).toBeUndefined();
    expect(AnswersSchema.parse({ security: { owner_must_change_password: false } }).security.owner_must_change_password).toBe(false);
  });
});

describe('outgoing mail in the generated config', () => {
  const mailFor = (mail: Record<string, unknown>, network: Record<string, unknown> = {}) => {
    const { resolved } = resolveFor('none', { home: tempDir('mail'), repo, mail, network });
    return resolved;
  };

  it.each([
    ['gmail', 'smtp.gmail.com', 587, 'starttls'],
    ['microsoft365', 'smtp.office365.com', 587, 'starttls'],
  ] as const)('%s preset fills host, port and encryption; the mailbox is the user name', (preset, host, port, secure) => {
    const resolved = mailFor({ enabled: true, preset, from: 'Moon-Pie <box@example.com>', password_file: '/root/pw' });
    expect(resolved.errors).toEqual([]);
    expect(resolved.config.settings.mail).toMatchObject({ enabled: true, host, port, secure, username: 'box@example.com', from: 'Moon-Pie <box@example.com>' });
    expect(MAIL_PRESETS[preset]).toMatchObject({ host, port, secure });
    expect(ConfigSchema.safeParse(JSON.parse(JSON.stringify(resolved.configInput))).success).toBe(true);
  });

  it('generic: what the answers say, base_url from the public host name', () => {
    const resolved = mailFor({ enabled: true, preset: 'generic', host: 'mail.example.net', port: 465, secure: 'tls', username: 'relay', from: 'm@example.net', reply_to: 'help@example.net' }, { public: { mode: 'reverse-proxy', hostname: 'ai.example.com' } });
    expect(resolved.errors).toEqual([]);
    expect(resolved.config.settings.mail).toMatchObject({ enabled: true, host: 'mail.example.net', port: 465, secure: 'tls', username: 'relay', from: 'm@example.net', reply_to: 'help@example.net', base_url: 'https://ai.example.com' });
    // The server's own default stays: owners are asked for a recovery email.
    expect(resolved.config.settings.auth.require_owner_email).toBe(true);
  });

  it('without a mail block, mail stays off', () => {
    const resolved = mailFor({});
    expect(resolved.config.settings.mail.enabled).toBe(false);
    expect((resolved.configInput.settings as Record<string, unknown>).mail).toBeUndefined();
    expect(resolveMail(AnswersSchema.parse({}))).toBeNull();
  });

  it('refuses an incomplete setup', () => {
    expect(mailFor({ enabled: true, preset: 'generic' }).errors.join(' ')).toMatch(/no SMTP server.*|no sender/);
    expect(mailFor({ enabled: true, preset: 'gmail', from: 'not an address' }).errors.join(' ')).toMatch(/not an email address/);
  });

  it('never puts the SMTP password in the config or the answers', () => {
    process.env.MOONPIE_SMTP_PASSWORD = SECRET;
    const answers = AnswersSchema.parse({ mail: { enabled: true, preset: 'gmail', from: 'a@example.com' } });
    expect(JSON.stringify(answers)).not.toContain(SECRET);
    const resolved = mailFor({ enabled: true, preset: 'gmail', from: 'a@example.com' });
    expect(JSON.stringify(resolved.configInput)).not.toContain(SECRET);
    expect(JSON.stringify(resolved.configInput)).not.toMatch(/"password"/);
  });

  it('the full example answers file is valid and holds no secret', () => {
    const answers = loadAnswers(join(repo, 'installer', 'examples', 'answers.full.json'));
    expect(answers.mail).toMatchObject({ enabled: true, preset: 'gmail' });
    expect(answers.mail).not.toHaveProperty('password');
  });
});

describe('apply, dry run', () => {
  it('announces the mail password and test steps and writes nothing', async () => {
    process.env.MOONPIE_SMTP_PASSWORD = SECRET;
    const home = tempDir('apply-dry');
    const { answers, layout, resolved } = resolveFor('none', {
      home, repo, service: { mode: 'none' }, smoke_test: false,
      mail: { enabled: true, preset: 'gmail', from: 'box@example.com', test_to: 'owner@example.com' },
    });
    expect(resolved.errors).toEqual([]);
    const lines: string[] = [];
    const result = await applyInstall(answers, layout, resolved, plainUi({ assumeYes: true, write: (line) => lines.push(line) }), { dryRun: true });
    const output = lines.join('\n');
    expect(output).toMatch(/would store the SMTP password sealed in secrets\/smtp-password/);
    expect(output).toMatch(/would send a test email to owner@example\.com/);
    expect(output).not.toContain(SECRET);
    expect(result.mail).toBe('planned');
    expect(readdirSync(home)).toEqual([]);
    expect(existsSync(join(home, 'secrets'))).toBe(false);
  });

  it('warns when a mailbox needs a password and none was given', async () => {
    const home = tempDir('apply-dry-nopw');
    const { answers, layout, resolved } = resolveFor('none', { home, repo, service: { mode: 'none' }, smoke_test: false, mail: { enabled: true, preset: 'microsoft365', from: 'box@example.com' } });
    const lines: string[] = [];
    await applyInstall(answers, layout, resolved, plainUi({ assumeYes: true, write: (line) => lines.push(line) }), { dryRun: true });
    expect(lines.join('\n')).toMatch(/no SMTP password was given \(MOONPIE_SMTP_PASSWORD or mail\.password_file\)/);
    expect(readFileSync(join(repo, 'installer', 'src', 'apply.ts'), 'utf8')).toMatch(/'mail-password', '--password-stdin'/);
  });
});

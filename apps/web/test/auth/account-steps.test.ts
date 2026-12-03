import { describe, expect, it } from 'vitest';
import { ApiError } from '../../src/api/http';
import { canSkipEmail, pendingStep } from '../../src/app/account';
import { isEmailCode, normalizeEmailCode } from '@moonpie/shared';
import { cleanCode } from '../../src/pages/auth/codes';
import { recoverBody, recoverProblem, tokenFromSearch } from '../../src/pages/auth/recover-logic';
import { MAIL_PRESETS, presetChanges, presetOf } from '../../src/pages/settings/mail-presets';

describe('the account steps after sign-in', () => {
  it('password first, then the recovery email, else nothing; an older server (no account) asks nothing', () => {
    expect(pendingStep(undefined)).toBeNull();
    expect(pendingStep(null)).toBeNull();
    expect(pendingStep({ must_change_password: true, email_step: 'due', mail_configured: true })).toBe('password');
    expect(pendingStep({ must_change_password: false, email_step: 'due', mail_configured: false })).toBe('email');
    expect(pendingStep({ must_change_password: false, email_step: 'none', mail_configured: true })).toBeNull();
  });

  it('two-factor enrolment (settings.auth.require_totp) comes after the password and before the recovery email', () => {
    expect(pendingStep({ must_change_password: true, totp_step: 'due', email_step: 'due', mail_configured: true })).toBe('password');
    expect(pendingStep({ must_change_password: false, totp_step: 'due', email_step: 'due', mail_configured: true })).toBe('totp');
    expect(pendingStep({ must_change_password: false, totp_step: 'none', email_step: 'due', mail_configured: true })).toBe('email');
    expect(pendingStep({ must_change_password: false, totp_step: 'none', email_step: 'none', mail_configured: true })).toBeNull();
  });

  it('the email step may be skipped without mail, or after a send failed; never when mail works', () => {
    expect(canSkipEmail({ must_change_password: false, email_step: 'due', mail_configured: false }, false)).toBe(true);
    expect(canSkipEmail({ must_change_password: false, email_step: 'due', mail_configured: true }, false)).toBe(false);
    expect(canSkipEmail({ must_change_password: false, email_step: 'due', mail_configured: true }, true)).toBe(true);
  });
});

describe('the emailed code boxes', () => {
  it('take 8 symbols of the alphabet in any case, dropping the dash, spaces and look-alikes', () => {
    expect(cleanCode('abcd-efgh', 'email')).toBe('ABCDEFGH');
    expect(cleanCode(' ab cd\tef-gh ', 'email')).toBe('ABCDEFGH');
    expect(cleanCode('O0I1abc', 'email')).toBe('ABC');
    expect(cleanCode('12-34 56', 'digits')).toBe('123456');
    expect(isEmailCode(normalizeEmailCode('wxyz-2345'))).toBe(true);
    // A 6-digit code (before the upgrade) is not one.
    expect(isEmailCode(normalizeEmailCode('123456'))).toBe(false);
    expect(isEmailCode(cleanCode('123456', 'email'))).toBe(false);
  });
});

describe('account recovery', () => {
  it('reads the token of a recovery link, and nothing that does not look like one', () => {
    expect(tokenFromSearch('?token=abcdefghijklmnop_-123')).toBe('abcdefghijklmnop_-123');
    expect(tokenFromSearch('?token=short')).toBeNull();
    expect(tokenFromSearch('?token=has%20space%20in%20it%20xx')).toBeNull();
    expect(tokenFromSearch('')).toBeNull();
  });

  it('sends the token, or the login and code; and the second factor only when asked for and well formed', () => {
    const base = { login: ' owner ', code: 'ABCD-EFGH', password: 'a-new-password' };
    expect(recoverBody({ ...base, token: 'tok_abcdefghijklmnop', factor: null })).toEqual({ token: 'tok_abcdefghijklmnop', new_password: 'a-new-password' });
    expect(recoverBody({ ...base, token: null, factor: null })).toEqual({ login: 'owner', code: 'ABCD-EFGH', new_password: 'a-new-password' });
    expect(recoverBody({ ...base, token: null, factor: { kind: 'totp', value: '654321' } }).totp).toBe('654321');
    expect(recoverBody({ ...base, token: null, factor: { kind: 'totp', value: '65' } }).totp).toBeUndefined();
    expect(recoverBody({ ...base, token: null, factor: { kind: 'backup', value: ' abcd-efgh-jk ' } }).backup_code).toBe('abcd-efgh-jk');
  });

  it('tells a missing second factor from a bad code, a rate limit and a dead server', () => {
    const factor = recoverProblem(new ApiError({ status: 401, code: 'unauthorized', message: 'this account has two-step sign-in: … moonpie-server reset-password --username owner', param: 'second_factor' }));
    expect(factor.kind).toBe('second_factor');
    expect(factor.message).toMatch(/^This account/);
    expect(factor.message).toContain('moonpie-server reset-password');
    expect(recoverProblem(new ApiError({ status: 400, code: 'invalid_request', message: 'that recovery code is not valid: it may be wrong' })).kind).toBe('code');
    expect(recoverProblem(new ApiError({ status: 429, code: 'rate_limited', message: 'too many tries', retryAfter: 30 }))).toEqual({ kind: 'rate', message: 'Too many tries', retryAfter: 30 });
    expect(recoverProblem(new ApiError({ status: 0, code: 'network', message: 'x' })).kind).toBe('network');
    expect(recoverProblem(new Error('boom')).kind).toBe('network');
    expect(recoverProblem(new ApiError({ status: 400, code: 'invalid_request', message: 'new_password: too short' })).kind).toBe('other');
  });
});

describe('mail presets', () => {
  it('fill the server and, for Gmail and Microsoft 365, the account as user name and sender; only changed keys', () => {
    expect(MAIL_PRESETS.map((p) => p.id)).toEqual(['gmail', 'microsoft365', 'generic']);
    expect(presetChanges('gmail', { enabled: false, host: '', port: 587, secure: 'starttls', username: '', from: '' }, 'me@gmail.com')).toEqual({
      host: 'smtp.gmail.com', enabled: true, username: 'me@gmail.com', from: 'Moon-Pie <me@gmail.com>',
    });
    expect(presetChanges('microsoft365', { host: 'smtp.gmail.com', port: 465, secure: 'tls' })).toEqual({ host: 'smtp.office365.com', port: 587, secure: 'starttls', enabled: true });
    // A generic server keeps the host and account the user typed.
    expect(presetChanges('generic', { host: 'mail.example.org', port: 465, secure: 'tls', enabled: true }, 'x@example.org')).toEqual({ port: 587, secure: 'starttls' });
    expect(presetOf({ host: 'SMTP.gmail.com ' })).toBe('gmail');
    expect(presetOf({ host: 'smtp.office365.com' })).toBe('microsoft365');
    expect(presetOf({ host: 'mail.example.org' })).toBe('generic');
    expect(presetOf({ host: '' })).toBeNull();
  });
});

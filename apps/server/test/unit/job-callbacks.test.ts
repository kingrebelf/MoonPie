import { describe, expect, it } from 'vitest';
import { ApiError } from '../../src/http/errors.js';
import { callbackView, checkCallbackUrl, redactUrl, retryableStatus, retryDelayS, storedCallback, takeCallback } from '../../src/generators/callback-view.js';
import { privateTargetAllowed, resolvePublicTarget } from '../../src/util/ssrf.js';

const refusal = (fn: () => unknown): string => {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).status).toBe(422);
    return (error as ApiError).message;
  }
  throw new Error('expected a refusal');
};

describe('job webhooks: request fields', () => {
  it('takes the fields out of the body, validated', () => {
    const body: Record<string, unknown> = { prompt: 'x', callback_url: ' https://example.com/hook?t=1 ', callback_secret: 'sixteen-chars-ok' };
    expect(takeCallback(body, false)).toEqual({ url: 'https://example.com/hook?t=1', secret: 'sixteen-chars-ok' });
    expect(body).toEqual({ prompt: 'x' });
    expect(takeCallback({ prompt: 'x' }, false)).toBeNull();
    expect(takeCallback({ callback_url: '', callback_secret: null }, false)).toBeNull();
    expect(takeCallback('not an object', false)).toBeNull();
    expect(refusal(() => takeCallback({ callback_secret: 'sixteen-chars-ok' }, false))).toContain('needs a callback_url');
    expect(refusal(() => takeCallback({ callback_url: 'https://example.com', callback_secret: 12 }, false))).toContain('16 to 256');
    expect(refusal(() => takeCallback({ callback_url: 'https://example.com', callback_secret: 'x'.repeat(257) }, false))).toContain('16 to 256');
  });

  it('refuses URLs that cannot be callbacks', () => {
    expect(refusal(() => checkCallbackUrl(42, false))).toContain('http or https');
    expect(refusal(() => checkCallbackUrl('not a url', false))).toContain('not a valid URL');
    expect(refusal(() => checkCallbackUrl('file:///etc/passwd', false))).toContain('http:// or https://');
    expect(refusal(() => checkCallbackUrl(`https://example.com/${'a'.repeat(2048)}`, false))).toContain('at most 2048');
    expect(refusal(() => checkCallbackUrl('https://u:p@example.com/', false))).toContain('user name or password');
    for (const target of ['http://127.0.0.1/', 'http://10.0.0.1/', 'http://[::1]/', 'http://192.168.1.5:8080/x', 'http://169.254.169.254/']) {
      expect(refusal(() => checkCallbackUrl(target, false))).toContain('private or loopback');
    }
    expect(refusal(() => checkCallbackUrl('http://localhost:3000/', false))).toContain('this machine');
    expect(refusal(() => checkCallbackUrl('http://api.localhost/', false))).toContain('this machine');
    expect(checkCallbackUrl('https://hooks.example.com/a?b=c', false)).toBe('https://hooks.example.com/a?b=c');
  });

  it('allows private targets when the admin setting is on, never link-local or multicast', () => {
    expect(checkCallbackUrl('http://127.0.0.1:9000/hook', true)).toBe('http://127.0.0.1:9000/hook');
    expect(checkCallbackUrl('http://192.168.1.5/hook', true)).toBe('http://192.168.1.5/hook');
    expect(checkCallbackUrl('http://localhost/hook', true)).toBe('http://localhost/hook');
    for (const target of ['http://169.254.169.254/latest', 'http://[fe80::1]/', 'http://0.0.0.0/', 'http://224.0.0.1/']) {
      expect(refusal(() => checkCallbackUrl(target, true))).toContain('never allowed');
    }
  });
});

describe('job webhooks: stored status and view', () => {
  it('hides the secret and the query string', () => {
    const meta = { callback: { url: 'https://example.com/hook?token=secret', secret: 'sealed-value', status: 'retrying', attempts: 2, max_attempts: 5, round: 0, last_attempt_at: 10, last_status: 503, last_error: 'the receiver answered HTTP 503', next_attempt_at: 50, delivered_at: null } };
    const view = callbackView(meta);
    expect(view).toEqual({ url: 'https://example.com/hook?…', has_secret: true, status: 'retrying', attempts: 2, max_attempts: 5, last_attempt_at: 10, last_status: 503, last_error: 'the receiver answered HTTP 503', next_attempt_at: 50, delivered_at: null });
    expect(JSON.stringify(view)).not.toContain('sealed-value');
    expect(JSON.stringify(view)).not.toContain('token');
    expect(redactUrl('https://example.com:8443/a/b')).toBe('https://example.com:8443/a/b');
    expect(redactUrl('nonsense')).toBe('(invalid URL)');
  });

  it('ignores a missing or damaged record', () => {
    expect(callbackView({})).toBeNull();
    expect(storedCallback({ callback: 'x' })).toBeNull();
    expect(storedCallback({ callback: { url: 'https://example.com', status: 'weird' } })).toBeNull();
    expect(storedCallback({ callback: { url: 'https://example.com', status: 'pending' } })).toMatchObject({ attempts: 0, max_attempts: 5, round: 0, secret: null });
  });
});

describe('job webhooks: retries', () => {
  it('waits four times longer each retry, with jitter, at most six hours', () => {
    expect(retryDelayS(1, 10, () => 0.5)).toBe(10);
    expect(retryDelayS(2, 10, () => 0.5)).toBe(40);
    expect(retryDelayS(3, 10, () => 0.5)).toBe(160);
    expect(retryDelayS(1, 10, () => 0)).toBeCloseTo(9);
    expect(retryDelayS(1, 10, () => 1)).toBeCloseTo(11);
    expect(retryDelayS(20, 10, () => 0.5)).toBe(6 * 3600);
  });

  it('retries only what a retry can fix', () => {
    for (const status of [408, 425, 429, 500, 502, 503, 504]) expect(retryableStatus(status)).toBe(true);
    for (const status of [301, 400, 401, 403, 404, 410, 422]) expect(retryableStatus(status)).toBe(false);
  });
});

describe('guarded fetch: allowPrivate', () => {
  it('keeps link-local, unspecified and multicast refused', async () => {
    expect(privateTargetAllowed('10.0.0.1')).toBe(true);
    expect(privateTargetAllowed('127.0.0.1')).toBe(true);
    expect(privateTargetAllowed('::1')).toBe(true);
    expect(privateTargetAllowed('169.254.169.254')).toBe(false);
    expect(privateTargetAllowed('fe80::1')).toBe(false);
    expect(privateTargetAllowed('0.0.0.0')).toBe(false);
    const resolver = async (): Promise<string[]> => ['10.9.8.7'];
    await expect(resolvePublicTarget('http://lan.test/', resolver)).rejects.toThrow(/private/);
    await expect(resolvePublicTarget('http://lan.test/', resolver, [], true)).resolves.toMatchObject({ address: '10.9.8.7' });
    await expect(resolvePublicTarget('http://meta.test/', async () => ['169.254.169.254'], [], true)).rejects.toThrow(/private/);
  });
});

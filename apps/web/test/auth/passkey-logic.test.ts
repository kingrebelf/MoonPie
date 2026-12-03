import { describe, expect, it } from 'vitest';
import { ApiError } from '../../src/api';
import { parseApiError } from '../../src/api/http';
import { browserName, passkeyCancelled, passkeyOfferOf } from '../../src/pages/auth/passkey-logic';

describe('passkey sign-in helpers (SEC-F04)', () => {
  it('keeps the fields the server put beside `error`', () => {
    const body = JSON.stringify({ error: { code: 'passkey_required', message: 'confirm', param: 'passkey' }, passkey: { challenge_id: 'abcdefgh12', options: { challenge: 'c' } } });
    const e = parseApiError(401, body);
    expect(e.code).toBe('passkey_required');
    expect(passkeyOfferOf(e)?.challenge_id).toBe('abcdefgh12');
    expect(parseApiError(401, JSON.stringify({ error: { code: 'unauthorized', message: 'x' } })).extra).toBeUndefined();
  });

  it('reads the challenge the server puts beside a 401', () => {
    const offer = { challenge_id: 'abcdefgh12', options: { challenge: 'c', rpId: 'localhost' } };
    expect(passkeyOfferOf(new ApiError({ status: 401, code: 'passkey_required', message: 'x', extra: { passkey: offer } }))).toEqual(offer);
    expect(passkeyOfferOf(new ApiError({ status: 401, code: 'unauthorized', message: 'x', param: 'totp' }))).toBeNull();
    expect(passkeyOfferOf(new ApiError({ status: 403, code: 'forbidden', message: 'x', extra: { passkey: offer } }))).toBeNull();
    expect(passkeyOfferOf(new ApiError({ status: 401, code: 'passkey_required', message: 'x', extra: { passkey: { challenge_id: 5 } } }))).toBeNull();
    expect(passkeyOfferOf(new Error('x'))).toBeNull();
  });

  it('tells a closed browser prompt from a refused credential', () => {
    const closed = new Error('The operation either timed out or was not allowed.');
    closed.name = 'NotAllowedError';
    expect(passkeyCancelled(closed)).toBe(true);
    expect(passkeyCancelled(new ApiError({ status: 401, code: 'unauthorized', message: 'not allowed' }))).toBe(false);
    expect(passkeyCancelled(new Error('boom'))).toBe(false);
  });

  it('names sessions by browser and system', () => {
    expect(browserName('Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0')).toBe('Firefox on Linux');
    expect(browserName('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36 Edg/140.0')).toBe('Edge on Windows');
    expect(browserName('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1')).toBe('Safari on iOS');
    expect(browserName('curl/8.5.0')).toBe('A script');
    expect(browserName(null)).toBe('Unknown browser');
  });
});

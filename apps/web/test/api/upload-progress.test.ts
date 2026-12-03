/** UI-26: large uploads report progress, can be cancelled, carry the same credentials as fetch; stems go as multipart. */
import { afterEach, describe, expect, it } from 'vitest';
import { ApiError, configureTransport, setCsrfToken, uploadWithProgress } from '../../src/api/http';
import { musicStemsUploadForm } from '../../src/api/endpoints/music-upload';

class FakeXhr {
  static last: FakeXhr | null = null;
  method = '';
  url = '';
  headers: Record<string, string> = {};
  withCredentials = false;
  status = 0;
  responseText = '';
  sent: unknown = null;
  aborted = false;
  upload: { onprogress: ((e: { loaded: number; total: number; lengthComputable: boolean }) => void) | null } = { onprogress: null };
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;
  constructor() {
    FakeXhr.last = this;
  }
  open(method: string, url: string) {
    this.method = method;
    this.url = url;
  }
  setRequestHeader(k: string, v: string) {
    this.headers[k] = v;
  }
  getResponseHeader() {
    return null;
  }
  send(body: unknown) {
    this.sent = body;
  }
  abort() {
    this.aborted = true;
    this.onabort?.();
  }
  answer(status: number, body: unknown) {
    this.status = status;
    this.responseText = JSON.stringify(body);
    this.onload?.();
  }
}
const xhr = () => new FakeXhr() as unknown as XMLHttpRequest;

afterEach(() => {
  setCsrfToken(null);
  configureTransport({ apiKey: null, prefix: '' });
});

describe('uploadWithProgress', () => {
  it('reports progress, sends the CSRF header and the content type, and parses the answer', async () => {
    setCsrfToken('tok');
    const seen: number[] = [];
    const blob = new Blob(['x'.repeat(100)], { type: 'video/mp4' });
    const done = uploadWithProgress<{ ok: boolean }>('POST', '/v1/avatars/profiles/p1/clips?name=a', blob, { xhr, onProgress: (p) => seen.push(p.loaded / p.total) });
    const x = FakeXhr.last!;
    expect(x.method).toBe('POST');
    expect(x.withCredentials).toBe(true);
    expect(x.headers['X-CSRF-Token'] ?? Object.entries(x.headers).find(([k]) => /csrf/i.test(k))?.[1]).toBe('tok');
    expect(x.headers['Content-Type']).toBe('video/mp4');
    x.upload.onprogress?.({ loaded: 43, total: 100, lengthComputable: true });
    x.upload.onprogress?.({ loaded: 100, total: 100, lengthComputable: true });
    x.answer(201, { ok: true });
    await expect(done).resolves.toEqual({ ok: true });
    expect(seen).toEqual([0.43, 1]);
  });

  it('uses the API key instead of the cookie when one is configured', async () => {
    configureTransport({ apiKey: 'mp-key' });
    const done = uploadWithProgress('POST', '/v1/x', new Blob(['a']), { xhr });
    const x = FakeXhr.last!;
    expect(x.headers.Authorization).toBe('Bearer mp-key');
    expect(x.withCredentials).toBe(false);
    x.answer(200, {});
    await done;
  });

  it('rejects with ApiError on an error answer, and with AbortError when cancelled', async () => {
    const failed = uploadWithProgress('POST', '/v1/x', new Blob(['a']), { xhr });
    FakeXhr.last!.answer(413, { error: { code: 'too_large', message: 'Too big' } });
    await expect(failed).rejects.toBeInstanceOf(ApiError);
    await expect(failed).rejects.toMatchObject({ status: 413, message: 'Too big' });
    const ctl = new AbortController();
    const cancelled = uploadWithProgress('POST', '/v1/x', new Blob(['a']), { xhr, signal: ctl.signal });
    ctl.abort();
    expect(FakeXhr.last!.aborted).toBe(true);
    await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('refuses another origin before sending anything', async () => {
    FakeXhr.last = null;
    await expect(uploadWithProgress('POST', 'https://elsewhere.example/v1/x', new Blob(['a']), { xhr })).rejects.toMatchObject({ code: 'cross_origin' });
    expect(FakeXhr.last).toBeNull();
  });
});

describe('stems upload', () => {
  it('sends the file as a multipart part named audio', () => {
    const form = musicStemsUploadForm({ file: new Blob(['a'], { type: 'audio/wav' }), filename: 'song.wav', quality: 'fast' });
    expect(form.get('audio')).toBeInstanceOf(Blob);
    expect(form.get('filename')).toBe('song.wav');
    expect(form.get('quality')).toBe('fast');
  });
});

/**
 * SEC-01: media URLs in LLM requests are never handed to llama-server. data: URIs and base64 pass; other schemes are
 * refused; http(s) URLs are fetched through the guarded fetch and inlined, or refused. SEC-28: the guarded fetch's
 * overall deadline and the IPv4-compatible IPv6 ranges.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ApiError } from '../../src/http/errors.js';
import { findRemoteMedia, prepareMedia } from '../../src/llm/media.js';
import { isPublicAddress } from '../../src/util/cidr.js';
import { guardedFetch, guardedStream, SsrfError, type GuardedFetchOptions, type GuardedResponse } from '../../src/util/ssrf.js';

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32, 1)]);
const WAV = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVEfmt '), Buffer.alloc(32)]);

const user = (content: unknown[]) => ({ model: 'm', messages: [{ role: 'user', content }] });
const image = (url: string) => ({ type: 'image_url', image_url: { url } });

async function refusal(promise: Promise<unknown>): Promise<ApiError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(ApiError);
    return error as ApiError;
  }
  throw new Error('expected a refusal');
}

/** Every string under a media field of `value`: none may start with http after preparation. */
function mediaStrings(value: unknown, out: string[] = [], inMedia = false): string[] {
  if (typeof value === 'string') {
    if (inMedia) out.push(value);
  } else if (Array.isArray(value)) for (const item of value) mediaStrings(item, out, inMedia);
  else if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) mediaStrings(item, out, inMedia || ['image_url', 'input_audio', 'input_video', 'audio_url', 'video_url', 'source'].includes(key));
  }
  return out;
}

/** A fetch that serves fixed bytes per URL and records what it was asked for. */
function fakeFetch(files: Record<string, Buffer | number>) {
  const asked: { url: string; options: GuardedFetchOptions }[] = [];
  const fetch = async (url: string, options: GuardedFetchOptions): Promise<GuardedResponse> => {
    asked.push({ url, options });
    const file = files[url];
    if (file === undefined) throw new SsrfError('could not resolve host');
    if (typeof file === 'number') return { url, status: file, headers: {}, body: Buffer.alloc(0), truncated: false };
    const body = file.subarray(0, options.maxBytes);
    return { url, status: 200, headers: {}, body, truncated: body.length < file.length };
  };
  return { fetch, asked };
}

describe('media references (SEC-01)', () => {
  it('leaves data: URIs, base64 and text untouched, without copying the body', async () => {
    const body = {
      model: 'm',
      messages: [
        { role: 'system', content: 'You read images. http://example.com/ in text is just text.' },
        { role: 'user', content: [image('data:image/png;base64,iVBORw0KGgo='), { type: 'input_audio', input_audio: { data: 'UklGRiQAAABXQVZF', format: 'wav' } }, { type: 'text', text: 'see http://127.0.0.1/' }] },
        { role: 'assistant', content: [{ type: 'tool_use', id: 't', name: 'x', input: { source: { type: 'url', url: 'file:///etc/passwd' }, image_url: 'http://10.0.0.1/' } }] },
      ],
    };
    expect(findRemoteMedia(body)).toEqual([]);
    const fetcher = fakeFetch({});
    expect(await prepareMedia('chat', body, { mode: 'inline', fetch: fetcher.fetch })).toBe(body);
    expect(fetcher.asked).toEqual([]);
  });

  it('refuses file: and other schemes, and http-looking strings that are not URLs', async () => {
    for (const [body, param] of [
      [user([image('file:///etc/passwd')]), 'messages[0].content[0].image_url.url'],
      [user([{ type: 'image_url', image_url: 'gopher://x/' }]), 'messages[0].content[0].image_url'],
      [user([{ type: 'input_audio', input_audio: { data: 'ftp://h/a.wav' } }]), 'messages[0].content[0].input_audio.data'],
      [user([{ type: 'input_video', input_video: { url: 'httpfoo' } }]), 'messages[0].content[0].input_video.url'],
      [{ messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'url', url: 'file:///x' } }] }] }, 'messages[0].content[0].source.url'],
    ] as const) {
      const error = await refusal(prepareMedia('chat', body as Record<string, unknown>, { mode: 'inline', fetch: fakeFetch({}).fetch }));
      expect(error.status).toBe(400);
      expect(error.param).toBe(param);
    }
  });

  it('refuses loopback and private URLs through the real guarded fetch (no request is sent)', async () => {
    for (const url of ['http://127.0.0.1/x', 'http://[::ffff:127.0.0.1]/', 'http://[::1]:7300/', 'http://192.168.1.10/snapshot.jpg', 'http://169.254.169.254/', 'http://[::127.0.0.1]/']) {
      const error = await refusal(prepareMedia('chat', user([image(url)]), { mode: 'inline' }));
      expect(error.status, url).toBe(400);
      expect(error.message, url).toMatch(/could not fetch the media URL/);
    }
    // Each media shape is found: input_audio.url, input_video, audio_url, the Anthropic url source, Responses' input_image.
    const shapes: [string, Record<string, unknown>][] = [
      ['chat', user([{ type: 'input_audio', input_audio: { url: 'http://127.0.0.1/a.wav', format: 'wav' } }])],
      ['chat', user([{ type: 'audio_url', audio_url: { url: 'http://127.0.0.1/a.wav' } }])],
      ['chat', user([{ type: 'video_url', video_url: 'http://127.0.0.1/v.mp4' }])],
      ['messages', { messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'url', url: 'http://127.0.0.1/x.png' } }] }] }],
      ['messages', { messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: [{ type: 'image', source: { type: 'url', url: 'http://10.1.2.3/' } }] }] }] }],
      ['responses', { input: [{ role: 'user', content: [{ type: 'input_image', image_url: 'http://127.0.0.1/' }] }] }],
      ['count_tokens', { messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'url', url: 'http://127.0.0.1/' } }] }] }],
    ];
    for (const [kind, body] of shapes) {
      expect(findRemoteMedia(body), JSON.stringify(body)).toHaveLength(1);
      expect((await refusal(prepareMedia(kind as 'chat', body, { mode: 'inline' }))).status).toBe(400);
    }
  });

  it('inlines public media so that no media field starts with http', async () => {
    const fetcher = fakeFetch({ 'https://img.test/a.png': PNG, 'https://snd.test/a.mp3?x=1': WAV, 'https://img.test/b.png': PNG });
    const body = {
      model: 'm',
      messages: [
        { role: 'user', content: [image('https://img.test/a.png'), { type: 'input_audio', input_audio: { url: 'https://snd.test/a.mp3?x=1', format: 'mp3' } }, { type: 'text', text: 'hi' }] },
        { role: 'user', content: [{ type: 'image', source: { type: 'url', url: 'https://img.test/b.png' } }] },
      ],
    };
    const before = JSON.stringify(body);
    const out = await prepareMedia('chat', body, { mode: 'inline', fetch: fetcher.fetch });
    expect(JSON.stringify(body)).toBe(before); // the client's body is not changed
    expect(mediaStrings(out).some((text) => text.startsWith('http'))).toBe(false);
    const content = (out.messages as { content: Record<string, unknown>[] }[])[0]!.content;
    expect(content[0]).toEqual({ type: 'image_url', image_url: { url: `data:image/png;base64,${PNG.toString('base64')}` } });
    expect(content[1]).toEqual({ type: 'input_audio', input_audio: { data: WAV.toString('base64'), format: 'wav' } });
    expect((out.messages as { content: Record<string, unknown>[] }[])[1]!.content[0]).toEqual({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG.toString('base64') } });
    expect(fetcher.asked).toHaveLength(3);
    for (const { options } of fetcher.asked) expect(options.maxRedirects === 3 && options.totalTimeoutMs! > 0 && options.maxBytes > 10 * 1024 * 1024).toBe(true);
  });

  it('refuses what is not the expected media, too large, a failed download, too many, and remote_media: refuse', async () => {
    const fetcher = fakeFetch({ 'https://x.test/page': Buffer.from('<html>hello there, not an image</html>'), 'https://x.test/wav': WAV, 'https://x.test/404': 404, 'https://x.test/big': Buffer.concat([PNG, Buffer.alloc(2048)]) });
    const run = (body: Record<string, unknown>, limits = {}) => refusal(prepareMedia('chat', body, { mode: 'inline', fetch: fetcher.fetch, limits }));
    expect((await run(user([image('https://x.test/page')]))).message).toMatch(/did not return an image/);
    expect((await run(user([image('https://x.test/wav')]))).message).toMatch(/did not return an image/);
    expect((await run(user([image('https://x.test/404')]))).message).toMatch(/HTTP 404/);
    expect((await run(user([image('https://x.test/big')]), { maxItemBytes: 1024 })).message).toMatch(/larger than/);
    expect((await run(user([image('https://x.test/big'), image('https://x.test/big')]), { maxTotalBytes: 3000 })).message).toMatch(/total at most/);
    expect((await run(user(Array.from({ length: 9 }, () => image('https://x.test/wav'))))).message).toMatch(/at most 8 remote media/);
    const refused = await refusal(prepareMedia('messages', user([image('https://x.test/wav')]), { mode: 'refuse', fetch: fetcher.fetch }));
    expect(refused.status).toBe(400);
    expect(refused.message).toMatch(/not accepted/);
  });

  it('passes other kinds as they are', async () => {
    const body = { model: 'm', input: 'http://127.0.0.1/', prompt: 'x' };
    expect(await prepareMedia('embeddings', body, { mode: 'inline' })).toBe(body);
    expect(await prepareMedia('completions', body, { mode: 'inline' })).toBe(body);
  });
});

describe('guarded fetch: overall deadline and IPv6 forms (SEC-28)', () => {
  let trickle: Server;
  let port: number;
  beforeAll(async () => {
    trickle = createServer((req, res) => {
      if (req.url === '/redirect') {
        res.writeHead(302, { location: '/slow' }).end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      // One byte every 50 ms: never idle long enough for the idle timeout.
      const timer = setInterval(() => res.write('x'), 50);
      res.on('close', () => clearInterval(timer));
    });
    await new Promise<void>((resolve) => trickle.listen(0, '127.0.0.1', resolve));
    port = (trickle.address() as AddressInfo).port;
  });
  afterAll(() => new Promise<void>((resolve) => trickle.close(() => resolve())));

  it('aborts a trickling server at the total deadline, redirects included', async () => {
    const started = Date.now();
    await expect(guardedFetch(`http://127.0.0.1:${port}/redirect`, { maxBytes: 1_000_000, timeoutMs: 1000, totalTimeoutMs: 400, allowAddresses: ['127.0.0.1'] })).rejects.toThrow(/timed out after/);
    expect(Date.now() - started).toBeLessThan(2000);
    // The default is three idle periods.
    const defaultStart = Date.now();
    await expect(guardedFetch(`http://127.0.0.1:${port}/slow`, { maxBytes: 1_000_000, timeoutMs: 200, allowAddresses: ['127.0.0.1'] })).rejects.toThrow(/timed out/);
    expect(Date.now() - defaultStart).toBeLessThan(1500);
  });

  it('a caller abort stays an abort, not a timeout', async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 100);
    const error = await guardedFetch(`http://127.0.0.1:${port}/slow`, { maxBytes: 1_000_000, timeoutMs: 1000, signal: controller.signal, allowAddresses: ['127.0.0.1'] }).catch((e: unknown) => e);
    expect(String(error)).not.toMatch(/timed out/);
  });

  it('guardedStream: no overall limit by default; totalTimeoutMs ends the body with "timed out"', async () => {
    const stream = await guardedStream(`http://127.0.0.1:${port}/slow`, { timeoutMs: 1000, totalTimeoutMs: 300, allowAddresses: ['127.0.0.1'] });
    const ended = await new Promise<string>((resolve) => {
      stream.body.on('data', () => undefined);
      stream.body.on('error', (error) => resolve(error.message));
      stream.body.on('end', () => resolve('end'));
    });
    expect(ended).toMatch(/timed out after/);
    const open = await guardedStream(`http://127.0.0.1:${port}/slow`, { timeoutMs: 1000, allowAddresses: ['127.0.0.1'] });
    let bytes = 0;
    open.body.on('data', (chunk: Buffer) => (bytes += chunk.length));
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(open.body.destroyed).toBe(false);
    expect(bytes).toBeGreaterThan(3);
    open.body.destroy();
  });

  it('treats IPv4-compatible and IPv4-translated IPv6 addresses as not public', () => {
    for (const address of ['::127.0.0.1', '::10.0.0.1', '::8.8.8.8', '::ffff:0:127.0.0.1', '::ffff:0:8.8.8.8', '::', '::1']) expect(isPublicAddress(address), address).toBe(false);
    expect(isPublicAddress('2606:4700:4700::1111')).toBe(true);
    expect(isPublicAddress('8.8.8.8')).toBe(true);
  });
});

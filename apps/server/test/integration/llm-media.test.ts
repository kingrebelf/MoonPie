/**
 * SEC-01 end to end: a managed llama-server replica (the fake binary, which echoes what it received) never gets a
 * media URL. Public URLs (a fake name that resolves to a local test server, treated as public) arrive as data; loopback
 * and LAN URLs are refused with 400 before anything is queued; external upstreams get the request as sent.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openStream, startTestServer, type TestServer } from '../helpers.js';

const FAKE_BIN = fileURLToPath(new URL('../fake-llama.mjs', import.meta.url));
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32, 7)]);

let server: TestServer;
let files: Server;
let filesPort: number;
let fileHits = 0;
let key: string;

beforeAll(async () => {
  files = createServer((req, res) => {
    fileHits += 1;
    if (req.url === '/cat.png') res.writeHead(200, { 'content-type': 'image/png' }).end(PNG);
    else res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => files.listen(0, '127.0.0.1', resolve));
  filesPort = (files.address() as AddressInfo).port;
  server = await startTestServer({
    config: {
      models: {
        llm: [
          { id: 'tiny', type: 'llama-server', binary: FAKE_BIN, gguf: '/models/tiny.gguf', parallel: 2, ctx_per_slot: 4096, home: [] },
        ],
        default_llm: 'tiny',
      },
      settings: { llm: { autostart: false, port_base: 7870 } },
    },
    // `img.test` is the local file server, which the guard is told to treat as public; nothing else is.
    app: { llmMediaFetchOverrides: { resolver: async (host) => (host === 'img.test' ? ['127.0.0.1'] : host === 'lan.test' ? ['192.168.1.10'] : []), allowAddresses: ['127.0.0.1'] } },
  });
  key = server.createKey({ name: 'k', scopes: ['llm'] }).key;
}, 60_000);
afterAll(async () => {
  await server?.close();
  await new Promise((resolve) => files.close(resolve));
});

const cat = () => `http://img.test:${filesPort}/cat.png`;
const dataUri = `data:image/png;base64,${PNG.toString('base64')}`;
const ask = (model: string, url: string, extra: Record<string, unknown> = {}) =>
  server.call('/v1/chat/completions', { key, body: { model, max_tokens: 4, messages: [{ role: 'user', content: [{ type: 'text', text: 'ECHO_BODY' }, { type: 'image_url', image_url: { url } }] }], ...extra } });

/** Every string under a media field of the echoed body. */
function mediaStrings(value: unknown, out: string[] = [], inMedia = false): string[] {
  if (typeof value === 'string') {
    if (inMedia) out.push(value);
  } else if (Array.isArray(value)) for (const item of value) mediaStrings(item, out, inMedia);
  else if (value && typeof value === 'object') for (const [k, item] of Object.entries(value)) mediaStrings(item, out, inMedia || ['image_url', 'input_audio', 'input_video', 'audio_url', 'video_url', 'source'].includes(k));
  return out;
}

describe('remote media on a managed model (SEC-01)', () => {
  it('inlines a public image URL: the replica gets data, never a URL', async () => {
    const response = await ask('tiny', cat());
    expect(response.status, response.text).toBe(200);
    const echoed = JSON.parse(response.json.choices[0].message.content as string) as { messages: unknown };
    const media = mediaStrings(echoed.messages);
    expect(media).toEqual([dataUri]);
    expect(media.some((text) => text.startsWith('http'))).toBe(false);
    // The same on a stream.
    const stream = await openStream(server.port, '/v1/chat/completions', { key, body: { model: 'tiny', stream: true, max_tokens: 4, messages: [{ role: 'user', content: [{ type: 'text', text: 'ECHO_BODY' }, { type: 'image_url', image_url: { url: cat() } }] }] } });
    const text = await stream.done;
    expect(text).not.toContain('http://img.test');
    expect(text).toContain(PNG.toString('base64').slice(0, 20));
  }, 60_000);

  it('refuses loopback, LAN and file URLs with 400 before the request is queued', async () => {
    const before = fileHits;
    for (const url of ['http://127.0.0.1:7870/slots', 'http://[::ffff:127.0.0.1]/', `http://lan.test/snapshot.jpg`, 'file:///etc/passwd']) {
      const response = await ask('tiny', url);
      expect(response.status, url).toBe(400);
      expect(response.json.error.code).toBe('invalid_request');
      expect(response.json.error.param).toBe('messages[0].content[1].image_url.url');
    }
    // Anthropic url sources and count_tokens take the same check.
    const messages = await server.call('/v1/messages', { key, body: { model: 'tiny', max_tokens: 4, messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'url', url: 'http://10.0.0.1/x.png' } }] }] } });
    expect(messages.status, messages.text).toBe(400);
    const count = await server.call('/v1/messages/count_tokens', { key, body: { model: 'tiny', messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'url', url: 'http://127.0.0.1/x.png' } }] }] } });
    expect(count.status, count.text).toBe(400);
    // A stream is refused as a plain error answer.
    const stream = await server.call('/v1/chat/completions', { key, body: { model: 'tiny', stream: true, messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'http://127.0.0.1/' } }] }] } });
    expect(stream.status).toBe(400);
    expect(fileHits).toBe(before);
  }, 60_000);

  it('remote_media: refuse answers 400 even for a public URL', async () => {
    server.app.ctx.config.patch({ settings: { llm: { remote_media: 'refuse' } } });
    try {
      const before = fileHits;
      const response = await ask('tiny', cat());
      expect(response.status).toBe(400);
      expect(response.json.error.message).toMatch(/not accepted/);
      expect(fileHits).toBe(before);
      // data: URIs still pass.
      const inline = await ask('tiny', dataUri);
      expect(inline.status, inline.text).toBe(200);
    } finally {
      server.app.ctx.config.patch({ settings: { llm: { remote_media: 'inline' } } });
    }
  }, 60_000);
});

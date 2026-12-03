import http from 'node:http';
import type { AddressInfo } from 'node:net';
import zlib from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LocalEnvironment } from '../src/env/local.js';
import { guardedFetch } from '../src/net/fetch.js';
import { htmlToMarkdown, htmlToText, decodeEntities } from '../src/net/html.js';
import { SsrfError, checkUrl, isPublicAddress, resolvePublic } from '../src/net/ssrf.js';
import { createServerWebSearch, webFetchTool, webSearchTool } from '../src/tools/index.js';
import { makeCtx } from './helpers/ctx.js';
import { tmpDir } from './helpers/tmp.js';

describe('isPublicAddress', () => {
  it.each([
    '127.0.0.1', '127.255.255.254', '10.0.0.1', '10.255.255.255', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1', '100.127.255.255',
    '0.0.0.0', '0.1.2.3', '224.0.0.1', '239.255.255.255', '255.255.255.255', '240.0.0.1', '192.0.2.1', '198.51.100.7', '203.0.113.9', '198.18.0.1', '192.0.0.8',
    '::1', '::', 'fe80::1', 'fe80::1%eth0', 'fc00::1', 'fd12:3456:789a::1', 'ff02::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1', '::ffff:7f00:1', '::ffff:169.254.169.254',
    '64:ff9b::7f00:1', '64:ff9b::a00:1', '2002:7f00:1::', '2002:c0a8:101::1', '2001:db8::1', '2001:0::1', 'fec0::1', '::127.0.0.1',
  ])('private or special: %s', (ip) => {
    expect(isPublicAddress(ip)).toBe(false);
  });

  it.each(['8.8.8.8', '1.1.1.1', '93.184.216.34', '172.15.255.255', '172.32.0.1', '100.63.255.255', '100.128.0.1', '192.167.1.1', '169.253.1.1', '2606:4700:4700::1111', '2001:4860:4860::8888', '::ffff:8.8.8.8', '64:ff9b::808:808', '2002:808:808::1'])(
    'public: %s',
    (ip) => {
      expect(isPublicAddress(ip)).toBe(true);
    },
  );

  it('treats garbage as not public', () => {
    expect(isPublicAddress('not-an-ip')).toBe(false);
    expect(isPublicAddress('999.1.1.1')).toBe(false);
    expect(isPublicAddress('')).toBe(false);
  });
});

describe('checkUrl', () => {
  it.each([
    'http://localhost/',
    'http://localhost:8080/admin',
    'http://127.0.0.1/',
    'http://127.1/',
    'http://2130706433/',
    'http://0x7f000001/',
    'http://0177.0.0.1/',
    'http://[::1]/',
    'http://[::ffff:127.0.0.1]/',
    'http://169.254.169.254/latest/meta-data/',
    'http://10.0.0.5/',
    'http://192.168.0.1/router',
    'http://0.0.0.0/',
    'http://0/',
    'http://service.internal/',
    'http://printer.local/',
    'http://intranet/',
    'http://foo.localhost/',
    'http://[fd00::1]/',
    'http://[fe80::1]/',
    'file:///etc/passwd',
    'ftp://example.com/x',
    'gopher://example.com/',
    'javascript:alert(1)',
    'data:text/html,hi',
    'http://user:pass@example.com/',
    'not a url',
    'http://',
  ])('blocks %s', (url) => {
    expect(() => checkUrl(url)).toThrow(SsrfError);
  });

  it.each(['https://example.com/', 'http://example.com:8080/a?b=c', 'https://8.8.8.8/', 'https://[2606:4700:4700::1111]/', 'https://sub.domain.example.co.uk/path'])('allows %s', (url) => {
    expect(checkUrl(url).href).toBeTruthy();
  });

  it('honours policy overrides', () => {
    expect(checkUrl('http://127.0.0.1:3000/', { allowPrivateNetwork: true }).port).toBe('3000');
    expect(checkUrl('http://devbox.internal/', { allowedHosts: ['devbox.internal'] }).hostname).toBe('devbox.internal');
    expect(checkUrl('http://api.corp.internal/', { allowedHosts: ['*.corp.internal'] }).hostname).toBe('api.corp.internal');
    expect(() => checkUrl('https://evil.example/', { blockedHosts: ['evil.example'] })).toThrow(/blocked/);
    expect(() => checkUrl('https://example.com:22/', { allowedPorts: [80, 443] })).toThrow(/Port 22/);
    expect(() => checkUrl('file:///x', { allowPrivateNetwork: true })).toThrow(/Only http and https/);
  });
});

describe('resolvePublic', () => {
  const dns = (map: Record<string, string[]>) => async (host: string) => {
    const a = map[host];
    if (!a) throw new Error('ENOTFOUND');
    return a.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
  };

  it('rejects a public-looking name that resolves to a private address', async () => {
    const lookup = dns({ 'rebind.example.com': ['127.0.0.1'], 'meta.example.com': ['169.254.169.254'], 'mixed.example.com': ['93.184.216.34', '10.0.0.1'], 'v6.example.com': ['::1'] });
    for (const host of ['rebind.example.com', 'meta.example.com', 'mixed.example.com', 'v6.example.com']) {
      await expect(resolvePublic(host, {}, lookup), host).rejects.toThrow(/resolves to .* private/);
    }
  });

  it('returns the validated addresses for public names and passes literals through', async () => {
    const lookup = dns({ 'ok.example.com': ['93.184.216.34', '2606:2800:220:1:248:1893:25c8:1946'] });
    expect(await resolvePublic('ok.example.com', {}, lookup)).toHaveLength(2);
    expect(await resolvePublic('8.8.8.8', {}, lookup)).toEqual([{ address: '8.8.8.8', family: 4 }]);
    await expect(resolvePublic('10.1.1.1', {}, lookup)).rejects.toThrow(SsrfError);
    await expect(resolvePublic('missing.example.com', {}, lookup)).rejects.toThrow(/Could not resolve/);
    expect(await resolvePublic('rebind.test', { allowPrivateNetwork: true }, dns({ 'rebind.test': ['127.0.0.1'] }))).toHaveLength(1);
  });
});

describe('guardedFetch and the web_fetch tool', () => {
  let server: http.Server;
  let base = '';
  let hits: string[] = [];
  beforeAll(async () => {
    server = http.createServer((req, res) => {
      hits.push(req.url ?? '');
      const url = new URL(req.url ?? '/', 'http://x');
      if (url.pathname === '/page') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end('<html><head><title>Test Page</title><style>p{}</style></head><body><nav>menu</nav><h1>Hello</h1><p>World &amp; <a href="/next">more</a></p><script>evil()</script></body></html>');
      } else if (url.pathname === '/json') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      } else if (url.pathname === '/gzip') {
        res.writeHead(200, { 'content-type': 'text/plain', 'content-encoding': 'gzip' });
        res.end(zlib.gzipSync('compressed body'));
      } else if (url.pathname === '/big') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('x'.repeat(200_000));
      } else if (url.pathname === '/redirect') {
        res.writeHead(302, { location: url.searchParams.get('to') ?? '/page' });
        res.end();
      } else if (url.pathname === '/loop') {
        res.writeHead(302, { location: '/loop' });
        res.end();
      } else if (url.pathname === '/binary') {
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        res.end(Buffer.from([0, 1, 2, 3]));
      } else if (url.pathname === '/slow') {
        setTimeout(() => res.end('late'), 3000).unref();
      } else if (url.pathname === '/missing') {
        res.writeHead(404, { 'content-type': 'text/plain' });
        res.end('nothing here');
      } else if (url.pathname === '/v1/tools/web-search') {
        let body = '';
        req.on('data', (d) => (body += d));
        req.on('end', () => {
          const q = JSON.parse(body);
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ results: [{ title: `About ${q.query}`, url: 'https://example.com/a', snippet: `max=${q.max_results} auth=${req.headers.authorization}` }] }));
        });
      } else {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('plain');
      }
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  });

  it('refuses loopback by default without touching the server', async () => {
    hits = [];
    await expect(guardedFetch(`${base}/page`)).rejects.toThrow(SsrfError);
    expect(hits).toEqual([]);
  });

  it('fetches when private networks are allowed, decompresses and caps size', async () => {
    const opts = { allowPrivateNetwork: true };
    const page = await guardedFetch(`${base}/page`, opts);
    expect(page.status).toBe(200);
    expect(page.body.toString()).toContain('<h1>Hello</h1>');
    expect((await guardedFetch(`${base}/gzip`, opts)).body.toString()).toBe('compressed body');
    const big = await guardedFetch(`${base}/big`, { ...opts, maxBytes: 1000 });
    expect(big.body.length).toBe(1000);
    expect(big.truncated).toBe(true);
  });

  it('follows redirects, re-checking every hop', async () => {
    const ok = await guardedFetch(`${base}/redirect?to=/json`, { allowPrivateNetwork: true });
    expect(ok.url).toBe(`${base}/json`);
    expect(ok.redirects).toEqual([`${base}/json`]);
    await expect(guardedFetch(`${base}/loop`, { allowPrivateNetwork: true, maxRedirects: 3 })).rejects.toThrow(/Too many redirects/);
    // A public-named host that redirects to the cloud metadata address must be stopped at the hop.
    const lookup = async (host: string) => {
      if (host === 'public.example.com') return [{ address: '127.0.0.1', family: 4 }];
      throw new Error('ENOTFOUND');
    };
    const port = new URL(base).port;
    hits = [];
    await expect(
      guardedFetch(`http://public.example.com:${port}/redirect?to=${encodeURIComponent('http://169.254.169.254/latest/meta-data/')}`, { allowedHosts: ['public.example.com'], lookup }),
    ).rejects.toThrow(/169\.254\.169\.254/);
    expect(hits).toHaveLength(1);
    await expect(guardedFetch(`http://public.example.com:${port}/redirect?to=${encodeURIComponent('file:///etc/passwd')}`, { allowedHosts: ['public.example.com'], lookup })).rejects.toThrow(/Only http and https/);
  });

  it('connects to the address that was validated (DNS pinning)', async () => {
    let lookups = 0;
    const lookup = async () => {
      lookups++;
      return [{ address: '127.0.0.1', family: 4 }];
    };
    const res = await guardedFetch(`http://pinned.example.com:${new URL(base).port}/json`, { allowedHosts: ['pinned.example.com'], lookup });
    expect(res.status).toBe(200);
    expect(lookups).toBe(1);
  });

  it('times out and aborts', async () => {
    await expect(guardedFetch(`${base}/slow`, { allowPrivateNetwork: true, timeoutMs: 200 })).rejects.toThrow(/Timed out/);
    const c = new AbortController();
    const p = guardedFetch(`${base}/slow`, { allowPrivateNetwork: true }, c.signal);
    setTimeout(() => c.abort(), 50);
    await expect(p).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('web_fetch tool converts HTML to markdown and reports blocks, errors and binaries', async () => {
    const env = new LocalEnvironment({ cwd: await tmpDir() });
    const open = makeCtx(env, { services: { todos: { get: () => [], set: () => {} }, webFetch: { allowPrivateNetwork: true } } });
    const page = await webFetchTool.execute({ url: `${base}/page` }, open);
    expect(page.isError).toBeFalsy();
    expect(page.content).toContain('# Test Page');
    expect(page.content).toContain('# Hello');
    expect(page.content).toContain(`World & [more](${base}/next)`);
    expect(page.content).not.toMatch(/evil|menu|p\{\}/);
    const text = await webFetchTool.execute({ url: `${base}/page`, format: 'text' }, open);
    expect(text.content).toContain('World & more');
    const raw = await webFetchTool.execute({ url: `${base}/page`, format: 'raw' }, open);
    expect(raw.content).toContain('<h1>Hello</h1>');
    const json = await webFetchTool.execute({ url: `${base}/json` }, open);
    expect(json.content).toContain('{"ok":true}');
    const missing = await webFetchTool.execute({ url: `${base}/missing` }, open);
    expect(missing.isError).toBe(true);
    expect(missing.content).toContain('Status: 404');
    const bin = await webFetchTool.execute({ url: `${base}/binary` }, open);
    expect(bin.content).toMatch(/not text/);
    const capped = await webFetchTool.execute({ url: `${base}/big`, max_chars: 1000 }, open);
    expect(capped.content.length).toBeLessThan(1400);
    expect(capped.content).toMatch(/omitted/);

    const guarded = makeCtx(env);
    const blocked = await webFetchTool.execute({ url: `${base}/page` }, guarded);
    expect(blocked.isError).toBe(true);
    expect(blocked.content).toMatch(/^Blocked: .*private, loopback or link-local/);
    expect((await webFetchTool.execute({ url: 'http://169.254.169.254/latest/meta-data/' }, guarded)).content).toMatch(/^Blocked/);
    expect((await webFetchTool.execute({ url: 'file:///etc/passwd' }, guarded)).content).toMatch(/Blocked: Only http and https/);
    expect((await webFetchTool.permission!({ url: 'example.com/x' }, { env, cwd: env.cwd })) as { url: string }).toEqual({ url: 'https://example.com/x' });
  });

  it('web_search uses the server provider, and reports clearly when unavailable', async () => {
    const env = new LocalEnvironment({ cwd: await tmpDir() });
    const none = await webSearchTool.execute({ query: 'moon pie' }, makeCtx(env));
    expect(none.isError).toBe(true);
    expect(none.content).toMatch(/unavailable/);
    const provider = createServerWebSearch({ serverBaseUrl: `${base}/v1`, apiKey: 'k1' });
    const ctx = makeCtx(env, { services: { todos: { get: () => [], set: () => {} }, webSearch: provider } });
    const res = await webSearchTool.execute({ query: 'moon pie', max_results: 3 }, ctx);
    expect(res.content).toBe('1. About moon pie\n   https://example.com/a\n   max=3 auth=Bearer k1');
    const failing = makeCtx(env, { services: { todos: { get: () => [], set: () => {} }, webSearch: { search: async () => { throw new Error('boom'); } } } });
    expect((await webSearchTool.execute({ query: 'x' }, failing)).content).toBe('Web search failed: boom');
    const empty = makeCtx(env, { services: { todos: { get: () => [], set: () => {} }, webSearch: { search: async () => [] } } });
    expect((await webSearchTool.execute({ query: 'x' }, empty)).content).toMatch(/No results/);
  });
});

describe('html conversion', () => {
  it('converts structure to markdown', () => {
    const md = htmlToMarkdown(
      '<html><body><h2>Title</h2><p>Some <strong>bold</strong> and <em>italic</em> and <code>code()</code>.</p><ul><li>one</li><li>two <a href="https://x.dev/a">link</a></li></ul><pre><code class="language-js">const a = 1 &lt; 2;\nrun();</code></pre><blockquote>quoted</blockquote><table><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>2</td></tr></table></body></html>',
    );
    expect(md).toContain('## Title');
    expect(md).toContain('Some **bold** and *italic* and `code()`.');
    expect(md).toContain('- one\n- two [link](https://x.dev/a)');
    expect(md).toContain('```js\nconst a = 1 < 2;\nrun();\n```');
    expect(md).toContain('> quoted');
    expect(md).toContain('| A | B |');
  });

  it('drops scripts, styles, navigation and comments; prefers <main>', () => {
    const md = htmlToMarkdown(`<body><header><nav><a href="/">Home</a></nav></header><!-- secret comment --><main><h1>Doc</h1><p>${'Body text. '.repeat(60)}</p></main><footer>copyright</footer><script>alert(1)</script></body>`);
    expect(md.startsWith('# Doc')).toBe(true);
    expect(md).not.toMatch(/Home|copyright|alert|secret comment/);
  });

  it('resolves relative links and decodes entities', () => {
    expect(htmlToMarkdown('<p><a href="../b?x=1&amp;y=2">go</a> &copy; &#8364; &#x41; &nbsp;&unknown;</p>', 'https://site.dev/a/c/')).toBe('[go](https://site.dev/a/b?x=1&y=2) © € A &unknown;');
    expect(decodeEntities('&lt;tag&gt; &quot;q&quot; &#39;s&#39;')).toBe('<tag> "q" \'s\'');
  });

  it('produces plain text without markdown syntax', () => {
    expect(htmlToText('<h1>T</h1><p>See <a href="https://a.b">this</a> <b>now</b></p>')).toBe('T\n\nSee this now');
  });

  it('survives malformed markup', () => {
    expect(() => htmlToMarkdown('<div><p>unclosed <b>bold<div></p></span>')).not.toThrow();
    expect(htmlToMarkdown('plain text, no tags')).toBe('plain text, no tags');
    expect(htmlToMarkdown('')).toBe('');
  });
});

#!/usr/bin/env node
// The E2E server with a local download fixture.
//
// The real server only downloads models over https from the hosts of `settings.models.download_hosts`, and refuses
// loopback addresses by design; no setting can change that. The one supported way to point it at a local file server
// is the test hook of `createApp({ modelDownloadHooks })` (apps/server/src/admin/model-download.ts), which never
// reads request data or config.json. So this file starts the same app `moonpie-server start` starts (same
// extensions, same scheduler policy, same signals), plus those hooks, plus a tiny HTTP server with "model files":
//
//   /models/<name>.gguf        ~3 MiB, sent over about two seconds (progress is visible)
//   /models/slow-<name>.gguf   ~24 MiB, sent over about a minute (time to cancel)
//   /models/huge-<name>.gguf   announces 4 PiB (the server refuses it: not enough disk)
//   /sha256/<name>.gguf        the sha256 of that file, as text
//
// and a fake Hugging Face on the next port (`hub.test`, apps/server/test/fake-hub.mjs) for the model library.
//
// Usage: node e2e/fixture-server.mjs --home <dir> --fixture-port <n>     (real-server.mjs runs it)
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const args = process.argv.slice(2);
const opt = (name) => {
  const at = args.indexOf(`--${name}`);
  return at >= 0 ? args[at + 1] : undefined;
};
const home = opt('home');
const fixturePort = Number(opt('fixture-port'));
if (!home || !Number.isInteger(fixturePort)) {
  process.stderr.write('usage: fixture-server.mjs --home <dir> --fixture-port <n>\n');
  process.exit(2);
}

// node:sqlite still prints an ExperimentalWarning; keep the log clean, as bin/moonpie-server does.
const emit = process.emitWarning.bind(process);
process.emitWarning = (warning, ...rest) => {
  const text = typeof warning === 'string' ? warning : warning?.message ?? '';
  if (text.includes('SQLite is an experimental feature')) return;
  emit(warning, ...rest);
};

// ---- the fixture: deterministic bytes per file name ----
const CHUNK = 64 * 1024;
const sizeOf = (name) => (name.startsWith('slow-') ? 24 : 3) * 1024 * 1024;
const durationMs = (name) => (name.startsWith('slow-') ? 60_000 : 2_000);
function chunkOf(name, index) {
  const seed = createHash('sha256').update(`${name}:${index}`).digest();
  const out = Buffer.alloc(CHUNK);
  for (let at = 0; at < CHUNK; at += seed.length) seed.copy(out, at);
  return out;
}
export function fixtureSha256(name) {
  const hash = createHash('sha256');
  for (let i = 0; i < sizeOf(name) / CHUNK; i++) hash.update(chunkOf(name, i));
  return hash.digest('hex');
}

const fixture = createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://fixture');
  const name = decodeURIComponent(url.pathname.split('/').pop() ?? '');
  if (url.pathname.startsWith('/sha256/') && name.endsWith('.gguf')) return void res.writeHead(200, { 'content-type': 'text/plain' }).end(fixtureSha256(name));
  if (!url.pathname.startsWith('/models/') || !name.endsWith('.gguf')) return void res.writeHead(404).end('not found');
  if (name.startsWith('huge-')) {
    // Only the announced size matters: the server refuses before the first byte is written.
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(4 * 1024 ** 5) });
    return void res.flushHeaders();
  }
  const total = sizeOf(name);
  const chunks = total / CHUNK;
  // A resumed download asks for the rest with Range; answer it like a real file server.
  const range = /^bytes=(\d+)-$/.exec(req.headers.range ?? '');
  const from = range ? Math.min(Number(range[1]), total) : 0;
  const etag = `"${name}"`;
  if (range) res.writeHead(206, { 'content-type': 'application/octet-stream', 'content-length': String(total - from), 'content-range': `bytes ${from}-${total - 1}/${total}`, etag, 'accept-ranges': 'bytes' });
  else res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(total), etag, 'accept-ranges': 'bytes' });
  let index = Math.floor(from / CHUNK);
  let offset = from % CHUNK;
  const every = durationMs(name) / chunks;
  const timer = setInterval(() => {
    if (index >= chunks) {
      clearInterval(timer);
      return void res.end();
    }
    res.write(offset ? chunkOf(name, index).subarray(offset) : chunkOf(name, index));
    offset = 0;
    index += 1;
  }, every);
  res.on('close', () => clearInterval(timer));
});
fixture.listen(fixturePort, '127.0.0.1');

// ---- the app, as `moonpie-server start` builds it ----
const dist = (file) => import(pathToFileURL(resolve(REPO, 'apps/server/dist', file)).href);
const [{ createApp }, { extensions, schedulerPolicy }, { buildGguf }] = await Promise.all([dist('app.js'), dist('extensions.js'), dist('models/gguf.js')]);

// ---- a stand-in for Hugging Face (apps/server/test/fake-hub.mjs) for the model library: search, repo pages, files ----
// Its host names (`hub.test`, `cdn.hub.test`) resolve to this machine through the hooks below, and nowhere else.
const { startFakeHub } = await import(pathToFileURL(resolve(REPO, 'apps/server/test/fake-hub.mjs')).href);
const TOOLS = "{%- if tools %}{{- '<|im_start|>system\\n# Tools\\n' }}{%- for tool in tools %}{{- tool | tojson }}{%- endfor %}{%- endif %}{%- for message in messages %}{{- '<|im_start|>' + message.role + '\\n' + message.content + '<|im_end|>\\n' }}{%- endfor %}";
const TOOLLESS = '{%- for message in messages %}<|im_start|>{{ message.role }}\n{{ message.content }}<|im_end|>\n{%- endfor %}';
const gguf = (name, template, size) => buildGguf({
  'general.architecture': 'llama', 'general.type': 'model', 'general.name': name, 'general.file_type': { type: 'u32', value: 15 },
  'llama.block_count': { type: 'u32', value: 32 }, 'llama.context_length': { type: 'u32', value: 32768 }, 'llama.embedding_length': { type: 'u32', value: 3072 },
  'llama.attention.head_count': { type: 'u32', value: 24 }, 'llama.attention.head_count_kv': { type: 'u32', value: 8 },
  'tokenizer.ggml.tokens': { type: 'array', itemType: 'string', value: Array.from({ length: 300 }, (_, i) => `t${i}`) }, 'tokenizer.chat_template': template,
}, { padTo: size });
const MB = 1024 * 1024;
const hub = await startFakeHub({
  port: fixturePort + 1,
  repos: [
    {
      id: 'e2e-org/Tiny-Chat-GGUF', pipeline_tag: 'image-text-to-text', tags: ['gguf', 'llama', 'vision'], downloads: 123_456, likes: 321,
      gguf: { total: 3_200_000_000, architecture: 'llama', context_length: 32768, chat_template: TOOLS }, cardData: { license: 'apache-2.0', base_model: 'e2e-org/Tiny-Chat' },
      readme: '---\nlicense: apache-2.0\n---\n# Tiny Chat\n\nTiny Chat is a small stand-in model that the end-to-end run downloads, registers and lists, without any real weights in it.\n',
      files: { 'Tiny-Chat-Q4_K_M.gguf': gguf('Tiny Chat', TOOLS, 3 * MB), 'Tiny-Chat-Q8_0.gguf': gguf('Tiny Chat', TOOLS, 5 * MB), 'mmproj-F16.gguf': buildGguf({ 'general.architecture': 'clip', 'general.type': 'mmproj' }) },
    },
    {
      id: 'e2e-org/Toolless-Chat-GGUF', tags: ['gguf', 'llama', 'abliterated', 'uncensored'], downloads: 9_876, likes: 12,
      gguf: { total: 3_200_000_000, architecture: 'llama', context_length: 32768, chat_template: TOOLLESS }, cardData: { base_model: 'e2e-org/Tiny-Chat-GGUF' },
      files: { 'Toolless-Chat-Q4_K_M.gguf': gguf('Toolless Chat', TOOLLESS, 2 * MB) },
    },
  ],
});
const hubResolver = async (host) => (host === 'hub.test' || host.endsWith('.hub.test') ? ['127.0.0.1'] : (await import('node:dns/promises')).lookup(host, { all: true }).then((all) => all.map((a) => a.address)));

const app = await createApp({
  home,
  log: { destination: 'stdout' },
  extensions: extensions(),
  schedulerPolicy: schedulerPolicy(),
  modelDownloadHooks: { allowHttp: true, allowAddresses: ['127.0.0.1'], extraHosts: ['127.0.0.1', 'hub.test', '*.hub.test'], hfHosts: ['hub.test'], resolver: hubResolver },
  modelLibraryHooks: { hub: { baseUrl: `http://hub.test:${hub.port}`, resolver: hubResolver, allowAddresses: ['127.0.0.1'], allowHttp: true, extraHosts: ['*.hub.test'] }, measureDelayMs: 500 },
});
let stopping = false;
const shutdown = (signal) => {
  if (stopping) return;
  stopping = true;
  app.ctx.log.info({ signal }, 'shutting down');
  fixture.close();
  fixture.closeAllConnections?.();
  void hub.close();
  setTimeout(() => process.exit(1), 45_000).unref();
  void app.stop().then(() => process.exit(0), (error) => {
    process.stderr.write(`shutdown failed: ${error?.message ?? error}\n`);
    process.exit(1);
  });
};
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('unhandledRejection', (reason) => app.ctx.log.error({ err: reason }, 'unhandled rejection'));
try {
  await app.start();
} catch (error) {
  app.ctx.log.fatal({ err: error }, 'could not start');
  await app.stop().catch(() => undefined);
  process.exit(1);
}

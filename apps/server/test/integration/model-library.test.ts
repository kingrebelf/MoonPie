import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { HardwareProfile, HubRepo, HubSearchResponse, LocalBrowse, LocalScan, ModelDownload, ModelLibrary, ModelTest, ModelUpload, RecommendedResponse, RegisterModelResponse } from '@moonpie/shared';
import { buildGguf } from '../../src/models/gguf.js';
import { startFakeHub, type FakeHub } from '../fake-hub.mjs';
import { rawRequest, startTestServer, waitFor, type TestServer } from '../helpers.js';
import { TOOLLESS_TEMPLATE, TOOLS_TEMPLATE, tinyGguf } from '../models/fixtures.js';

const FAKE_BIN = fileURLToPath(new URL('../fake-llama.mjs', import.meta.url));
const MB = 1_048_576;
const TOKEN = 'hf_test_token_123';
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(200, 7)]);
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'), Buffer.alloc(100, 3)]);

describe('model library: hub, download, register, test load, upload, local files', () => {
  let hub: FakeHub;
  let server: TestServer;
  let admin: string;
  let llmKey: string;
  const outside = mkdtempSync(join(tmpdir(), 'moonpie-lib-root-'));
  const userHome = mkdtempSync(join(tmpdir(), 'moonpie-lib-home-'));
  const tiny = tinyGguf({ name: 'Tiny', padTo: 3 * MB });
  const tinyQ8 = tinyGguf({ name: 'Tiny', padTo: 5 * MB });
  const toolless = tinyGguf({ name: 'Toolless', template: TOOLLESS_TEMPLATE, padTo: 2 * MB });
  const mmproj = buildGguf({ 'general.architecture': 'clip', 'general.type': 'mmproj' });
  const mtp = tinyGguf({ name: 'Tiny MTP', extra: { 'llama.nextn_predict_layers': { type: 'u32', value: 1 } } });

  const hooks = (port: number) => {
    const resolver = async (): Promise<string[]> => ['127.0.0.1'];
    return {
      modelDownloadHooks: { resolver, allowAddresses: ['127.0.0.1'], allowHttp: true, extraHosts: ['hub.test', '*.hub.test'], hfHosts: ['hub.test'], retries: 1, retryDelayMs: 10 },
      modelLibraryHooks: { hub: { baseUrl: `http://hub.test:${port}`, resolver, allowAddresses: ['127.0.0.1'], allowHttp: true, extraHosts: ['*.hub.test'] }, userHome, measureDelayMs: 10 },
    };
  };
  const get = async <T>(path: string, key = admin, status = 200): Promise<T> => {
    const res = await server.call(path, { key });
    expect(res.status, `${path}: ${res.text.slice(0, 300)}`).toBe(status);
    return res.json as T;
  };
  const send = async <T>(method: string, path: string, body: unknown, status: number, key = admin): Promise<T> => {
    const res = await server.call(path, { key, method, body });
    expect(res.status, `${method} ${path}: ${res.text.slice(0, 400)}`).toBe(status);
    return res.json as T;
  };
  const download = async (url: string, filename: string): Promise<ModelDownload> => {
    const started = await send<ModelDownload>('POST', '/api/models/downloads', { url, filename }, 202);
    let last = started;
    await waitFor(async () => {
      last = await get<ModelDownload>(`/api/models/downloads/${started.id}`);
      return ['done', 'failed', 'cancelled'].includes(last.state);
    }, 15_000, `download ${filename}`);
    return last;
  };

  beforeAll(async () => {
    hub = await startFakeHub({
      token: TOKEN,
      avatars: {
        'meta-llama': { data: PNG, type: 'image/png' },
        'black-forest-labs': { data: PNG, type: 'image/png' },
        'solo-quanter': { kind: 'user', data: WEBP, type: 'image/webp' },
        'svg-org': { data: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'), type: 'image/svg+xml' },
        'elsewhere': { url: 'http://evil.example:1/x.png' },
      },
      repos: [
        {
          id: 'fake-org/Tiny-GGUF', pipeline_tag: 'image-text-to-text', tags: ['gguf', 'vision', 'llama'], downloads: 50_000,
          gguf: { total: 1_000_000_000, architecture: 'llama', context_length: 8192, chat_template: TOOLS_TEMPLATE },
          cardData: { license: 'apache-2.0', base_model: 'fake-org/Tiny' },
          readme: '---\nlicense: apache-2.0\n---\n# Tiny\n\nTiny is a very small test model that exists only to exercise the model library of Moon-Pie end to end.\n',
          files: {
            'Tiny-Q4_K_M.gguf': tiny, 'Tiny-Q8_0.gguf': tinyQ8, 'mmproj-F16.gguf': mmproj, 'MTP/mtp-Tiny-Q4_0.gguf': mtp,
            'BF16/Tiny-BF16-00001-of-00002.gguf': tiny, 'BF16/Tiny-BF16-00002-of-00002.gguf': Buffer.alloc(1000), 'README.md': Buffer.from('x'),
          },
        },
        {
          id: 'fake-org/Toolless-GGUF', tags: ['gguf', 'abliterated', 'uncensored'],
          gguf: { total: 1_000_000_000, architecture: 'llama', context_length: 8192, chat_template: TOOLLESS_TEMPLATE },
          cardData: { base_model: 'fake-org/Tiny-GGUF' },
          files: { 'Toolless-Q4_K_M.gguf': toolless },
        },
        { id: 'fake-org/Gated-GGUF', gated: 'manual', gguf: { architecture: 'llama' }, files: { 'Gated-Q4_K_M.gguf': tiny } },
      ],
    });
    server = await startTestServer({
      app: hooks(hub.port),
      config: {
        pool: { gpus: [0, 1, 2, 3].map((index) => ({ index, vram_mb: 32768, name: 'Test V100' })) },
        settings: { llm: { binary: FAKE_BIN, autostart: false, port_base: 7750 }, models: { disk_reserve_mb: 1, upload_chunk_bytes: 2 * MB, hub_requests_per_min: 1000 } },
      },
    });
    admin = server.createKey({ name: 'admin', scopes: ['admin'] }).key;
    llmKey = server.createKey({ name: 'llm', scopes: ['llm', 'monitor:read'] }).key;
  });
  afterAll(async () => {
    await server?.close();
    await hub?.close();
    rmSync(outside, { recursive: true, force: true });
    rmSync(userHome, { recursive: true, force: true });
  });

  it('admin only', async () => {
    for (const path of ['/api/models/hardware', '/api/models/library', '/api/models/hub/search?q=tiny', '/api/models/local/browse', '/api/models/uploads']) {
      expect((await server.call(path, { key: llmKey })).status).toBe(403);
    }
  });

  it('reports the hardware from the pool sizes in config', async () => {
    const hw = await get<HardwareProfile>('/api/models/hardware');
    expect(hw).toMatchObject({ source: 'config', gpu_count: 4, summary: '4 × 32 GB', split_allowed: false, defaults: { ctx_per_slot: 32768, parallel: 4, kv_type: 'f16' } });
    expect(hw.disk.free_bytes).toBeGreaterThan(0);
    expect(hw.disk.models_dir).toBe(join(server.home, 'models'));
  });

  it('searches the hub with GGUF metadata, flags and a fit hint', async () => {
    const found = await get<HubSearchResponse>('/api/models/hub/search?q=gguf&sort=downloads');
    const ids = found.results.map((r) => r.id);
    expect(ids).toEqual(expect.arrayContaining(['fake-org/Tiny-GGUF', 'fake-org/Toolless-GGUF']));
    const tinyHit = found.results.find((r) => r.id === 'fake-org/Tiny-GGUF')!;
    expect(tinyHit).toMatchObject({ author: 'fake-org', family: 'llama', params: 1_000_000_000, fit_hint: 'fits_one_gpu' });
    expect(tinyHit.flags).toMatchObject({ vision: true, tools: true });
    expect(found.results.find((r) => r.id === 'fake-org/Toolless-GGUF')?.flags).toMatchObject({ tools: false, uncensored: true });
    const req = hub.state.requests.find((r) => r.path === '/api/models');
    expect(req?.search).toContain('filter=gguf');
    // Cached: a second search does not ask the hub again.
    const before = hub.state.requests.length;
    const again = await get<HubSearchResponse>('/api/models/hub/search?q=gguf&sort=downloads');
    expect(hub.state.requests.length).toBe(before);
    expect(again.results.length).toBe(found.results.length);
    expect((await server.call('/api/models/hub/search?sort=nope', { key: admin })).status).toBe(400);
  });

  it('names the original maker of each result for its logo', async () => {
    const found = await get<HubSearchResponse>('/api/models/hub/search?q=gguf&sort=downloads');
    // fake-org is no known maker and names no known base: the llama family stands for Meta.
    expect(found.results.find((r) => r.id === 'fake-org/Tiny-GGUF')?.maker).toBe('meta-llama');
    const repo = await get<HubRepo>('/api/models/hub/repo/fake-org/Tiny-GGUF');
    expect(repo.maker).toBe('meta-llama');
    const lib = await get<ModelLibrary>('/api/models/library');
    for (const m of lib.llm) expect(m).toHaveProperty('maker');
  });

  it('serves makers\' logos from the hub through the server, cached on disk', async () => {
    expect((await server.call('/api/models/hub/avatars/meta-llama', { key: llmKey })).status).toBe(403);
    const first = await server.call('/api/models/hub/avatars/meta-llama', { key: admin });
    expect(first.status, first.text).toBe(200);
    expect(first.headers['content-type']).toBe('image/png');
    expect(first.headers['x-content-type-options']).toBe('nosniff');
    expect(first.headers['content-security-policy']).toContain("default-src 'none'");
    expect(Buffer.compare(first.raw, PNG)).toBe(0);
    expect(hub.state.requests.some((r) => r.path === '/api/organizations/meta-llama/avatar')).toBe(true);
    expect(hub.state.requests.some((r) => r.path === '/avatars/meta-llama' && r.host?.startsWith('avatars.hub.test'))).toBe(true);
    expect(existsSync(join(server.home, 'state', 'hub-logos', 'meta-llama.png'))).toBe(true);
    // From disk now: the hub is not asked again.
    const before = hub.state.requests.length;
    expect((await server.call('/api/models/hub/avatars/Meta-Llama', { key: admin })).status).toBe(200);
    expect(hub.state.requests.length).toBe(before);

    // A user, not an organisation.
    const user = await server.call('/api/models/hub/avatars/solo-quanter', { key: admin });
    expect(user.status).toBe(200);
    expect(user.headers['content-type']).toBe('image/webp');
    // No such name, an SVG (never served), a picture on a host outside settings.models.logo_hosts, a bad name.
    expect((await server.call('/api/models/hub/avatars/nobody-here', { key: admin })).status).toBe(404);
    expect((await server.call('/api/models/hub/avatars/svg-org', { key: admin })).status).toBe(404);
    expect((await server.call('/api/models/hub/avatars/elsewhere', { key: admin })).status).toBe(502);
    expect(hub.state.requests.some((r) => r.host?.startsWith('evil.example'))).toBe(false);
    expect((await server.call('/api/models/hub/avatars/..bad', { key: admin })).status).toBe(400);
    // "No logo" is remembered: asking again does not reach the hub.
    const n = hub.state.requests.length;
    expect((await server.call('/api/models/hub/avatars/nobody-here', { key: admin })).status).toBe(404);
    expect(hub.state.requests.length).toBe(n);
  });

  it('serves the logos of known model makers to any signed-in user, and nothing else', async () => {
    // FLUX.2's maker, for the Studio's engine pickers: a key that is not an admin's may have it.
    const flux = await server.call('/api/models/makers/black-forest-labs/logo', { key: llmKey });
    expect(flux.status, flux.text).toBe(200);
    expect(flux.headers['content-type']).toBe('image/png');
    expect(flux.headers['x-content-type-options']).toBe('nosniff');
    expect(flux.headers['content-security-policy']).toContain('sandbox');
    // Any other account is refused before the hub is asked, and the admin route stays admin only.
    const before = hub.state.requests.length;
    expect((await server.call('/api/models/makers/solo-quanter/logo', { key: llmKey })).status).toBe(404);
    expect((await server.call('/api/models/makers/..bad/logo', { key: llmKey })).status).toBe(404);
    expect(hub.state.requests.length).toBe(before);
    expect((await server.call('/api/models/hub/avatars/black-forest-labs', { key: llmKey })).status).toBe(403);
    expect((await server.call('/api/models/makers/black-forest-labs/logo')).status).toBe(401);
  });

  it('shows a repository: quant table with sizes, fit, split variant, projector, MTP and the template', async () => {
    const repo = await get<HubRepo>('/api/models/hub/repo/fake-org/Tiny-GGUF');
    expect(repo).toMatchObject({ id: 'fake-org/Tiny-GGUF', license: 'apache-2.0', gated: false, base_model: 'fake-org/Tiny', family: 'llama' });
    expect(repo.summary).toMatch(/very small test model/);
    // Largest first (in this fixture the "BF16" split pair is smaller than the Q8_0).
    expect(repo.variants.map((v) => v.id)).toEqual(['Q8_0', 'BF16', 'Q4_K_M']);
    expect(repo.variants.find((v) => v.id === 'BF16')).toMatchObject({ split: true, size: tiny.length + 1000 });
    const q4 = repo.variants.find((v) => v.id === 'Q4_K_M')!;
    expect(q4.fit?.verdict).toBe('fits_one_gpu');
    // The fixture's stated parameter count does not match its tiny files: the measured figure is refused, the typical one shown.
    expect(q4).toMatchObject({ bits_measured: false, bits: 4.89 });
    expect(q4.files[0]?.url).toBe(`${hub.url}/fake-org/Tiny-GGUF/resolve/${repo.sha}/Tiny-Q4_K_M.gguf`);
    expect(repo.variants.filter((v) => v.recommended).map((v) => v.id)).toEqual(['Q8_0']);
    expect(repo.mmproj.map((f) => f.path)).toEqual(['mmproj-F16.gguf']);
    expect(repo.drafts.map((f) => f.path)).toEqual(['MTP/mtp-Tiny-Q4_0.gguf']);
    // The architecture came from a Range read of the file's first bytes, through the redirect to the CDN host.
    expect(repo.meta).toMatchObject({ architecture: 'llama', block_count: 4, head_count_kv: 2 });
    expect(hub.state.ranges.some((r) => r.start === 0)).toBe(true);
    expect(repo.template).toMatchObject({ has_tools: true, warning: null, source: 'hub' });
  });

  it('warns about a template without tools and offers the base model\'s', async () => {
    const repo = await get<HubRepo>('/api/models/hub/repo/fake-org/Toolless-GGUF');
    expect(repo.template.has_tools).toBe(false);
    expect(repo.template.warning).toMatch(/no tools/);
    expect(repo.template.fixes.map((f) => f.id)).toEqual(['base', 'chatml-tools']);
    expect(repo.flags.uncensored).toBe(true);
  });

  it('recommends from the catalogue even when the hub does not know the repositories', async () => {
    const rec = await get<RecommendedResponse>('/api/models/hub/recommended');
    expect(rec.hardware).toBe('4 × 32 GB');
    expect(rec.items.length).toBeGreaterThan(5);
    expect(rec.items.every((i) => i.live === false)).toBe(true);
    expect(rec.errors.length).toBeGreaterThan(0);
    expect(rec.items.find((i) => i.repo === 'unsloth/Qwen3.8-27B-GGUF')?.reason).toMatch(/fits one 32 GB GPU/);
    const vision = await get<RecommendedResponse>('/api/models/hub/recommended?use=vision');
    expect(vision.items.every((i) => i.uses.includes('vision'))).toBe(true);
  });

  let tinyId = '';
  it('downloads a variant with its projector and MTP head, then registers it with defaults from the header', async () => {
    const repo = await get<HubRepo>('/api/models/hub/repo/fake-org/Tiny-GGUF');
    const q4 = repo.variants.find((v) => v.id === 'Q4_K_M')!;
    const model = await download(q4.files[0]!.url, 'Tiny-Q4_K_M.gguf');
    expect(model.state, model.error ?? '').toBe('done');
    expect((await download(repo.mmproj[0]!.url, 'Tiny-GGUF-mmproj-F16.gguf')).state).toBe('done');
    expect((await download(repo.drafts[0]!.url, 'Tiny-GGUF-mtp-Tiny-Q4_0.gguf')).state).toBe('done');
    // The repo page now sees it installed.
    expect((await get<HubRepo>('/api/models/hub/repo/fake-org/Tiny-GGUF')).variants.find((v) => v.id === 'Q4_K_M')?.installed).toBe(true);

    const preview = await send<RegisterModelResponse>('POST', '/api/models/llm', { source: { kind: 'download', id: model.id }, dry_run: true }, 200);
    expect(preview.applied).toBe('dry_run');
    const done = await send<RegisterModelResponse>('POST', '/api/models/llm', { source: { kind: 'download', id: model.id }, label: 'Tiny test' }, 201);
    tinyId = done.model.id;
    expect(tinyId).toBe('tiny-q4_k_m');
    expect(done.applied).toBe('live');
    expect(done.model).toMatchObject({
      type: 'llama-server', label: 'Tiny test', gguf: join(server.home, 'models', 'llm', 'Tiny-Q4_K_M.gguf'), ctx_per_slot: 8192, parallel: 4, home: [0],
      kv_cache_type: 'f16', native_ctx: 8192, mmproj: join(server.home, 'models', 'llm', 'Tiny-GGUF-mmproj-F16.gguf'), draft: { model: join(server.home, 'models', 'llm', 'Tiny-GGUF-mtp-Tiny-Q4_0.gguf'), spec_type: 'draft-mtp' },
    });
    expect(done.model.type === 'llama-server' && done.model.vram_mb).toBeGreaterThan(0);
    expect(done.notes.join(' ')).toMatch(/trained 8192/);
    const config = JSON.parse(readFileSync(join(server.home, 'config.json'), 'utf8'));
    expect(config.models.llm.map((m: { id: string }) => m.id)).toContain(tinyId);
    // Clients see it at once.
    const models = await get<{ data: { id: string }[] }>('/v1/models', llmKey);
    expect(models.data.map((m) => m.id)).toContain(tinyId);
    // A second registration of the same id is refused.
    expect((await server.call('/api/models/llm', { key: admin, body: { source: { kind: 'download', id: model.id }, id: tinyId } })).status).toBe(409);
  });

  it('adds the base model\'s tool template to a model whose file has none', async () => {
    const repo = await get<HubRepo>('/api/models/hub/repo/fake-org/Toolless-GGUF');
    const dl = await download(repo.variants[0]!.files[0]!.url, 'Toolless-Q4_K_M.gguf');
    const done = await send<RegisterModelResponse>('POST', '/api/models/llm', { source: { kind: 'download', id: dl.id }, template_repo: 'fake-org/Tiny-GGUF' }, 201);
    expect(done.model.type).toBe('llama-server');
    const args = done.model.type === 'llama-server' ? done.model.extra_args : [];
    const at = args.indexOf('--chat-template-file');
    expect(at).toBeGreaterThanOrEqual(0);
    const file = args[at + 1]!;
    expect(file.startsWith(join(server.home, 'models', 'templates'))).toBe(true);
    expect(readFileSync(file, 'utf8')).toBe(TOOLS_TEMPLATE);
    expect(done.notes.join(' ')).toMatch(/has no tools/);
    const lib = await get<ModelLibrary>('/api/models/library');
    expect(lib.llm.find((m) => m.model.id === done.model.id)?.template_warning).toBeNull();
    // Without a template file the library warns.
    await send('PATCH', `/api/models/llm/${done.model.id}`, { extra_args: [] }, 200);
    expect((await get<ModelLibrary>('/api/models/library')).llm.find((m) => m.model.id === done.model.id)?.template_warning).toMatch(/no tools/);
    // The one-click fix: the built-in ChatML template.
    const fixed = await send<{ template_file: string; from: string }>('POST', `/api/models/llm/${done.model.id}/template`, { template: 'chatml-tools' }, 200);
    expect(fixed.from).toMatch(/ChatML/);
    expect(readFileSync(fixed.template_file, 'utf8')).toContain('<tool_call>');
  });

  it('a gated repository needs the token, which goes to the hub host only', async () => {
    const repo = await get<HubRepo>('/api/models/hub/repo/fake-org/Gated-GGUF');
    expect(repo.gated).toBe(true);
    expect(repo.gated_note).toMatch(/secrets\/hf-token/);
    const refused = await download(repo.variants[0]!.files[0]!.url, 'Gated-Q4_K_M.gguf');
    expect(refused.state).toBe('failed');
    expect(refused.error).toMatch(/gated or private/);
    writeFileSync(join(server.home, 'secrets', 'hf-token'), TOKEN, { mode: 0o600 });
    const resumed = await send<ModelDownload>('POST', `/api/models/downloads/${refused.id}/resume`, {}, 202);
    await waitFor(async () => (await get<ModelDownload>(`/api/models/downloads/${resumed.id}`)).state === 'done', 10_000, 'gated download');
    expect(hub.state.requests.filter((r) => r.path.startsWith('/cdn/')).every((r) => r.auth === null)).toBe(true);
    expect(hub.state.authorized).toContain('Gated-Q4_K_M.gguf');
  });

  it('test-loads a model on a free GPU, probes tool calling and unloads it', async () => {
    const started = await send<ModelTest>('POST', `/api/models/llm/${tinyId}/test`, {}, 202);
    expect(started).toMatchObject({ model: tinyId, gpu: 0 });
    let test = started;
    await waitFor(async () => {
      test = await get<ModelTest>(`/api/models/llm/${tinyId}/test`);
      return ['passed', 'failed', 'refused'].includes(test.state);
    }, 20_000, 'the test load');
    expect(test.state, test.error ?? '').toBe('passed');
    expect(test.tool_call).toMatchObject({ ok: true });
    expect(test.tokens_per_s).toBe(100);
    expect(test.load_s).not.toBeNull();
    expect(test.steps.map((s) => s.text).join(' | ')).toMatch(/Loading on GPU 0.*Unloaded/);
    await waitFor(() => server.app.ctx.replicas.listReplicas().filter((r) => r.model === tinyId && r.state !== 'stopped').length === 0, 5000, 'the replica to go');
    const lib = await get<ModelLibrary>('/api/models/library');
    expect(lib.llm.find((m) => m.model.id === tinyId)?.last_test?.state).toBe('passed');
  });

  it('uploads in chunks through the server, survives a restart mid-way, resumes and registers', async () => {
    const file = tinyGguf({ name: 'Uploaded', padTo: 5 * MB + 123 });
    const sha = createHash('sha256').update(file).digest('hex');
    const up = await send<ModelUpload>('POST', '/api/models/uploads', { filename: 'Uploaded-Q4_K_M.gguf', size: file.length, sha256: sha }, 201);
    expect(up.chunk_bytes).toBe(2 * MB);
    const put = (offset: number, chunk: Buffer) => rawRequest(server.port, `/api/models/uploads/${up.id}?offset=${offset}`, { method: 'PUT', key: admin, body: chunk, headers: { 'content-type': 'application/octet-stream' } });
    // A chunk bigger than the default 1 MiB body limit is accepted here (and only here).
    expect((await put(0, file.subarray(0, 2 * MB))).status).toBe(200);
    expect((await rawRequest(server.port, '/api/keys', { method: 'POST', key: admin, body: Buffer.alloc(2 * MB, 32), headers: { 'content-type': 'application/json' } })).status).toBe(413);
    // The server restarts between two chunks.
    await server.stopApp();
    await server.restartApp();
    const back = await get<ModelUpload>(`/api/models/uploads/${up.id}`);
    expect(back).toMatchObject({ state: 'receiving', received: 2 * MB });
    expect((await put(0, file.subarray(0, 2 * MB))).status).toBe(409);
    for (let at = 2 * MB; at < file.length; at += 2 * MB) {
      const res = await put(at, file.subarray(at, at + 2 * MB));
      expect(res.status, res.text).toBe(200);
    }
    const done = await get<ModelUpload>(`/api/models/uploads/${up.id}`);
    expect(done).toMatchObject({ state: 'complete', sha256: sha, path: join(server.home, 'models', 'llm', 'Uploaded-Q4_K_M.gguf') });
    const reg = await send<RegisterModelResponse>('POST', '/api/models/llm', { source: { kind: 'upload', id: up.id }, mmproj: null, draft: null }, 201);
    expect(reg.model.id).toBe('uploaded-q4_k_m');
    expect((await get<ModelUpload>(`/api/models/uploads/${up.id}`)).registered).toBe('uploaded-q4_k_m');
    // A first chunk that is not GGUF is refused at once; a cancelled upload leaves nothing behind.
    const bad = await send<ModelUpload>('POST', '/api/models/uploads', { filename: 'bad.gguf', size: 100 }, 201);
    expect((await rawRequest(server.port, `/api/models/uploads/${bad.id}?offset=0`, { method: 'PUT', key: admin, body: Buffer.alloc(100, 65), headers: { 'content-type': 'application/octet-stream' } })).status).toBe(400);
    await send('DELETE', `/api/models/uploads/${bad.id}`, undefined, 200);
    expect(existsSync(join(server.home, 'models', 'llm', '.uploads', `${bad.id}.part`))).toBe(false);
  });

  it('browses and scans folders on the server inside the allowed roots, and registers by path with a symlink', async () => {
    mkdirSync(join(outside, 'qwen'), { recursive: true });
    writeFileSync(join(outside, 'qwen', 'Local-Q4_K_M.gguf'), tinyGguf({ name: 'Local' }));
    writeFileSync(join(outside, 'qwen', 'mmproj-Local-F16.gguf'), mmproj);
    server.app.ctx.config.patch({ settings: { models: { local_roots: [join(server.home, 'models'), outside] } } });
    const top = await get<LocalBrowse>('/api/models/local/browse');
    expect(top.roots).toEqual([join(server.home, 'models'), outside]);
    const dir = await get<LocalBrowse>(`/api/models/local/browse?path=${encodeURIComponent(join(outside, 'qwen'))}`);
    expect(dir.entries.map((e) => e.name).sort()).toEqual(['Local-Q4_K_M.gguf', 'mmproj-Local-F16.gguf']);
    expect((await server.call(`/api/models/local/browse?path=${encodeURIComponent('/etc')}`, { key: admin })).status).toBe(403);
    expect((await server.call(`/api/models/local/browse?path=${encodeURIComponent(join(outside, '..'))}`, { key: admin })).status).toBe(403);
    const scan = await send<LocalScan>('POST', '/api/models/local/scan', {}, 200);
    const local = scan.groups.find((g) => g.label === 'Local-Q4_K_M')!;
    expect(local).toMatchObject({ quant: 'Q4_K_M', registered_as: null });
    expect(local.mmproj.map((m) => m.path)).toEqual([join(outside, 'qwen', 'mmproj-Local-F16.gguf')]);
    expect(scan.groups.find((g) => g.label === 'Tiny-Q4_K_M')?.registered_as).toBe(tinyId);
    // Outside the roots: refused.
    expect((await server.call('/api/models/llm', { key: admin, body: { source: { kind: 'path', path: '/etc/hostname' } } })).status).toBe(403);
    const reg = await send<RegisterModelResponse>('POST', '/api/models/llm', { source: { kind: 'path', path: join(outside, 'qwen', 'Local-Q4_K_M.gguf') }, link: 'symlink' }, 201);
    const linked = join(server.home, 'models', 'llm', 'Local-Q4_K_M.gguf');
    expect(reg.model).toMatchObject({ gguf: linked, mmproj: join(outside, 'qwen', 'mmproj-Local-F16.gguf') });
    expect(lstatSync(linked).isSymbolicLink()).toBe(true);
  });

  it('edits, sets the default, and removes (deleting the file only inside the models directory)', async () => {
    const patched = await send<{ model: { vram_mb: number; ctx_per_slot: number }; applied: string }>('PATCH', `/api/models/llm/${tinyId}`, { ctx_per_slot: 4096, parallel: 2, kv_type: 'q4_0', reestimate: true }, 200);
    expect(patched.model.ctx_per_slot).toBe(4096);
    expect(patched.applied).toBe('live');
    // Placement and loading settings (DeepSeek mode): split over every home GPU, layers, host RAM, load timeout, prompt cache.
    const split = await send<{ model: Record<string, unknown> }>('PATCH', `/api/models/llm/${tinyId}`, { split_gpus: true, gpu_layers: 40, host_ram_mb: 8000, load_timeout_s: 1200, cache_ram_mb: 0 }, 200);
    expect(split.model).toMatchObject({ split_gpus: true, gpu_layers: 40, host_ram_mb: 8000, load_timeout_s: 1200, cache_ram_mb: 0 });
    expect((await server.call(`/api/models/llm/${tinyId}`, { key: admin, method: 'PATCH', body: { load_timeout_s: 1 } })).status).toBe(400);
    await send('PATCH', `/api/models/llm/${tinyId}`, { split_gpus: false, gpu_layers: 999, host_ram_mb: 0, load_timeout_s: 600, cache_ram_mb: 16384 }, 200);
    const lib = await get<ModelLibrary>('/api/models/library');
    const entry = lib.llm.find((m) => m.model.id === tinyId)!;
    expect(entry.model.type === 'llama-server' && entry.model.kv_cache_type).toBe('q4_0');
    expect(entry.fit?.estimate.kv_type).toBe('q4_0');
    expect(entry.file).toMatchObject({ exists: true, inside_models_dir: true });
    expect((await send<{ default_llm: string }>('POST', `/api/models/llm/${tinyId}/default`, {}, 200)).default_llm).toBe(tinyId);
    expect((await get<ModelLibrary>('/api/models/library')).default_llm).toBe(tinyId);
    // The path-registered model's file is outside the models directory once resolved, but the registry names the link inside it.
    const outsideModel = { id: 'outside-file', type: 'llama-server', gguf: join(outside, 'qwen', 'Local-Q4_K_M.gguf') };
    await send('PUT', '/api/models/outside-file', outsideModel, 200);
    expect((await server.call('/api/models/llm/outside-file?delete_file=1', { key: admin, method: 'DELETE' })).status).toBe(403);
    expect(existsSync(join(outside, 'qwen', 'Local-Q4_K_M.gguf'))).toBe(true);
    await send('DELETE', '/api/models/llm/outside-file', undefined, 200);
    const file = join(server.home, 'models', 'llm', 'Tiny-Q4_K_M.gguf');
    const removed = await send<{ file_deleted: boolean }>('DELETE', `/api/models/llm/${tinyId}?delete_file=1`, undefined, 200);
    expect(removed.file_deleted).toBe(true);
    expect(existsSync(file)).toBe(false);
    const after = await get<ModelLibrary>('/api/models/library');
    expect(after.llm.some((m) => m.model.id === tinyId)).toBe(false);
    expect(after.default_llm).not.toBe(tinyId);
  });

  it('finds drafters in a sibling drafter/ folder, prefers MTP, and switches speculative decoding off and on', async () => {
    // The layout of the server's model drives: <Family>/<Model>/{model,drafter,vision}/.
    const base = join(outside, 'Qwen', 'Sib-27B');
    for (const d of ['model', 'drafter', 'vision']) mkdirSync(join(base, d), { recursive: true });
    const weights = join(base, 'model', 'Sib-27B-UD-Q4_K_XL.gguf');
    writeFileSync(weights, tinyGguf({ name: 'Sib', padTo: 3 * MB }));
    writeFileSync(join(base, 'drafter', 'Sib-27B-DFlash2-Q8_0.gguf'), Buffer.concat([tinyGguf({ name: 'Sib DFlash' }), Buffer.alloc(2 * MB)]));
    writeFileSync(join(base, 'drafter', 'mtp-Sib-27B-Q4_0.gguf'), Buffer.concat([mtp, Buffer.alloc(2 * MB)]));
    writeFileSync(join(base, 'vision', 'mmproj-Sib-27B-F16.gguf'), mmproj);
    server.app.ctx.config.patch({ settings: { models: { local_roots: [join(server.home, 'models'), outside] } } });

    const scan = await send<LocalScan>('POST', '/api/models/local/scan', {}, 200);
    const group = scan.groups.find((g) => g.id === weights)!;
    expect(group.drafts.map((d) => d.path)).toEqual([join(base, 'drafter', 'mtp-Sib-27B-Q4_0.gguf'), join(base, 'drafter', 'Sib-27B-DFlash2-Q8_0.gguf')]);
    expect(group.mmproj.map((m) => m.path)).toEqual([join(base, 'vision', 'mmproj-Sib-27B-F16.gguf')]);
    expect(scan.groups.some((g) => g.dir.endsWith('drafter'))).toBe(false);

    // Registering without naming a draft attaches the preferred one ('auto'), switched on.
    const reg = await send<RegisterModelResponse>('POST', '/api/models/llm', { source: { kind: 'path', path: weights }, id: 'sib' }, 201);
    expect(reg.model).toMatchObject({ mmproj: join(base, 'vision', 'mmproj-Sib-27B-F16.gguf'), draft: { enabled: true, model: join(base, 'drafter', 'mtp-Sib-27B-Q4_0.gguf'), spec_type: 'draft-mtp' } });
    const vramOn = (reg.model as { vram_mb: number }).vram_mb;
    const before = (await get<ModelLibrary>('/api/models/library')).llm.find((m) => m.model.id === 'sib')!;

    const off = await send<{ model: { vram_mb: number; draft?: { enabled: boolean; model?: string } }; applied: string; notes: string[] }>('PATCH', '/api/models/llm/sib', { draft_enabled: false }, 200);
    expect(off.model.draft).toMatchObject({ enabled: false, model: join(base, 'drafter', 'mtp-Sib-27B-Q4_0.gguf') });
    expect(off.model.vram_mb).toBeLessThan(vramOn);
    expect(off.applied).toBe('live');
    const after = (await get<ModelLibrary>('/api/models/library')).llm.find((m) => m.model.id === 'sib')!;
    expect(after.fit!.estimate.extra_mb).toBeLessThan(before.fit!.estimate.extra_mb);
    expect(after.draft_found).toBeNull();

    const on = await send<{ model: { vram_mb: number; draft?: { enabled: boolean } } }>('PATCH', '/api/models/llm/sib', { draft_enabled: true }, 200);
    expect(on.model.draft?.enabled).toBe(true);
    expect(on.model.vram_mb).toBe(vramOn);

    // With a replica running, the switch reloads the model: the replica stops and the next load has the new flags.
    await server.app.ctx.replicas.ensureReplica('sib', 0, 'test');
    expect(server.app.ctx.replicas.listReplicas().some((r) => r.model === 'sib')).toBe(true);
    const reload = await send<{ applied: string; notes: string[] }>('PATCH', '/api/models/llm/sib', { draft_enabled: false }, 200);
    expect(reload.applied).toBe('live');
    expect(reload.notes.join(' ')).toMatch(/Reloading/);
    await waitFor(() => !server.app.ctx.replicas.listReplicas().some((r) => r.model === 'sib'), 5000, 'the replica to stop');
    await send('PATCH', '/api/models/llm/sib', { draft_enabled: true }, 200);

    // A model registered without its drafter shows the one found beside it, and draft: 'auto' wires it in.
    await send('PATCH', '/api/models/llm/sib', { draft: null }, 200);
    const bare = (await get<ModelLibrary>('/api/models/library')).llm.find((m) => m.model.id === 'sib')!;
    expect(bare.model.type === 'llama-server' && bare.model.draft).toBeFalsy();
    expect(bare.draft_found).toMatchObject({ path: join(base, 'drafter', 'mtp-Sib-27B-Q4_0.gguf'), spec_type: 'draft-mtp' });
    expect((await server.call('/api/models/llm/sib', { key: admin, method: 'PATCH', body: { draft_enabled: true } })).status).toBe(400);
    const wired = await send<{ model: { draft?: { enabled: boolean; spec_type: string } } }>('PATCH', '/api/models/llm/sib', { draft: 'auto' }, 200);
    expect(wired.model.draft).toMatchObject({ enabled: true, spec_type: 'draft-mtp' });
    await send('DELETE', '/api/models/llm/sib', undefined, 200);
  });

  it('judges any size against this server', async () => {
    const fit = await send<{ verdict: string; estimate: { total_mb: number } }>('POST', '/api/models/fit', { file_bytes: 60e9, quant: 'Q8_0' }, 200);
    expect(fit.verdict).toBe('fits_split');
    expect((await server.call('/api/models/fit', { key: admin, body: { file_bytes: -1 } })).status).toBe(400);
  });
});

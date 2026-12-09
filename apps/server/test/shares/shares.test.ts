import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { JobKind } from '@moonpie/shared';
import { SHARE_ITEM_RE, SHARE_TOKEN_RE, shareLicenceNote, shareStateOf } from '@moonpie/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { KIND_DIR } from '../../src/generators/jobs.js';
import { redactInboundToken } from '../../src/http/server.js';
import { sharesExtension } from '../../src/shares/index.js';
import { sha256Hex } from '../../src/util/crypto.js';
import { pictureModels, startGenServer, waitJob, type GenServer } from '../generators/helpers.js';

/**
 * Share Slices (docs/SHARE-SLICES.md), end to end on a real server with the stand-in workers: the owner's routes, and
 * everything a visitor without a credential can and cannot reach. The security claims of the guide name these tests.
 */
describe('share links', () => {
  let server: GenServer;
  let webDir: string;
  let alice: { key: string; id: string };
  let bob: { key: string; id: string };
  let admin: string;
  let clock = 0;
  let seq = 0;
  let nextIp = 10;
  /** A fresh visitor address per call, unless a test wants one address to hit the limits. */
  const ip = (): string => `203.0.113.${(nextIp = nextIp >= 250 ? 10 : nextIp + 1)}`;
  const as = (who: { key: string }, path: string, options: Parameters<GenServer['call']>[1] = {}) => server.call(path, { key: who.key, ...options });
  const visit = (path: string, options: Parameters<GenServer['call']>[1] = {}) => server.call(path, { ip: ip(), ...options });
  const settings = (shares: Record<string, unknown>): void => {
    server.app.ctx.config.patch({ settings: { shares } });
  };

  /** A finished job written straight into the database with its file, as a generation leaves it. */
  const make = (owner: string, kind: JobKind, options: { state?: string; name?: string; hidden?: boolean; lyrics?: string; engine?: string; bytes?: number } = {}): string => {
    seq += 1;
    const prefix = { image: 'img_', cutout: 'cut_', '3d': 'a3d_', sound: 'snd_', music: 'mus_', video: 'vid_', avatar: 'avt_', voice: 'tts_', train: 'tr_', render: 'rnd_' }[kind];
    const id = `${prefix}${String(seq).padStart(4, '0')}sharetst`;
    const state = options.state ?? 'succeeded';
    const file = { image: 'image.png', cutout: 'image.png', '3d': 'mesh.npz', sound: 'audio.wav', music: 'audio.wav', video: 'video.mp4', avatar: 'speak.mp4', voice: 'speech.mp3', train: 'run.json', render: 'image.png' }[kind];
    const bytes = options.bytes ?? 1000;
    const params = {
      op: 'generate', spec: {}, lease: true, attempts: 1, result: { duration: 12.5 },
      public: { prompt: `SECRET-PROMPT-${seq}`, ...(options.lyrics ? { lyrics: options.lyrics } : {}), ...(options.engine ? { engine: options.engine } : {}) },
      meta: { ...(options.name ? { name: options.name } : {}), ...(options.hidden ? { hidden: true } : {}) },
      files: state === 'succeeded' ? [{ name: file, bytes }] : [],
    };
    server.app.ctx.db.run(
      'INSERT INTO jobs (id, kind, model, state, key_id, user_id, params, outputs, created_at, finished_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
      id, kind, kind, state, owner, null, JSON.stringify(params), JSON.stringify(state === 'succeeded' ? [file] : []), 1_700_000_000 + seq, 1_700_000_001 + seq,
    );
    if (state === 'succeeded') {
      const dir = join(server.app.ctx.paths.outputs, KIND_DIR[kind], id);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, file), Buffer.alloc(bytes, 7));
      if (kind === 'video') writeFileSync(join(dir, 'poster.jpg'), Buffer.alloc(64, 9));
    }
    return id;
  };
  const share = async (who: { key: string }, body: Record<string, unknown>) => {
    const made = await as(who, '/api/shares', { body });
    expect(made.status, made.text).toBe(201);
    return made.json as { share: { id: string; state: string; hint: string }; token: string; url: string; path: string };
  };
  const audited = (action: string, target: string): Record<string, unknown>[] =>
    server.app.ctx.db.all('SELECT * FROM audit_log WHERE action = ? AND target = ?', action, target) as Record<string, unknown>[];

  beforeAll(async () => {
    webDir = mkdtempSync(join(tmpdir(), 'moonpie-share-web-'));
    writeFileSync(join(webDir, 'index.html'), '<!doctype html><title>app</title>');
    writeFileSync(join(webDir, 'share.html'), '<!doctype html><title>shared</title>');
    server = await startGenServer({
      models: pictureModels(),
      workerPortBase: 9760,
      web: { dir: webDir },
      settings: { network: { trusted_proxies: ['127.0.0.1', '::1'], public_urls: ['https://pie.example.com'] } },
      extensions: (generators) => [sharesExtension({ generators, test: { now: () => Date.now() / 1000 + clock } })],
    });
    const a = server.createKey({ name: 'alice' });
    const b = server.createKey({ name: 'bob' });
    alice = { key: a.key, id: a.api_key.id };
    bob = { key: b.key, id: b.api_key.id };
    admin = server.createKey({ name: 'admin', scopes: ['admin'] }).key;
  }, 60_000);

  afterAll(async () => {
    await server?.close();
    rmSync(webDir, { recursive: true, force: true });
  });

  it('pure helpers: states and licence notes', () => {
    expect(shareStateOf({ enabled: true, revoked_at: null, expires_at: null }, 100)).toBe('active');
    expect(shareStateOf({ enabled: true, revoked_at: null, expires_at: 100 }, 100)).toBe('expired');
    expect(shareStateOf({ enabled: false, revoked_at: null, expires_at: 200 }, 100)).toBe('paused');
    expect(shareStateOf({ enabled: true, revoked_at: 50, expires_at: 200 }, 100)).toBe('revoked');
    expect(shareLicenceNote('music', 'levo')).toMatch(/personal/);
    expect(shareLicenceNote('music', 'ace')).toMatch(/free to share/);
    expect(shareLicenceNote('image', null)).toBeNull();
  });

  it('keeps link tokens and passcode tickets out of the request log', () => {
    const token = 'A'.repeat(43);
    expect(redactInboundToken(`/s/${token}`)).toBe('/s/[redacted]');
    expect(redactInboundToken(`/api/share/${token}`)).toBe('/api/share/[redacted]');
    expect(redactInboundToken(`/api/share/${token}/items/i_00/media?k=abc.def`)).toBe('/api/share/[redacted]/items/i_00/media?k=[redacted]');
    expect(redactInboundToken(`/api/share/${token}?x=1&k=abc.def&y=2`)).toBe('/api/share/[redacted]?x=1&k=[redacted]&y=2');
    expect(redactInboundToken('/api/shares/shr_abc')).toBe('/api/shares/shr_abc');
    expect(redactInboundToken('/studio/images')).toBe('/studio/images');
  });

  it('is off by default: no link can be made and every visitor address answers 404', async () => {
    expect(server.app.ctx.config.settings.shares.enabled).toBe(false);
    const id = make(alice.id, 'video');
    expect((await as(alice, '/api/shares/info')).json).toMatchObject({ enabled: false, can_enable: false, base_url: 'https://pie.example.com', default_expiry_days: 7 });
    expect((await as({ key: admin }, '/api/shares/info')).json).toMatchObject({ can_enable: true });
    const refused = await as(alice, '/api/shares', { body: { target_type: 'job', target_id: id } });
    expect(refused.status).toBe(409);
    expect(refused.json.error.message).toMatch(/switched off/);
    const token = 'A'.repeat(43);
    for (const path of [`/s/${token}`, `/api/share/${token}`, `/api/share/${token}/items/i_${'0'.repeat(20)}/thumb`]) expect((await visit(path)).status, path).toBe(404);
    expect((await visit(`/api/share/${token}/unlock`, { body: { passcode: 'x' } })).status).toBe(404);
  });

  it('makes a link whose token is shown once and stored only as a hash', async () => {
    settings({ enabled: true });
    const id = make(alice.id, 'video', { name: 'Night drive' });
    const made = await share(alice, { target_type: 'job', target_id: id });
    expect(made.token).toMatch(SHARE_TOKEN_RE);
    expect(made.url).toBe(`https://pie.example.com/s/${made.token}`);
    expect(made.share).toMatchObject({ state: 'active', title: 'Night drive', target_kind: 'video', has_passcode: false, allow_download: false, views: 0, hint: made.token.slice(-4) });
    const row = server.app.ctx.db.get('SELECT * FROM shares WHERE id = ?', made.share.id) as Record<string, unknown>;
    expect(row.token_hash).toBe(sha256Hex(made.token));
    expect(JSON.stringify(row)).not.toContain(made.token);
    // Seven days by default.
    expect(Number(row.expires_at) - Date.now() / 1000).toBeGreaterThan(6.9 * 86400);
    expect(Number(row.expires_at) - Date.now() / 1000).toBeLessThan(7.1 * 86400);
    // Nothing the owner can read back afterwards holds the token.
    const listed = await as(alice, '/api/shares');
    expect(listed.json.shares.map((s: { id: string }) => s.id)).toContain(made.share.id);
    expect(listed.text).not.toContain(made.token);
    expect((await as(alice, `/api/shares/${made.share.id}`)).text).not.toContain(made.token);
    expect(audited('share.create', made.share.id)).toHaveLength(1);
    expect(JSON.stringify(audited('share.create', made.share.id))).not.toContain(made.token);
  });

  it('shows a visitor the shared result and nothing that names the job, its maker or its prompt', async () => {
    const id = make(alice.id, 'video', { name: 'Harbour' });
    const made = await share(alice, { target_type: 'job', target_id: id });
    const page = await visit(`/s/${made.token}`);
    expect(page.status).toBe(200);
    expect(page.text).toContain('<title>shared</title>');
    expect(page.headers['x-robots-tag']).toBe('noindex, nofollow');
    expect(page.headers['referrer-policy']).toBe('no-referrer');
    const view = await visit(`/api/share/${made.token}`);
    expect(view.status, view.text).toBe(200);
    expect(view.headers['cache-control']).toBe('no-store');
    expect(view.json).toMatchObject({ object: 'shared', kind: 'job', title: 'Harbour', allow_download: false, truncated: false });
    expect(view.json.items).toHaveLength(1);
    const item = view.json.items[0];
    expect(item).toMatchObject({ media: 'video', kind: 'video', title: 'Harbour', duration_s: 12.5 });
    expect(item.id).toMatch(SHARE_ITEM_RE);
    for (const secret of [id, alice.id, 'alice', 'SECRET-PROMPT']) expect(view.text).not.toContain(secret);
    // One view counted, one audit entry, with the visitor's address and no actor.
    const after = (await as(alice, `/api/shares/${made.share.id}`)).json;
    expect(after.views).toBe(1);
    expect(after.last_viewed_at).toBeGreaterThan(0);
    const opens = audited('share.open', made.share.id);
    expect(opens).toHaveLength(1);
    expect(opens[0]).toMatchObject({ actor: 'anonymous' });
    expect(String(opens[0]?.ip)).toMatch(/^203\.0\.113\./);
  });

  it('serves only the fixed files of the shared item, with byte ranges, and downloads only when allowed', async () => {
    const id = make(alice.id, 'video', { bytes: 5000 });
    const other = make(alice.id, 'video');
    const made = await share(alice, { target_type: 'job', target_id: id });
    const second = await share(alice, { target_type: 'job', target_id: other });
    const item = (await visit(`/api/share/${made.token}`)).json.items[0].id as string;
    const otherItem = (await visit(`/api/share/${second.token}`)).json.items[0].id as string;
    const base = `/api/share/${made.token}/items/${item}`;
    const media = await visit(`${base}/media`);
    expect(media.status).toBe(200);
    expect(media.headers['content-type']).toBe('video/mp4');
    expect(media.raw.length).toBe(5000);
    expect(media.headers['content-disposition']).toMatch(/^inline/);
    const ranged = await visit(`${base}/media`, { headers: { range: 'bytes=100-199' } });
    expect(ranged.status).toBe(206);
    expect(ranged.raw.length).toBe(100);
    expect(ranged.headers['content-range']).toBe('bytes 100-199/5000');
    expect((await visit(`${base}/poster`)).status).toBe(200);
    // Not allowed: downloads, other file names, another link's item, the job's own routes.
    expect((await visit(`${base}/download`)).status).toBe(404);
    for (const what of ['result', 'files', 'inputs', 'glb', '..%2f..%2fconfig.json', 'cover', 'model']) expect((await visit(`${base}/${what}`)).status, what).toBe(404);
    expect((await visit(`/api/share/${made.token}/items/${otherItem}/media`)).status).toBe(404);
    expect((await visit(`/api/share/${made.token}/items/${id}/media`)).status).toBe(404);
    expect((await visit(`/v1/jobs/${id}/video`)).status).toBe(401);
    expect((await visit(`/v1/jobs/${id}/video?k=${made.token}`, { headers: { authorization: `Bearer ${made.token}` } })).status).toBe(401);
    // The owner allows downloads: the same file as an attachment, and it is audited.
    expect((await as(alice, `/api/shares/${made.share.id}`, { method: 'PATCH', body: { allow_download: true } })).json).toMatchObject({ allow_download: true });
    const download = await visit(`${base}/download`);
    expect(download.status).toBe(200);
    expect(download.headers['content-disposition']).toMatch(/^attachment/);
    expect(audited('share.download', made.share.id)).toHaveLength(1);
    // The server-wide switch wins over the link's own.
    settings({ allow_downloads: false });
    expect((await visit(`${base}/download`)).status).toBe(404);
    expect((await visit(`/api/share/${made.token}`)).json.allow_download).toBe(false);
    expect((await as(alice, '/api/shares', { body: { target_type: 'job', target_id: id, allow_download: true } })).status).toBe(422);
    settings({ allow_downloads: true });
  });

  it('never wakes a GPU model for a visitor: without a small copy the picture and the WAV master are served as they are', async () => {
    const count = (): number => Number((server.app.ctx.db.get('SELECT COUNT(*) AS n FROM jobs') as { n: number }).n);
    const picture = make(alice.id, 'image', { name: 'Still life' });
    const song = make(alice.id, 'music', { name: 'Hum', engine: 'ace' });
    const model = make(alice.id, '3d', { name: 'Vase' });
    const before = count();
    const one = await share(alice, { target_type: 'job', target_id: picture, allow_download: true });
    const item = (await visit(`/api/share/${one.token}`)).json.items[0];
    expect(item).toMatchObject({ media: 'image', has_thumb: true });
    for (const what of ['thumb', 'media', 'download']) {
      const file = await visit(`/api/share/${one.token}/items/${item.id}/${what}`);
      expect([what, file.status, file.headers['content-type']]).toEqual([what, 200, 'image/png']);
      expect(file.raw.length).toBe(1000);
    }
    const two = await share(alice, { target_type: 'job', target_id: song });
    const tune = (await visit(`/api/share/${two.token}`)).json.items[0];
    expect(tune).toMatchObject({ media: 'audio', has_thumb: false });
    expect((await visit(`/api/share/${two.token}/items/${tune.id}/thumb`)).status).toBe(404);
    // (`sound-post` is a CPU-only worker here, so the page gets an MP3 made by it; no GPU model is involved.)
    expect(server.pool.scheduler.model('sound-post')?.gpusPerReplica).toBe(0);
    const three = await share(alice, { target_type: 'job', target_id: model });
    const vase = (await visit(`/api/share/${three.token}`)).json.items[0];
    expect(vase).toMatchObject({ media: 'model', has_thumb: false });
    // Nothing above started a job: no GPU model was asked to load for a visitor.
    expect(count()).toBe(before);
    expect(server.pool.scheduler.cpuWorker('image')).toBeNull();
  });

  it('serves a generated picture through the same derived files the signed-in routes make', async () => {
    const created = await as(alice, '/v1/images/generations', { body: { prompt: 'a teapot', name: 'Teapot' } });
    expect(created.status, created.text).toBe(202);
    const id = (created.json.ids as string[])[0] as string;
    expect(await waitJob(server, alice.key, id, { timeoutMs: 40_000 })).toMatchObject({ state: 'succeeded' });
    const made = await share(alice, { target_type: 'job', target_id: id, allow_download: true });
    const view = (await visit(`/api/share/${made.token}`)).json;
    expect(view.items[0]).toMatchObject({ media: 'image', title: 'Teapot', has_thumb: true });
    const base = `/api/share/${made.token}/items/${view.items[0].id}`;
    const thumb = await visit(`${base}/thumb`);
    expect(thumb.status, thumb.text.slice(0, 200)).toBe(200);
    expect(thumb.headers['content-type']).toBe('image/jpeg');
    const download = await visit(`${base}/download`);
    expect(download.status).toBe(200);
    expect(download.raw.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
    expect(download.headers['content-type']).toBe('image/png');
  }, 60_000);

  it('exists only where the web UI is: not on the public-api or studio listeners', async () => {
    const made = await share(alice, { target_type: 'job', target_id: make(alice.id, 'video') });
    for (const port of [server.publicPort, server.studio.images, server.studio.video]) {
      expect((await visit(`/api/share/${made.token}`, { port })).status, String(port)).toBe(404);
      expect((await visit(`/s/${made.token}`, { port })).status, String(port)).toBe(404);
      expect((await server.call('/api/shares', { key: alice.key, port })).status, String(port)).toBe(404);
    }
    const profiles = (path: string): string[] => ['full', 'public-ui', 'public-api', 'studio:images'].filter((profile) => server.app.ctx.routes.forProfile(profile as never).some((def) => def.path === path));
    expect(profiles('/api/share/:token')).toEqual(['full', 'public-ui']);
    expect(profiles('/s/:token')).toEqual(['full', 'public-ui']);
  });

  it('only shares what the caller owns, only finished library results, and keeps other people out of the link', async () => {
    const hers = make(alice.id, 'image');
    expect((await as(bob, '/api/shares', { body: { target_type: 'job', target_id: hers } })).status).toBe(404);
    expect((await as(alice, '/api/shares', { body: { target_type: 'job', target_id: make(alice.id, 'image', { state: 'failed' }) } })).status).toBe(422);
    expect((await as(alice, '/api/shares', { body: { target_type: 'job', target_id: make(alice.id, 'image', { hidden: true }) } })).status).toBe(422);
    expect((await as(alice, '/api/shares', { body: { target_type: 'job', target_id: make(alice.id, 'voice') } })).status).toBe(422);
    expect((await as(alice, '/api/shares', { body: { target_type: 'job', target_id: 'img_doesnotexist' } })).status).toBe(404);
    expect((await as(alice, '/api/shares', { body: { target_type: 'job', target_id: hers, bogus: 1, expires_in_days: 0 } })).status).toBe(400);
    const made = await share(alice, { target_type: 'job', target_id: hers });
    for (const call of [
      as(bob, `/api/shares/${made.share.id}`),
      as(bob, `/api/shares/${made.share.id}`, { method: 'PATCH', body: { enabled: false } }),
      as(bob, `/api/shares/${made.share.id}/revoke`, { method: 'POST', body: {} }),
      as(bob, `/api/shares/${made.share.id}/rotate`, { method: 'POST', body: {} }),
      as(bob, `/api/shares/${made.share.id}`, { method: 'DELETE' }),
    ]) expect((await call).status).toBe(404);
    expect((await as(bob, '/api/shares')).json.shares).toEqual([]);
    // An admin sees everyone's with ?all=1 (and whose they are), and can end one.
    const all = (await as({ key: admin }, '/api/shares?all=1')).json.shares as { id: string; owner_label: string }[];
    expect(all.find((s) => s.id === made.share.id)).toMatchObject({ owner_label: 'alice' });
    expect((await as({ key: admin }, `/api/shares/${made.share.id}/revoke`, { method: 'POST', body: {} })).json).toMatchObject({ state: 'revoked' });
    // A key without a generator scope cannot use the routes at all.
    const chat = server.createKey({ name: 'chat only', scopes: ['llm'] }).key;
    expect((await server.call('/api/shares', { key: chat })).status).toBe(403);
    // An images-only key cannot share a video it could not open either.
    const narrow = server.createKey({ name: 'images only', scopes: ['images'] });
    expect((await server.call('/api/shares', { key: narrow.key, body: { target_type: 'job', target_id: make(narrow.api_key.id, 'video') } })).status).toBe(404);
  });

  it('ends at its expiry, within the limits the owner of the server set', async () => {
    const id = make(alice.id, 'video');
    expect((await as(alice, '/api/shares', { body: { target_type: 'job', target_id: id, expires_in_days: 91 } })).status).toBe(422);
    settings({ allow_never: false });
    expect((await as(alice, '/api/shares', { body: { target_type: 'job', target_id: id, expires_in_days: null } })).status).toBe(422);
    settings({ allow_never: true });
    const never = await share(alice, { target_type: 'job', target_id: id, expires_in_days: null });
    expect((await as(alice, `/api/shares/${never.share.id}`)).json.expires_at).toBeNull();
    const day = await share(alice, { target_type: 'job', target_id: id, expires_in_days: 1 });
    expect((await visit(`/api/share/${day.token}`)).status).toBe(200);
    clock = 86400 + 60;
    try {
      const ended = await visit(`/api/share/${day.token}`);
      expect(ended.status).toBe(404);
      expect((await visit(`/api/share/${day.token}/items/i_${'0'.repeat(20)}/media`)).status).toBe(404);
      expect((await as(alice, `/api/shares/${day.share.id}`)).json.state).toBe('expired');
      expect((await visit(`/api/share/${never.token}`)).status).toBe(200);
      // The owner can give it more time.
      expect((await as(alice, `/api/shares/${day.share.id}`, { method: 'PATCH', body: { expires_in_days: 2 } })).json.state).toBe('active');
      expect((await visit(`/api/share/${day.token}`)).status).toBe(200);
    } finally {
      clock = 0;
    }
  });

  it('asks for the passcode, hands out a ticket for the right one and locks after too many wrong ones', async () => {
    settings({ passcode_tries: 3 });
    const id = make(alice.id, 'video');
    const made = await share(alice, { target_type: 'job', target_id: id, passcode: 'moonlight' });
    expect(made.share).toMatchObject({ has_passcode: true });
    const row = server.app.ctx.db.get('SELECT passcode_hash FROM shares WHERE id = ?', made.share.id) as { passcode_hash: string };
    expect(row.passcode_hash).toMatch(/^scrypt\$/);
    const locked = await visit(`/api/share/${made.token}`);
    expect(locked.status).toBe(401);
    expect(locked.json).toMatchObject({ passcode_required: true, error: { code: 'unauthorized' } });
    expect(locked.text).not.toContain('video');
    const item = `i_${'0'.repeat(20)}`;
    expect((await visit(`/api/share/${made.token}/items/${item}/media`)).status).toBe(401);
    expect((await visit(`/api/share/${made.token}?k=nonsense.ticket`)).status).toBe(401);
    expect((await visit(`/api/share/${made.token}/unlock`, { body: {} })).status).toBe(400);
    const wrong = await visit(`/api/share/${made.token}/unlock`, { body: { passcode: 'sunlight' } });
    expect(wrong.status).toBe(401);
    expect(audited('share.passcode_failed', made.share.id)).toHaveLength(1);
    const right = await visit(`/api/share/${made.token}/unlock`, { body: { passcode: 'moonlight' } });
    expect(right.status, right.text).toBe(200);
    const ticket = right.json.ticket as string;
    const opened = await visit(`/api/share/${made.token}?k=${encodeURIComponent(ticket)}`);
    expect(opened.status).toBe(200);
    expect((await visit(`/api/share/${made.token}/items/${opened.json.items[0].id}/media?k=${encodeURIComponent(ticket)}`)).status).toBe(200);
    // A ticket is for one link only, and dies with the passcode it was given for.
    const second = await share(alice, { target_type: 'job', target_id: id, passcode: 'starlight' });
    expect((await visit(`/api/share/${second.token}?k=${encodeURIComponent(ticket)}`)).status).toBe(401);
    expect((await as(alice, `/api/shares/${made.share.id}`, { method: 'PATCH', body: { passcode: 'new-moon' } })).status).toBe(200);
    expect((await visit(`/api/share/${made.token}?k=${encodeURIComponent(ticket)}`)).status).toBe(401);
    expect(JSON.stringify(audited('share.update', made.share.id))).not.toContain('new-moon');
    // Three wrong tries from three different addresses lock the link, for the right passcode too.
    for (let i = 0; i < 3; i += 1) expect((await visit(`/api/share/${made.token}/unlock`, { body: { passcode: `guess-${i}` } })).status).toBe(401);
    const shut = await visit(`/api/share/${made.token}/unlock`, { body: { passcode: 'new-moon' } });
    expect(shut.status).toBe(429);
    expect(shut.json.error.code).toBe('locked_out');
    expect(Number(shut.headers['retry-after'])).toBeGreaterThan(0);
    // Removing the passcode opens the link again.
    expect((await as(alice, `/api/shares/${made.share.id}`, { method: 'PATCH', body: { passcode: null } })).json).toMatchObject({ has_passcode: false });
    expect((await visit(`/api/share/${made.token}`)).status).toBe(200);
    expect((await as(alice, '/api/shares', { body: { target_type: 'job', target_id: id, passcode: 'abc' } })).status).toBe(400);
    settings({ passcode_tries: 8 });
  }, 60_000);

  it('pauses, rotates and revokes: an ended link answers exactly like one that never existed', async () => {
    const id = make(alice.id, 'video');
    const made = await share(alice, { target_type: 'job', target_id: id });
    const never = await visit(`/api/share/${'B'.repeat(43)}`);
    expect(never.status).toBe(404);
    expect((await as(alice, `/api/shares/${made.share.id}`, { method: 'PATCH', body: { enabled: false } })).json).toMatchObject({ state: 'paused' });
    const paused = await visit(`/api/share/${made.token}`);
    expect([paused.status, paused.json]).toEqual([never.status, never.json]);
    expect((await as(alice, `/api/shares/${made.share.id}`, { method: 'PATCH', body: { enabled: true } })).json).toMatchObject({ state: 'active' });
    expect((await visit(`/api/share/${made.token}`)).status).toBe(200);
    const rotated = await as(alice, `/api/shares/${made.share.id}/rotate`, { method: 'POST', body: {} });
    expect(rotated.status).toBe(200);
    expect(rotated.json.token).not.toBe(made.token);
    expect((await visit(`/api/share/${made.token}`)).status).toBe(404);
    expect((await visit(`/api/share/${rotated.json.token}`)).status).toBe(200);
    const revoked = await as(alice, `/api/shares/${made.share.id}/revoke`, { method: 'POST', body: {} });
    expect(revoked.json).toMatchObject({ state: 'revoked', enabled: false });
    const gone = await visit(`/api/share/${rotated.json.token}`);
    expect([gone.status, gone.json]).toEqual([never.status, never.json]);
    // For good: it cannot be switched on, rotated or given more time.
    expect((await as(alice, `/api/shares/${made.share.id}`, { method: 'PATCH', body: { enabled: true } })).status).toBe(409);
    expect((await as(alice, `/api/shares/${made.share.id}/rotate`, { method: 'POST', body: {} })).status).toBe(409);
    for (const action of ['share.rotate', 'share.revoke']) expect(audited(action, made.share.id)).toHaveLength(1);
    expect((await as(alice, `/api/shares/${made.share.id}`, { method: 'DELETE' })).json).toMatchObject({ deleted: true });
    expect((await as(alice, `/api/shares/${made.share.id}`)).status).toBe(404);
  });

  it('stops working when the result is deleted or its maker is switched off', async () => {
    const id = make(alice.id, 'video');
    const made = await share(alice, { target_type: 'job', target_id: id });
    server.app.ctx.db.run('DELETE FROM jobs WHERE id = ?', id);
    expect((await visit(`/api/share/${made.token}`)).status).toBe(404);
    expect((await as(alice, `/api/shares/${made.share.id}`)).json.state).toBe('unavailable');
    const carol = server.createKey({ name: 'carol' });
    const hers = await share(carol, { target_type: 'job', target_id: make(carol.api_key.id, 'video') });
    expect((await visit(`/api/share/${hers.token}`)).status).toBe(200);
    server.app.ctx.db.run('UPDATE api_keys SET enabled = 0 WHERE id = ?', carol.api_key.id);
    expect((await visit(`/api/share/${hers.token}`)).status).toBe(404);
    // A key that only works from certain addresses cannot share: its results would leave those addresses.
    const fenced = server.createKey({ name: 'fenced', ip_allow: ['127.0.0.1/32'] });
    const refused = await server.call('/api/shares', { key: fenced.key, body: { target_type: 'job', target_id: make(fenced.api_key.id, 'video') } });
    expect(refused.status, refused.text).toBe(403);
    expect(refused.json.error.message).toMatch(/ip_allow/);
  });

  it('shares a collection as it is now: what is added shows up, what is removed is gone', async () => {
    const one = make(alice.id, 'video', { name: 'One' });
    const two = make(alice.id, 'music', { name: 'Two', lyrics: '[verse]\nflour dust in the lamp light', engine: 'ace' });
    const failed = make(alice.id, 'image', { state: 'failed' });
    const collection = await as(alice, '/v1/collections', { body: { name: 'Demo reel', ids: [one, two, failed] } });
    expect(collection.status, collection.text).toBeLessThan(300);
    const colId = collection.json.id as string;
    expect((await as(bob, '/api/shares', { body: { target_type: 'collection', target_id: colId } })).status).toBe(404);
    const made = await share(alice, { target_type: 'collection', target_id: colId });
    expect(made.share).toMatchObject({ title: 'Demo reel', target_type: 'collection' });
    const view = (await visit(`/api/share/${made.token}`)).json;
    expect(view).toMatchObject({ kind: 'collection', title: 'Demo reel' });
    expect(view.items.map((i: { title: string }) => i.title).sort()).toEqual(['One', 'Two']);
    const song = view.items.find((i: { title: string }) => i.title === 'Two');
    expect(song).toMatchObject({ media: 'audio', kind: 'music', lyrics: expect.stringContaining('flour dust'), licence_note: expect.stringContaining('ACE-Step') });
    // Something outside the collection is not reachable through its link.
    const outside = make(alice.id, 'video');
    const outsideShare = await share(alice, { target_type: 'job', target_id: outside });
    const outsideItem = (await visit(`/api/share/${outsideShare.token}`)).json.items[0].id;
    expect((await visit(`/api/share/${made.token}/items/${outsideItem}/media`)).status).toBe(404);
    await as(alice, `/v1/collections/${colId}/items`, { body: { ids: [outside] } });
    expect((await visit(`/api/share/${made.token}`)).json.items).toHaveLength(3);
    await as(alice, `/v1/collections/${colId}/items/remove`, { body: { ids: [one] } });
    expect((await visit(`/api/share/${made.token}`)).json.items.map((i: { title: string }) => i.title)).not.toContain('One');
    settings({ max_collection_items: 1 });
    expect((await visit(`/api/share/${made.token}`)).json).toMatchObject({ truncated: true, items: [expect.anything()] });
    settings({ max_collection_items: 200 });
    await as(alice, `/v1/collections/${colId}`, { method: 'DELETE' });
    expect((await visit(`/api/share/${made.token}`)).status).toBe(404);
  });

  it('rate-limits visitors per address, wrong links included, and caps links per owner', async () => {
    settings({ opens_per_min: 3, files_per_min: 2 });
    try {
      const made = await share(alice, { target_type: 'job', target_id: make(alice.id, 'video') });
      const item = (await visit(`/api/share/${made.token}`)).json.items[0].id as string;
      const guesser = '198.51.100.7';
      const statuses: number[] = [];
      for (let i = 0; i < 5; i += 1) statuses.push((await server.call(`/api/share/${String(i).repeat(43)}`, { ip: guesser })).status);
      expect(statuses).toEqual([404, 404, 404, 429, 429]);
      const limited = await server.call(`/api/share/${made.token}`, { ip: guesser });
      expect(limited.status).toBe(429);
      expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
      // Refused requests are not views and leave no audit entry.
      expect((await as(alice, `/api/shares/${made.share.id}`)).json.views).toBe(1);
      const greedy = '198.51.100.8';
      const files: number[] = [];
      for (let i = 0; i < 4; i += 1) files.push((await server.call(`/api/share/${made.token}/items/${item}/media`, { ip: greedy })).status);
      expect(files).toEqual([200, 200, 429, 429]);
      // Another address is not affected.
      expect((await visit(`/api/share/${made.token}`)).status).toBe(200);
    } finally {
      settings({ opens_per_min: 30, files_per_min: 600 });
    }
    const dave = server.createKey({ name: 'dave' });
    settings({ max_per_owner: 2 });
    const id = make(dave.api_key.id, 'video');
    const first = await share(dave, { target_type: 'job', target_id: id });
    await share(dave, { target_type: 'job', target_id: id });
    expect((await as(dave, '/api/shares', { body: { target_type: 'job', target_id: id } })).status).toBe(409);
    await as(dave, `/api/shares/${first.share.id}/revoke`, { method: 'POST', body: {} });
    await share(dave, { target_type: 'job', target_id: id });
    settings({ max_per_owner: 200 });
  });

  it('switching the feature off stops every link at once, and they come back with it', async () => {
    const made = await share(alice, { target_type: 'job', target_id: make(alice.id, 'video') });
    expect((await visit(`/api/share/${made.token}`)).status).toBe(200);
    settings({ enabled: false });
    expect((await visit(`/api/share/${made.token}`)).status).toBe(404);
    expect((await visit(`/s/${made.token}`)).status).toBe(404);
    // The owner can still see and end links while it is off.
    expect((await as(alice, `/api/shares/${made.share.id}`)).status).toBe(200);
    settings({ enabled: true });
    expect((await visit(`/api/share/${made.token}`)).status).toBe(200);
  });
});

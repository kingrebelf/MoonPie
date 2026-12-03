/**
 * Mock of the model download routes (`apps/server/src/admin/model-download-routes.ts`): a download walks
 * `queued → downloading → verifying → done` on a timer, with the server's refusals (host not on the allow-list,
 * http, credentials, a bad file name, an existing file, not enough disk) and its checksum route.
 */
import type { Config, ModelChecksum, ModelDownload, ModelDownloadList } from '../types';
import { err, json, sse } from './router';
import type { Router } from './router';
import { recordAudit } from './state';

interface Job extends ModelDownload {
  /** Wall-clock ms when bytes last moved, and the simulated speed. */
  tick: number;
  rate: number;
  fail?: string;
  register?: Record<string, unknown>;
}

const GIB = 1024 ** 3;
const AT_REST = new Set(['done', 'failed', 'cancelled', 'interrupted']);
const SEED_FILES = new Set(['Qwen3.8-27B-Q4_K_M.gguf', 'Qwen3.8-27B-OBLITERATED-Q4_K_M.gguf']);

function hexOf(seed: string): string {
  let h = 2166136261;
  let out = '';
  for (let i = 0; i < 64; i++) {
    h = Math.imul(h ^ (seed.charCodeAt(i % seed.length) + i), 16777619) >>> 0;
    out += (h & 15).toString(16);
  }
  return out;
}

const hostAllowed = (host: string, list: readonly string[]): boolean => list.some((entry) => (entry.startsWith('*.') ? host.endsWith(entry.slice(1)) : host === entry));

export function registerModelDownloads(router: Router, deps: { config: () => Config; now: () => number; empty: boolean; register: (model: Record<string, unknown>) => string | null }): { get: (id: string) => ModelDownload | undefined } {
  const jobs: Job[] = [];
  const files = new Set(deps.empty ? [] : SEED_FILES);
  let serial = 0;

  const view = (job: Job): ModelDownload => {
    const { tick: _t, rate: _r, fail: _f, register: _g, ...download } = job;
    return download;
  };
  const running = (): number => jobs.filter((j) => j.state === 'downloading' || j.state === 'verifying').length;
  const finish = (job: Job, state: 'done' | 'failed' | 'cancelled', error: string | null): void => {
    job.state = state;
    job.error = error;
    job.finished_at = deps.now();
    job.speed_bps = 0;
    job.eta_s = null;
    job.resumable = state !== 'done';
    job.partial_bytes = state === 'done' ? 0 : job.bytes;
    if (state === 'done') {
      files.add(job.filename);
      job.sha256 = job.expected_sha256 ?? hexOf(job.filename);
      if (job.register) job.registered = deps.register({ ...job.register, type: 'llama-server', gguf: job.path });
    }
    recordAudit(`model.download_${state}`, job.filename, { id: job.id, bytes: job.bytes, registered: job.registered, error });
  };
  /** Move every download to where the clock says it is. */
  const advance = (): void => {
    const nowMs = Date.now();
    for (const job of jobs) {
      if (job.state === 'downloading') {
        const total = job.total ?? 0;
        if (job.fail && job.bytes >= total * 0.35) {
          finish(job, 'failed', job.fail);
          continue;
        }
        job.bytes = Math.min(total, job.bytes + Math.round(((nowMs - job.tick) / 1000) * job.rate));
        job.tick = nowMs;
        job.speed_bps = job.rate;
        job.eta_s = Math.max(0, Math.round((total - job.bytes) / job.rate));
        if (job.bytes >= total) {
          job.state = 'verifying';
          job.speed_bps = 0;
          job.eta_s = null;
        }
      } else if (job.state === 'verifying' && nowMs - job.tick > 900) {
        if (job.expected_sha256 && job.expected_sha256.startsWith('0000')) {
          job.sha256 = hexOf(job.filename);
          finish(job, 'failed', `sha256 mismatch: expected ${job.expected_sha256}, the file has ${job.sha256}; it was removed`);
          job.bytes = 0;
          job.partial_bytes = 0;
        } else finish(job, 'done', null);
      }
    }
    const limit = deps.config().settings.models.max_concurrent_downloads;
    let position = 0;
    for (const job of jobs) {
      if (job.state !== 'queued') continue;
      if (running() < limit) {
        job.state = 'downloading';
        job.started_at = deps.now();
        job.tick = nowMs;
        job.queue_position = null;
      } else job.queue_position = ++position;
    }
  };
  const one = (id: string): Job | undefined => jobs.find((j) => j.id === id);

  router.get('/api/models/downloads', () => {
    advance();
    return json({ downloads: jobs.map(view), hf_token_configured: false } satisfies ModelDownloadList);
  });
  router.post('/api/models/downloads', (ctx) => {
    const body = ctx.body;
    const raw = typeof body['url'] === 'string' ? body['url'] : '';
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      return err(400, 'invalid_request', 'url: not a URL');
    }
    const settings = deps.config().settings.models;
    if (url.protocol !== 'https:') return err(400, 'invalid_request', 'url: only https URLs can be downloaded');
    if (url.username || url.password) return err(400, 'invalid_request', 'url: URLs with credentials are not allowed');
    if (!hostAllowed(url.hostname, settings.download_hosts)) return err(400, 'invalid_request', `url: ${url.hostname} is not on the download allow-list (settings.models.download_hosts)`);
    const filename = typeof body['filename'] === 'string' && body['filename'] ? body['filename'] : decodeURIComponent(url.pathname.split('/').pop() ?? '');
    if (!/^[A-Za-z0-9._-]+\.gguf$/.test(filename)) return err(400, 'invalid_request', 'filename: letters, digits, dot, dash and underscore, ending .gguf');
    if (files.has(filename) && body['overwrite'] !== true) return err(409, 'conflict', `filename: ${filename} already exists (send overwrite: true to replace it)`);
    if (jobs.some((j) => j.filename === filename && !AT_REST.has(j.state))) return err(409, 'conflict', `filename: ${filename} is already being downloaded`);
    const sha = typeof body['sha256'] === 'string' ? body['sha256'].toLowerCase() : null;
    if (sha !== null && !/^[0-9a-f]{64}$/.test(sha)) return err(400, 'invalid_request', 'sha256: 64 hex characters');
    const register = typeof body['register'] === 'object' && body['register'] !== null ? (body['register'] as Record<string, unknown>) : undefined;
    if (register && deps.config().models.llm.some((m) => m.id === register['id'])) return err(409, 'conflict', `register.id: a model named ${String(register['id'])} already exists`);
    // The size a real server would learn from the first answer; a name with "huge" does not fit the disk.
    const huge = /huge/i.test(filename);
    const total = huge ? 900 * GIB : Math.round((2.5 + (filename.length % 7) * 0.9) * GIB);
    const job: Job = {
      id: `dl_${(++serial).toString(36).padStart(4, '0')}${hexOf(filename).slice(0, 6)}`, state: 'queued', url: url.href, filename, path: `/home/moonpie/moonpie-data/models/llm/${filename}`,
      bytes: 0, total, speed_bps: 0, eta_s: null, resumed_from: 0, queue_position: null, expected_sha256: sha, sha256: null, registered: null, error: null,
      created_at: deps.now(), started_at: null, finished_at: null, created_by: 'user:usr_owner', resumable: false, partial_bytes: 0,
      tick: Date.now(), rate: total / 9,
      ...(huge ? { fail: `not enough disk space: the file needs ${total} more bytes and ${settings.disk_reserve_mb} MiB must stay free (settings.models.disk_reserve_mb)` } : {}),
      ...(register ? { register } : {}),
    };
    if (huge) job.rate = total / 4;
    jobs.unshift(job);
    recordAudit('model.download', filename, { id: job.id, host: url.hostname, sha256_given: sha !== null });
    advance();
    return json(view(job), 202);
  });
  router.get('/api/models/downloads/:id', (ctx) => {
    advance();
    const job = one(ctx.params['id'] ?? '');
    return job ? json(view(job)) : err(404, 'not_found', `no download ${ctx.params['id'] ?? ''}`);
  });
  router.get('/api/models/downloads/:id/events', (ctx) => {
    const id = ctx.params['id'] ?? '';
    if (!one(id)) return err(404, 'not_found', `no download ${id}`);
    return sse(ctx, async (sink) => {
      for (;;) {
        advance();
        const job = one(id);
        if (!job) break;
        sink.send(view(job), 'progress');
        if (AT_REST.has(job.state)) {
          sink.send(view(job), 'done');
          break;
        }
        await sink.sleep(250);
        if (sink.closed) return;
      }
      sink.close();
    });
  });
  router.post('/api/models/downloads/:id/resume', (ctx) => {
    advance();
    const job = one(ctx.params['id'] ?? '');
    if (!job) return err(404, 'not_found', `no download ${ctx.params['id'] ?? ''}`);
    if (!job.resumable) return err(409, 'conflict', `download ${job.id} is ${job.state}; only an interrupted, failed or cancelled one can be resumed`);
    Object.assign(job, { state: 'queued', error: null, finished_at: null, resumed_from: job.partial_bytes, bytes: job.partial_bytes, resumable: false, tick: Date.now() });
    delete job.fail;
    recordAudit('model.download_resume', job.filename, { id: job.id });
    advance();
    return json(view(job), 202);
  });
  router.delete('/api/models/downloads/:id', (ctx) => {
    advance();
    const job = one(ctx.params['id'] ?? '');
    if (!job) return err(404, 'not_found', `no download ${ctx.params['id'] ?? ''}`);
    if (AT_REST.has(job.state)) {
      jobs.splice(jobs.indexOf(job), 1);
      recordAudit('model.download_forget', job.filename, { id: job.id });
      return json(view(job));
    }
    const keep = ctx.query.get('keep_part') === '1';
    finish(job, 'cancelled', null);
    if (!keep) Object.assign(job, { bytes: 0, partial_bytes: 0 });
    recordAudit('model.download_cancel', job.filename, { id: job.id, keep_part: keep });
    return json(view(job));
  });
  router.post('/api/models/:id/checksum', (ctx) => {
    const id = ctx.params['id'] ?? '';
    const model = deps.config().models.llm.find((m) => m.id === id);
    if (!model) return err(404, 'model_not_found', `no model named ${id}`);
    if (model.type !== 'llama-server') return err(400, 'invalid_request', `${id} is an external model: it has no file on this server`);
    const expected = typeof ctx.body['sha256'] === 'string' ? ctx.body['sha256'].toLowerCase() : null;
    if (expected !== null && !/^[0-9a-f]{64}$/.test(expected)) return err(400, 'invalid_request', 'sha256: 64 hex characters');
    const sha256 = hexOf(model.gguf.split('/').pop() ?? id);
    recordAudit('model.checksum', id, { matches: expected === null ? null : expected === sha256 });
    return json({ id, file: model.gguf, size: Math.round(16.82 * GIB), sha256, matches: expected === null ? null : expected === sha256 } satisfies ModelChecksum);
  });
  return {
    get: (id) => {
      advance();
      const job = one(id);
      return job ? view(job) : undefined;
    },
  };
}

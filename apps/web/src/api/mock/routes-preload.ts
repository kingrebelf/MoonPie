/**
 * Mock model memory and preloading (`/api/preload/*`), for a host like the real one: 251 GiB of RAM, the default LLM
 * on an HDD (pinned), the other LLM and the generators on the SSD, one model warming. The config section `preload`
 * lives here too (`preloadStore`), so `PATCH /api/settings` (routes-admin) and these routes edit the same object.
 * Who may call what is decided in `index.ts`: `monitor:read` to look, `admin` to act.
 */
import { PreloadConfigSchema } from '../types';
import type {
  PreloadConfig, PreloadFile, PreloadLoadTime, PreloadMode, PreloadModeSetting, PreloadModelStatus, PreloadPlan, PreloadPlanEntry, PreloadRam, PreloadState, PreloadStatus,
} from '../types';
import { err, json, notFound } from './router';
import type { Ctx, MockFlags, Router } from './router';
import { worldSeconds } from './routes-auth';
import { recordAudit } from './state';

const GB = 1e9;
const MIB = 1024 * 1024;
const TOTAL_MB = 251 * 1024;
const HOME = '/home/moonpie';

interface Disk { device: string; mount: string; rotational: boolean; read_mb_s: number }
const HDD: Disk = { device: 'sda', mount: '/mnt/hdd', rotational: true, read_mb_s: 170 };
const SSD: Disk = { device: 'nvme0n1', mount: '/', rotational: false, read_mb_s: 1100 };

interface MockModel {
  id: string;
  label: string;
  kind: string;
  rank: number;
  pin_supported: boolean;
  disk: Disk;
  files: { path: string; size: number }[];
  /** Bytes in the page cache (the model's own files). */
  cached: number;
  pinned: boolean;
  state: PreloadState;
  done: number;
  started_at: number | null;
  last_warmed_at: number | null;
  last_error: string | null;
  last_used_at: number | null;
  running: boolean;
}

const sizeOf = (m: MockModel): number => m.files.reduce((a, f) => a + f.size, 0);

function seedModels(now: number): MockModel[] {
  const m = (id: string, label: string, kind: string, rank: number, disk: Disk, files: [string, number][], over: Partial<MockModel> = {}): MockModel => ({
    id, label, kind, rank, pin_supported: kind === 'llm', disk, files: files.map(([path, size]) => ({ path, size })), cached: 0, pinned: false, state: 'idle', done: 0, started_at: null,
    last_warmed_at: null, last_error: null, last_used_at: null, running: false, ...over,
  });
  const llmDir = `${HDD.mount}/models/llm`;
  const models = [
    m('qwen3.8-27b', 'Qwen3.8 27B', 'llm', 1, HDD, [[`${llmDir}/Qwen3.8-27B-Q4_K_M.gguf`, 19.0 * GB], [`${llmDir}/Qwen3.8-27B-mmproj-f16.gguf`, 0.9 * GB], [`${llmDir}/mtp-Qwen3.8-27B-Q4_0.gguf`, 1.6 * GB]], { pinned: true, state: 'done', last_warmed_at: now - 3 * 3600, last_used_at: now - 40, running: true }),
    m('qwen3.8-27b-uncensored', 'Qwen3.8 27B uncensored', 'llm', 2, SSD, [[`${HOME}/models/llm/Qwen3.8-27B-OBLITERATED-Q4_K_M.gguf`, 17.5 * GB]], { state: 'done', last_warmed_at: now - 52 * 60, last_used_at: now - 6 * 3600 }),
    m('image', 'FLUX.2 Klein 4B', 'image', 3, SSD, [[`${HOME}/models/hf/hub/models--black-forest-labs--FLUX.2-klein-4B/transformer/diffusion_pytorch_model.safetensors`, 7.75 * GB], [`${HOME}/models/hf/hub/models--black-forest-labs--FLUX.2-klein-4B/text_encoder/model.safetensors`, 7.75 * GB]], { state: 'done', last_warmed_at: now - 20 * 60, last_used_at: now - 300, running: true }),
    m('3d', 'TRELLIS.2', '3d', 4, SSD, [[`${HOME}/runtime/models/trellis2/ckpts/ss_flow_img_dit_1_3B_64_bf16.safetensors`, 2.64 * GB], [`${HOME}/runtime/models/trellis2/ckpts/slat_flow_img_dit_L_64_bf16.safetensors`, 13.36 * GB]], { state: 'done', last_warmed_at: now - 4 * 3600, last_used_at: now - 3 * 3600 }),
    m('video', 'Wan 2.2 VACE-Fun A14B', 'video', 5, SSD, [[`${HOME}/runtime/models/video-source/Wan2.2-VACE-Fun-A14B/high_noise_model/diffusion_pytorch_model_fp8.safetensors`, 14.3 * GB], [`${HOME}/runtime/models/video-source/Wan2.2-VACE-Fun-A14B/low_noise_model/diffusion_pytorch_model_fp8.safetensors`, 14.3 * GB], [`${HOME}/runtime/models/video-source/Wan2.2-VACE-Fun-A14B/models_t5_umt5-xxl-enc-bf16.pth`, 11.4 * GB], [`${HOME}/runtime/models/video-source/Wan2.2-VACE-Fun-A14B/Wan2.1_VAE.pth`, 3.9 * GB]], { state: 'warming', started_at: now - 48, last_used_at: now - 26 * 3600 }),
    m('sound', 'MOSS-SoundEffect', 'sound', 6, SSD, [[`${HOME}/models/hf/hub/models--OpenMOSS--MOSS-SoundEffect/model.safetensors`, 11.0 * GB]], { last_used_at: now - 2 * 86_400 }),
    m('voice', 'Voice (TTS)', 'voice', 7, SSD, [[`${HOME}/models/hf/hub/models--voice/model.safetensors`, 2.0 * GB]], { last_used_at: now - 5 * 86_400 }),
    m('cutout', 'Cutout (background removal)', 'cutout', 8, SSD, [[`${HOME}/models/hf/hub/models--cutout/model.safetensors`, 0.4 * GB]], { state: 'done', last_warmed_at: now - 20 * 60, last_used_at: now - 900 }),
  ];
  const at = (id: string): MockModel => models.find((x) => x.id === id) as MockModel;
  at('qwen3.8-27b').cached = sizeOf(at('qwen3.8-27b'));
  at('qwen3.8-27b-uncensored').cached = 0.87 * sizeOf(at('qwen3.8-27b-uncensored'));
  at('image').cached = sizeOf(at('image'));
  at('3d').cached = 0.64 * sizeOf(at('3d'));
  const video = at('video');
  video.done = 0.42 * sizeOf(video);
  video.cached = video.done;
  at('sound').cached = 0.12 * sizeOf(at('sound'));
  at('cutout').cached = sizeOf(at('cutout'));
  return models;
}

function seedConfig(): PreloadConfig {
  return PreloadConfigSchema.parse({
    enabled: true,
    default_mode: 'off',
    models: { 'qwen3.8-27b': { mode: 'pin' }, 'qwen3.8-27b-uncensored': { mode: 'warm' }, image: { mode: 'warm' }, '3d': { mode: 'warm' }, video: { mode: 'warm' }, cutout: { mode: 'warm' } },
    order: ['qwen3.8-27b', 'qwen3.8-27b-uncensored', 'image', '3d', 'video'],
    throttle: { device_mb_per_s: { '/mnt/hdd': 150 }, exclusive_paths: ['/mnt/hdd'] },
  });
}

/** The `preload` config section, shared with `PATCH /api/settings` in routes-admin. */
export const preloadStore: { config: PreloadConfig } = { config: seedConfig() };

/** Validate a `preload` patch merged onto the current section: the new section, or `config.preload.x: reason` issues. */
export function mergePreload(merged: unknown): { ok: true; config: PreloadConfig } | { ok: false; issues: string[] } {
  const r = PreloadConfigSchema.safeParse(merged ?? {});
  if (r.success) return { ok: true, config: r.data };
  return { ok: false, issues: r.error.issues.map((i) => `preload.${i.path.join('.')}: ${i.message}`) };
}

export function registerPreload(router: Router, world: unknown, flags: MockFlags): void {
  const now = (): number => worldSeconds(world);
  preloadStore.config = seedConfig();
  const models: MockModel[] = flags.empty ? [] : seedModels(now());
  const events: { time: number; message: string }[] = flags.empty ? [] : [
    { time: now() - 18 * 60, message: 'Started warming video (Wan 2.2 VACE-Fun A14B): 43.9 GB from / at up to 400 MB/s.' },
    { time: now() - 52 * 60, message: 'Released the pinned copy of qwen3.8-27b-uncensored (17.5 GB): the video worker needed 62 GB of host RAM. It is kept warm instead.' },
    { time: now() - 3 * 3600, message: 'Pinned qwen3.8-27b (21.5 GB) in /dev/shm/moonpie-preload; loads read the copy.' },
    { time: now() - 3 * 3600 - 300, message: 'Removed a stale pinned copy of an older Qwen3.8-27B-Q4_K_M.gguf (size changed on disk).' },
  ];
  const loadTimes: PreloadLoadTime[] = flags.empty ? [] : [
    { time: now() - 40 * 60, model: 'qwen3.8-27b', seconds: 15.8, cached_pct: 100, source: 'pinned', ok: true },
    { time: now() - 95 * 60, model: 'image', seconds: 12.4, cached_pct: 100, source: 'warm', ok: true },
    { time: now() - 3 * 3600 - 600, model: '3d', seconds: 21.7, cached_pct: 64, source: 'partial', ok: true },
    { time: now() - 6 * 3600, model: 'qwen3.8-27b-uncensored', seconds: 14.9, cached_pct: 97, source: 'warm', ok: true },
    { time: now() - 26 * 3600, model: 'video', seconds: 61.2, cached_pct: 3, source: 'cold', ok: true },
    { time: now() - 30 * 3600, model: 'qwen3.8-27b', seconds: 131.4, cached_pct: 0, source: 'cold', ok: true },
  ];
  let last = Date.now();
  const cfg = (): PreloadConfig => preloadStore.config;
  const setting = (m: MockModel): PreloadModeSetting => cfg().models[m.id]?.mode ?? 'default';
  const modeOf = (m: MockModel): PreloadMode => {
    const s = setting(m);
    const mode = s === 'default' ? cfg().default_mode : s;
    return mode === 'pin' && !m.pin_supported ? 'warm' : mode;
  };
  const rateOf = (m: MockModel): number => Math.min(cfg().throttle.mb_per_s, cfg().throttle.device_mb_per_s[m.disk.mount] ?? Infinity, m.disk.read_mb_s);
  const active = (): MockModel | undefined => models.find((m) => m.state === 'warming' || m.state === 'pinning');

  /** Move the one read stream on by the time since the last request; start the next queued model when it finishes. */
  const advance = (): void => {
    const nowMs = Date.now();
    let dt = Math.min(30, (nowMs - last) / 1000);
    last = nowMs;
    if (!cfg().enabled) return;
    while (dt > 0) {
      let m = active();
      if (!m) {
        m = models.filter((x) => x.state === 'queued').sort((a, b) => a.rank - b.rank)[0];
        if (!m) return;
        m.state = modeOf(m) === 'pin' ? 'pinning' : 'warming';
        m.done = m.state === 'warming' ? m.cached : 0;
        m.started_at = now();
      }
      const total = sizeOf(m);
      const step = rateOf(m) * 1e6 * dt;
      const need = total - m.done;
      if (step < need) {
        m.done += step;
        if (m.state === 'warming') m.cached = Math.max(m.cached, m.done);
        return;
      }
      dt -= need / (rateOf(m) * 1e6);
      m.done = total;
      m.cached = total;
      if (m.state === 'pinning') m.pinned = true;
      m.state = 'done';
      m.started_at = null;
      m.last_warmed_at = now();
      events.unshift({ time: now(), message: `${m.pinned ? 'Pinned' : 'Warmed'} ${m.id} (${(total / GB).toFixed(1)} GB).` });
    }
  };

  const queue = (m: MockModel): void => {
    if (m.state === 'warming' || m.state === 'pinning' || m.state === 'queued') return;
    m.state = 'queued';
    m.done = 0;
    m.last_error = null;
  };
  /** After a mode change: release a pin that is no longer wanted, queue work the new mode needs. */
  const settle = (m: MockModel, run: boolean): void => {
    const mode = modeOf(m);
    if (mode !== 'pin' && m.pinned) {
      m.pinned = false;
      events.unshift({ time: now(), message: `Removed the pinned copy of ${m.id}: its mode is now ${mode}.` });
    }
    if (mode === 'off') {
      if (m.state === 'queued' || m.state === 'warming' || m.state === 'pinning') m.state = 'cancelled';
      return;
    }
    const needs = mode === 'pin' ? !m.pinned : m.cached < sizeOf(m) * 0.95;
    if (needs && run) queue(m);
  };

  const ram = (): PreloadRam => {
    const pinnedB = models.filter((m) => m.pinned).reduce((a, m) => a + sizeOf(m), 0);
    // A pinned model reads its tmpfs copy: the page cache of its disk files is not counted again.
    const cacheB = models.filter((m) => !m.pinned).reduce((a, m) => a + m.cached, 0);
    const processes = flags.empty ? 2400 : 61_800;
    const kv = flags.empty ? 0 : 8192;
    const otherUsed = 9200;
    const pinned = pinnedB / MIB;
    const modelCache = Math.max(0, cacheB) / MIB;
    const fixed = processes + kv + otherUsed + pinned + modelCache;
    const otherCache = Math.max(0, Math.min(23_500, TOTAL_MB - fixed - 2048));
    const free = Math.max(0, TOTAL_MB - fixed - otherCache);
    const floor = Math.max(cfg().floor.min_free_mb, (TOTAL_MB * cfg().floor.min_free_pct) / 100);
    const reserve = 4096;
    const headroom = cfg().process_headroom_mb ?? (flags.empty ? 0 : 62_000);
    const available = free + otherCache + modelCache;
    const budget = TOTAL_MB - processes - kv - otherUsed - floor - reserve - headroom;
    return {
      total_mb: TOTAL_MB, available_mb: Math.round(available), free_mb: Math.round(free), processes_mb: processes, kv_cache_mb: kv, pinned_mb: Math.round(pinned),
      model_cache_mb: Math.round(modelCache), other_cache_mb: Math.round(otherCache), other_used_mb: otherUsed, floor_mb: Math.round(floor), reserve_mb: reserve, headroom_mb: headroom,
      pinnable_mb: Math.max(0, Math.round(budget - pinned)), tmpfs_free_mb: Math.round(TOTAL_MB / 2 - pinned),
    };
  };

  const fileOf = (m: MockModel, f: { path: string; size: number }, share: number): PreloadFile => ({
    path: f.path, size_bytes: f.size, cached_bytes: Math.round(f.size * share), device: m.disk.device, mount: m.disk.mount, rotational: m.disk.rotational,
    pinned_path: m.pinned ? `${cfg().pin.dir}/${m.id}/${f.path.split('/').pop() ?? ''}` : null,
  });
  const view = (m: MockModel): PreloadModelStatus => {
    const size = sizeOf(m);
    const share = size ? Math.min(1, m.cached / size) : 0;
    const working = m.state === 'warming' || m.state === 'pinning';
    const rate = rateOf(m);
    const current = working ? m.files.find((_, i) => m.files.slice(0, i + 1).reduce((a, f) => a + f.size, 0) > m.done) ?? null : null;
    return {
      id: m.id, label: m.label, kind: m.kind, setting: setting(m), mode: modeOf(m), pin_supported: m.pin_supported, rank: m.rank, size_bytes: size,
      cached_bytes: Math.round(m.cached), cached_pct: Math.round(share * 1000) / 10, pinned: m.pinned, pinned_bytes: m.pinned ? size : 0, state: m.state,
      progress: working ? { done_bytes: Math.round(m.done), total_bytes: size, file: current?.path ?? null, mb_per_s: rate, eta_s: Math.round((size - m.done) / (rate * 1e6)), started_at: m.started_at ?? now() } : null,
      last_warmed_at: m.last_warmed_at, last_error: m.last_error, disk: { device: m.disk.device, mount: m.disk.mount, rotational: m.disk.rotational },
      est_load_s: { cold: Math.round((size / (m.disk.read_mb_s * 1e6)) * 10) / 10 + 4, warm: Math.round((size / (cfg().ram_read_mb_per_s * 1e6)) * 10) / 10 + 2 },
      loading: false, running: m.running, last_used_at: m.last_used_at, files: m.files.map((f) => fileOf(m, f, m.pinned ? 1 : share)),
    };
  };
  const status = (): PreloadStatus => {
    advance();
    const r = ram();
    return {
      enabled: cfg().enabled, default_mode: cfg().default_mode, time: now(), ram: r, psi: { some_avg10: 0.4, full_avg10: 0 },
      paused_reason: !cfg().enabled ? null : r.free_mb + r.other_cache_mb < r.floor_mb ? `Free RAM is at the floor (${Math.round(r.floor_mb / 1024)} GB): warming waits.` : null,
      pin_dir: cfg().pin.dir, pin_dir_ok: true, pin_dir_problem: null,
      models: models.map(view), load_times: loadTimes, events: events.slice(0, 20),
    };
  };

  /** The planner: in priority order, pin LLMs while the pin budget lasts, keep the rest warm while RAM lasts. */
  const plan = (): PreloadPlan => {
    const r = ram();
    const budget = r.total_mb - r.processes_mb - r.kv_cache_mb - r.other_used_mb - r.floor_mb - r.reserve_mb - r.headroom_mb;
    let left = budget;
    let pinnedMb = 0;
    let warmMb = 0;
    const entries: PreloadPlanEntry[] = [...models].sort((a, b) => a.rank - b.rank).map((m) => {
      const mb = sizeOf(m) / MIB;
      const base = { id: m.id, label: m.label, kind: m.kind, rank: m.rank, size_mb: Math.round(mb), current: modeOf(m) };
      const gbText = (v: number): string => `${(v / 1024).toFixed(1)} GB`;
      if (mb > left) return { ...base, proposed: 'off' as const, reason: `Does not fit: needs ${gbText(mb)}, ${gbText(Math.max(0, left))} of the budget is left after the models ranked above it.` };
      left -= mb;
      if (m.pin_supported && m.rank <= 2) {
        pinnedMb += mb;
        return { ...base, proposed: 'pin' as const, reason: m.disk.rotational ? `Rank ${m.rank}, on an HDD (${m.disk.device}): a cold load takes about ${Math.round(sizeOf(m) / (m.disk.read_mb_s * 1e6))} s. Pinned, it loads in about ${Math.round(sizeOf(m) / (cfg().ram_read_mb_per_s * 1e6))} s.` : `Rank ${m.rank}, a llama-server model: a pinned copy cannot be evicted.` };
      }
      warmMb += mb;
      return { ...base, proposed: 'warm' as const, reason: m.pin_supported ? `Fits; kept warm so the pin budget stays with the models ranked above it.` : `Fits in the page cache (${gbText(mb)}); its worker reads its own files, so it cannot be pinned.` };
    });
    return { entries, totals: { pinned_mb: Math.round(pinnedMb), warm_mb: Math.round(warmMb), pin_budget_mb: Math.round(budget), warm_budget_mb: Math.round(budget - pinnedMb), total_mb: r.total_mb, floor_mb: r.floor_mb, headroom_mb: r.headroom_mb, used_mb: Math.round(pinnedMb + warmMb) } };
  };

  const setMode = (m: MockModel, mode: PreloadModeSetting): void => {
    const next = { ...cfg().models };
    if (mode === 'default') delete next[m.id];
    else next[m.id] = { ...(next[m.id] ?? {}), mode };
    preloadStore.config = { ...cfg(), models: next };
  };
  const known = (ctx: Ctx): MockModel | Response => models.find((m) => m.id === ctx.params['id']) ?? notFound(`no model named ${ctx.params['id'] ?? ''}`);
  const MODES = ['default', 'off', 'warm', 'pin'];

  router.get('/api/preload', () => json(status()));
  router.post('/api/preload/plan', () => {
    advance();
    return json(plan());
  });
  router.post('/api/preload/apply', (ctx) => {
    advance();
    const modes = ctx.body['modes'];
    if (typeof modes !== 'object' || modes === null || Array.isArray(modes)) return err(400, 'invalid_request', 'modes: expected an object of model id to mode', undefined, 'modes');
    const entries = Object.entries(modes as Record<string, unknown>);
    for (const [id, mode] of entries) {
      const m = models.find((x) => x.id === id);
      if (!m) return err(404, 'not_found', `no model named ${id}`);
      if (typeof mode !== 'string' || !MODES.includes(mode)) return err(400, 'invalid_request', `modes.${id}: must be one of default, off, warm, pin`, undefined, 'modes');
      if (mode === 'pin' && !m.pin_supported) return err(400, 'invalid_request', `modes.${id}: pin needs a llama-server model`, undefined, 'modes');
    }
    const def = ctx.body['default_mode'];
    if (def !== undefined) {
      if (def !== 'off' && def !== 'warm' && def !== 'pin') return err(400, 'invalid_request', 'default_mode: must be one of off, warm, pin', undefined, 'default_mode');
      preloadStore.config = { ...cfg(), default_mode: def };
    }
    for (const [id, mode] of entries) setMode(models.find((x) => x.id === id) as MockModel, mode as PreloadModeSetting);
    const run = ctx.body['run'] !== false;
    for (const m of models) settle(m, run);
    recordAudit('preload.apply', null, { modes, run });
    return json(status());
  });
  router.patch('/api/preload/models/:id', (ctx) => {
    const m = known(ctx);
    if (m instanceof Response) return m;
    const mode = ctx.body['mode'];
    if (typeof mode !== 'string' || !MODES.includes(mode)) return err(400, 'invalid_request', 'mode: must be one of default, off, warm, pin', undefined, 'mode');
    if (mode === 'pin' && !m.pin_supported) return err(400, 'invalid_request', `mode: ${m.id} cannot be pinned: only llama-server models load from a pinned copy`, undefined, 'mode');
    advance();
    setMode(m, mode as PreloadModeSetting);
    settle(m, true);
    recordAudit('preload.mode', m.id, { mode });
    return json(view(m));
  });
  router.post('/api/preload/models/:id/run', (ctx) => {
    const m = known(ctx);
    if (m instanceof Response) return m;
    advance();
    if (modeOf(m) === 'pin' ? !m.pinned : m.cached < sizeOf(m)) queue(m);
    else { m.last_warmed_at = now(); }
    recordAudit('preload.run', m.id);
    return json(view(m));
  });
  router.post('/api/preload/models/:id/cancel', (ctx) => {
    const m = known(ctx);
    if (m instanceof Response) return m;
    advance();
    if (m.state === 'queued' || m.state === 'warming' || m.state === 'pinning') {
      m.state = 'cancelled';
      m.started_at = null;
    }
    return json(view(m));
  });
  router.post('/api/preload/cancel', () => {
    advance();
    for (const m of models) if (m.state === 'queued' || m.state === 'warming' || m.state === 'pinning') {
      m.state = 'cancelled';
      m.started_at = null;
    }
    recordAudit('preload.cancel', null);
    return json(status());
  });
}

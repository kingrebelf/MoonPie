import type { CapabilitiesResponse, CapabilityEngine, CapabilityEntry, CapabilityKind, CapabilityState, Scope } from '@moonpie/shared';
import type { Principal } from '../auth/principal.js';
import { principalAllows, principalScopes } from '../auth/principal.js';
import { MUSIC_DELIVERIES, MUSIC_HARMONIES, MUSIC_VOICE_RANGES, MUSIC_VOICE_TONES } from '@moonpie/shared';
import { ApiError } from '../http/errors.js';
import { API_PROFILES, type RouteDef } from '../http/registry.js';
import type { PoolScheduler } from '../pool/scheduler.js';
import type { DecisionsService } from '../decisions/service.js';
import { ENGINES_3D, IMAGE_ENGINES, KOKORO_FALLBACK, MUSIC_ENGINES, VOICE_SWAP_MODEL, MUSIC_QUALITY, MUSIC_VOCALS, OPENAI_VOICES, PARAMS_3D, SOUND_ENGINES, SPEECH_FORMATS, UPSCALE_MAX_SIDE, UPSCALE_MAX_SOURCE, UPSCALE_MODEL, VIDEO_SIZES } from './kinds.js';

/**
 * `GET /v1/capabilities`: the generators this server has installed (registered in the pool), each with the create
 * request's schema, defaults and limits, whether the caller's scopes allow it, and how ready it is (loaded, loading,
 * cold with a rough wait). Clients (the harness media tools, the desktop chip row, the web chat) build their tools and
 * forms from it, so they offer only what is installed and permitted.
 *
 * Any credential with at least one generator scope may call it. Kinds the credential may not use are listed with
 * `allowed: false` so a client can say which scope is missing.
 */

const GENERATOR_SCOPES: Scope[] = ['images', '3d', 'sound', 'video', 'voice', 'avatar', 'render', 'decisions'];

/** Rough seconds to load a model from cold, and to run one default job once loaded. Overridable by the manifest. */
const ESTIMATES: Record<string, { load: number; run: number }> = {
  image: { load: 40, run: 8 },
  'image-zimage': { load: 60, run: 15 },
  'image-upscale': { load: 10, run: 20 },
  cutout: { load: 15, run: 3 },
  '3d': { load: 90, run: 60 },
  sound: { load: 45, run: 20 },
  'sound-sa3': { load: 30, run: 8 },
  'music-ace': { load: 90, run: 120 },
  'music-levo': { load: 120, run: 200 },
  video: { load: 240, run: 240 },
  voice: { load: 25, run: 5 },
  avatar: { load: 60, run: 10 },
  render: { load: 5, run: 60 },
};

interface ManifestLike {
  title?: string;
  license?: string;
  gpus_per_replica?: number;
  load_estimate_s?: number;
  run_estimate_s?: number;
}

function fmtWait(seconds: number): string {
  if (seconds < 90) return `~${Math.max(5, Math.round(seconds / 5) * 5)} s`;
  return `~${Math.round(seconds / 60)} min`;
}

export class Capabilities {
  /** `GET /v1/renders` of the render service (generators/render.ts), set once it exists: the render entry's limits. */
  renderInfo: (() => Record<string, unknown>) | null = null;

  constructor(
    private readonly pool: PoolScheduler,
    private readonly version: string,
    private readonly voiceModel: () => string,
    /** OpenJev (`/v1/decisions`): listed as kind `decisions`, not a pool model. */
    readonly decisions: DecisionsService | null = null,
    /** `generators.music_engine`: the song engine a request without `engine` gets. */
    readonly musicDefault: () => string = () => 'ace',
  ) {}

  private manifest(model: string): ManifestLike {
    return (this.pool.worker(model)?.manifest ?? {}) as ManifestLike;
  }

  /** State of one pool model. */
  state(model: string): { state: CapabilityState; wait_s: number; gpus: number; run_s: number; detail: string } {
    const manifest = this.manifest(model);
    const estimate = ESTIMATES[model] ?? { load: 60, run: 30 };
    const load = typeof manifest.load_estimate_s === 'number' ? manifest.load_estimate_s : estimate.load;
    const run = typeof manifest.run_estimate_s === 'number' ? manifest.run_estimate_s : estimate.run;
    const gpus = Math.max(1, Number(this.pool.model(model)?.gpusPerReplica ?? manifest.gpus_per_replica ?? 1) || 1);
    const on = gpus > 1 ? ` on ${gpus} GPUs` : '';
    const unhealthy = this.pool.unhealthyReason(model);
    if (unhealthy) return { state: 'failed', wait_s: 0, gpus, run_s: run, detail: `unavailable: ${unhealthy}` };
    const replicas = this.pool.snapshot().replicas.filter((replica) => replica.model === model);
    if (replicas.some((replica) => replica.state === 'ready' || replica.state === 'draining')) return { state: 'ready', wait_s: 0, gpus, run_s: run, detail: 'loaded and ready' };
    if (replicas.some((replica) => replica.state === 'loading')) {
      const wait = Math.round(load / 2);
      return { state: 'loading', wait_s: wait, gpus, run_s: run, detail: `loading now${on}, ${fmtWait(wait)}` };
    }
    return { state: 'cold', wait_s: load, gpus, run_s: run, detail: `loads on first use${on}, ${fmtWait(load)}` };
  }

  private entry(kind: CapabilityKind, scope: Scope, model: string, principal: Principal, fallbackTitle: string, body: Omit<CapabilityEntry, 'kind' | 'scope' | 'allowed' | 'model' | 'state' | 'wait_s' | 'detail' | 'gpus' | 'run_s' | 'title'>): CapabilityEntry {
    const manifest = this.manifest(model);
    const st = this.state(model);
    // A development stand-in has a generic title; the kind's own name reads better.
    const title = manifest.title && !/fake|dev/i.test(manifest.title) ? manifest.title : fallbackTitle;
    return { kind, title, scope, allowed: principalAllows(principal, scope), model, ...st, licence: manifest.license, ...body };
  }

  /**
   * `GET /v1/music/engines`: every song engine this server has, with its state, limits and what its licence allows
   * (`commercial_use`, `license_note`). Engines that are not installed are left out.
   */
  music(defaultEngine: string): Record<string, unknown> {
    const engines = Object.entries(MUSIC_ENGINES)
      .filter(([, engine]) => this.pool.hasGenerator(engine.model))
      .map(([id, engine]) => {
        const manifest = this.manifest(engine.model) as ManifestLike & { engine?: { sample_rate?: number; channels?: number } };
        return { id, label: engine.label, model: engine.model, ...this.state(engine.model), license: engine.license, commercial_use: engine.commercial_use, license_note: engine.license_note, max_seconds: engine.max_seconds, sample_rate: manifest.engine?.sample_rate ?? null, channels: manifest.engine?.channels ?? 2 };
      });
    const fallback = engines.find((engine) => engine.id === defaultEngine) ?? engines[0];
    // Singing a song again in a voice of the caller's library (POST /v1/music/voice, `singer_voice`).
    const swap = this.pool.hasGenerator(VOICE_SWAP_MODEL) ? { ...this.state(VOICE_SWAP_MODEL), license_note: 'The new song keeps the licence of the song it was made from. Only use voices you have the right to use.' } : null;
    return { engines, default: fallback?.id ?? null, voice_swap: swap };
  }

  build(principal: Principal): CapabilitiesResponse {
    const has = (model: string): boolean => this.pool.hasGenerator(model);
    const out: CapabilityEntry[] = [];

    if (has('image')) {
      // Picture engines: Klein (default, edits too) and any optional one installed (Z-Image-Turbo, text-to-image only).
      const imageEngines: CapabilityEngine[] = Object.entries(IMAGE_ENGINES)
        .filter(([id, engine]) => id === 'klein' || has(engine.model))
        .map(([id, engine]) => ({ id, label: engine.label, model: engine.model, ...pick(this.state(engine.model)), licence: engine.license, limits: { default_steps: engine.steps, steps: [1, 12], max_references: engine.max_references } }));
      out.push(
        this.entry('image', 'images', 'image', principal, 'FLUX.2 Klein 4B', {
          job_schema: {
            type: 'object',
            required: ['prompt'],
            properties: {
              prompt: { type: 'string', minLength: 1, maxLength: 8000 },
              width: { type: 'integer', minimum: 256, maximum: 1536, multipleOf: 16, default: 1024 },
              height: { type: 'integer', minimum: 256, maximum: 1536, multipleOf: 16, default: 1024 },
              engine: { type: 'string', enum: imageEngines.map((engine) => engine.id), default: 'klein', description: 'klein: FLUX.2 Klein 4B (default, edits). zimage: Z-Image-Turbo (clearer text, slower, no reference images).' },
              steps: { type: 'integer', minimum: 1, maximum: 12, default: 4, description: 'Default per engine: 4 for klein, 8 for zimage' },
              seed: { type: ['integer', 'null'], minimum: 0, default: 42, description: 'null draws a random seed' },
              variations: { type: 'integer', minimum: 1, maximum: 4, default: 1 },
              reference_images_base64: { type: 'array', maxItems: 4, items: { type: 'string' } },
              reference_image_ids: { type: 'array', maxItems: 4, items: { type: 'string' } },
              loras: {
                type: 'array', maxItems: 3, description: 'Image LoRAs trained in the Training studio (GET /v1/images/loras); put the trigger word in the prompt',
                items: { type: 'object', required: ['id'], properties: { id: { type: 'string' }, scale: { type: 'number', minimum: -2, maximum: 2, default: 1 }, step: { type: 'integer', minimum: 1 } } },
              },
              name: { type: 'string', maxLength: 80 },
            },
          },
          defaults: { width: 1024, height: 1024, steps: 4, seed: 42, variations: 1 },
          limits: { width: [256, 1536], height: [256, 1536], multiple_of: 16, steps: [1, 12], variations: [1, 4], max_references: 4, prompt_chars: 8000 },
          engines: imageEngines,
        }),
      );
    }
    if (has('cutout')) {
      out.push(
        this.entry('cutout', 'images', 'cutout', principal, 'Background removal (BiRefNet)', {
          job_schema: { type: 'object', properties: { image: { type: 'string', description: 'base64 or data: URL' }, image_id: { type: 'string', description: 'an image job id' }, name: { type: 'string', maxLength: 80 } } },
          defaults: {},
          limits: { max_bytes: 16 * 1024 * 1024 },
        }),
      );
    }
    if (has(UPSCALE_MODEL)) {
      out.push(
        this.entry('upscale', 'images', UPSCALE_MODEL, principal, 'Upscaler (Real-ESRGAN)', {
          job_schema: {
            type: 'object',
            required: ['image_id'],
            properties: {
              image_id: { type: 'string', description: 'a finished image job id (image or cutout)' },
              scale: { type: 'number', exclusiveMinimum: 1, maximum: 8, default: 4, description: `2: 1024 -> 2048, 4: -> 4096, 8: -> 8192. The long side is capped at ${UPSCALE_MAX_SIDE} px.` },
              name: { type: 'string', maxLength: 80 },
            },
          },
          defaults: { scale: 4 },
          limits: { scale: [1, 8], max_side: UPSCALE_MAX_SIDE, max_source_side: UPSCALE_MAX_SOURCE },
        }),
      );
    }
    if (has('3d')) {
      const engines: CapabilityEngine[] = Object.entries(ENGINES_3D).map(([id, engine]) => ({ id, label: engine.name, model: '3d', ...pick(this.state('3d')), limits: { resolutions: [...engine.resolutions], multiview: engine.features.multiview } }));
      out.push(
        this.entry('3d', '3d', '3d', principal, 'TRELLIS.2 (4B)', {
          job_schema: {
            type: 'object',
            properties: {
              image_base64: { type: 'string' },
              images_base64: { type: 'array', minItems: 1, maxItems: 8, items: { type: 'string' } },
              engine: { type: 'string', enum: Object.keys(ENGINES_3D), default: 'trellis2' },
              mode: { type: 'string', enum: ['stochastic', 'multidiffusion'], default: 'stochastic' },
              resolution: { type: 'string', enum: [...ENGINES_3D.trellis2.resolutions], default: ENGINES_3D.trellis2.default_resolution },
              seed: { type: 'integer', minimum: 0, default: 42 },
              variations: { type: 'integer', minimum: 1, maximum: 4, default: 1 },
              params: { type: 'object', properties: Object.fromEntries(Object.entries(PARAMS_3D).map(([key, rule]) => [key, { type: 'number', minimum: rule.min, maximum: rule.max, default: rule.default }])) },
              name: { type: 'string', maxLength: 80 },
            },
          },
          defaults: { engine: 'trellis2', resolution: ENGINES_3D.trellis2.default_resolution, mode: 'stochastic', seed: 42, variations: 1 },
          limits: { max_views: 8, variations: [1, 4], input: 'transparent background (RGBA) or solid black background', export_formats: has('3d-post') ? ['glb', 'gltf', 'obj', 'fbx', 'stl', 'ply', 'usdz', 'blend'] : [] },
          engines,
          presets: { fast: { resolution: '512' }, standard: { resolution: '1024_cascade' }, high: { resolution: '1536_cascade' } },
        }),
      );
    }
    const soundEngines: CapabilityEngine[] = Object.entries(SOUND_ENGINES)
      .filter(([, engine]) => has(engine.model))
      .map(([id, engine]) => ({ id, label: engine.label, model: engine.model, ...pick(this.state(engine.model)), licence: engine.license, limits: { max_seconds: engine.max_seconds, default_steps: engine.steps, default_cfg_scale: engine.cfg_scale, sample_rate: engine.sample_rate, channels: engine.channels } }));
    if (soundEngines.length) {
      const first = soundEngines[0] as CapabilityEngine;
      const soundMax = Math.max(...soundEngines.map((engine) => Number(engine.limits?.['max_seconds'] ?? 30)));
      out.push(
        this.entry('sound', 'sound', first.model, principal, first.label, {
          job_schema: {
            type: 'object',
            required: ['prompt'],
            properties: {
              prompt: { type: 'string', minLength: 2, maxLength: 600 },
              engine: { type: 'string', enum: soundEngines.map((engine) => engine.id), default: first.id },
              seconds: { type: 'number', minimum: 0.5, maximum: soundMax, default: 5 },
              steps: { type: ['integer', 'null'], minimum: 1, maximum: 150 },
              cfg_scale: { type: ['number', 'null'], minimum: 1, maximum: 12 },
              seed: { type: ['integer', 'null'], minimum: 0 },
              negative_prompt: { type: 'string', maxLength: 300 },
              variations: { type: 'integer', minimum: 1, maximum: 4, default: 1 },
              normalize: { type: 'boolean', default: true },
              window_seconds: { type: ['integer', 'null'], minimum: 2, maximum: 30, description: 'MOSS only: length of the denoised window, at least `seconds`. Shorter is faster; null: automatic (30 s).' },
              name: { type: 'string', maxLength: 80 },
            },
          },
          defaults: { engine: first.id, seconds: 5, variations: 1, normalize: true },
          limits: { seconds: [0.5, soundMax], prompt_chars: [2, 600], variations: [1, 4], formats: ['wav', 'flac', 'mp3', 'ogg'] },
          engines: soundEngines,
        }),
      );
    }
    const musicEngines: CapabilityEngine[] = Object.entries(MUSIC_ENGINES)
      .filter(([, engine]) => has(engine.model))
      .map(([id, engine]) => ({ id, label: engine.label, model: engine.model, ...pick(this.state(engine.model)), licence: engine.license, commercial_use: engine.commercial_use, license_note: engine.license_note, limits: { max_seconds: engine.max_seconds, lyrics_required: id === 'levo' } }));
    if (musicEngines.length) {
      // Songs default to ACE-Step (commercial use allowed) wherever it is installed.
      const first = (musicEngines.find((engine) => engine.id === 'ace') ?? musicEngines[0]) as CapabilityEngine;
      const maxSeconds = Math.max(...musicEngines.map((engine) => Number(engine.limits?.max_seconds) || 0));
      out.push(
        this.entry('music', 'sound', first.model, principal, first.label, {
          job_schema: {
            type: 'object',
            properties: {
              engine: { type: 'string', enum: musicEngines.map((engine) => engine.id), default: first.id },
              prompt: { type: 'string', maxLength: 1000, description: 'style: genre, mood, instruments, voice' },
              lyrics: { type: 'string', maxLength: 8000, description: 'with [Verse] / [Chorus] section tags' },
              instrumental: { type: 'boolean', default: false },
              vocal: { type: 'string', enum: [...MUSIC_VOCALS], default: 'auto' },
              voice_range: { type: 'string', enum: [...MUSIC_VOICE_RANGES], default: 'auto' },
              voice_tone: { type: 'array', items: { type: 'string', enum: [...MUSIC_VOICE_TONES] }, maxItems: 3, default: [] },
              delivery: { type: 'string', enum: [...MUSIC_DELIVERIES], default: 'auto' },
              harmony: { type: 'string', enum: [...MUSIC_HARMONIES], default: 'auto' },
              ...(has(VOICE_SWAP_MODEL) ? { singer_voice: { type: 'string', description: 'id of a cloned voice of your voice library: the finished song is sung again in it (a second job)' } } : {}),
              seconds: { type: ['number', 'null'], minimum: 10, maximum: maxSeconds },
              seed: { type: ['integer', 'null'], minimum: 0 },
              bpm: { type: ['integer', 'null'], minimum: 40, maximum: 220 },
              key: { type: ['string', 'null'], maxLength: 24 },
              time_signature: { type: ['string', 'null'], enum: ['2/4', '3/4', '4/4', '6/8', null] },
              quality: { type: 'string', enum: [...MUSIC_QUALITY], default: 'high' },
              style_strength: { type: 'number', minimum: 0, maximum: 1, default: 0.5 },
              weirdness: { type: 'number', minimum: 0, maximum: 1, default: 0.5 },
              negative_prompt: { type: 'string', maxLength: 300 },
              reference_audio: { type: 'string', description: 'style reference, base64 or data: URL' },
              reference_job_id: { type: 'string', description: 'a finished sound or song job' },
              variations: { type: 'integer', minimum: 1, maximum: 4, default: 1 },
              stems: { type: 'boolean', default: false },
              normalize: { type: 'boolean', default: true },
              name: { type: 'string', maxLength: 80 },
            },
          },
          defaults: { engine: first.id, vocal: 'auto', quality: 'high', variations: 1, normalize: true },
          limits: { seconds: [10, maxSeconds], prompt_chars: 1000, lyrics_chars: 8000, variations: [1, 4], formats: has('sound') ? ['wav', 'flac', 'mp3', 'ogg'] : ['wav'] },
          engines: musicEngines,
          licence: first.licence,
        }),
      );
    }
    if (has('video')) {
      out.push(
        this.entry('video', 'video', 'video', principal, 'Wan 2.2 VACE-Fun A14B', {
          job_schema: {
            type: 'object',
            required: ['prompt'],
            properties: {
              prompt: { type: 'string', minLength: 2, maxLength: 2000 },
              negative_prompt: { type: 'string', maxLength: 600 },
              image: { type: 'string', description: 'start frame, base64 or data: URL' },
              keyframes: { type: 'array', maxItems: 5, items: { type: 'object', properties: { image: { type: 'string' }, position: { description: 'start, middle, end or 0..1' } } } },
              references: { type: 'array', maxItems: 3, items: { type: 'object', properties: { image: { type: 'string' }, role: { type: 'string', enum: ['subject', 'object', 'scene'] } } } },
              aspect: { type: 'string', enum: ['auto', '16:9', '9:16', '1:1', '4:3', '3:4'], default: 'auto' },
              resolution: { type: 'string', enum: Object.keys(VIDEO_SIZES), default: '480p' },
              seconds: { type: 'number', minimum: 1, maximum: 5, default: 5 },
              quality: { type: 'string', enum: ['fast', 'quality'], default: 'quality' },
              seed: { type: ['integer', 'null'], minimum: 0 },
              variations: { type: 'integer', minimum: 1, maximum: 4, default: 1 },
              name: { type: 'string', maxLength: 80 },
            },
          },
          defaults: { aspect: 'auto', resolution: '480p', seconds: 5, quality: 'quality', variations: 1 },
          limits: { seconds: [1, 5], fps: 16, resolutions: Object.keys(VIDEO_SIZES), aspects: ['auto', '16:9', '9:16', '1:1', '4:3', '3:4'], max_keyframes: 5, max_references: 3 },
        }),
      );
    }
    const render = this.renderInfo?.();
    if (has('render') && render && render.enabled === true && Number(render.max_gpus) > 0) {
      const maxGpus = Number(render.max_gpus);
      const limits = (render.limits ?? {}) as Record<string, unknown>;
      out.push(
        this.entry('render', 'render', 'render', principal, 'Blender + Cycles', {
          job_schema: {
            type: 'object',
            properties: {
              script: { type: 'string', maxLength: Number(limits.script_chars ?? 200000), description: 'Python (bpy) that builds the scene; runs in Blender, in a sandbox' },
              blend: { type: 'string', description: '.blend file, base64 or data: URL (pack external textures into it)' },
              mode: { type: 'string', enum: ['still', 'animation'], default: 'still' },
              format: { type: 'string', enum: ['png', 'jpg', 'exr', 'mp4'], description: 'still: png, jpg, exr; animation: mp4, png, exr' },
              frame: { type: 'integer', minimum: 0 },
              frame_start: { type: 'integer', minimum: 0 },
              frame_end: { type: 'integer', minimum: 0 },
              frame_step: { type: 'integer', minimum: 1, maximum: 1000 },
              width: { type: 'integer', minimum: 16, maximum: 8192 },
              height: { type: 'integer', minimum: 16, maximum: 8192 },
              samples: { type: 'integer', minimum: 1, maximum: 8192 },
              fps: { type: 'integer', minimum: 1, maximum: 120 },
              gpus: { type: 'integer', minimum: 1, maximum: maxGpus, default: Number(render.default_gpus ?? 1) },
              denoise: { type: 'boolean', default: true },
              transparent: { type: 'boolean', default: false },
              preview: { type: 'boolean', default: false, description: 'quick check: 16 samples, half size, one GPU' },
              seed: { type: ['integer', 'null'], minimum: 0 },
              name: { type: 'string', maxLength: 80 },
            },
          },
          defaults: { mode: 'still', format: 'png', gpus: Number(render.default_gpus ?? 1), denoise: true },
          limits: { max_gpus: maxGpus, max_frames: limits.max_frames ?? 2400, max_side: 8192, samples: [1, 8192], scripts: render.scripts === true, device: render.device ?? 'CUDA', formats: render.formats ?? {} },
        }),
      );
      // A render's pieces each hold one GPU: the entry says how many a render may use.
      const last = out[out.length - 1] as CapabilityEntry;
      last.gpus = maxGpus;
    }
    const voice = this.voiceModel();
    if (has(voice)) {
      out.push(
        this.entry('voice', 'voice', voice, principal, 'Kokoro + Chatterbox speech', {
          job_schema: {
            type: 'object',
            required: ['input'],
            properties: {
              input: { type: 'string', minLength: 1, maxLength: 4096 },
              voice: { type: 'string', default: 'af_heart' },
              response_format: { type: 'string', enum: SPEECH_FORMATS, default: 'mp3' },
              speed: { type: 'number', minimum: 0.25, maximum: 4, default: 1 },
              engine: { type: 'string', enum: ['kokoro', 'chatterbox'], default: 'kokoro' },
            },
          },
          defaults: { voice: 'af_heart', response_format: 'mp3', speed: 1, engine: 'kokoro' },
          limits: { input_chars: 4096, speed: [0.25, 4], formats: SPEECH_FORMATS },
          voices: [...KOKORO_FALLBACK.slice(0, 12), ...Object.keys(OPENAI_VOICES)],
        }),
      );
    }
    if (has('avatar')) {
      out.push(this.entry('avatar', 'avatar', 'avatar', principal, 'Avatar (MuseTalk)', { job_schema: {}, defaults: {}, limits: { routes: '/v1/avatars/*' } }));
    }
    const decisions = this.decisions?.capability(principal, null);
    if (decisions) out.push(decisions);
    return { object: 'capabilities', scopes: [...principalScopes(principal)], generators: out, version: this.version };
  }
}

function pick(state: { state: CapabilityState; wait_s: number }): { state: CapabilityState; wait_s: number } {
  return { state: state.state, wait_s: state.wait_s };
}

export function capabilitiesRoutes(capabilities: Capabilities): RouteDef[] {
  return [
    {
      method: 'GET',
      path: '/v1/capabilities',
      profiles: API_PROFILES,
      auth: { anyScope: GENERATOR_SCOPES },
      dialect: 'moonpie',
      handler: async (rc) => {
        if (!rc.principal) throw new ApiError(401, 'unauthorized', 'a credential is required');
        // OpenJev's state is cached for a few seconds; this refreshes it when stale.
        if (capabilities.decisions?.settings.enabled) await capabilities.decisions.status();
        return capabilities.build(rc.principal);
      },
    },
    {
      method: 'GET',
      path: '/v1/music/engines',
      profiles: API_PROFILES,
      auth: { scope: 'sound' },
      dialect: 'moonpie',
      handler: () => capabilities.music(capabilities.musicDefault()),
    },
  ];
}

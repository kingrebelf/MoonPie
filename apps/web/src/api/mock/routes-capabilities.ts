/**
 * `GET /v1/capabilities` in the mock server: the installed generators with the shapes of
 * packages/shared/src/media.ts. `allowed` follows the mock user's role; `?mockCaps=none` lists nothing installed,
 * `?mockCaps=image` (comma list) only those kinds.
 */
import { ROLE_SCOPES, scopesAllow } from '@moonpie/shared';
import type { CapabilitiesResponse, CapabilityEntry, CapabilityKind, Scope } from '@moonpie/shared';
import { json } from './router';
import type { Router } from './router';
import { mockState } from './state';

const SCOPE: Record<CapabilityKind, Scope> = { image: 'images', cutout: 'images', upscale: 'images', '3d': '3d', sound: 'sound', music: 'sound', video: 'video', voice: 'voice', avatar: 'avatar', render: 'render', decisions: 'decisions' };

type Entry = Omit<CapabilityEntry, 'allowed' | 'scope'>;

export const MOCK_GENERATORS: Entry[] = [
  {
    kind: 'image', title: 'FLUX.2 Klein 4B', model: 'flux2-klein-4b', state: 'ready', wait_s: 0, detail: 'Ready.', gpus: 1, run_s: 6,
    job_schema: { type: 'object', required: ['prompt'], properties: { prompt: { type: 'string', maxLength: 8000 }, width: { type: 'integer', minimum: 256, maximum: 1536, multipleOf: 16, default: 1024 }, height: { type: 'integer', minimum: 256, maximum: 1536, multipleOf: 16, default: 1024 }, steps: { type: 'integer', minimum: 1, maximum: 12, default: 4 }, variations: { type: 'integer', minimum: 1, maximum: 4, default: 1 }, seed: { type: ['integer', 'null'] } } },
    defaults: { width: 1024, height: 1024, steps: 4, variations: 1, seed: 42 },
    limits: { width: [256, 1536], height: [256, 1536], steps: [1, 12], variations: [1, 4], max_references: 4 },
    licence: 'Apache-2.0',
  },
  {
    kind: 'cutout', title: 'BiRefNet', model: 'birefnet', state: 'ready', wait_s: 0, detail: 'Ready.', gpus: 1, run_s: 2,
    job_schema: { type: 'object', properties: { image: { type: 'string' }, image_id: { type: 'string' } } }, defaults: {}, limits: { max_bytes: 16 * 1024 * 1024 },
  },
  {
    kind: '3d', title: 'TRELLIS.2', model: 'trellis2', state: 'cold', wait_s: 95, detail: 'Loads on first use, ~1.5 min on 1 GPU.', gpus: 1, run_s: 60,
    job_schema: { type: 'object', properties: { resolution: { type: 'string', enum: ['512', '1024', '1536'] }, seed: { type: 'integer' } } },
    defaults: { preset: 'Standard', resolution: '1024', seed: 42 },
    limits: { variations: [1, 4], max_views: 8 },
    engines: [
      { id: 'trellis2', label: 'TRELLIS.2', model: 'trellis2', state: 'cold', wait_s: 95, licence: 'MIT' },
      { id: 'pixal3d', label: 'Pixal3D', model: 'pixal3d', state: 'cold', wait_s: 120, limits: { resolutions: ['1024_cascade'], multiview: false } },
    ],
    presets: { Fast: { resolution: '512' }, Standard: { resolution: '1024' }, High: { resolution: '1536' } },
  },
  {
    kind: 'sound', title: 'MOSS-SoundEffect', model: 'moss-sfx', state: 'ready', wait_s: 0, detail: 'Ready.', gpus: 1, run_s: 12,
    job_schema: { type: 'object', required: ['prompt'], properties: { prompt: { type: 'string' }, seconds: { type: 'number', minimum: 0.5, maximum: 47, default: 5 } } },
    defaults: { engine: 'moss', seconds: 5 },
    limits: { seconds: [0.5, 47], variations: [1, 4] },
    engines: [
      { id: 'moss', label: 'MOSS-SoundEffect', model: 'moss-sfx', state: 'ready', wait_s: 0, limits: { max_seconds: 30, channels: 2, sample_rate: 48000 } },
      { id: 'sa3', label: 'Stable Audio 3', model: 'sa3', state: 'cold', wait_s: 60, limits: { max_seconds: 47 } },
    ],
  },
  {
    kind: 'video', title: 'Wan 2.2 VACE-Fun A14B', model: 'wan22-vace', state: 'cold', wait_s: 240, detail: 'Loads on first use, ~4 min on 2 GPUs.', gpus: 2, run_s: 180,
    job_schema: { type: 'object', required: ['prompt'], properties: { prompt: { type: 'string' }, seconds: { type: 'number', minimum: 1, maximum: 5 } } },
    defaults: { resolution: '480p', aspect: 'auto', seconds: 5, quality: 'quality' },
    limits: { seconds: [1, 5], resolutions: ['480p', '720p'], aspects: ['auto', '16:9', '9:16', '1:1', '4:3', '3:4'], max_keyframes: 5, max_references: 3 },
  },
  {
    kind: 'voice', title: 'Kokoro 82M', model: 'kokoro', state: 'ready', wait_s: 0, detail: 'Ready.', gpus: 1, run_s: 2,
    job_schema: { type: 'object', required: ['input'], properties: { input: { type: 'string', maxLength: 4096 }, voice: { type: 'string', default: 'af_heart' }, speed: { type: 'number', minimum: 0.5, maximum: 2, default: 1 } } },
    defaults: { voice: 'af_heart', speed: 1, response_format: 'mp3' },
    limits: { speed: [0.5, 2], max_chars: 4096 },
    voices: ['af_heart', 'af_bella', 'af_sky', 'am_michael', 'bf_emma', 'bm_george'],
  },
  {
    kind: 'decisions', title: 'OpenJev decisions (laya-1.0)', model: 'laya-1.0', state: 'ready', wait_s: 0, detail: 'answers in ~0.1 s at POST /v1/decisions', gpus: 0, run_s: 0.1,
    job_schema: { type: 'object', required: ['state', 'questions'], properties: { state: {}, questions: { type: 'object', maxProperties: 32 } } },
    defaults: { model: 'jev-latest' },
    limits: { max_questions: 32, max_choices: 255, max_score_levels: 10, max_body_bytes: 262144, state_tokens: 1024, timeout_s: 30, route: '/v1/decisions', sdk_base_url: '/v1/decisions' },
  },
];

export function mockCapabilities(scopes: readonly Scope[], only?: string | null): CapabilitiesResponse {
  const wanted = only === 'none' ? new Set<string>() : only ? new Set(only.split(',').map((k) => k.trim())) : null;
  return {
    object: 'capabilities',
    scopes: [...scopes],
    generators: MOCK_GENERATORS.filter((g) => !wanted || wanted.has(g.kind)).map((g) => ({ ...g, scope: SCOPE[g.kind], allowed: scopesAllow(scopes, SCOPE[g.kind]) })),
    version: 'mock',
  };
}

export function registerCapabilities(router: Router): void {
  router.get('/v1/capabilities', () => {
    const user = mockState.user;
    const scopes = user ? ROLE_SCOPES[user.role] : [];
    const only = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('mockCaps') : null;
    return json(mockCapabilities(scopes, only));
  });
}

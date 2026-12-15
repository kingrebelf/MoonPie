/**
 * Named roots in worker manifests.
 *
 * `workers/<id>/manifest.json` never names a path of one particular machine. Where a worker needs a directory
 * outside the checkout it writes a placeholder such as `${MOONPIE_RUNTIME}/envs/sfx`, and the roots are resolved
 * per install, first match wins:
 *
 *   1. `pool.paths.<NAME>` in config.json
 *   2. the environment variable `<NAME>` of the server process
 *   3. `<workers_dir>/paths.local.json` (`{ "MOONPIE_RUNTIME": "/srv/ai", ... }`; gitignored): how an existing
 *      install points the manifests at environments and weights that are already on disk
 *   4. the defaults below, which may name other roots (`${MOONPIE_HOME}` is the data directory, `${HOME}` the
 *      server user's home)
 *
 * The same table lives in installer/src/worker-paths.ts and workers/common/moonpie_worker/paths.py; the tests
 * compare them. The resolved roots are passed to every worker in its environment, so a worker reading its own
 * manifest expands the same values.
 */
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const WORKER_PATH_DEFAULTS: Readonly<Record<string, string>> = {
  /** Worker environments (`envs/`), source trees (`src/`), local weights (`models/`) and tools (`tools/`). */
  MOONPIE_RUNTIME: '${MOONPIE_HOME}/runtime',
  /** The Hugging Face cache the workers load weights from. */
  MOONPIE_HF_HOME: '${MOONPIE_HOME}/models/hf',
  /** torch.hub cache (face detector of the avatar worker). */
  MOONPIE_TORCH_HOME: '${HOME}/.cache/torch',
  /** fp16 originals of the video model, read once to build the fp8 cache (may live on a slow disk). */
  MOONPIE_VIDEO_SOURCE: '${MOONPIE_RUNTIME}/models/video-source',
  /** site-packages that hold torch for the image worker; its own environment unless an install split it. */
  MOONPIE_IMAGE_TORCH_SITE: '${MOONPIE_RUNTIME}/envs/flux2-api/lib/python3.14/site-packages',
  /** Z-Image-Turbo weights (the optional `image-zimage` worker): a diffusers folder, about 33 GB. */
  MOONPIE_ZIMAGE_MODEL: '${MOONPIE_HF_HOME}/hub/models--Tongyi-MAI--Z-Image-Turbo/snapshots/f332072aa78be7aecdf3ee76d5c247082da564a6',
  /** Upscaler checkpoints (the optional `image-upscale` worker): RealESRGAN_x4plus.pth and x2plus.pth, 128 MB. */
  MOONPIE_UPSCALE_MODELS: '${MOONPIE_RUNTIME}/models/upscale',
  /** Environments of the extra speech engines (CosyVoice, IndexTTS-2), which an install may keep on a bigger disk. */
  MOONPIE_VOICE_ENVS: '${MOONPIE_RUNTIME}/envs',
  /** Source trees and weights of the extra speech engines (`<engine>/src`, `<engine>/<weights>`). */
  MOONPIE_VOICE_MODELS: '${MOONPIE_RUNTIME}/models/voice',
  /** Environments of the song generators (`music-ace`, `music-levo`). */
  MOONPIE_MUSIC_ENVS: '${MOONPIE_RUNTIME}/envs',
  /** Weights of the song generators (`ace-step/checkpoints`, `levo2`): about 75 GB, so often on a bigger disk. */
  MOONPIE_MUSIC_MODELS: '${MOONPIE_RUNTIME}/models/music',
  /** Environments of the training worker (`train`: Unsloth, TRL, PyTorch). */
  MOONPIE_TRAIN_ENVS: '${MOONPIE_RUNTIME}/envs',
  /** The training worker's own Hugging Face cache of base models and datasets (large; often on a bigger disk). */
  MOONPIE_TRAIN_MODELS: '${MOONPIE_RUNTIME}/models/train',
  /** Environment of the Avatar studio worker (`avatar-video`: LatentSync, InfiniteTalk). */
  MOONPIE_AVATAR_ENVS: '${MOONPIE_RUNTIME}/envs',
  /** Weights of the Avatar studio worker (LatentSync 1.6, Wan 2.1 I2V 14B fp8, InfiniteTalk, GFPGAN, Real-ESRGAN): about 60 GB. */
  MOONPIE_AVATAR_MODELS: '${MOONPIE_RUNTIME}/models/avatar-studio',
  /** Source trees of the Avatar studio worker (`LatentSync`, `InfiniteTalk`). */
  MOONPIE_AVATAR_SRC: '${MOONPIE_RUNTIME}/src',
  /** Checkout of OpenJev with its own `.venv` (the `openjev` service worker runs that python). */
  MOONPIE_OPENJEV_HOME: '${MOONPIE_RUNTIME}/src/openjev',
  /** The Hugging Face cache OpenJev loads its encoder from (read only: the worker sets HF_HUB_OFFLINE). */
  MOONPIE_OPENJEV_HF_HOME: '${MOONPIE_HF_HOME}',
};

export const WORKER_PATH_NAMES = Object.keys(WORKER_PATH_DEFAULTS);
export const WORKER_PATHS_OVERLAY = 'paths.local.json';

export interface WorkerPathSources {
  /** The data directory (MOONPIE_HOME). */
  home: string;
  /** `pool.paths` from the config. */
  config?: Record<string, string | undefined>;
  env?: NodeJS.ProcessEnv;
  /** Contents of `paths.local.json`. */
  overlay?: Record<string, unknown> | null;
  /** The user's home, for `${HOME}`. */
  userHome?: string;
}

/** Read `<workersDir>/paths.local.json`; null when it is missing. A broken file is an error worth seeing. */
export function readWorkerPathsOverlay(workersDir: string): Record<string, unknown> | null {
  const file = join(workersDir, WORKER_PATHS_OVERLAY);
  if (!existsSync(file)) return null;
  const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(`${file} must hold a JSON object of path roots`);
  return parsed as Record<string, unknown>;
}

const PLACEHOLDER = /\$\{([A-Z][A-Z0-9_]*)\}/g;

/** Resolve every named root to an absolute path. Defaults may refer to other roots; cycles are cut. */
export function resolveWorkerPaths(sources: WorkerPathSources): Record<string, string> {
  const raw: Record<string, string> = {};
  for (const name of WORKER_PATH_NAMES) {
    const fromConfig = sources.config?.[name];
    const fromEnv = sources.env?.[name];
    const fromOverlay = sources.overlay?.[name];
    raw[name] = fromConfig || fromEnv || (typeof fromOverlay === 'string' && fromOverlay ? fromOverlay : WORKER_PATH_DEFAULTS[name]!);
  }
  const base: Record<string, string> = { MOONPIE_HOME: sources.home, HOME: sources.userHome ?? homedir() };
  const resolved: Record<string, string> = {};
  const resolve = (name: string, depth: number): string => {
    if (base[name] !== undefined) return base[name];
    if (resolved[name] !== undefined) return resolved[name];
    const value = raw[name];
    if (value === undefined || depth > 8) return `\${${name}}`;
    const out = value.replace(PLACEHOLDER, (whole, inner: string) => (inner in raw || inner in base ? resolve(inner, depth + 1) : whole)).replace(/\/+$/, '');
    resolved[name] = out;
    return out;
  };
  for (const name of WORKER_PATH_NAMES) resolve(name, 0);
  return resolved;
}

/** Replace the known roots in every string of a manifest (deeply). Other `${...}` (`${ENV}`, `${REPO}`) stay. */
export function expandWorkerPaths<T>(value: T, roots: Record<string, string>): T {
  if (typeof value === 'string') return value.replace(PLACEHOLDER, (whole, name: string) => roots[name] ?? whole) as T;
  if (Array.isArray(value)) return value.map((item) => expandWorkerPaths(item, roots)) as T;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) out[key] = expandWorkerPaths(item, roots);
    return out as T;
  }
  return value;
}

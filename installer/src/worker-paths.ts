/**
 * Named path roots in worker manifests (`${MOONPIE_RUNTIME}/envs/sfx`, ...): the installer's copy of
 * apps/server/src/pool/worker-paths.ts (a server test checks that the defaults match).
 *
 * The installer reads the manifests with two of the roots left as placeholders (`${MOONPIE_RUNTIME}` and
 * `${MOONPIE_HF_HOME}`, the catalogue's `legacy_root` / `legacy_hf_home`) and fills in the rest, so that its
 * relocation code can rewrite every path to the layout of the new install. When an existing install is known
 * (MOONPIE_EXISTING_RUNTIME / MOONPIE_EXISTING_HF_HOME, or `workers/paths.local.json`), its values are used
 * instead, and the wizard offers to reuse the environments and weights found there.
 */
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const WORKER_PATH_DEFAULTS: Readonly<Record<string, string>> = {
  MOONPIE_RUNTIME: '${MOONPIE_HOME}/runtime',
  MOONPIE_HF_HOME: '${MOONPIE_HOME}/models/hf',
  MOONPIE_TORCH_HOME: '${HOME}/.cache/torch',
  MOONPIE_VIDEO_SOURCE: '${MOONPIE_RUNTIME}/models/video-source',
  MOONPIE_IMAGE_TORCH_SITE: '${MOONPIE_RUNTIME}/envs/flux2-api/lib/python3.14/site-packages',
  MOONPIE_ZIMAGE_MODEL: '${MOONPIE_HF_HOME}/hub/models--Tongyi-MAI--Z-Image-Turbo/snapshots/f332072aa78be7aecdf3ee76d5c247082da564a6',
  MOONPIE_UPSCALE_MODELS: '${MOONPIE_RUNTIME}/models/upscale',
  MOONPIE_VOICE_ENVS: '${MOONPIE_RUNTIME}/envs',
  MOONPIE_VOICE_MODELS: '${MOONPIE_RUNTIME}/models/voice',
  MOONPIE_MUSIC_ENVS: '${MOONPIE_RUNTIME}/envs',
  MOONPIE_MUSIC_MODELS: '${MOONPIE_RUNTIME}/models/music',
  MOONPIE_TRAIN_ENVS: '${MOONPIE_RUNTIME}/envs',
  MOONPIE_TRAIN_MODELS: '${MOONPIE_RUNTIME}/models/train',
  MOONPIE_AVATAR_ENVS: '${MOONPIE_RUNTIME}/envs',
  MOONPIE_AVATAR_MODELS: '${MOONPIE_RUNTIME}/models/avatar-studio',
  MOONPIE_AVATAR_SRC: '${MOONPIE_RUNTIME}/src',
  MOONPIE_OPENJEV_HOME: '${MOONPIE_RUNTIME}/src/openjev',
  MOONPIE_OPENJEV_HF_HOME: '${MOONPIE_HF_HOME}',
};

const PLACEHOLDER = /\$\{([A-Z][A-Z0-9_]*)\}/g;

export function readWorkerPathsOverlay(workersDir: string): Record<string, string> {
  const file = join(workersDir, 'paths.local.json');
  if (!existsSync(file)) return {};
  const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  return Object.fromEntries(Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1].length > 0));
}

/** Roots of an existing install, if one is known: environment first, then `workers/paths.local.json`. */
export function existingInstallRoots(workersDir: string, env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const roots = { ...readWorkerPathsOverlay(workersDir) };
  if (env.MOONPIE_EXISTING_RUNTIME) roots.MOONPIE_RUNTIME = env.MOONPIE_EXISTING_RUNTIME;
  if (env.MOONPIE_EXISTING_HF_HOME) roots.MOONPIE_HF_HOME = env.MOONPIE_EXISTING_HF_HOME;
  return roots;
}

/**
 * Values for every root. `MOONPIE_RUNTIME` and `MOONPIE_HF_HOME` stay placeholders unless `known` names them; the
 * others follow their defaults (which may refer to those two placeholders).
 */
export function installerRoots(known: Record<string, string>, userHome = homedir()): Record<string, string> {
  const raw: Record<string, string> = { ...WORKER_PATH_DEFAULTS, MOONPIE_RUNTIME: known.MOONPIE_RUNTIME ?? '${MOONPIE_RUNTIME}', MOONPIE_HF_HOME: known.MOONPIE_HF_HOME ?? '${MOONPIE_HF_HOME}' };
  for (const [name, value] of Object.entries(known)) if (name in raw) raw[name] = value;
  const out: Record<string, string> = {};
  const resolve = (name: string, depth: number): string => {
    if (name === 'HOME') return userHome;
    if (out[name] !== undefined) return out[name];
    const value = raw[name];
    if (value === undefined || depth > 8 || value === `\${${name}}`) return `\${${name}}`;
    out[name] = value.replace(PLACEHOLDER, (whole, inner: string) => (inner === 'HOME' || inner in raw ? resolve(inner, depth + 1) : whole)).replace(/(.)\/+$/, '$1');
    return out[name];
  };
  for (const name of Object.keys(raw)) resolve(name, 0);
  return out;
}

export function expandWorkerPaths<T>(value: T, roots: Record<string, string>): T {
  if (typeof value === 'string') return value.replace(PLACEHOLDER, (whole, name: string) => roots[name] ?? whole) as T;
  if (Array.isArray(value)) return value.map((item) => expandWorkerPaths(item, roots)) as T;
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, expandWorkerPaths(item, roots)])) as T;
  return value;
}

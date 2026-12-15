import { randomInt } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import type { JobKind } from '@moonpie/shared';
import type { Principal } from '../auth/principal.js';
import { ApiError } from '../http/errors.js';
import type { RouteContext } from '../http/registry.js';
import { isRecord } from '../util/misc.js';
import type { Api } from './api.js';
import { INCOGNITO_DIR, KIND_DIR, type JobRecord } from './jobs.js';
import { singerPhrase, withSinger } from './music.js';

/**
 * `POST /v1/jobs/{id}/rerun`: the same job again, with the same settings and the same input files (uploaded
 * pictures, keyframes, references, a style reference song), so nobody has to upload anything twice. The new job gets
 * its own copy of the inputs: deleting either job never breaks the other. Optional overrides: `seed` (a number, or
 * "random"), `prompt`, `name`.
 *
 * Only the caller's own jobs (admins: any), of a kind the caller's scopes cover. Voice and avatar jobs, hidden
 * helper jobs and jobs imported from the old studios cannot be run again this way: the answer is 409 with
 * `fallback: "form"`, and the Studio then fills the form instead.
 */

/** Kinds a rerun can repeat from the job record alone. */
export const RERUN_KINDS: readonly JobKind[] = ['image', 'cutout', '3d', 'sound', 'music', 'video'];
/** Kinds with a text prompt that may be changed on a rerun, and the length each accepts (as on its create route). */
const PROMPT_LIMITS: Partial<Record<JobKind, [number, number]>> = { image: [1, 8000], sound: [2, 600], video: [2, 2000], music: [0, 1000] };
/** Fields that belong to the old job only: library flags, and its webhook state and log excerpt (SEC-36). */
const DROP_META = ['favorite', 'voice_swap_job', 'voice_swap_error', 'rerun_of', 'callback', 'log_excerpt'];
const MAX_SEED = 2 ** 31 - 1;

export interface RerunOverrides {
  seed?: number;
  prompt?: string;
  name?: string | null;
}

const unprocessable = (message: string, param?: string): ApiError => new ApiError(422, 'invalid_request', message, param ? { param } : {});
const notAgain = (message: string): ApiError => new ApiError(409, 'conflict', message, { extra: { fallback: 'form' } });

/** The overrides of a rerun body, checked. `kind` decides whether a prompt or a seed can be changed at all. */
export function rerunOverrides(body: Record<string, unknown>, kind: JobKind): RerunOverrides {
  const out: RerunOverrides = {};
  if (body.seed !== undefined && body.seed !== null) {
    if (kind === 'cutout') throw unprocessable('A background removal has no seed to change', 'seed');
    if (body.seed === 'random') out.seed = randomInt(0, MAX_SEED);
    else if (typeof body.seed === 'number' && Number.isInteger(body.seed) && body.seed >= 0 && body.seed <= MAX_SEED) out.seed = body.seed;
    else throw unprocessable(`seed must be a whole number from 0 to ${MAX_SEED}, or "random"`, 'seed');
  }
  if (body.prompt !== undefined && body.prompt !== null) {
    const limits = PROMPT_LIMITS[kind];
    if (!limits) throw unprocessable(`A ${kind === '3d' ? '3D' : kind} job has no prompt to change`, 'prompt');
    if (typeof body.prompt !== 'string') throw unprocessable('prompt must be a string', 'prompt');
    const prompt = body.prompt.trim();
    if (prompt.length < Math.max(1, limits[0]) && kind !== 'music') throw unprocessable(limits[0] <= 1 ? 'prompt must not be blank' : `prompt must be at least ${limits[0]} characters`, 'prompt');
    if (prompt.length > limits[1]) throw unprocessable(`prompt must be at most ${limits[1]} characters`, 'prompt');
    out.prompt = prompt;
  }
  if (body.name !== undefined) {
    if (body.name !== null && (typeof body.name !== 'string' || body.name.length > 80)) throw unprocessable('name must be a string of at most 80 characters', 'name');
    out.name = typeof body.name === 'string' ? body.name.trim() || null : null;
  }
  return out;
}

/** Every `{ path }` reference in a worker spec (stored uploads, other jobs' outputs), with a way to change it. */
export function specPaths(spec: unknown): { get: () => string; set: (path: string) => void }[] {
  const found: { get: () => string; set: (path: string) => void }[] = [];
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) walk(item);
      return;
    }
    if (!isRecord(value)) return;
    if (typeof value.path === 'string') {
      const holder = value;
      found.push({ get: () => holder.path as string, set: (path) => { holder.path = path; } });
    }
    for (const [key, item] of Object.entries(value)) if (key !== 'path') walk(item);
  };
  walk(spec);
  return found;
}

const inside = (root: string, path: string): boolean => {
  const base = resolve(root);
  const full = resolve(path);
  return full === base || full.startsWith(base + sep);
};

/**
 * Why the input files of a job (`paths`, from its spec) cannot be used for a rerun, or null when they all can: each
 * must be a file inside the outputs directory. `jobDir` is the job's own directory (its uploads live there).
 */
export function missingInput(paths: readonly string[], outputs: string, jobDir: string): string | null {
  for (const path of paths) {
    if (!inside(outputs, path)) return 'An input of this job is outside the server\'s outputs: the form is filled in instead.';
    let ok = false;
    try {
      ok = statSync(path).isFile();
    } catch {
      ok = false;
    }
    if (!ok) return inside(jobDir, path) ? 'The files this job was made from are gone: the form is filled in instead.' : 'A picture or song this job used was deleted from the library: the form is filled in instead.';
  }
  return null;
}

/** Copy a directory tree (regular files only; links are skipped). */
function copyTree(from: string, to: string): void {
  mkdirSync(to, { recursive: true });
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    if (entry.isDirectory()) copyTree(join(from, entry.name), join(to, entry.name));
    else if (entry.isFile()) copyFileSync(join(from, entry.name), join(to, entry.name));
  }
}

/**
 * The prompt the worker gets for a new style text. A song's worker prompt carries the singer words after the style
 * (kinds.ts `music`), rebuilt here from the singer choices the job recorded.
 */
function workerPrompt(record: JobRecord, prompt: string): { prompt: string; singer?: string } {
  if (record.kind !== 'music') return { prompt };
  const pub = record.params.public;
  if (pub.instrumental === true) return { prompt };
  const tones = Array.isArray(pub.voice_tone) ? pub.voice_tone.map(String) : [];
  const pick = (value: unknown): string => (typeof value === 'string' && value ? value : 'auto');
  const singer = singerPhrase({ range: pick(pub.voice_range), tones, delivery: pick(pub.delivery), harmony: pick(pub.harmony) }, prompt);
  const full = withSinger(prompt, singer);
  if (full.length > 1000) throw unprocessable(`The style text and the singer choices together are longer than 1000 characters: shorten the style by ${full.length - 1000}`, 'prompt');
  const lyrics = typeof pub.lyrics === 'string' ? pub.lyrics : '';
  if (prompt.length < 2 && lyrics.length < 2) throw unprocessable('Describe the style of the song or write some lyrics', 'prompt');
  return { prompt: full, ...(pub.engine === 'ace' ? { singer } : {}) };
}

/** Why a job cannot be run again from its record, or null when it can. */
export function rerunRefusal(record: JobRecord): string | null {
  if (!RERUN_KINDS.includes(record.kind)) return record.kind === 'voice' ? 'Speech is made again from the form: the text and voice are filled in for you.' : 'An avatar clip is made again from the avatar panel.';
  if (record.params.meta.logical_op === 'recast') return 'A recast is made again from the Recast form: upload the video and the pictures again.';
  if (record.params.meta.hidden === true) return 'This is a helper job of another result; run that one again instead.';
  if (record.params.meta.imported) return 'This job came from the old studio and did not keep what it was made from: the form is filled in instead.';
  if (!isRecord(record.params.spec) || Object.keys(record.params.spec).length === 0) return 'This job did not keep its settings: the form is filled in instead.';
  return null;
}

/** The same job again (see the top of this file). Answers like a create route: 202 and the new job. */
export function rerunJob(api: Api, rc: RouteContext, principal: Principal, kinds?: JobKind[]): Record<string, unknown> {
  const id = (rc.req.params as { id: string }).id;
  const record = api.job(principal, id, kinds);
  const body = isRecord(rc.req.body) ? rc.req.body : {};
  const refusal = rerunRefusal(record);
  if (refusal) throw notAgain(refusal);
  const overrides = rerunOverrides(body, record.kind);
  if ((record.params.meta.logical_op ?? record.params.op) === 'upscale' && (overrides.seed !== undefined || overrides.prompt !== undefined)) throw unprocessable('An upscale has no seed or prompt to change: run it again as it is', overrides.seed !== undefined ? 'seed' : 'prompt');
  const jobs = api.jobs;
  const caller = api.caller(rc, principal);
  if (!api.pool.hasGenerator(record.model)) throw new ApiError(503, 'model_unavailable', `${record.model} is not installed on this server any more`);
  const unhealthy = api.pool.unhealthyReason(record.model);
  if (unhealthy) throw new ApiError(503, 'model_unavailable', `${record.model} is not available: ${unhealthy}`);

  const spec = structuredClone(record.params.spec);
  const pub = structuredClone(record.params.public);
  const meta: Record<string, unknown> = structuredClone(record.params.meta);
  for (const key of DROP_META) delete meta[key];

  // Every file the job was made from must still be there, inside the outputs directory.
  const outputs = api.ctx.paths.outputs;
  const oldDir = jobs.dirOf(record);
  const refs = specPaths(spec);
  const missing = missingInput(refs.map((ref) => ref.get()), outputs, oldDir);
  if (missing) throw notAgain(missing);

  jobs.admit(principal, record.kind, record.model, 1);
  const newId = jobs.newId(record.kind);
  const incognito = caller.incognito ?? record.incognito ?? null;
  // An incognito job keeps its files in the incognito area (where `dirOf` will look once it is submitted).
  const newDir = incognito ? join(outputs, INCOGNITO_DIR, KIND_DIR[record.kind], newId) : jobs.dir(record.kind, newId);
  // The new job's own copy of the uploads (inputs/), so deleting either job never breaks the other.
  const oldInputs = join(oldDir, 'inputs');
  if (existsSync(oldInputs)) copyTree(oldInputs, join(newDir, 'inputs'));
  for (const ref of refs) {
    const path = resolve(ref.get());
    if (inside(oldInputs, path)) ref.set(join(newDir, 'inputs', path.slice(resolve(oldInputs).length + 1)));
  }

  if (overrides.seed !== undefined) {
    if ('seed' in spec) spec.seed = overrides.seed;
    pub.seed = overrides.seed;
  }
  if (overrides.prompt !== undefined) {
    const made = workerPrompt(record, overrides.prompt);
    if ('prompt' in spec) spec.prompt = made.prompt;
    if (made.singer !== undefined && 'singer' in spec) spec.singer = made.singer;
    pub.prompt = overrides.prompt;
  }
  if (overrides.name !== undefined) meta.name = overrides.name;
  meta.rerun_of = record.id;
  if ('favorite' in record.params.meta) meta.favorite = false;

  let made: JobRecord;
  try {
    made = jobs.submit({
      id: newId,
      kind: record.kind,
      model: record.model,
      op: record.params.op,
      spec,
      public: pub,
      meta,
      principal,
      cls: caller.cls,
      lease: record.params.lease,
      incognito,
    });
  } catch (error) {
    // Not submitted (the server is stopping, say): the copied inputs would be left behind with no job.
    rmSync(newDir, { recursive: true, force: true });
    throw error;
  }
  return api.created(rc, null, [made]);
}

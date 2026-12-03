import { resolve, sep } from 'node:path';
import { RECIPE_KIND_LABEL, type RecipeDoc, type RecipeFromJob, type RecipeLineageStep, type RecipeStep, type RecipeStepKind } from '@moonpie/shared';
import { specPaths } from '../generators/rerun.js';
import type { JobRecord } from '../generators/jobs.js';

/**
 * "How this was made": the chain of jobs behind a result, and that chain as a recipe draft. A job's parent is its
 * `meta.parent_id`, else the job whose output file its spec reads (the image a 3D model was made from), else the
 * first library picture it used as a reference. Pure: the caller supplies the lookups.
 */

const JOB_TO_STEP: Record<string, RecipeStepKind | undefined> = { image: 'image', cutout: 'cutout', '3d': '3d', sound: 'sound', music: 'music', video: 'video', voice: 'speech' };
/** The request fields of each kind a recipe step keeps (the rest belongs to that one job: its seed, its inputs). */
export const KEEP: Record<RecipeStepKind, readonly string[]> = {
  llm: [], assemble: [],
  image: ['prompt', 'width', 'height', 'steps'],
  cutout: [],
  '3d': ['engine', 'mode', 'resolution', 'params', 'gaussian', 'smooth_shading'],
  sound: ['prompt', 'engine', 'seconds', 'steps', 'cfg_scale', 'negative_prompt', 'normalize', 'window_seconds'],
  music: ['prompt', 'lyrics', 'instrumental', 'seconds', 'negative_prompt', 'vocal', 'quality', 'engine', 'voice_range', 'voice_tone', 'delivery', 'harmony'],
  video: ['prompt', 'negative_prompt', 'resolution', 'aspect', 'seconds', 'quality', 'guidance'],
  speech: ['input', 'voice', 'speed', 'engine'],
};
const STEP_IDS: Record<RecipeStepKind, string> = { llm: 'write', image: 'paint', cutout: 'cutout', '3d': 'model', sound: 'sound', music: 'music', speech: 'speak', video: 'film', assemble: 'pack' };

export interface LineageLookup {
  /** A job the caller may see, or null. */
  job(id: string): JobRecord | null;
  /** The directory of a job's files. */
  dirOf(record: JobRecord): string;
  /** The outputs root (`paths.outputs`). */
  outputs: string;
}

/** The id of the job that fed `record`, if it can be told. */
export function parentOf(record: JobRecord, lookup: LineageLookup): string | null {
  const meta = record.params.meta;
  if (typeof meta.parent_id === 'string' && meta.parent_id) return meta.parent_id;
  const own = resolve(lookup.dirOf(record)) + sep;
  const root = resolve(lookup.outputs) + sep;
  for (const ref of specPaths(record.params.spec)) {
    const path = resolve(ref.get());
    if (path.startsWith(own) || !path.startsWith(root)) continue;
    // outputs/<kind dir>/<job id>/<file>
    const parts = path.slice(root.length).split(sep);
    const id = parts.length >= 3 ? parts[parts.length - 2] : undefined;
    if (id && id !== record.id && lookup.job(id)) return id;
  }
  const refs = record.params.public.reference_ids;
  if (Array.isArray(refs) && typeof refs[0] === 'string' && lookup.job(refs[0])) return refs[0];
  return null;
}

const titleOf = (record: JobRecord): string => {
  const name = record.params.meta.name;
  if (typeof name === 'string' && name) return name;
  const prompt = record.params.public.prompt ?? record.params.public.input;
  return typeof prompt === 'string' && prompt ? prompt.slice(0, 60) : record.kind === '3d' ? '3D model' : record.kind;
};

/** The chain behind `record`, oldest first (at most 12 jobs back). */
export function lineageOf(record: JobRecord, lookup: LineageLookup): RecipeLineageStep[] {
  const chain: JobRecord[] = [record];
  const seen = new Set([record.id]);
  for (let current = record; chain.length < 12; ) {
    const id = parentOf(current, lookup);
    const parent = id && !seen.has(id) ? lookup.job(id) : null;
    if (!parent) break;
    chain.unshift(parent);
    seen.add(parent.id);
    current = parent;
  }
  return chain.map((job, index) => {
    const prompt = job.params.public.prompt ?? job.params.public.input;
    return {
      job_id: job.id,
      kind: job.kind,
      model: job.model,
      title: titleOf(job),
      prompt: typeof prompt === 'string' && prompt ? prompt : null,
      params: job.params.public,
      parent_id: index > 0 ? (chain[index - 1] as JobRecord).id : null,
      created_at: job.createdAt,
    };
  });
}

/** The chain as a recipe: one step per job, the first prompt as the blank, each step fed by the one before it. */
export function draftFromLineage(chain: RecipeLineageStep[], name: string): RecipeFromJob {
  const notes: string[] = [];
  const steps: RecipeStep[] = [];
  const used = new Set<string>();
  let blankExample: string | null = null;
  let previous: { id: string; kind: RecipeStepKind } | null = null;
  const stepId = (kind: RecipeStepKind): string => {
    let id = STEP_IDS[kind];
    for (let n = 2; used.has(id); n += 1) id = `${STEP_IDS[kind]}_${n}`;
    used.add(id);
    return id;
  };
  for (const job of chain) {
    const kind = JOB_TO_STEP[job.kind];
    if (!kind) {
      notes.push(`"${job.title}" is a ${job.kind} job, which a recipe cannot run: it was left out.`);
      continue;
    }
    // A cutout shows its source picture's request; what made the picture is the step before it.
    const settings: Record<string, unknown> = {};
    if (kind !== 'cutout') for (const key of KEEP[kind]) if (job.params[key] !== undefined && job.params[key] !== null && job.params[key] !== '') settings[key] = job.params[key];
    const textKey = kind === 'speech' ? 'input' : 'prompt';
    if (typeof settings[textKey] === 'string' && blankExample === null && kind !== 'cutout') {
      blankExample = settings[textKey] as string;
      settings[textKey] = '{{input}}';
    }
    const needsPicture = kind === 'cutout' || kind === '3d';
    const pictureBefore = previous && (previous.kind === 'image' || previous.kind === 'cutout') ? previous : null;
    if (needsPicture) {
      if (!pictureBefore) {
        // The picture was uploaded: the recipe paints one from the blank instead.
        const paint = stepId('image');
        steps.push({ id: paint, kind: 'image', title: RECIPE_KIND_LABEL.image, settings: { prompt: '{{input}}' } });
        notes.push(`"${job.title}" started from an uploaded picture, which a recipe cannot carry: the recipe paints one from the blank instead.`);
        previous = { id: paint, kind: 'image' };
        settings.image = `{{steps.${paint}.result}}`;
      } else {
        settings.image = `{{steps.${pictureBefore.id}.result}}`;
      }
    } else if (kind === 'video' && pictureBefore) {
      settings.image = `{{steps.${pictureBefore.id}.result}}`;
    } else if (kind === 'video' && job.params.mode !== undefined && job.params.mode !== 'text') {
      notes.push(`The clip "${job.title}" used uploaded pictures, which a recipe cannot carry: its step works from the prompt alone.`);
    } else if (kind === 'image' && typeof job.params.references === 'number' && job.params.references > 0) {
      if (previous?.kind === 'image' || previous?.kind === 'cutout') settings.references = [`{{steps.${previous.id}.result}}`];
      else notes.push(`The picture "${job.title}" used reference pictures that were uploaded: its step works from the prompt alone.`);
    }
    const id = stepId(kind);
    steps.push({ id, kind, title: RECIPE_KIND_LABEL[kind], settings });
    previous = { id, kind };
  }
  const hasBlank = steps.some((step) => JSON.stringify(step.settings).includes('{{input}}'));
  if (steps.length > 1) steps.push({ id: stepId('assemble'), kind: 'assemble', title: RECIPE_KIND_LABEL.assemble, settings: hasBlank ? { collection: '{{input}}' } : {} });
  const example = blankExample ?? '';
  const draft: RecipeDoc = {
    format: 'moonpie-recipe',
    version: 1,
    name: name.slice(0, 80) || 'New recipe',
    description: '',
    blanks: steps.some((step) => JSON.stringify(step.settings).includes('{{input}}')) ? [{ name: 'input', label: 'The blank', example: example.slice(0, 300) }] : [],
    steps,
  };
  return { chain, draft, notes };
}

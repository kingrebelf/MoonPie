/**
 * Recipes (docs/RECIPES.md): a short chain of whole studio jobs with one or two blanks, saved as a small JSON file
 * and run again from the web, a schedule, an incoming webhook, a chat command or an agent tool.
 *
 * A recipe is a list of steps. Each step has a kind (`llm`, `image`, `cutout`, `3d`, `sound`, `music`, `speech`,
 * `video`, `assemble`) and the settings of that kind's create request, in which `{{input}}` (the first blank),
 * `{{inputs.<name>}}` (any blank), `{{steps.<id>.<field>}}` (a field an `llm` step wrote) and
 * `{{steps.<id>.result}}` (the result of an earlier step, as a picture or sound input) are filled in when it runs.
 * Deliberately not a node editor: a chain of whole jobs, where a step starts as soon as the steps it names are done.
 */
import { z } from 'zod';

export const RECIPE_FORMAT = 'moonpie-recipe';
export const RECIPE_VERSION = 1;
export const RECIPE_STEP_KINDS = ['llm', 'image', 'cutout', '3d', 'sound', 'music', 'speech', 'video', 'assemble'] as const;
export type RecipeStepKind = (typeof RECIPE_STEP_KINDS)[number];

export const RECIPE_LIMITS = {
  maxSteps: 12,
  maxBlanks: 4,
  /** A blank's value when a recipe runs. */
  maxBlankChars: 2000,
  /** The JSON of one recipe. */
  maxBytes: 64 * 1024,
  /** Recipes one account may keep. */
  maxPerOwner: 100,
  /** Runs one account may have going at once; more are refused with 429. */
  maxActiveRuns: 4,
  /** Finished runs kept per recipe (older ones are forgotten; their results stay in the library). */
  keepRuns: 50,
  /** Fields an `llm` step may write. */
  maxFields: 8,
} as const;

/** What each kind is called on a step tile. */
export const RECIPE_KIND_LABEL: Record<RecipeStepKind, string> = {
  llm: 'Write', image: 'Paint', cutout: 'Cut out', '3d': '3D', sound: 'Sound', music: 'Music', speech: 'Speak', video: 'Film', assemble: 'Pack',
};

/** The setting of each kind that takes the result of an earlier step (`{{steps.<id>.result}}`). */
export const RECIPE_SOURCE_SETTING: Partial<Record<RecipeStepKind, string>> = { cutout: 'image', '3d': 'image', video: 'image' };

const ID = /^[a-z][a-z0-9_]{0,23}$/;

export const RecipeBlankSchema = z.object({
  /** `input` for the first blank by convention; used as `{{inputs.<name>}}`. */
  name: z.string().regex(ID, 'a blank\'s name is lower-case letters, digits and _'),
  label: z.string().trim().min(1).max(60),
  /** Shown as the placeholder ("a tin robot gardener with a tiny watering can"). */
  example: z.string().max(300).default(''),
  /** Used when a run leaves the blank empty. Without one the blank must be filled. */
  default: z.string().max(RECIPE_LIMITS.maxBlankChars).optional(),
});
export type RecipeBlank = z.infer<typeof RecipeBlankSchema>;

export const RecipeStepSchema = z.object({
  id: z.string().regex(ID, 'a step id is lower-case letters, digits and _'),
  kind: z.enum(RECIPE_STEP_KINDS),
  /** Shown on the tile. Default: the kind's word ("Paint"). */
  title: z.string().trim().max(40).optional(),
  /**
   * The create request of the kind (as `POST /v1/images/generations`, `/v1/sounds`, `/v1/music`, `/v1/videos`,
   * `/v1/assets`, `/v1/audio/speech` take it), with placeholders in its strings. `llm`: `{ instruction, fields: {
   * name: "what to write" }, model? }`. `assemble`: `{ collection?: "name" }`.
   */
  settings: z.record(z.string(), z.unknown()).default({}),
  /**
   * Stop after this step and let the person choose one of its results (a step that makes several variations). Runs
   * nobody is watching (schedule, webhook, chat, agent, Moonlight) take the first.
   */
  pick: z.boolean().optional(),
});
export type RecipeStep = z.infer<typeof RecipeStepSchema>;

export const RecipeSchema = z
  .object({
    format: z.literal(RECIPE_FORMAT).default(RECIPE_FORMAT),
    version: z.literal(RECIPE_VERSION).default(RECIPE_VERSION),
    name: z.string().trim().min(1).max(80),
    description: z.string().max(500).default(''),
    blanks: z.array(RecipeBlankSchema).max(RECIPE_LIMITS.maxBlanks).default([]),
    steps: z.array(RecipeStepSchema).min(1, 'a recipe needs at least one step').max(RECIPE_LIMITS.maxSteps),
  })
  .superRefine((recipe, ctx) => {
    for (const message of recipeIssues(recipe as RecipeDoc)) ctx.addIssue({ code: 'custom', message });
  });
/** A recipe as it is stored and exported: this object is the whole file. */
export type RecipeDoc = z.infer<typeof RecipeSchema>;
export type RecipeInput = z.input<typeof RecipeSchema>;

// ---- placeholders (pure) ------------------------------------------------------------------------------------

const PLACEHOLDER = /\{\{\s*([A-Za-z0-9_.]+)\s*\}\}/g;
const WHOLE = /^\s*\{\{\s*([A-Za-z0-9_.]+)\s*\}\}\s*$/;

/** Every placeholder path in a value (strings inside objects and lists included), in order of first use. */
export function recipePlaceholders(value: unknown): string[] {
  const found: string[] = [];
  const walk = (v: unknown): void => {
    if (typeof v === 'string') for (const match of v.matchAll(PLACEHOLDER)) found.push(match[1] as string);
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v !== null && typeof v === 'object') Object.values(v).forEach(walk);
  };
  walk(value);
  return [...new Set(found)];
}

/** The steps a step waits for: every `steps.<id>...` it names. */
export function recipeStepDeps(step: Pick<RecipeStep, 'settings'>): string[] {
  return [...new Set(recipePlaceholders(step.settings).filter((path) => path.startsWith('steps.')).map((path) => path.split('.')[1] as string))];
}

/** `steps.<id>.result` when the whole string is that one placeholder (a job reference, not text), else null. */
export function recipeResultRef(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const match = WHOLE.exec(value);
  const parts = match ? (match[1] as string).split('.') : [];
  return parts.length === 3 && parts[0] === 'steps' && parts[2] === 'result' ? (parts[1] as string) : null;
}

/** What is wrong with a recipe beyond its shape, in words. Empty when it can run. */
export function recipeIssues(recipe: RecipeDoc): string[] {
  const issues: string[] = [];
  const blanks = new Set<string>();
  for (const blank of recipe.blanks ?? []) {
    if (blanks.has(blank.name)) issues.push(`two blanks are named "${blank.name}"`);
    blanks.add(blank.name);
  }
  const seen = new Map<string, RecipeStep>();
  for (const step of recipe.steps ?? []) {
    if (seen.has(step.id)) issues.push(`two steps have the id "${step.id}"`);
    for (const path of recipePlaceholders(step.settings)) {
      const parts = path.split('.');
      if (path === 'input') {
        if (!recipe.blanks?.length) issues.push(`step "${step.id}" uses {{input}} but the recipe has no blank`);
      } else if (parts[0] === 'inputs' && parts.length === 2) {
        if (!blanks.has(parts[1] as string)) issues.push(`step "${step.id}" uses the blank "${parts[1]}", which the recipe does not have`);
      } else if (parts[0] === 'steps' && parts.length === 3) {
        const earlier = seen.get(parts[1] as string);
        if (!earlier) issues.push(`step "${step.id}" uses the step "${parts[1]}", which does not come before it`);
        else if (parts[2] === 'result' && (earlier.kind === 'llm' || earlier.kind === 'assemble')) issues.push(`step "${step.id}" uses the result of "${earlier.id}", but a ${RECIPE_KIND_LABEL[earlier.kind]} step makes no file`);
        else if (parts[2] !== 'result' && earlier.kind !== 'llm') issues.push(`step "${step.id}" uses {{${path}}}, but only a Write step has named fields`);
        else if (parts[2] !== 'result' && earlier.kind === 'llm' && !Object.hasOwn(llmFields(earlier), parts[2] as string)) issues.push(`step "${step.id}" uses {{${path}}}, but the step "${earlier.id}" writes no field "${parts[2]}"`);
      } else {
        issues.push(`step "${step.id}" has a placeholder {{${path}}} that means nothing: use {{input}}, {{inputs.name}}, {{steps.id.field}} or {{steps.id.result}}`);
      }
    }
    if (step.kind === 'llm') {
      const fields = Object.keys(llmFields(step));
      if (typeof step.settings.instruction !== 'string' || !step.settings.instruction.trim()) issues.push(`the Write step "${step.id}" needs an instruction`);
      if (fields.length === 0) issues.push(`the Write step "${step.id}" needs at least one field to write`);
      if (fields.length > RECIPE_LIMITS.maxFields) issues.push(`the Write step "${step.id}" writes more than ${RECIPE_LIMITS.maxFields} fields`);
      for (const field of fields) if (!ID.test(field) || field === 'result') issues.push(`the Write step "${step.id}" has a field "${field}": use lower-case letters, digits and _ (and not "result")`);
    }
    const source = RECIPE_SOURCE_SETTING[step.kind];
    if ((step.kind === 'cutout' || step.kind === '3d') && source && !recipeResultRef(step.settings[source])) issues.push(`the ${RECIPE_KIND_LABEL[step.kind]} step "${step.id}" needs \`${source}\` set to the result of an earlier step, as {{steps.<id>.result}}`);
    if (step.kind === 'video' && step.settings.image !== undefined && step.settings.image !== null && !recipeResultRef(step.settings.image)) issues.push(`the Film step "${step.id}" takes its first frame as {{steps.<id>.result}}`);
    if (step.pick && (step.kind === 'llm' || step.kind === 'assemble' || step.kind === 'cutout' || step.kind === 'speech')) issues.push(`the step "${step.id}" makes one result: there is nothing to pick from`);
    seen.set(step.id, step);
  }
  return issues;
}

/** The fields an `llm` step writes: `{ name: "what to write" }`. */
export function llmFields(step: Pick<RecipeStep, 'settings'>): Record<string, string> {
  const fields = step.settings.fields;
  if (fields === null || typeof fields !== 'object' || Array.isArray(fields)) return {};
  return Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, typeof value === 'string' ? value : '']));
}

/** What fills a recipe's placeholders at run time. */
export interface RecipeScope {
  inputs: Record<string, string>;
  /** Per finished step: its written fields (an `llm` step) and whether it has a result. */
  steps: Record<string, { fields?: Record<string, string>; result?: string | null }>;
}

/** One placeholder's text. A `result` named inside a longer string becomes the result's job id. */
function scopeText(scope: RecipeScope, path: string, blanks: readonly RecipeBlank[]): string {
  const parts = path.split('.');
  if (path === 'input') return scope.inputs[blanks[0]?.name ?? 'input'] ?? '';
  if (parts[0] === 'inputs') return scope.inputs[parts[1] as string] ?? '';
  if (parts[0] === 'steps') {
    const step = scope.steps[parts[1] as string];
    if (parts[2] === 'result') return step?.result ?? '';
    return step?.fields?.[parts[2] as string] ?? '';
  }
  return '';
}

/**
 * A step's settings with the placeholders filled. A setting that is exactly `{{steps.<id>.result}}` is left as it is
 * (the runner turns it into that job's file); everything else becomes text.
 */
export function fillRecipeSettings(settings: Record<string, unknown>, scope: RecipeScope, blanks: readonly RecipeBlank[]): Record<string, unknown> {
  const walk = (value: unknown): unknown => {
    if (typeof value === 'string') return recipeResultRef(value) ? value : value.replace(PLACEHOLDER, (_m, path: string) => scopeText(scope, path, blanks));
    if (Array.isArray(value)) return value.map(walk);
    if (value !== null && typeof value === 'object') return Object.fromEntries(Object.entries(value).filter(([key]) => key !== '__proto__' && key !== 'constructor' && key !== 'prototype').map(([key, item]) => [key, walk(item)]));
    return value;
  };
  return walk(settings) as Record<string, unknown>;
}

/** The blanks' values for a run: trimmed, defaults filled; throws a sentence when one is missing or too long. */
export function resolveRecipeInputs(recipe: Pick<RecipeDoc, 'blanks'>, given: Record<string, unknown> | string | undefined | null): Record<string, string> {
  const blanks = recipe.blanks ?? [];
  const raw: Record<string, unknown> = typeof given === 'string' ? (blanks[0] ? { [blanks[0].name]: given } : {}) : (given ?? {});
  const out: Record<string, string> = {};
  for (const blank of blanks) {
    const value = raw[blank.name] ?? (blank === blanks[0] ? raw.input : undefined);
    const text = (typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value)).trim() || (blank.default ?? '');
    if (!text) throw new Error(`fill in "${blank.label}"`);
    if (text.length > RECIPE_LIMITS.maxBlankChars) throw new Error(`"${blank.label}" is longer than ${RECIPE_LIMITS.maxBlankChars} characters`);
    out[blank.name] = text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
  }
  return out;
}

// ---- the API --------------------------------------------------------------------------------------------------

export const RECIPE_TRIGGERS = ['web', 'schedule', 'webhook', 'channel', 'agent', 'moonlight', 'api'] as const;
export type RecipeTrigger = (typeof RECIPE_TRIGGERS)[number];
/** Triggers nobody is watching: `pick` steps take the first result, and jobs default to the `batch` class. */
export const RECIPE_UNATTENDED: readonly RecipeTrigger[] = ['schedule', 'webhook', 'moonlight'];

export type RecipeStepState = 'waiting' | 'running' | 'awaiting_pick' | 'done' | 'failed' | 'cancelled';
export type RecipeRunState = 'running' | 'awaiting_pick' | 'succeeded' | 'failed' | 'cancelled';

export interface RecipeRunStep {
  id: string;
  kind: RecipeStepKind;
  title: string;
  state: RecipeStepState;
  /** Every job the step made (its variations). */
  job_ids: string[];
  /** The one later steps use. */
  result: string | null;
  /** What an `llm` step wrote. */
  fields: Record<string, string> | null;
  /** Why it is still waiting, in words ("the image queue is full", "waiting for Paint"). */
  waiting_reason: string | null;
  error: string | null;
  started_at: number | null;
  finished_at: number | null;
  /** `assemble`: the library collection it made. */
  collection_id?: string | null;
}

export interface RecipeRun {
  id: string;
  recipe_id: string | null;
  recipe_name: string;
  state: RecipeRunState;
  trigger: RecipeTrigger;
  inputs: Record<string, string>;
  steps: RecipeRunStep[];
  /** Queue class of its jobs. */
  priority: 'interactive' | 'standard' | 'batch';
  error: string | null;
  created_at: number;
  finished_at: number | null;
  /** The recipe as it was when the run started (a later edit does not change a run). */
  recipe: RecipeDoc;
}

export interface Recipe {
  id: string;
  /** `user:<id>` or `key:<id>`. */
  owner: string;
  owner_name: string | null;
  /** Everyone on this server may see and run it (only its owner and admins may change it). */
  shared: boolean;
  mine: boolean;
  runs: number;
  last_run_at: number | null;
  created_at: number;
  updated_at: number;
  /** A built-in example (cannot be changed; copy it to edit). */
  builtin?: boolean;
  recipe: RecipeDoc;
}

export const RecipeCreateSchema = z.object({ recipe: z.unknown(), shared: z.boolean().optional() });
export const RecipeUpdateSchema = z.object({ recipe: z.unknown().optional(), shared: z.boolean().optional() });
export const RecipeRunCreateSchema = z.object({
  /** The blanks by name, or one string for the first blank. */
  inputs: z.union([z.record(z.string(), z.string()), z.string()]).optional(),
  /** Queue class: never above the caller's own. */
  priority: z.enum(['interactive', 'standard', 'batch']).optional(),
});
export const RecipePickSchema = z.object({ job_id: z.string().min(1).max(64) });

export const RECIPE_ROUTES = {
  list: '/v1/recipes',
  one: '/v1/recipes/:id',
  export: '/v1/recipes/:id/export',
  import: '/v1/recipes/import',
  /** "How this was made": the chain behind a finished result, as a recipe draft. */
  fromJob: '/v1/recipes/from-job/:job',
  runs: '/v1/recipes/:id/runs',
  allRuns: '/v1/recipe-runs',
  run: '/v1/recipe-runs/:id',
  runCancel: '/v1/recipe-runs/:id/cancel',
  /** Run it again from the step that failed. */
  runResume: '/v1/recipe-runs/:id/resume',
  /** Choose one of a step's variations (or swap the one chosen): the steps after it run again. */
  runPick: '/v1/recipe-runs/:id/steps/:step/pick',
  /** Run one step again (and the steps that use it). */
  runRedo: '/v1/recipe-runs/:id/steps/:step/redo',
} as const;

/** How a job in a "How this was made" chain is shown. */
export interface RecipeLineageStep {
  job_id: string;
  kind: string;
  model: string;
  title: string;
  prompt: string | null;
  /** The request it was made with (what Run again keeps). */
  params: Record<string, unknown>;
  /** The job that fed it, if any. */
  parent_id: string | null;
  created_at: number;
}

export interface RecipeFromJob {
  /** Oldest first: the chain that led to the result. */
  chain: RecipeLineageStep[];
  /** The chain as a recipe, the first prompt turned into the blank. */
  draft: RecipeDoc;
  /** What could not be carried over, in words (an uploaded picture, a kind recipes cannot run). */
  notes: string[];
}

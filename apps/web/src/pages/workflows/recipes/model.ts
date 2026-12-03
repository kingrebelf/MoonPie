/** The recipe editor's pure parts: new steps, the text a step is mostly about, where a step takes its picture from. */
import { RECIPE_KIND_LABEL, RECIPE_SOURCE_SETTING, recipeResultRef } from '@moonpie/shared';
import type { RecipeDoc, RecipeRun, RecipeStep, RecipeStepKind } from '@moonpie/shared';

export const STEP_KINDS: readonly RecipeStepKind[] = ['llm', 'image', 'cutout', '3d', 'speech', 'video', 'sound', 'music', 'assemble'];
export const KIND_HINT: Record<RecipeStepKind, string> = {
  llm: 'The language model writes named pieces of text for later steps.',
  image: 'A picture from a prompt.',
  cutout: 'The subject of a picture, on a transparent background.',
  '3d': 'A 3D model of a cut-out picture.',
  speech: 'A voice reads a line.',
  video: 'A short clip from a prompt (and a first frame).',
  sound: 'A sound effect from a prompt.',
  music: 'A song or an instrumental from a style.',
  assemble: 'Every result in one Library collection.',
};
/** The one text setting each kind is mostly about. */
export const MAIN_TEXT: Partial<Record<RecipeStepKind, { key: string; label: string }>> = {
  llm: { key: 'instruction', label: 'What to write' },
  image: { key: 'prompt', label: 'Prompt' },
  speech: { key: 'input', label: 'Line to speak' },
  video: { key: 'prompt', label: 'Prompt' },
  sound: { key: 'prompt', label: 'Prompt' },
  music: { key: 'prompt', label: 'Style' },
  assemble: { key: 'collection', label: 'Collection name' },
};
const BASE_ID: Record<RecipeStepKind, string> = { llm: 'write', image: 'paint', cutout: 'cutout', '3d': 'model', speech: 'speak', video: 'film', sound: 'sound', music: 'music', assemble: 'pack' };

export const emptyRecipe = (): RecipeDoc => ({
  format: 'moonpie-recipe', version: 1, name: '', description: '',
  blanks: [{ name: 'input', label: 'The blank', example: '' }],
  steps: [{ id: 'paint', kind: 'image', title: 'Paint', settings: { prompt: '{{input}}' } }],
});

/** The last step before `index` that makes a picture. */
export function pictureBefore(steps: readonly RecipeStep[], index: number): RecipeStep | null {
  for (let i = Math.min(index, steps.length) - 1; i >= 0; i -= 1) if (steps[i]?.kind === 'image' || steps[i]?.kind === 'cutout') return steps[i] as RecipeStep;
  return null;
}

/** A new step of `kind` at the end of `steps`, wired to what is there (a picture to cut out, a written field to use). */
export function newStep(kind: RecipeStepKind, steps: readonly RecipeStep[]): RecipeStep {
  let id = BASE_ID[kind];
  for (let n = 2; steps.some((s) => s.id === id); n += 1) id = `${BASE_ID[kind]}_${n}`;
  const picture = pictureBefore(steps, steps.length);
  const source = picture ? `{{steps.${picture.id}.result}}` : '';
  const settings: Record<string, unknown> =
    kind === 'llm' ? { instruction: 'About {{input}}: write a picture prompt.', fields: { prompt: 'The picture prompt, one sentence' } }
    : kind === 'cutout' || kind === '3d' ? { image: source }
    : kind === 'video' ? { prompt: '{{input}}', ...(source ? { image: source } : {}) }
    : kind === 'speech' ? { input: '{{input}}', voice: 'af_heart' }
    : kind === 'assemble' ? { collection: '{{input}}' }
    : { prompt: '{{input}}' };
  return { id, kind, title: RECIPE_KIND_LABEL[kind], settings };
}

/** The step id a step takes its picture from, or '' when it has none. */
export function sourceOf(step: RecipeStep): string {
  const key = RECIPE_SOURCE_SETTING[step.kind];
  return key ? (recipeResultRef(step.settings[key]) ?? '') : '';
}

export function withSetting(step: RecipeStep, key: string, value: unknown): RecipeStep {
  const settings = { ...step.settings };
  if (value === undefined || value === '' || value === null) delete settings[key];
  else settings[key] = value;
  return { ...step, settings };
}

/** Rename a step id everywhere later steps name it. */
export function renameStep(doc: RecipeDoc, from: string, to: string): RecipeDoc {
  const swap = (value: unknown): unknown =>
    typeof value === 'string' ? value.replace(new RegExp(`\\{\\{\\s*steps\\.${from}\\.`, 'g'), `{{steps.${to}.`)
    : Array.isArray(value) ? value.map(swap)
    : value !== null && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, swap(v)]))
    : value;
  return { ...doc, steps: doc.steps.map((s) => ({ ...s, id: s.id === from ? to : s.id, settings: swap(s.settings) as Record<string, unknown> })) };
}

/** What a run tile says under its title. */
export function stepLine(step: RecipeRun['steps'][number]): string {
  switch (step.state) {
    case 'done': return 'done';
    case 'running': return 'working';
    case 'awaiting_pick': return 'choose one';
    case 'failed': return step.error ?? 'failed';
    case 'cancelled': return 'cancelled';
    default: return step.waiting_reason ?? 'waiting';
  }
}

export const RUN_TONE: Record<RecipeRun['state'], 'ok' | 'warn' | 'danger' | 'info' | 'neutral'> = { running: 'info', awaiting_pick: 'warn', succeeded: 'ok', failed: 'danger', cancelled: 'neutral' };
export const RUN_WORD: Record<RecipeRun['state'], string> = { running: 'Baking', awaiting_pick: 'Your pick', succeeded: 'Done', failed: 'Stopped', cancelled: 'Cancelled' };
export const TRIGGER_WORD: Record<string, string> = { web: 'from this page', api: 'by API', schedule: 'by a schedule', webhook: 'by a webhook', channel: 'from a chat', agent: 'by an agent', moonlight: 'by Moonlight Shift' };

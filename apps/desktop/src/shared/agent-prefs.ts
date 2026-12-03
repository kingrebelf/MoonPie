/**
 * Custom instructions and sampling: what the user tells every agent, and how the model picks its words.
 *
 * Both come in layers. Instructions add up (global, then the workspace's, then the session's); sampling overrides
 * (global Settings, then the model's own values, then the session's). Pure (no Node, no Electron) so the main process,
 * the renderer and the tests share one definition.
 */
import { z } from 'zod';

export type ThinkingSetting = 'default' | 'on' | 'off';

/** Every sampler field the app can send. `null` means "not sent": the server's own setting applies. */
export interface SamplingValues {
  temperature: number | null;
  topP: number | null;
  topK: number | null;
  minP: number | null;
  maxTokens: number | null;
  repeatPenalty: number | null;
  presencePenalty: number | null;
  frequencyPenalty: number | null;
  seed: number | null;
  thinking: ThinkingSetting;
}

/**
 * A layer on top of the global sampling (a model's values, a session's). A missing key keeps what the layer below
 * says; `null` means "not sent" even when a lower layer sets a value.
 */
export type SamplingOverride = { [K in keyof SamplingValues]?: SamplingValues[K] };

export const SAMPLING_FIELDS = ['temperature', 'topP', 'topK', 'minP', 'maxTokens', 'repeatPenalty', 'presencePenalty', 'frequencyPenalty', 'seed'] as const;
export type SamplingNumberField = (typeof SAMPLING_FIELDS)[number];

/**
 * Allowed range of each number field. Same request fields as the web chat's sampling drawer; the ranges are the wider
 * ones llama-server accepts (the web chat's sliders cover a narrower part of them).
 */
export const SAMPLING_LIMITS: Record<SamplingNumberField, { min: number; max: number; step: number; int?: boolean }> = {
  temperature: { min: 0, max: 2, step: 0.05 },
  topP: { min: 0, max: 1, step: 0.01 },
  topK: { min: 0, max: 1000, step: 1, int: true },
  minP: { min: 0, max: 1, step: 0.01 },
  maxTokens: { min: 16, max: 200_000, step: 1, int: true },
  repeatPenalty: { min: 0.5, max: 2, step: 0.01 },
  presencePenalty: { min: -2, max: 2, step: 0.05 },
  frequencyPenalty: { min: -2, max: 2, step: 0.05 },
  seed: { min: 0, max: 2 ** 31 - 1, step: 1, int: true },
};

export const DEFAULT_SAMPLING: SamplingValues = {
  temperature: null,
  topP: null,
  topK: null,
  minP: null,
  maxTokens: null,
  repeatPenalty: null,
  presencePenalty: null,
  frequencyPenalty: null,
  seed: null,
  thinking: 'default',
};

/** Longest custom instruction text of one layer. */
export const MAX_INSTRUCTIONS = 20_000;

function numberSchema(field: SamplingNumberField) {
  const l = SAMPLING_LIMITS[field];
  const n = z.number().min(l.min).max(l.max);
  return (l.int ? n.int() : n).nullable();
}

export const ThinkingSchema = z.enum(['default', 'on', 'off']);

/** A sampling layer as IPC accepts it: every key optional, unknown keys refused. */
export const SamplingOverrideSchema = z
  .object({
    temperature: numberSchema('temperature'),
    topP: numberSchema('topP'),
    topK: numberSchema('topK'),
    minP: numberSchema('minP'),
    maxTokens: numberSchema('maxTokens'),
    repeatPenalty: numberSchema('repeatPenalty'),
    presencePenalty: numberSchema('presencePenalty'),
    frequencyPenalty: numberSchema('frequencyPenalty'),
    seed: numberSchema('seed'),
    thinking: ThinkingSchema,
  })
  .partial()
  .strict();

/**
 * A stored sampling layer (settings.json, the session index): a value that does not parse is dropped (the layer
 * below applies) instead of failing the whole file.
 */
export function cleanSamplingOverride(input: unknown): SamplingOverride {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {};
  const raw = input as Record<string, unknown>;
  const out: SamplingOverride = {};
  for (const field of SAMPLING_FIELDS) {
    if (!(field in raw)) continue;
    const parsed = numberSchema(field).safeParse(raw[field]);
    if (parsed.success) out[field] = parsed.data;
  }
  const thinking = ThinkingSchema.safeParse(raw.thinking);
  if ('thinking' in raw && thinking.success) out.thinking = thinking.data;
  return out;
}

/** Layers applied in order; later layers win for the keys they have. */
export function resolveSampling(base: SamplingValues, ...layers: (SamplingOverride | null | undefined)[]): SamplingValues {
  const out: SamplingValues = { ...DEFAULT_SAMPLING, ...base };
  for (const layer of layers) {
    if (!layer) continue;
    for (const [k, v] of Object.entries(layer)) if (v !== undefined) (out as unknown as Record<string, unknown>)[k] = v;
  }
  return out;
}

/** Number of keys a layer sets (for a "3 changed" badge). */
export function overrideCount(layer: SamplingOverride | null | undefined): number {
  return layer ? Object.values(layer).filter((v) => v !== undefined).length : 0;
}

/** What the LLM client gets: its own options plus the request fields llama-server reads as they are. */
export interface SamplingRequest {
  temperature?: number;
  topP?: number;
  maxTokens?: number;
  extraBody: Record<string, unknown>;
}

/**
 * Sampling as request fields of `POST /v1/chat/completions`. The router passes sampler fields to llama-server
 * untouched (docs/API.md), so min-p, repeat penalty and seed go in the body as `min_p`, `repeat_penalty`, `seed`.
 */
export function samplingRequest(s: SamplingValues): SamplingRequest {
  const extraBody: Record<string, unknown> = {};
  if (s.topK !== null) extraBody.top_k = s.topK;
  if (s.minP !== null) extraBody.min_p = s.minP;
  if (s.repeatPenalty !== null) extraBody.repeat_penalty = s.repeatPenalty;
  if (s.presencePenalty !== null) extraBody.presence_penalty = s.presencePenalty;
  if (s.frequencyPenalty !== null) extraBody.frequency_penalty = s.frequencyPenalty;
  if (s.seed !== null) extraBody.seed = s.seed;
  if (s.thinking === 'off') extraBody.chat_template_kwargs = { enable_thinking: false };
  if (s.thinking === 'on') extraBody.chat_template_kwargs = { enable_thinking: true };
  return {
    ...(s.temperature !== null ? { temperature: s.temperature } : {}),
    ...(s.topP !== null ? { topP: s.topP } : {}),
    ...(s.maxTokens !== null ? { maxTokens: s.maxTokens } : {}),
    extraBody,
  };
}

/**
 * A number box of the sampling editors: blank means "not set in this layer"; anything else must be a number in range
 * (a whole number for the integer fields). Returns the error to show, or the value.
 */
export function parseSamplingText(field: SamplingNumberField, text: string): { ok: true; value: number | undefined } | { ok: false; error: string } {
  const raw = text.trim();
  if (raw === '') return { ok: true, value: undefined };
  const l = SAMPLING_LIMITS[field];
  const n = Number(raw.replace(',', '.'));
  if (!Number.isFinite(n)) return { ok: false, error: 'Numbers only.' };
  if (l.int && !Number.isInteger(n)) return { ok: false, error: 'Whole numbers only.' };
  if (n < l.min || n > l.max) return { ok: false, error: `From ${l.min} to ${l.max}.` };
  return { ok: true, value: n };
}

/** Short text of a sampler value for a placeholder or summary: "0.7", "server default". */
export function samplingValueText(field: SamplingNumberField, value: number | null): string {
  if (value === null) return 'server default';
  if (field === 'repeatPenalty' && value === 1) return '1 (off)';
  return String(value);
}

export interface InstructionLayers {
  global?: string | null;
  workspace?: string | null;
  session?: string | null;
}

/**
 * The custom instructions as one block for the end of the system prompt, or undefined when there are none. Each
 * layer gets a heading so the model can tell the general ones from those of this folder and this conversation; the
 * later ones are more specific and win where they disagree.
 */
export function composeInstructions(layers: InstructionLayers): string | undefined {
  const parts: string[] = [];
  const add = (title: string, text: string | null | undefined) => {
    const t = text?.trim();
    if (t) parts.push(`## ${title}\n${t.slice(0, MAX_INSTRUCTIONS)}`);
  };
  add('For every session', layers.global);
  add('For this workspace', layers.workspace);
  add('For this session', layers.session);
  if (!parts.length) return undefined;
  return `# Custom instructions\nThe user wrote these instructions. Follow them; where they disagree, the more specific ones (later) win.\n\n${parts.join('\n\n')}`;
}

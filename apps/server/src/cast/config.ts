import { z } from 'zod';

/** `config.generators.cast`: the Cast workflow (docs/CAST.md). */
export const CastConfigSchema = z.object({
  max_per_owner: z.number().int().min(0).max(10_000).default(100).describe('Characters one key or user may keep. 0 = no limit.'),
  llm_model: z.string().nullable().default(null).describe('LLM model that drafts a character sheet from a sentence; null = the default model.'),
});
export type CastConfig = z.infer<typeof CastConfigSchema>;

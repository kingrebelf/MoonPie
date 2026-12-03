import { z } from 'zod';

/** `config.generators.showrunner`: the Showrunner workflow (docs/SHOWRUNNER.md). */
export const ShowrunnerConfigSchema = z.object({
  llm_model: z.string().nullable().default(null).describe('LLM model that writes storyboards; null = the default model.'),
  max_films_per_owner: z.number().int().min(0).max(10_000).default(50).describe('Films one key or user may keep. 0 = no limit.'),
  video_window: z.number().int().min(1).max(24).default(4).describe('Clips of one film that wait or run at once; the rest are queued as these finish.'),
  max_clips_per_shot: z.number().int().min(1).max(3).default(2).describe('Clips a long shot may be made of (each clip is at most 5 seconds; the later ones continue the first).'),
  clip_quality: z.enum(['fast', 'quality']).default('quality').describe('Quality of the clips: fast (4 steps) or quality (8 steps).'),
  auto_retakes: z.number().int().min(0).max(3).default(1).describe('Times a failed picture, line or clip is tried again before the film goes on without it.'),
  dailies_check: z.boolean().default(false).describe('Let the vision model look at every finished clip and film a bad one again (once).'),
  dailies_model: z.string().nullable().default(null).describe('Vision model of the dailies check; null = the default model.'),
  clip_minutes: z.number().min(0.1).max(120).default(8).describe('Minutes one clip takes on this machine, for the time estimate shown while filming.'),
  assemble_threads: z.number().int().min(1).max(64).default(4).describe('ffmpeg threads used to assemble a film.'),
});
export type ShowrunnerConfig = z.infer<typeof ShowrunnerConfigSchema>;

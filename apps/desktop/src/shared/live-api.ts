/**
 * Live mode in the desktop app (docs/LIVE-MODE.md): the channels the Live screen uses besides sessions, memory and
 * voice. The talker and narrator are chat completions on the active server, made in main (the key never reaches the
 * renderer); the answer streams back as `live.delta` app events so the voice can start on the first words. Speech
 * comes back as raw PCM (24 kHz mono) so it plays with no decoding delay.
 */
import { z } from 'zod';

interface ChannelDef<S extends z.ZodType, R> {
  schema: S;
  readonly __res?: R;
}
function ch<R>() {
  return <S extends z.ZodType>(schema: S): ChannelDef<S, R> => ({ schema });
}

const id = z.string().min(1).max(100);

export const LiveChatSchema = z
  .object({
    /** The renderer's id for this request: its deltas carry it, and `live.cancel` names it. */
    id,
    messages: z.array(z.object({ role: z.enum(['system', 'user', 'assistant']), content: z.string().max(200_000) }).strict()).min(1).max(200),
    maxTokens: z.number().int().min(1).max(8192),
    temperature: z.number().min(0).max(2),
    /** Stream the answer as `live.delta` events. */
    stream: z.boolean(),
    /** A model id; the server's default when left out. */
    model: z.string().min(1).max(200).optional(),
  })
  .strict();
export type LiveChatRequest = z.output<typeof LiveChatSchema>;

export const LiveSpeakSchema = z
  .object({
    text: z.string().trim().min(1).max(1200),
    voice: z.string().regex(/^[A-Za-z0-9_.-]{1,100}$/, 'not a voice id'),
    speed: z.number().min(0.5).max(2),
  })
  .strict();

export const liveApi = {
  'live.chat': ch<{ text: string }>()(LiveChatSchema),
  'live.cancel': ch<void>()(z.object({ id }).strict()),
  'live.speak': ch<{ pcm: Uint8Array; rate: number }>()(LiveSpeakSchema),
} as const;
export type LiveChannel = keyof typeof liveApi;

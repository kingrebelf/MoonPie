/**
 * Live mode's model and voice calls (shared/live-api.ts), made here with the active server's key. `live.chat`
 * streams the answer back as `live.delta` app events and resolves with the whole text; `live.cancel` aborts it (the
 * server frees the slot). `live.speak` answers raw PCM, and the server's speech job is deleted once it arrived.
 */
import type { LiveChannel, LiveChatRequest } from '../shared/live-api.js';
import type { AppEvent } from '../shared/types.js';
import type { Handlers } from './ipc.js';
import { genFetch } from './media.js';
import { readSse, type ServerAuth } from './server-api.js';

export interface LiveDeps {
  auth(): ServerAuth;
  emit(event: AppEvent): void;
}

export class LiveService {
  private readonly running = new Map<string, AbortController>();

  constructor(private readonly deps: LiveDeps) {}

  async chat(req: LiveChatRequest): Promise<{ text: string }> {
    const abort = new AbortController();
    this.running.get(req.id)?.abort();
    this.running.set(req.id, abort);
    try {
      const body = {
        model: req.model ?? 'default',
        messages: req.messages,
        max_tokens: req.maxTokens,
        temperature: req.temperature,
        stream: req.stream,
        tool_choice: 'none',
        chat_template_kwargs: { enable_thinking: false },
      };
      const res = await genFetch(this.deps.auth(), '/v1/chat/completions', { json: body, timeoutMs: 600_000, signal: abort.signal });
      if (!req.stream) {
        const answer = (await res.json()) as { choices?: { message?: { content?: unknown } }[] };
        const content = answer.choices?.[0]?.message?.content;
        return { text: typeof content === 'string' ? content : '' };
      }
      let text = '';
      if (!res.body) return { text };
      for await (const msg of readSse(res.body)) {
        if (abort.signal.aborted) break;
        if (msg.data === '[DONE]') break;
        try {
          const chunk = JSON.parse(msg.data) as { choices?: { delta?: { content?: unknown } }[] };
          const delta = chunk.choices?.[0]?.delta?.content;
          if (typeof delta === 'string' && delta) {
            text += delta;
            this.deps.emit({ type: 'live.delta', id: req.id, delta });
          }
        } catch {
          /* a keep-alive or a line that is not JSON */
        }
      }
      return { text };
    } finally {
      if (this.running.get(req.id) === abort) this.running.delete(req.id);
    }
  }

  cancel(id: string): void {
    this.running.get(id)?.abort();
    this.running.delete(id);
  }

  async speak(req: { text: string; voice: string; speed: number }): Promise<{ pcm: Uint8Array; rate: number }> {
    const auth = this.deps.auth();
    const res = await genFetch(auth, '/v1/audio/speech', { json: { input: req.text, voice: req.voice, speed: req.speed, response_format: 'pcm', markup: false }, timeoutMs: 60_000 });
    const job = res.headers.get('X-MoonPie-Job');
    const pcm = new Uint8Array(await res.arrayBuffer());
    if (job) void genFetch(auth, `/v1/jobs/${encodeURIComponent(job)}`, { method: 'DELETE', timeoutMs: 15_000 }).catch(() => undefined);
    return { pcm, rate: 24000 };
  }

  handlers(): Pick<Handlers, LiveChannel> {
    return {
      'live.chat': (req) => this.chat(req),
      'live.cancel': async ({ id }) => this.cancel(id),
      'live.speak': (req) => this.speak(req),
    };
  }
}

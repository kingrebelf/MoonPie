import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startFakeLlm, waitFor, type FakeLlm } from '../agents/helpers.js';
import { startScheduleServer, type ScheduleServer } from './helpers.js';

/** Reads `/api/schedules/events` until the server ends it. */
function openEvents(port: number, key: string): { status: Promise<number>; text: () => string; ended: Promise<void>; close(): void } {
  const controller = new AbortController();
  let text = '';
  let resolveStatus!: (status: number) => void;
  const status = new Promise<number>((resolve) => (resolveStatus = resolve));
  const ended = (async () => {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/schedules/events`, { headers: { authorization: `Bearer ${key}` }, signal: controller.signal });
      resolveStatus(response.status);
      const decoder = new TextDecoder();
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) text += decoder.decode(chunk, { stream: true });
    } catch {
      resolveStatus(0);
    }
  })();
  return { status, text: () => text, ended, close: () => controller.abort() };
}

describe('schedule event stream and revoked credentials', () => {
  let llm: FakeLlm;
  let server: ScheduleServer;

  beforeAll(async () => {
    llm = await startFakeLlm();
    server = await startScheduleServer({ llmUrl: llm.url, test: { revalidateMs: 200 } });
  });
  afterAll(async () => {
    await server.close();
    await llm.close();
  });

  it('closes within the re-check interval once its key is deleted or loses the agents scope', async () => {
    for (const revoke of ['delete', 'scope'] as const) {
      const created = server.createKey({ name: `stream-${revoke}` });
      const stream = openEvents(server.port, created.key);
      expect(await stream.status).toBe(200);
      await waitFor(() => stream.text().includes('event: hello'), 5000, 'the hello event');
      const started = Date.now();
      if (revoke === 'delete') server.app.ctx.keys.delete(created.api_key.id);
      else server.app.ctx.keys.update(created.api_key.id, { scopes: ['llm'] });
      await Promise.race([stream.ended, new Promise((_, reject) => setTimeout(() => reject(new Error('the stream stayed open')), 5000))]);
      expect(Date.now() - started).toBeLessThan(5000);
      stream.close();
    }
  });
});

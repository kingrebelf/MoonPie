/** settings.llm.default_max_tokens: what the gateway sends upstream when the client sets no reply limit. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startTestServer, type TestServer } from '../helpers.js';
import { startFakeLlama, type FakeLlama } from '../fake-llama.mjs';

let server: TestServer;
let fake: FakeLlama;
let key: string;

beforeAll(async () => {
  fake = await startFakeLlama({ slots: 2 });
  server = await startTestServer({
    config: {
      models: { llm: [{ id: 'test-model', type: 'external', url: fake.url, slots: 2, upstream_model: 'fake-model' }], default_llm: 'test-model' },
      settings: { llm: { default_max_tokens: 12 } },
    },
  });
  key = server.createKey({ name: 'llm', scopes: ['llm'] }).key;
});
afterAll(async () => {
  await server.close();
  await fake.close();
});

const sent = () => fake.state.requests.at(-1)!.body as Record<string, unknown>;
const messages = [{ role: 'user', content: 'hi' }];

describe('default reply length', () => {
  it('fills in the setting when the client sends no limit, and the answer runs to it', async () => {
    const res = await server.call('/v1/chat/completions', { key, body: { messages } });
    expect(res.status).toBe(200);
    expect(sent().max_tokens).toBe(12);
    expect(res.json.usage.completion_tokens).toBe(12);
  });

  it('keeps the limit the client sent', async () => {
    const res = await server.call('/v1/chat/completions', { key, body: { messages, max_tokens: 3 } });
    expect(res.status).toBe(200);
    expect(sent().max_tokens).toBe(3);
    await server.call('/v1/chat/completions', { key, body: { messages, max_completion_tokens: 5 } });
    expect(sent().max_completion_tokens).toBe(5);
    expect(sent().max_tokens).toBeUndefined();
  });

  it('also fills in /v1/messages and /v1/responses', async () => {
    await server.call('/v1/messages', { key, body: { model: 'test-model', messages } });
    expect(sent().max_tokens).toBe(12);
    await server.call('/v1/responses', { key, body: { model: 'test-model', input: 'hi' } });
    expect(sent().max_output_tokens).toBe(12);
  });
});

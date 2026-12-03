import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CHAT, startTestServer, type TestServer } from '../helpers.js';

/** The `content` a streamed chat reply adds up to (and whether any delta carried reasoning). */
function streamedContent(text: string): string {
  let content = '';
  for (const line of text.split('\n')) {
    if (!line.startsWith('data: ') || line === 'data: [DONE]') continue;
    const json = JSON.parse(line.slice(6)) as { choices?: { delta?: { content?: string | null } }[] };
    const piece = json.choices?.[0]?.delta?.content;
    if (typeof piece === 'string') content += piece;
  }
  return content;
}

// DeepSeek V4 with thinking off: the template's generation prompt ends in `</think>`, and llama-server's chat parser
// puts that tag back at the start of `content`. The gateway removes it.
describe('a stray leading </think> in chat replies', () => {
  let server: TestServer;
  let key: string;
  const chat = async (scripted: string | string[], stream: boolean): Promise<string> => {
    server.fake.state.scripted.push(scripted);
    const response = await server.call('/v1/chat/completions', { key, body: { ...CHAT, model: 'test-model', stream } });
    expect(response.status).toBe(200);
    return stream ? streamedContent(response.text) : (response.json.choices[0].message.content as string);
  };

  beforeAll(async () => {
    server = await startTestServer();
    key = server.createKey({ name: 'think' }).key;
  });
  afterAll(() => server.close());

  it('is removed from a non-streamed reply', async () => {
    expect(await chat('</think>\n\nHello there.', false)).toBe('Hello there.');
  });

  it('is removed from a streamed reply, also when the tag arrives split over tokens', async () => {
    expect(await chat(['</think>', '\n\n', 'Hello', ' there.'], true)).toBe('Hello there.');
    expect(await chat(['</', 'think', '>\n', 'Hi', '!'], true)).toBe('Hi!');
    expect(await chat(['</think>Done.'], true)).toBe('Done.');
  });

  it('leaves every other reply alone', async () => {
    expect(await chat('Plain answer. </think> stays inside.', false)).toBe('Plain answer. </think> stays inside.');
    expect(await chat(['</', 'b> is a tag'], true)).toBe('</b> is a tag');
    expect(await chat(['<', '/thin'], true)).toBe('</thin');
    expect(await chat(['tok', ' </think>'], true)).toBe('tok </think>');
  });
});

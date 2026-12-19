import { expect, it, vi } from 'vitest';
import { webLiveBackend } from '../src/pages/live/backend';

const mocks = vi.hoisted(() => ({
  create: vi.fn(async () => ({ id: 'first' })),
  post: vi.fn(async () => ({})),
  complete: vi.fn(async () => ({ choices: [{ message: { content: 'hello' } }] })),
  events: vi.fn(async function* () {
    yield { kind: 'session', snapshot: true, seq: 3, session: { state: 'completed' } };
    yield { kind: 'session', seq: 1, session: { state: 'running' } };
    yield { kind: 'run', seq: 3, run: { status: 'completed', final_text: 'Result' } };
  }),
}));
vi.mock('../src/api', () => ({
  api: {
    chat: { complete: mocks.complete },
    projects: { list: async () => [{ name: 'Live mode', id: 'project' }], createSession: mocks.create },
    sessions: { events: mocks.events, postMessage: mocks.post },
  },
  isAbortError: () => false,
}));
vi.mock('../src/pages/chat/lib/history-api', () => ({ historyApi: {} }));
vi.mock('../src/pages/memory/memory-api', () => ({ memoryApi: {} }));

it('keeps the selected voice model separate from the worker and replays a fast first answer', async () => {
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {} });
  const b = webLiveBackend({ userName: 'owner', userKey: 'test' });
  try {
    const events: string[] = [];
    b.worker.subscribe((e) => events.push(e.type));
    b.configureModels?.('voice-a', 'worker-b');
    const req = { messages: [], maxTokens: 30, temperature: 0.8, signal: new AbortController().signal };
    await b.chat(req);
    expect(mocks.complete).toHaveBeenCalledWith(expect.objectContaining({ model: 'voice-a' }), expect.anything());
    await b.chat({ ...req, model: 'guest-c' });
    expect(mocks.complete).toHaveBeenLastCalledWith(expect.objectContaining({ model: 'guest-c', tool_choice: 'none' }), expect.anything());
    await b.chat(req);
    expect(mocks.complete).toHaveBeenLastCalledWith(expect.objectContaining({ model: 'voice-a' }), expect.anything());
    await b.worker.start('first question');
    expect(mocks.create).toHaveBeenCalledWith('project', expect.objectContaining({ model: 'worker-b', prompt: 'first question' }));
    await vi.waitFor(() => expect(events).toEqual(['run_started', 'run_finished']));
    expect(mocks.events).toHaveBeenCalledWith('first', expect.objectContaining({ after: 0 }));
    await b.worker.start('follow-up');
    expect(mocks.post).toHaveBeenCalledWith('first', { text: 'follow-up' });
    expect(mocks.create).toHaveBeenCalledTimes(1);
  } finally {
    b.close();
    vi.unstubAllGlobals();
  }
});

import { describe, expect, it, vi } from 'vitest';

// UI-19 (desktop): a session whose log could not be read is not stored as an empty transcript, and Retry opens it.
const open = vi.fn();
vi.mock('../src/renderer/lib/ipc', () => ({
  call: (channel: string, args: unknown) => (channel === 'sessions.open' ? open(args) : Promise.resolve(undefined)),
  errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  onAppEvent: () => () => undefined,
}));

describe('opening a session', () => {
  it('a failed open leaves no transcript and an error; Retry opens it', async () => {
    const { useApp } = await import('../src/renderer/lib/store');
    open.mockRejectedValueOnce(new Error('ssh: host unreachable'));
    await useApp.getState().openSession('s1');
    expect(useApp.getState().transcripts['s1']).toBeUndefined();
    expect(useApp.getState().openError['s1']).toBe('ssh: host unreachable');
    expect(useApp.getState().opening['s1']).toBeUndefined();

    open.mockResolvedValueOnce({ events: [], todos: [], session: { id: 's1', running: false } });
    await useApp.getState().retryOpen('s1');
    expect(useApp.getState().transcripts['s1']).toBeDefined();
    expect(useApp.getState().openError['s1']).toBeUndefined();
  });
});

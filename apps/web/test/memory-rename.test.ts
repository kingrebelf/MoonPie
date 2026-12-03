/** UI-33: a rename whose second step fails says so (the new memory exists), instead of "Could not save it". */
import { describe, expect, it, vi } from 'vitest';
import { saveMemory } from '../src/pages/memory/memory-api';

const item = (name: string, file: string) => ({ name, file, description: '', type: 'user', updated: '', size: 0 }) as never;

describe('saveMemory', () => {
  it('reports old-kept when the old name cannot be removed', async () => {
    const api = { put: vi.fn(async () => item('New', 'new.md')), remove: vi.fn(async () => { throw new Error('boom'); }) };
    const r = await saveMemory(api, { name: 'New', description: '', type: 'user', content: 'x' } as never, item('Old', 'old.md'));
    expect(r.status).toBe('old-kept');
    expect(api.remove).toHaveBeenCalledWith('Old');
  });

  it('does not remove when the server wrote the same file, and throws when the save fails', async () => {
    const api = { put: vi.fn(async () => item('old', 'old.md')), remove: vi.fn() };
    expect((await saveMemory(api, { name: 'old' } as never, item('Old', 'old.md'))).status).toBe('saved');
    expect(api.remove).not.toHaveBeenCalled();
    await expect(saveMemory({ put: async () => { throw new Error('no'); }, remove: vi.fn() }, { name: 'x' } as never, undefined)).rejects.toThrow('no');
  });
});

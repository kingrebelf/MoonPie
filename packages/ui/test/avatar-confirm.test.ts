import { describe, expect, it, vi } from 'vitest';
import { removeVideo } from '../src/avatar-studio/AvatarStudio';

describe('deleting an avatar video asks first (UI-17)', () => {
  const video = { id: 'av1', name: 'Hello clip' };
  it('does nothing on no', async () => {
    const remove = vi.fn(async () => undefined);
    const confirm = vi.fn(async () => false);
    expect(await removeVideo(video, { confirm, remove, onChanged: async () => {} })).toBe(false);
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ danger: true, title: expect.stringContaining('Hello clip') }));
    expect(remove).not.toHaveBeenCalled();
  });
  it('deletes on yes and refreshes; a refusal comes back as a message, not an unhandled rejection', async () => {
    const remove = vi.fn(async () => undefined);
    const onChanged = vi.fn(async () => {});
    expect(await removeVideo(video, { confirm: async () => true, remove, onChanged })).toBe(true);
    expect(remove).toHaveBeenCalledWith('av1');
    expect(onChanged).toHaveBeenCalled();
    expect(await removeVideo(video, { confirm: async () => true, remove: async () => { throw new Error('still rendering'); }, onChanged })).toEqual({ error: 'still rendering' });
  });
});

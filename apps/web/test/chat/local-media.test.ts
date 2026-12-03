import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LOCAL_MAX_ITEMS, keepLocalMedia, readLocalMedia, setLocalMediaStore, type BlobStore } from '../../src/pages/chat/lib/local-media';
import { chatMediaUrl, runMediaTool } from '../../src/pages/chat/lib/media-tools';
import { mockCapabilities } from '../../src/api/mock/routes-capabilities';

function memoryStore(): BlobStore & { map: Map<string, Blob> } {
  const map = new Map<string, Blob>();
  return {
    map,
    put: async (id, blob) => void map.set(id, blob),
    get: async (id) => map.get(id) ?? null,
    keys: async () => [...map.keys()],
    remove: async (id) => void map.delete(id),
  };
}

describe('speech without a job id is kept in the browser, not as a blob: link', () => {
  let store: ReturnType<typeof memoryStore>;
  beforeEach(() => {
    store = memoryStore();
    setLocalMediaStore(store);
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: () => 'blob:test', revokeObjectURL: () => undefined }));
  });
  afterEach(() => {
    setLocalMediaStore(null);
    vi.unstubAllGlobals();
  });

  it('keeps, reads back and caps the store', async () => {
    const kept = await keepLocalMedia(new Blob(['abc'], { type: 'audio/mpeg' }));
    expect(kept.kept).toBe(true);
    expect(kept.url).toMatch(/^local:speech\//);
    expect(await (await readLocalMedia(kept.url)).text()).toBe('abc');
    for (let i = 0; i < LOCAL_MAX_ITEMS + 5; i++) await keepLocalMedia(new Blob([String(i)]));
    expect(store.map.size).toBeLessThanOrEqual(LOCAL_MAX_ITEMS);
    await expect(readLocalMedia('local:speech/gone')).rejects.toThrow(/no longer here/);
  });

  it('falls back to a blob: link without a store', async () => {
    setLocalMediaStore(null);
    expect(await keepLocalMedia(new Blob(['x']))).toEqual({ url: 'blob:test', kept: false });
  });

  it('generate_speech on a server that names no job stores a local: link that plays after a reload', async () => {
    vi.stubGlobal('fetch', async () => new Response(new Blob(['RIFF'], { type: 'audio/wav' }), { status: 200, headers: { 'content-type': 'audio/wav' } }));
    const out = await runMediaTool({ name: 'generate_speech', arguments: '{"input":"hello"}' }, { caps: mockCapabilities(['voice']), signal: new AbortController().signal, pollMs: 1 });
    const file = out.media?.files[0];
    expect(file?.abs_path).toMatch(/^local:speech\//);
    expect(await chatMediaUrl(file as never)).toBe('blob:test');
  });
});

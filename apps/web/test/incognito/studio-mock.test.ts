import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { HEADER_INCOGNITO } from '@moonpie/shared';
import { api } from '../../src/api/client';
import { ApiError, setActiveIncognito } from '../../src/api/http';
import { endIncognitoSession, incognitoInfo, incognitoOf, openIncognitoSession } from '../../src/api/incognito';
import { installMock } from '../../src/api/mock';
import { stopWorld } from '../../src/api/mock/world';

// The real client through the mock server, with every request's headers recorded on the way in.
const seen: { url: string; incognito: string | null }[] = [];
beforeAll(() => {
  installMock();
  const inner = globalThis.fetch;
  globalThis.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    seen.push({ url, incognito: new Headers(init?.headers).get(HEADER_INCOGNITO) });
    return inner(input, init);
  };
});
afterAll(() => {
  stopWorld();
});
afterEach(() => {
  setActiveIncognito(null);
  seen.length = 0;
});

describe('studio listing in incognito', () => {
  it('lists only the incognito session when the header is sent, and never shows it in the library', async () => {
    const info = await incognitoInfo();
    expect(info.enabled).toBe(true);
    expect(info.media_ttl_s).toBeGreaterThan(0);

    const session = openIncognitoSession();
    // As the studio page does: its session is the page's, so the create and the list both carry it.
    setActiveIncognito(session);
    const made = await api.studio.image({ prompt: 'a secret moon' } as never);
    const listed = await api.jobs.list({ kind: 'image,cutout' });
    expect(seen.find((s) => s.url.includes('/v1/images/generations'))?.incognito).toBe(session);
    expect(seen.find((s) => s.url.includes('/v1/jobs?'))?.incognito).toBe(session);
    expect(listed.jobs.map((j) => j.id)).toEqual([made.id]);
    const flags = incognitoOf(listed.jobs[0] as object);
    expect(flags.incognito).toBe(true);
    expect(flags.expiresAt).toBeGreaterThan(Date.now() / 1000 - 10);
    expect((await api.jobs.images()).images.map((j) => j.id)).toEqual([made.id]);

    // The library (no header) never has it.
    setActiveIncognito(null);
    const library = await api.jobs.list({ kind: 'image,cutout', limit: 200 });
    expect(library.jobs.length).toBeGreaterThan(0);
    expect(library.jobs.some((j) => j.id === made.id)).toBe(false);
    expect((await api.jobs.images({ limit: 200 })).images.some((j) => j.id === made.id)).toBe(false);
    // Fetching it by id still works for its owner.
    expect((await api.jobs.get(made.id)).id).toBe(made.id);

    // Ending the session deletes it.
    await endIncognitoSession(session);
    expect((await api.jobs.list({ kind: 'image,cutout' }, { incognito: session })).jobs).toEqual([]);
    await expect(api.jobs.get(made.id)).rejects.toMatchObject({ status: 404 });
  });

  it('refuses what is stored by design (a saved voice, a blend, an avatar character) with incognito_unavailable', async () => {
    const session = openIncognitoSession();
    setActiveIncognito(session);
    const blend = api.studio.voices.blend({ name: 'Mix', mix: [{ voice: 'af_heart', weight: 0.5 }, { voice: 'am_adam', weight: 0.5 }] } as never);
    await expect(blend).rejects.toBeInstanceOf(ApiError);
    await expect(blend).rejects.toMatchObject({ status: 409, code: 'incognito_unavailable' });
    await expect(api.studio.avatar.savePreset('Secret', {})).rejects.toMatchObject({ status: 409, code: 'incognito_unavailable' });
    await endIncognitoSession(session);
  });
});

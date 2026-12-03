/** UI-13, UI-29, UI-15: concurrent Settings edits, removing saved entries, and the restart notice. */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RESTART_COMMANDS } from '@moonpie/shared';
import { api } from '../../src/api/client';
import { ApiError } from '../../src/api/http';
import { installMock } from '../../src/api/mock';
import { stopWorld } from '../../src/api/mock/world';
import { conflictingPaths, rebaseDraft } from '../../src/pages/settings/draft';
import { patchBetween } from '../../src/pages/settings/schema';
import { RestartNotice, conflictText } from '../../src/pages/settings/shared';
import type { Config } from '../../src/api';

const base = { settings: { cors: { origins: ['https://a.example'] }, queue: { max_length: 10, heartbeat_s: 10 } }, hosts: { 'a.example': 'full', 'b.example': 'full' } } as unknown as Config;

describe('a draft under a newer server copy', () => {
  it('keeps edits that do not touch what changed, and names the ones that do', () => {
    // Admin A (the server now) added a CORS origin; admin B (this page) edited the same array and the queue length.
    const server = { ...base, settings: { ...base.settings, cors: { origins: ['https://a.example', 'https://new.example'] } } } as Config;
    const draft = { ...base, settings: { ...base.settings, cors: { origins: ['https://b.example'] }, queue: { max_length: 20, heartbeat_s: 10 } } } as Config;
    expect(conflictingPaths(base, draft, server)).toEqual(['settings.cors.origins']);
    const rebased = rebaseDraft(base, draft, server) as unknown as typeof base;
    expect(rebased.settings.queue.max_length).toBe(20);
    expect(rebased.settings.cors.origins).toEqual(['https://b.example']);
  });

  it('finds no conflict when the server changed something else', () => {
    const server = { ...base, settings: { ...base.settings, queue: { max_length: 10, heartbeat_s: 30 } } } as Config;
    const draft = { ...base, settings: { ...base.settings, cors: { origins: [] } } } as unknown as Config;
    expect(conflictingPaths(base, draft, server)).toEqual([]);
    const rebased = rebaseDraft(base, draft, server) as unknown as typeof base;
    expect(rebased.settings.queue.heartbeat_s).toBe(30);
    expect(rebased.settings.cors.origins).toEqual([]);
  });

  it('carries a removed map entry over to the new copy', () => {
    const { 'b.example': _gone, ...hosts } = (base as unknown as { hosts: Record<string, string> }).hosts;
    const draft = { ...base, hosts } as unknown as Config;
    const server = { ...base, settings: { ...base.settings, queue: { max_length: 11, heartbeat_s: 10 } } } as Config;
    const rebased = rebaseDraft(base, draft, server) as unknown as typeof base;
    expect(Object.keys(rebased.hosts)).toEqual(['a.example']);
    expect(rebased.settings.queue.max_length).toBe(11);
  });

  it('says what the banner says', () => {
    expect(conflictText([])).toMatch(/none of them touch/);
    expect(conflictText(['settings.cors.origins'])).toMatch(/Cors › Origins/i);
  });
});

describe('removing a saved map entry', () => {
  it('sends null for the removed key', () => {
    const before = { hosts: { 'a.example': 'full', 'b.example': 'full' } };
    const after = { hosts: { 'a.example': 'full' } };
    expect(patchBetween(before, after)).toEqual({ patch: { hosts: { 'b.example': null } }, removed: ['hosts.b.example'] });
  });
});

describe('the mock server', () => {
  beforeAll(() => installMock());
  afterAll(() => stopWorld());

  it('refuses a save against an older revision with 409, and removes keys sent as null', async () => {
    const first = await api.settings.get();
    expect(first.revision).toBeTruthy();
    const other = await api.settings.patch({ hosts: { 'x.example': 'public-api' } } as never, { revision: first.revision });
    expect(other.revision).not.toBe(first.revision);
    const refused = await api.settings.patch({ settings: { logging: { level: 'warn' } } }, { revision: first.revision }).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(ApiError);
    expect((refused as ApiError).status).toBe(409);
    const removed = await api.settings.patch({ hosts: { 'x.example': null } } as never, { revision: other.revision });
    expect(removed.config.hosts).not.toHaveProperty('x.example');
  });
});

describe('the restart notice', () => {
  it('shows the commands of docs/OPERATIONS.md, not a unit that does not exist', () => {
    const html = renderToStaticMarkup(createElement(RestartNotice, { sections: ['listeners'] }));
    expect(html).toContain(RESTART_COMMANDS.user);
    expect(html).toContain(RESTART_COMMANDS.system);
    expect(html).not.toMatch(/systemctl restart moonpie(?!-server)/);
    expect(RESTART_COMMANDS.user).toBe('systemctl --user restart moonpie-server');
    // The docs give the same command.
    const ops = readFileSync(fileURLToPath(new URL('../../../../docs/OPERATIONS.md', import.meta.url)), 'utf8');
    expect(ops).toContain(RESTART_COMMANDS.user);
  });
});

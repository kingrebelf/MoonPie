/** UI-F03: "Review changes" in the Settings save bar: the list, per-change revert and the link to each field. */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { revertAt } from '../../src/pages/settings/draft';
import { changesBetween } from '../../src/pages/settings/schema';
import { ChangeReviewList, changeLink } from '../../src/pages/settings/shared';
import type { Config } from '../../src/api';

const server = { settings: { queue: { max_length: 10, heartbeat_s: 10 } }, hosts: { 'a.example': 'full' } } as unknown as Config;
const draft = { settings: { queue: { max_length: 20, heartbeat_s: 10 } }, hosts: { 'a.example': 'full', 'b.example': 'public-api' } } as unknown as Config;

describe('reverting one change', () => {
  it('puts a changed value back and leaves the other edits alone', () => {
    const next = revertAt(draft, server, ['settings', 'queue', 'max_length']) as unknown as typeof draft & { settings: { queue: { max_length: number } }; hosts: Record<string, string> };
    expect(next.settings.queue.max_length).toBe(10);
    expect(next.hosts['b.example']).toBe('public-api');
    expect(changesBetween(server, next).map((c) => c.path)).toEqual(['hosts.b.example']);
  });

  it('removes a key that was not saved before', () => {
    const next = revertAt(draft, server, ['hosts', 'b.example']) as unknown as { hosts: Record<string, string> };
    expect(Object.keys(next.hosts)).toEqual(['a.example']);
  });

  it('does not change the draft it was given', () => {
    revertAt(draft, server, ['settings', 'queue', 'max_length']);
    expect((draft as unknown as { settings: { queue: { max_length: number } } }).settings.queue.max_length).toBe(20);
  });
});

describe('the review list', () => {
  it('shows each change as saved → new, with a link to its field and a Revert button', () => {
    const changes = changesBetween(server, draft);
    const html = renderToStaticMarkup(createElement(MemoryRouter, null, createElement(ChangeReviewList, { changes, onRevert: () => {}, restartPaths: ['hosts'] })));
    expect(html).toContain('data-path="settings.queue.max_length"');
    expect(html).toContain('href="/settings/requests?setting=settings.queue.max_length"');
    expect(html).toMatch(/<s>10<\/s>.*<b>20<\/b>/);
    expect(html).toContain('Revert');
    // The hosts change applies only after a restart; the queue change does not.
    expect(html.match(/Applies after a restart/g)).toHaveLength(1);
  });

  it('links only settings a section owns', () => {
    expect(changeLink('settings.queue.max_length')).toBe('/settings/requests?setting=settings.queue.max_length');
    expect(changeLink('nothing.here')).toBeNull();
  });
});

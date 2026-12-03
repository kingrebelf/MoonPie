/** The log viewer: the mock routes through the real client, who may open it, and the line rendering. */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { api } from '../../src/api/client';
import { installMock, routeNeed } from '../../src/api/mock';
import { stopWorld } from '../../src/api/mock/world';
import { navFor } from '../../src/app/nav';
import { LogLines, chunkLines, highlight, levelCounts } from '../../src/pages/logs/lines';
import { FOLLOW_MAX_FAILURES, KEEP_LINES, appendLines, startFollow } from '../../src/pages/logs/LogsPage';

describe('the log viewer mock', () => {
  beforeAll(() => installMock());
  afterAll(() => stopWorld());

  it('lists files, tails with a level filter, follows and searches', async () => {
    const list = await api.logs.list();
    expect(list.files.map((f) => f.id)).toContain('worker-image-gpu2');
    const tail = await api.logs.tail('worker-image-gpu2');
    expect(tail.lines.some((l) => l.level === 'error')).toBe(true);
    const errors = await api.logs.tail('worker-image-gpu2', { level: 'error' });
    expect(errors.lines.every((l) => l.level === 'error')).toBe(true);
    const more = await api.logs.tail('worker-image-gpu2', { since: tail.offset });
    expect(more.lines.length).toBe(1);
    const found = await api.logs.search('worker-image-gpu2', { q: 'out of memory' });
    expect(found.matches.length).toBeGreaterThan(0);
    const excerpt = await api.logs.job('img_mockfailed000000001');
    expect(excerpt).toMatchObject({ source: 'stored', log_id: 'worker-image-gpu2' });
    await expect(api.logs.tail('nope')).rejects.toMatchObject({ status: 404 });
  });

  it('is for the owner only', () => {
    expect(routeNeed('GET', '/api/logs')).toBe('admin');
    expect(routeNeed('GET', '/api/logs/server')).toBe('admin');
    expect(routeNeed('GET', '/api/logs/jobs/img_x')).toBe('admin');
    expect(navFor('owner').some((n) => n.to === '/logs')).toBe(true);
    expect(navFor('operator').some((n) => n.to === '/logs')).toBe(false);
    expect(navFor('viewer').some((n) => n.to === '/logs')).toBe(false);
  });
});

describe('drawing lines', () => {
  it('marks every search hit, case-insensitively', () => {
    const html = renderToStaticMarkup(createElement('p', null, highlight('Boom then BOOM', 'boom')));
    expect(html).toBe('<p><mark class="lg-mark">Boom</mark> then <mark class="lg-mark">BOOM</mark></p>');
    expect(highlight('plain', '  ')).toBe('plain');
  });

  it('gives each level its class and icon', () => {
    const html = renderToStaticMarkup(createElement(LogLines, { label: 'x', lines: [{ text: 'bad', level: 'error' }, { text: 'hmm', level: 'warn' }, { text: 'out', level: 'plain' }] }));
    expect(html).toContain('lg-line--error');
    expect(html).toContain('lg-line--warn');
    expect(html).toContain('lg-line--plain');
    expect(html.match(/<svg/g)?.length).toBe(2);
    expect(levelCounts([{ text: 'a', level: 'error' }, { text: 'b', level: 'error' }, { text: 'c', level: 'info' }])).toEqual({ error: 2, warn: 0, info: 1, debug: 0, plain: 0 });
  });

  it('keeps at most KEEP_LINES while following', () => {
    const old = Array.from({ length: KEEP_LINES }, (_, i) => i);
    const out = appendLines(old, [KEEP_LINES, KEEP_LINES + 1]);
    expect(out).toHaveLength(KEEP_LINES);
    expect(out[out.length - 1]).toBe(KEEP_LINES + 1);
    expect(out[0]).toBe(2);
  });
});

describe('following and drawing many lines (UI-21)', () => {
  it('never overlaps follow requests, so a slow answer cannot add a line twice', async () => {
    vi.useFakeTimers();
    try {
      let inFlight = 0;
      let maxInFlight = 0;
      let calls = 0;
      const lines: number[] = [];
      let offset = 0;
      const stop = startFollow({
        intervalMs: 100,
        onPaused: () => undefined,
        poll: async () => {
          calls += 1;
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          const since = offset;
          // A slow link: the answer takes five intervals.
          await new Promise((resolve) => setTimeout(resolve, 500));
          lines.push(since);
          offset = since + 1;
          inFlight -= 1;
        },
      });
      await vi.advanceTimersByTimeAsync(3000);
      stop();
      expect(maxInFlight).toBe(1);
      expect(calls).toBeGreaterThan(2);
      expect(new Set(lines).size).toBe(lines.length);
    } finally {
      vi.useRealTimers();
    }
  });

  it('pauses after three failures in a row and says so', async () => {
    vi.useFakeTimers();
    try {
      let paused = 0;
      let calls = 0;
      const stop = startFollow({ intervalMs: 100, onPaused: () => { paused += 1; }, poll: async () => { calls += 1; throw new Error('down'); } });
      await vi.advanceTimersByTimeAsync(2000);
      stop();
      expect(calls).toBe(FOLLOW_MAX_FAILURES);
      expect(paused).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('groups lines into chunks by key, so appending keeps the earlier chunks', () => {
    const make = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => ({ key: from + i, text: String(from + i), level: 'plain' as const }));
    const before = chunkLines(make(1, 250));
    const after = chunkLines(make(1, 260));
    expect(before.map((c) => c.id)).toEqual(['k0', 'k1', 'k2']);
    expect(after.slice(0, 2).map((c) => c.lines.length)).toEqual(before.slice(0, 2).map((c) => c.lines.length));
    expect(after[2]?.start).toBe(199);
    // Numbers continue across chunks.
    const html = renderToStaticMarkup(createElement(LogLines, { label: 'x', lines: make(1, 250) }));
    expect(html).toContain('counter-reset:lg-line 99');
    expect(html.match(/class="lg-chunk"/g)?.length).toBe(3);
  });
});

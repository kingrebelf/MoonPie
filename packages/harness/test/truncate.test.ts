import { describe, expect, it } from 'vitest';
import { HeadTailBuffer, clip, estimateTokens, truncateMiddle } from '../src/util/truncate.js';
import { parseFrontmatter, stringifyFrontmatter } from '../src/util/frontmatter.js';
import { Semaphore, mapLimit, sleep } from '../src/util/async.js';

describe('truncateMiddle', () => {
  it('returns short text unchanged', () => {
    expect(truncateMiddle('abc', 100)).toEqual({ text: 'abc', truncated: false, omittedChars: 0 });
  });

  it('keeps head and tail and says how much was dropped', () => {
    const lines = Array.from({ length: 1000 }, (_, i) => `line ${i + 1}`);
    const text = lines.join('\n');
    const r = truncateMiddle(text, 1000, { hint: 'Use grep.' });
    expect(r.truncated).toBe(true);
    expect(r.text.length).toBeLessThanOrEqual(1100);
    expect(r.text.startsWith('line 1\nline 2\n')).toBe(true);
    expect(r.text.endsWith('line 1000')).toBe(true);
    const m = /\[\.\.\. (\d+) characters \((\d+) lines\) omitted\. Use grep\. \.\.\.\]/.exec(r.text)!;
    expect(m).toBeTruthy();
    expect(Number(m[1])).toBe(r.omittedChars);
    expect(text.length - r.omittedChars).toBeLessThanOrEqual(1000);
  });

  it('cuts on line boundaries so no line is split in the head', () => {
    const text = Array.from({ length: 400 }, (_, i) => `row-${String(i).padStart(4, '0')}`).join('\n');
    const r = truncateMiddle(text, 600);
    const [head, tail] = r.text.split(/\[\.\.\. .* \.\.\.\]\n/);
    for (const l of head!.trimEnd().split('\n')) expect(l).toMatch(/^row-\d{4}$/);
    for (const l of tail!.split('\n')) expect(l).toMatch(/^row-\d{4}$/);
  });

  it('handles a single enormous line', () => {
    const r = truncateMiddle('x'.repeat(50_000), 2000);
    expect(r.truncated).toBe(true);
    expect(r.text.length).toBeLessThan(2100);
    expect(r.text).toContain('characters');
  });

  it('respects the head ratio', () => {
    const text = 'a'.repeat(5000) + 'b'.repeat(5000);
    const r = truncateMiddle(text, 1000, { headRatio: 0.9 });
    expect((r.text.match(/a/g) ?? []).length).toBeGreaterThan((r.text.match(/b/g) ?? []).length * 4);
  });
});

describe('HeadTailBuffer', () => {
  it('keeps everything when under the cap', () => {
    const b = new HeadTailBuffer(100);
    b.push('hello ');
    b.push('world');
    expect(b.toString()).toBe('hello world');
  });

  it('keeps the first and last part of a long stream with bounded memory', () => {
    const b = new HeadTailBuffer(1000);
    for (let i = 0; i < 5000; i++) b.push(`chunk-${i};`);
    const s = b.toString();
    expect(s.startsWith('chunk-0;chunk-1;')).toBe(true);
    expect(s.endsWith('chunk-4999;')).toBe(true);
    expect(s).toMatch(/\[\.\.\. \d+ characters omitted \.\.\.\]/);
    expect(s.length).toBeLessThan(1200);
    expect(b.length).toBe(Array.from({ length: 5000 }, (_, i) => `chunk-${i};`).join('').length);
  });
});

describe('clip / estimateTokens', () => {
  it('clips with an ellipsis', () => {
    expect(clip('abcdef', 4)).toBe('abc…');
    expect(clip('abc', 4)).toBe('abc');
  });
  it('estimates roughly 3.5 characters per token', () => {
    expect(estimateTokens('x'.repeat(350))).toBe(100);
  });
});

describe('frontmatter', () => {
  it('round-trips flat fields', () => {
    const text = stringifyFrontmatter({ name: 'build: commands', description: 'How to "build" it', type: 'project' }, 'Body here\n');
    const parsed = parseFrontmatter(text);
    expect(parsed.data).toEqual({ name: 'build: commands', description: 'How to "build" it', type: 'project' });
    expect(parsed.body.trim()).toBe('Body here');
  });
  it('parses block scalars, CRLF and a BOM', () => {
    const parsed = parseFrontmatter('﻿---\r\nname: x\r\ndescription: >\r\n  folded text\r\n  continues\r\n---\r\nbody');
    expect(parsed.data).toEqual({ name: 'x', description: 'folded text continues' });
    expect(parsed.body).toBe('body');
  });
  it('returns the whole text as body when there is no frontmatter', () => {
    expect(parseFrontmatter('just text')).toEqual({ data: {}, body: 'just text' });
  });
});

describe('Semaphore / mapLimit', () => {
  it('never exceeds the limit and preserves order', async () => {
    let active = 0;
    let max = 0;
    const out = await mapLimit([5, 1, 4, 2, 3, 6], 2, async (n) => {
      active++;
      max = Math.max(max, active);
      await sleep(n * 5);
      active--;
      return n * 10;
    });
    expect(out).toEqual([50, 10, 40, 20, 30, 60]);
    expect(max).toBe(2);
  });

  it('serves waiters in FIFO order, reports positions and supports abort', async () => {
    const sem = new Semaphore(1);
    const release = await sem.acquire();
    const order: string[] = [];
    const positions: number[] = [];
    const a = sem.acquire(undefined, (p) => positions.push(p)).then((r) => (order.push('a'), r));
    const controller = new AbortController();
    const b = sem.acquire(controller.signal).then(() => order.push('b'), () => order.push('b-aborted'));
    const c = sem.acquire().then((r) => (order.push('c'), r));
    expect(sem.pending).toBe(3);
    controller.abort();
    await b;
    release();
    (await a)();
    (await c)();
    expect(order).toEqual(['b-aborted', 'a', 'c']);
    expect(positions[0]).toBe(1);
    expect(sem.running).toBe(0);
  });
});

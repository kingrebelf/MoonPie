/** UI-F06: find inside a transcript (the shared logic and the bar). */
import { createRef } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { EMPTY_FILTER, TranscriptFind, argsText, facets, filesInArgs, findHits, isActive, isFindKey, stepHit, type FindEntry } from '../src/transcript-find';

const entries: FindEntry[] = [
  { id: 'u1', role: 'user', text: 'Fix the oven timer please' },
  { id: 'a1', role: 'assistant', text: 'Reading the timer code. read_file src/oven/timer.ts', tools: ['read_file', 'edit_file'], files: ['src/oven/timer.ts'] },
  { id: 'n1', role: 'notice', text: 'Conversation compacted' },
  { id: 'u2', role: 'user', text: 'Now the Pie crust' },
  { id: 'a2', role: 'assistant', text: 'Crust done. bash npm test', tools: ['bash'], files: [] },
  { id: 't1', role: 'tool', text: 'edit_file src/pie/crust.ts', tools: ['edit_file'], files: ['src/pie/crust.ts'] },
];
const f = (patch: Partial<typeof EMPTY_FILTER>) => ({ ...EMPTY_FILTER, ...patch });

describe('findHits', () => {
  it('matches every word, case-insensitively, in transcript order', () => {
    expect(findHits(entries, f({ query: 'timer' }))).toEqual(['u1', 'a1']);
    expect(findHits(entries, f({ query: 'OVEN timer' }))).toEqual(['u1', 'a1']);
    expect(findHits(entries, f({ query: 'crust pie' }))).toEqual(['u2', 't1']);
    expect(findHits(entries, f({ query: 'nothing-like-this' }))).toEqual([]);
  });
  it('matches nothing while the bar is empty', () => {
    expect(isActive(EMPTY_FILTER)).toBe(false);
    expect(findHits(entries, EMPTY_FILTER)).toEqual([]);
    expect(findHits(entries, f({ query: '   ' }))).toEqual([]);
  });
  it('narrows by who wrote it', () => {
    expect(findHits(entries, f({ scope: 'user' }))).toEqual(['u1', 'u2']);
    expect(findHits(entries, f({ scope: 'assistant', query: 'crust' }))).toEqual(['a2']);
    // "Tool calls": tool rows and the turns that called a tool.
    expect(findHits(entries, f({ scope: 'tool' }))).toEqual(['a1', 'a2', 't1']);
  });
  it('filters by tool and by file', () => {
    expect(findHits(entries, f({ tool: 'edit_file' }))).toEqual(['a1', 't1']);
    expect(findHits(entries, f({ file: 'src/pie/crust.ts' }))).toEqual(['t1']);
    expect(findHits(entries, f({ tool: 'edit_file', query: 'oven' }))).toEqual(['a1']);
  });
});

describe('find helpers', () => {
  it('lists tools and files, most used first', () => {
    expect(facets(entries)).toEqual({ tools: ['edit_file', 'bash', 'read_file'], files: ['src/oven/timer.ts', 'src/pie/crust.ts'] });
  });
  it('steps through hits with wrap-around', () => {
    expect(stepHit(['a', 'b', 'c'], 'b', 1)).toBe('c');
    expect(stepHit(['a', 'b', 'c'], 'c', 1)).toBe('a');
    expect(stepHit(['a', 'b', 'c'], 'a', -1)).toBe('c');
    expect(stepHit(['a', 'b'], null, 1)).toBe('a');
    expect(stepHit(['a', 'b'], 'zz', -1)).toBe('b');
    expect(stepHit([], 'a', 1)).toBeNull();
  });
  it('reads file paths and searchable text from tool arguments', () => {
    expect(filesInArgs({ path: 'a.ts', paths: ['b.ts', 'a.ts'], content: 'x' })).toEqual(['a.ts', 'b.ts']);
    expect(filesInArgs({ file_path: ' src/x.ts ' })).toEqual(['src/x.ts']);
    expect(filesInArgs(null)).toEqual([]);
    expect(argsText('{"query":"ovens","n":3}')).toBe('ovens 3');
    expect(argsText('not json')).toBe('not json');
    expect(argsText({ a: { b: 'deep' } })).toBe('deep');
  });
  it('takes Ctrl+F and Cmd+F, but leaves a second press in the field to the browser', () => {
    const k = (p: Record<string, unknown>) => isFindKey({ key: 'f', ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, target: null, ...p } as never);
    expect(k({ ctrlKey: true })).toBe(true);
    expect(k({ metaKey: true, key: 'F' })).toBe(true);
    expect(k({ ctrlKey: true, shiftKey: true })).toBe(false);
    expect(k({})).toBe(false);
    expect(k({ ctrlKey: true, target: { hasAttribute: (n: string) => n === 'data-find-input' } })).toBe(false);
  });
});

describe('TranscriptFind', () => {
  it('draws nothing while closed and the bar with its filters when open', () => {
    const root = createRef<HTMLElement>();
    expect(renderToStaticMarkup(<TranscriptFind entries={entries} root={root} open={false} onClose={() => {}} />)).toBe('');
    const html = renderToStaticMarkup(<TranscriptFind entries={entries} root={root} open onClose={() => {}} tools label="Find in this session" />);
    expect(html).toContain('role="search"');
    expect(html).toContain('Find in this session');
    expect(html).toContain('Tool calls');
    expect(html).toContain('Any tool');
    expect(html).toContain('src/oven/timer.ts');
    // Without tools (the chat): no tool scope and no tool or file filters.
    const chat = renderToStaticMarkup(<TranscriptFind entries={entries} root={root} open onClose={() => {}} />);
    expect(chat).not.toContain('Tool calls');
    expect(chat).not.toContain('Any file');
  });
});

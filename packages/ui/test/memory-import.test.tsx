/** UI-33: the import ends on a result step that lists what was skipped; big files are parsed locally with a cap. */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { LOCAL_ITEM_CAP, MemoryImportResultView, importResultText, importSummary, parseFileLocally, parseLocally } from '../src/memory';

describe('memory import result', () => {
  const result = { created: ['Lives in Montreal'], replaced: [], skipped: [{ name: 'Old note', reason: 'no room left' }, { name: 'Dup', reason: 'already saved' }] };

  it('warns and lists each skipped memory with its reason', () => {
    const html = renderToStaticMarkup(createElement(MemoryImportResultView, { result }));
    expect(html).toContain('2 of 3 not imported');
    expect(html).toContain('Old note');
    expect(html).toContain('no room left');
    expect(html).toContain('Copy list');
    expect(importSummary(result)).toBe('1 added, 2 skipped');
    expect(importSummary({ created: [], replaced: [], skipped: [] })).toBe('Nothing changed');
    expect(importResultText(result)).toBe('Added: Lives in Montreal\nSkipped: Old note (no room left)\nSkipped: Dup (already saved)');
  });
});

describe('local parse of a big file', () => {
  const md = (n: number) => Array.from({ length: n }, (_, i) => `- Fact number ${i}`).join('\n');

  it('keeps at most the cap and says how many were left out', () => {
    const r = parseLocally(md(LOCAL_ITEM_CAP + 7), { filename: 'notes.md' });
    expect(r.items).toHaveLength(LOCAL_ITEM_CAP);
    expect(r.found).toBe(LOCAL_ITEM_CAP + 7);
    expect(r.warnings[0]).toMatch(/^7 more were left out/);
    expect(parseLocally(md(3), { filename: 'notes.md' }).warnings.some((w) => /left out/.test(w))).toBe(false);
  });

  it('falls back to the main thread where there is no Worker', async () => {
    const stages: string[] = [];
    const r = await parseFileLocally(new Blob([md(4)]), { filename: 'notes.md' }, (s) => stages.push(s));
    expect(r.items).toHaveLength(4);
    expect(stages).toEqual(['reading', 'parsing']);
  });
});

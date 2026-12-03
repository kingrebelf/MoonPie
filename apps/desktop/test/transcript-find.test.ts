/** UI-F06: the desktop session's find entries (the shared find bar from @moonpie/ui/transcript-find). */
import { describe, expect, it } from 'vitest';
import { EMPTY_FILTER, findHits } from '@moonpie/ui/transcript-find';
import { desktopFindEntries } from '../src/renderer/screens/sessions/find';
import type { TranscriptItem } from '../src/shared/transcript';

const items = [
  { kind: 'user', id: 'u1', ts: 1, text: 'Rename the pie module', imageCount: 0, steered: false },
  { kind: 'assistant', id: 'a1', ts: 2, text: 'Looking for it.', thinking: 'grep for pie', streaming: false, interrupted: false, finishReason: null, thinkingMs: null, thinkingStartedAt: null },
  { kind: 'tool', id: 't1', ts: 3, name: 'edit_file', args: { file_path: 'src/pie.ts' }, summary: 'edit src/pie.ts', risk: 'low', state: 'done', output: 'renamed', live: '', meta: null },
  { kind: 'notice', id: 'n1', ts: 4, icon: 'info', tone: 'info', title: 'Mode changed', detail: 'plan mode off' },
] as unknown as TranscriptItem[];

describe('desktop transcript find', () => {
  const entries = desktopFindEntries(items);
  it('makes one entry per item, tools with their files', () => {
    expect(entries.map((e) => e.role)).toEqual(['user', 'assistant', 'tool', 'notice']);
    expect(entries[2]).toMatchObject({ tools: ['edit_file'], files: ['src/pie.ts'] });
  });
  it('finds and filters', () => {
    expect(findHits(entries, { ...EMPTY_FILTER, query: 'pie' })).toEqual(['u1', 'a1', 't1']);
    expect(findHits(entries, { ...EMPTY_FILTER, scope: 'tool' })).toEqual(['t1']);
    expect(findHits(entries, { ...EMPTY_FILTER, query: 'plan mode' })).toEqual(['n1']);
  });
});

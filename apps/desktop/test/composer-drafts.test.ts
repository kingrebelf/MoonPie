import { describe, expect, it } from 'vitest';
import { composerDrafts } from '../src/renderer/screens/sessions/drafts';

// UI-03: the sessions composer keeps one draft per session, so text and file paths typed for session A are never
// sent to session B (the composer is keyed by session and reads its own draft).
describe('composer drafts per session', () => {
  it('switching session swaps the draft, and coming back finds it again', () => {
    composerDrafts.set('a', { text: 'fix the build', attachments: [{ kind: 'file', name: 'log.txt', path: '/tmp/log.txt' }] });
    expect(composerDrafts.get('b')).toEqual({ text: '', attachments: [] });
    composerDrafts.set('b', { text: 'other work', attachments: [] });
    expect(composerDrafts.get('a').text).toBe('fix the build');
    expect(composerDrafts.get('a').attachments).toHaveLength(1);
    expect(composerDrafts.get('b').text).toBe('other work');
  });
  it('an empty draft is dropped, and clear forgets one', () => {
    composerDrafts.set('new', { text: 'hello', attachments: [] });
    composerDrafts.clear('new');
    expect(composerDrafts.get('new').text).toBe('');
    composerDrafts.set('a', { text: '', attachments: [] });
    expect(composerDrafts.get('a')).toEqual({ text: '', attachments: [] });
  });
});

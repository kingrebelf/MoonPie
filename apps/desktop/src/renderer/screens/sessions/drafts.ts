/**
 * What is typed (and attached) in the sessions composer, per session (`new` for the one not started yet). The
 * composer is keyed by session, so text and attached file paths written for session A never get sent to session B
 * (possibly another host or permission mode), and coming back to A finds them again. In memory only: attachments
 * are file paths and images, nothing to keep across an app restart.
 */
import type { Attachment } from '../../../shared/types';

export interface ComposerDraft {
  text: string;
  attachments: Attachment[];
}

const drafts = new Map<string, ComposerDraft>();

export const composerDrafts = {
  get: (key: string): ComposerDraft => drafts.get(key) ?? { text: '', attachments: [] },
  set(key: string, draft: ComposerDraft): void {
    if (draft.text === '' && draft.attachments.length === 0) drafts.delete(key);
    else drafts.set(key, draft);
  },
  clear(key: string): void {
    drafts.delete(key);
  },
};

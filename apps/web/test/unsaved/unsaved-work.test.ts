/**
 * Unsaved work is not dropped without a word (UI-03): the settings draft asks before the page is left, chat drafts
 * are kept per conversation (and never stored for incognito chats).
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ToastProvider, readDraft, writeDraft } from '@moonpie/ui';
import { leavesArea, shouldBlock } from '../../src/app/useLeaveGuard';
import { Composer, type ComposerProps } from '../../src/pages/chat/Composer';
import { attachmentDrafts, chatDraftKey, forgetChatDraft, memoryDraftStorage } from '../../src/pages/chat/lib/drafts';

const at = (pathname: string) => ({ pathname });

describe('the settings leave guard', () => {
  it('blocks leaving the settings with unsaved edits', () => {
    expect(shouldBlock(true, at('/settings/pool'), at('/queue'))).toBe(true);
    expect(shouldBlock(true, at('/settings/pool'), at('/'))).toBe(true);
  });
  it('does not block moving between settings sections (the draft is kept), or anything when nothing is unsaved', () => {
    expect(shouldBlock(true, at('/settings/pool'), at('/settings/models'))).toBe(false);
    expect(shouldBlock(false, at('/settings/pool'), at('/queue'))).toBe(false);
    expect(leavesArea(at('/models'), at('/models'))).toBe(false);
  });
});

function memoryStorage() {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => { data.set(k, v); },
    removeItem: (k: string) => { data.delete(k); },
  };
}

describe('chat drafts', () => {
  afterEach(() => vi.unstubAllGlobals());
  const props: ComposerProps = {
    blocked: null, running: false, vision: true, modelLabel: 'Model', thinking: false, onToggleThinking: () => {}, onOpenSampling: () => {},
    onSend: () => {}, onStop: () => {},
  };
  const html = (p: Partial<ComposerProps>) => renderToStaticMarkup(createElement(ToastProvider, null, createElement(Composer, { ...props, ...p })));

  it('each conversation shows its own draft', () => {
    const session = memoryStorage();
    vi.stubGlobal('sessionStorage', session);
    writeDraft(chatDraftKey('c1'), 'half a question for chat one', session);
    expect(html({ conversationId: 'c1' })).toContain('half a question for chat one');
    expect(html({ conversationId: 'c2' })).not.toContain('half a question');
    expect(html({ conversationId: null })).not.toContain('half a question');
  });

  it('an incognito chat never reads or writes sessionStorage: its draft lives in memory', () => {
    const session = memoryStorage();
    vi.stubGlobal('sessionStorage', session);
    writeDraft(chatDraftKey('c1'), 'stored text', session);
    // Same conversation id, incognito: what is in sessionStorage is not used.
    expect(html({ conversationId: 'c1', incognito: true })).not.toContain('stored text');
    writeDraft(chatDraftKey('i1'), 'secret draft', memoryDraftStorage);
    expect(html({ conversationId: 'i1', incognito: true })).toContain('secret draft');
    expect(session.data.has(`mp-draft:${chatDraftKey('i1')}`)).toBe(false);
  });

  it('deleting a chat forgets its draft and attachments', () => {
    const session = memoryStorage();
    vi.stubGlobal('sessionStorage', session);
    writeDraft(chatDraftKey('c9'), 'text', session);
    writeDraft(chatDraftKey('c9'), 'incognito text', memoryDraftStorage);
    attachmentDrafts.set('c9', [{ id: 'a1', kind: 'text', name: 'notes.txt', size: 4, mime: 'text/plain', text: 'abcd' }]);
    forgetChatDraft('c9');
    expect(readDraft(chatDraftKey('c9'), session)).toBeUndefined();
    expect(readDraft(chatDraftKey('c9'), memoryDraftStorage)).toBeUndefined();
    expect(attachmentDrafts.get('c9')).toEqual([]);
  });
});

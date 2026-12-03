import { describe, expect, it } from 'vitest';
import {
  ROOT_FORK, allMessages, appendMessage, branchConversation, branchInfo, conversationToMarkdown, deleteMessage, forkAt, parseStore, searchConversations, searchSnippet, settleForks,
  storeToJson, switchBranch, type ChatMsg, type Conversation,
} from '../../src/pages/chat/lib/model';
import { SHORTCUTS, keyLabel, matchShortcut } from '../../src/pages/chat/lib/shortcuts';

const msg = (id: string, role: 'user' | 'assistant', content: string): ChatMsg => ({ id, role, content, createdAt: 1 });
const conv = (...messages: ChatMsg[]): Conversation => ({ id: 'c1', title: 'T', createdAt: 1, updatedAt: 1, messages });
const ids = (c: Conversation): string[] => c.messages.map((m) => m.id);

describe('branches', () => {
  const base = conv(msg('u1', 'user', 'first question'), msg('a1', 'assistant', 'first answer'), msg('u2', 'user', 'second question'), msg('a2', 'assistant', 'second answer'));

  it('regenerate: the old answer is set aside and comes back with switchBranch', () => {
    const forked = forkAt(base, 'a2');
    expect(ids(forked)).toEqual(['u1', 'a1', 'u2']);
    expect(forked.forks?.['u2']).toEqual({ active: 1, tails: [[base.messages[3]], null] });
    const again = appendMessage(forked, msg('a2b', 'assistant', 'another answer'));
    expect(branchInfo(again, 'a2b')).toEqual({ key: 'u2', index: 1, count: 2 });
    expect(branchInfo(again, 'u2')).toBeNull();
    const back = switchBranch(again, 'u2', 0);
    expect(ids(back)).toEqual(['u1', 'a1', 'u2', 'a2']);
    expect(branchInfo(back, 'a2')).toEqual({ key: 'u2', index: 0, count: 2 });
    expect(ids(switchBranch(back, 'u2', 1))).toEqual(['u1', 'a1', 'u2', 'a2b']);
  });

  it('edit: the old message and everything after it stay as a branch, nested forks included', () => {
    let c = appendMessage(forkAt(base, 'a2'), msg('a2b', 'assistant', 'another answer'));
    c = appendMessage(forkAt(c, 'u2'), msg('u2b', 'user', 'edited second question'));
    expect(ids(c)).toEqual(['u1', 'a1', 'u2b']);
    expect(branchInfo(c, 'u2b')).toEqual({ key: 'a1', index: 1, count: 2 });
    // Going back restores the branch that was showing under u2 (a2b), and its own fork is still there.
    const back = switchBranch(c, 'a1', 0);
    expect(ids(back)).toEqual(['u1', 'a1', 'u2', 'a2b']);
    expect(branchInfo(back, 'a2b')).toEqual({ key: 'u2', index: 1, count: 2 });
    expect(allMessages(c).map((m) => m.id).sort()).toEqual(['a1', 'a2', 'a2b', 'u1', 'u2', 'u2b']);
  });

  it('the first message forks under the root key', () => {
    const c = appendMessage(forkAt(base, 'u1'), msg('u1b', 'user', 'a new start'));
    expect(branchInfo(c, 'u1b')).toEqual({ key: ROOT_FORK, index: 1, count: 2 });
    expect(ids(switchBranch(c, ROOT_FORK, 0))).toEqual(['u1', 'a1', 'u2', 'a2']);
  });

  it('a failed answer with nothing in it is dropped instead of kept as a branch', () => {
    const failed = conv(msg('u1', 'user', 'q'), { ...msg('a1', 'assistant', ''), error: 'queue full' });
    const c = forkAt(failed, 'a1');
    expect(ids(c)).toEqual(['u1']);
    expect(c.forks).toBeUndefined();
  });

  it('settleForks removes a branch that stayed empty and shows the one before it', () => {
    const forked = forkAt(base, 'a2'); // regenerate, then stopped before any output
    const settled = settleForks(forked);
    expect(ids(settled)).toEqual(['u1', 'a1', 'u2', 'a2']);
    expect(settled.forks).toBeUndefined();
    // With three versions, the remaining two keep their order.
    let three = appendMessage(forkAt(base, 'a2'), msg('a2b', 'assistant', 'b'));
    three = forkAt(three, 'a2b');
    const s3 = settleForks(three);
    expect(ids(s3)).toEqual(['u1', 'a1', 'u2', 'a2b']);
    expect(s3.forks?.['u2']).toEqual({ active: 1, tails: [[base.messages[3]], null] });
    // A branch with content is left alone.
    const full = appendMessage(forkAt(base, 'a2'), msg('a2b', 'assistant', 'b'));
    expect(settleForks(full)).toEqual(full);
  });

  it('ignores unknown ids and out-of-range switches', () => {
    expect(forkAt(base, 'nope')).toBe(base);
    const c = appendMessage(forkAt(base, 'a2'), msg('a2b', 'assistant', 'b'));
    expect(switchBranch(c, 'u2', 5)).toBe(c);
    expect(switchBranch(c, 'u2', 1)).toBe(c);
    expect(switchBranch(c, 'missing', 0)).toBe(c);
  });

  it('deleting a message drops the branches that hung from it', () => {
    const c = appendMessage(forkAt(base, 'a2'), msg('a2b', 'assistant', 'b'));
    const d = deleteMessage(c, 'u2');
    expect(d.forks).toBeUndefined();
  });

  it('branchConversation copies the path up to a message into a new chat with its settings', () => {
    const src: Conversation = { ...base, systemPrompt: 'Be brief.', tools: true };
    const copy = branchConversation(src, 'a1');
    expect(copy?.messages.map((m) => m.content)).toEqual(['first question', 'first answer']);
    expect(copy?.id).not.toBe(src.id);
    expect(copy?.messages[0]?.id).not.toBe('u1');
    expect(copy).toMatchObject({ title: 'T (branch)', systemPrompt: 'Be brief.', tools: true });
    expect(branchConversation(src, 'nope')).toBeNull();
  });

  it('survives an export and import round trip: branches, instructions, tools and tool results', () => {
    let c: Conversation = { ...appendMessage(forkAt(base, 'a2'), { ...msg('a2b', 'assistant', 'Looked.Found it.'), rounds: [7], toolCalls: [{ id: 'k1', name: 'web_fetch', arguments: '{"url":"https://a"}', at: 7, round: 0, result: 'ok', ms: 12 }] }), systemPrompt: 'Be brief.', tools: true };
    c = { ...c, updatedAt: 5 };
    const back = parseStore(storeToJson({ version: 1, conversations: [c] })).conversations[0];
    expect(back).toEqual(c);
    // Junk in forks is dropped, not trusted.
    const dirty = JSON.parse(storeToJson({ version: 1, conversations: [c] })) as { conversations: Record<string, unknown>[] };
    dirty.conversations[0]!['forks'] = { u2: { active: 7, tails: [null, 'x', [{ role: 'system', content: 'no' }]] }, bad: 3 };
    const cleaned = parseStore(dirty).conversations[0];
    expect(cleaned?.forks?.['u2']).toEqual({ active: 0, tails: [null, [], []] });
    expect(cleaned?.forks?.['bad']).toBeUndefined();
  });

  it('search looks at every branch and reports where the words are', () => {
    const c = appendMessage(forkAt(base, 'a2'), msg('a2b', 'assistant', 'another answer about croissants and butter'));
    const back = switchBranch(c, 'u2', 0);
    expect(searchConversations([back], 'croissants')).toHaveLength(1);
    expect(searchConversations([back], 'croissants zebra')).toHaveLength(0);
    expect(searchSnippet(back, 'CROISSANTS')).toEqual({ before: 'another answer about ', match: 'croissants', after: ' and butter' });
    expect(searchSnippet(back, 'zebra')).toBeNull();
    expect(searchSnippet(back, '  ')).toBeNull();
  });

  it('Markdown export carries the instructions and tool failures', () => {
    const c: Conversation = { ...conv(msg('u1', 'user', 'q'), { ...msg('a1', 'assistant', 'answer'), toolCalls: [{ id: 'k', name: 'web_fetch', arguments: '{"url":"http://127.0.0.1"}', error: 'refused to fetch' }] }), systemPrompt: 'Be brief.' };
    const md = conversationToMarkdown(c);
    expect(md).toContain('## Instructions\n\nBe brief.');
    expect(md).toContain('> Tool call: `web_fetch`');
    expect(md).toContain('> Failed: refused to fetch');
  });
});

describe('shortcuts', () => {
  const key = (k: string, mods: Partial<{ ctrlKey: boolean; metaKey: boolean; shiftKey: boolean; altKey: boolean }> = {}) => ({ key: k, ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, ...mods });
  const idle = { typing: false, running: false, overlay: false };
  it('matches the table', () => {
    expect(matchShortcut(key('O', { ctrlKey: true, shiftKey: true }), idle)).toBe('new');
    expect(matchShortcut(key('o', { metaKey: true, shiftKey: true }), idle)).toBe('new');
    expect(matchShortcut(key('F', { ctrlKey: true, shiftKey: true }), idle)).toBe('search');
    expect(matchShortcut(key('S', { ctrlKey: true, shiftKey: true }), idle)).toBe('sidebar');
    expect(matchShortcut(key('I', { ctrlKey: true, shiftKey: true }), idle)).toBe('instructions');
    expect(matchShortcut(key('/'), idle)).toBe('focus');
    expect(matchShortcut(key('?', { shiftKey: true }), idle)).toBe('help');
    expect(matchShortcut(key('/', { ctrlKey: true }), idle)).toBe('help');
    expect(matchShortcut(key('Escape', { shiftKey: true }), idle)).toBe('focus');
  });
  it('single keys do nothing while typing; modified ones still work', () => {
    const typing = { ...idle, typing: true };
    expect(matchShortcut(key('/'), typing)).toBeNull();
    expect(matchShortcut(key('?', { shiftKey: true }), typing)).toBeNull();
    expect(matchShortcut(key('O', { ctrlKey: true, shiftKey: true }), typing)).toBe('new');
  });
  it('Esc stops only a running answer, and nothing fires under an open dialog', () => {
    expect(matchShortcut(key('Escape'), idle)).toBeNull();
    expect(matchShortcut(key('Escape'), { ...idle, running: true })).toBe('stop');
    expect(matchShortcut(key('Escape'), { typing: true, running: true, overlay: false })).toBe('stop');
    expect(matchShortcut(key('Escape'), { ...idle, running: true, overlay: true })).toBeNull();
    expect(matchShortcut(key('k', { ctrlKey: true }), idle)).toBeNull();
    expect(matchShortcut(key('o', { ctrlKey: true, shiftKey: true, altKey: true }), idle)).toBeNull();
  });
  it('every shortcut has a label and keys, and Mod is written per platform', () => {
    for (const s of SHORTCUTS) {
      expect(s.label.length).toBeGreaterThan(3);
      expect(s.keys.length).toBeGreaterThan(0);
    }
    expect(keyLabel('Mod', true)).toBe('⌘');
    expect(keyLabel('Mod', false)).toBe('Ctrl');
  });
});

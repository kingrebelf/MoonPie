import { describe, expect, it } from 'vitest';
import {
  appendMessage, compactForStorage, conversationToMarkdown, deleteMessage, emptyStore, exportFileName, fenceFor, groupConversations, mergeImport, newConversation,
  parseStore, previewOf, removeConversation, searchConversations, statsLine, storeToJson, titleFrom, truncateBefore, updateConversation, upsertConversation,
  type ChatMsg, type ChatStoreData, type Conversation,
} from '../../src/pages/chat/lib/model';

const msg = (id: string, role: 'user' | 'assistant', content: string, extra: Partial<ChatMsg> = {}): ChatMsg => ({ id, role, content, createdAt: 1000, ...extra });
const conv = (id: string, updatedAt: number, messages: ChatMsg[] = [], extra: Partial<Conversation> = {}): Conversation => ({ id, title: `Chat ${id}`, createdAt: updatedAt, updatedAt, messages, ...extra });
const PNG = 'data:image/png;base64,iVBORw0KGgo=';

describe('titles', () => {
  it('uses the first line, without markdown noise', () => {
    expect(titleFrom('## Hello *world*\nsecond line')).toBe('Hello world');
    expect(titleFrom('What is 17*3 in snake_case?')).toBe('What is 17*3 in snake_case?');
    expect(titleFrom('**Bold** and __under__ and `code`')).toBe('Bold and under and code');
  });
  it('cuts long text at a word and adds an ellipsis', () => {
    const t = titleFrom('Explain how a GPU scheduler decides which model to keep loaded in memory at night');
    expect(t.length).toBeLessThanOrEqual(53);
    expect(t.endsWith('…')).toBe(true);
    expect(t).not.toMatch(/\s…$/);
  });
  it('falls back when there is no text', () => {
    expect(titleFrom('   \n```\ncode\n```')).toBe('New chat');
  });
});

describe('conversation updates', () => {
  it('titles a conversation from the first user message until it is renamed', () => {
    let c = appendMessage(newConversation(1), msg('m1', 'user', 'What is a moon pie?'), 5);
    expect(c.title).toBe('What is a moon pie?');
    expect(c.updatedAt).toBe(5);
    c = appendMessage({ ...c, title: 'Snacks', titleEdited: true }, msg('m2', 'assistant', 'A sandwich cookie.'), 6);
    expect(c.title).toBe('Snacks');
  });

  it('truncateBefore drops the message and everything after it (edit and regenerate)', () => {
    const c = conv('a', 1, [msg('1', 'user', 'a'), msg('2', 'assistant', 'b'), msg('3', 'user', 'c'), msg('4', 'assistant', 'd')]);
    expect(truncateBefore(c, '3').messages.map((m) => m.id)).toEqual(['1', '2']);
    expect(truncateBefore(c, '4').messages.map((m) => m.id)).toEqual(['1', '2', '3']);
    expect(truncateBefore(c, 'nope')).toBe(c);
  });

  it('deleteMessage removes one message only', () => {
    const c = conv('a', 1, [msg('1', 'user', 'a'), msg('2', 'assistant', 'b'), msg('3', 'user', 'c')]);
    expect(deleteMessage(c, '2').messages.map((m) => m.id)).toEqual(['1', '3']);
  });

  it('upsert adds new conversations to the front and replaces existing ones in place; remove and undo round-trip', () => {
    let d: ChatStoreData = emptyStore();
    d = upsertConversation(d, conv('a', 1));
    d = upsertConversation(d, conv('b', 2));
    expect(d.conversations.map((c) => c.id)).toEqual(['b', 'a']);
    d = upsertConversation(d, conv('a', 9, [], { title: 'Renamed' }));
    expect(d.conversations.map((c) => c.title)).toEqual(['Chat b', 'Renamed']);
    const gone = d.conversations[0] as Conversation;
    d = removeConversation(d, 'b');
    expect(d.conversations.map((c) => c.id)).toEqual(['a']);
    d = upsertConversation(d, gone);
    expect(d.conversations.map((c) => c.id).sort()).toEqual(['a', 'b']);
    d = updateConversation(d, 'b', (c) => ({ ...c, pinned: true }));
    expect(d.conversations.find((c) => c.id === 'b')?.pinned).toBe(true);
  });
});

describe('list helpers', () => {
  const now = new Date(2026, 10, 23, 15, 0, 0).getTime();
  const DAY = 86_400_000;
  it('groups pinned, today, last 7 days and earlier, newest first', () => {
    const list = [conv('old', now - 30 * DAY), conv('today1', now - 3_600_000), conv('pin', now - 40 * DAY, [], { pinned: true }), conv('week', now - 3 * DAY), conv('today2', now - 60_000)];
    const g = groupConversations(list, now);
    expect(g.map((x) => x.id)).toEqual(['pinned', 'today', 'week', 'earlier']);
    expect(g[1]?.items.map((c) => c.id)).toEqual(['today2', 'today1']);
    expect(g[0]?.items.map((c) => c.id)).toEqual(['pin']);
  });
  it('leaves out empty groups', () => {
    expect(groupConversations([conv('a', now)], now).map((x) => x.id)).toEqual(['today']);
    expect(groupConversations([], now)).toEqual([]);
  });
  it('searches titles and message text, all words, any case', () => {
    const list = [conv('a', 1, [msg('1', 'user', 'How do I bake bread?')], { title: 'Baking' }), conv('b', 2, [msg('2', 'user', 'GPU memory')], { title: 'Hardware' })];
    expect(searchConversations(list, 'BREAD bake').map((c) => c.id)).toEqual(['a']);
    expect(searchConversations(list, 'hardware').map((c) => c.id)).toEqual(['b']);
    expect(searchConversations(list, '  ').length).toBe(2);
    expect(searchConversations(list, 'nothing')).toEqual([]);
  });
  it('previews the last message', () => {
    expect(previewOf(conv('a', 1))).toBe('No messages yet');
    expect(previewOf(conv('a', 1, [msg('1', 'assistant', '**Bold** and\n```js\nx\n```')]))).toBe('Bold and code');
    expect(previewOf(conv('a', 1, [msg('1', 'user', '', { attachments: [{ id: 'x', kind: 'image', name: 'cat.png', size: 3 }] })]))).toBe('cat.png');
  });
});

describe('storage compaction', () => {
  const withImage = (id: string, updatedAt: number, chars: number): Conversation =>
    conv(id, updatedAt, [msg(`${id}m`, 'user', 'look', { attachments: [{ id: `${id}a`, kind: 'image', name: `${id}.png`, size: chars, dataUrl: `data:image/png;base64,${'A'.repeat(chars)}` }] })]);

  it('keeps payloads inside the budget, newest conversation first', () => {
    const d: ChatStoreData = { version: 1, conversations: [withImage('old', 1, 500), withImage('new', 2, 500)] };
    const r = compactForStorage(d, 800, 700);
    expect(r.dropped).toBe(1);
    const byId = new Map(r.data.conversations.map((c) => [c.id, c.messages[0]?.attachments?.[0]]));
    expect(byId.get('new')?.dataUrl).toBeDefined();
    expect(byId.get('old')?.dataUrl).toBeUndefined();
    expect(byId.get('old')?.dropped).toBe(true);
    expect(byId.get('old')?.name).toBe('old.png');
    // order of the list is untouched
    expect(r.data.conversations.map((c) => c.id)).toEqual(['old', 'new']);
  });
  it('never keeps one item over the per-item budget', () => {
    const r = compactForStorage({ version: 1, conversations: [withImage('big', 1, 5000)] }, 1_000_000, 1000);
    expect(r.dropped).toBe(1);
  });
  it('does not change the input and keeps text when there is room', () => {
    const d: ChatStoreData = { version: 1, conversations: [conv('t', 1, [msg('m', 'user', 'x', { attachments: [{ id: 'a', kind: 'text', name: 'a.txt', size: 5, text: 'hello' }] })])] };
    const before = JSON.stringify(d);
    const r = compactForStorage(d, 0);
    expect(JSON.stringify(d)).toBe(before);
    expect(r.data.conversations[0]?.messages[0]?.attachments?.[0]).toEqual({ id: 'a', kind: 'text', name: 'a.txt', size: 5, dropped: true });
    expect(compactForStorage(d).dropped).toBe(0);
  });
});

describe('import validation', () => {
  it('round-trips an export', () => {
    const d: ChatStoreData = {
      version: 1,
      conversations: [conv('a', 5, [
        msg('1', 'user', 'hi', { attachments: [{ id: 'i', kind: 'image', name: 'p.png', size: 8, mime: 'image/png', dataUrl: PNG }, { id: 't', kind: 'text', name: 'a.txt', size: 2, text: 'ok' }] }),
        msg('2', 'assistant', 'hello', { reasoning: 'think', model: 'qwen3.8-27b', toolCalls: [{ id: 'c1', name: 'web_search', arguments: '{"query":"x"}' }], stats: { tokens: 12, tokPerSec: 40.5, ttftMs: 300, thinkingMs: 1200, stopped: true } }),
      ], { pinned: true, titleEdited: true })],
    };
    expect(parseStore(storeToJson(d))).toEqual(d);
  });
  it('accepts a bare list and a single conversation', () => {
    expect(parseStore([{ messages: [{ role: 'user', content: 'a' }] }]).conversations).toHaveLength(1);
    const one = parseStore({ title: 'T', messages: [{ role: 'user', content: 'a' }] });
    expect(one.conversations[0]?.title).toBe('T');
    expect(one.conversations[0]?.messages[0]?.id).toMatch(/^m_/);
  });
  it('rejects things that are not chat exports', () => {
    expect(() => parseStore('not json')).toThrow(/not valid JSON/);
    expect(() => parseStore({ hello: 1 })).toThrow(/does not look like/);
    expect(() => parseStore('42')).toThrow(/does not look like/);
    expect(() => parseStore({ conversations: [{ nope: true }] })).toThrow(/No conversations/);
  });
  it('drops bad messages, unknown roles and unsafe image URLs', () => {
    const d = parseStore({
      conversations: [{
        id: 'x', title: '', messages: [
          { role: 'system', content: 'ignored' },
          { role: 'user', content: 42 },
          { role: 'user', content: 'Question one', attachments: [{ kind: 'image', name: 'evil', dataUrl: 'javascript:alert(1)' }, { kind: 'image', name: 'svg', dataUrl: 'data:image/svg+xml;base64,AAAA' }, { kind: 'exe', name: 'x' }, 'junk'] },
          null,
        ],
      }],
    });
    const c = d.conversations[0] as Conversation;
    expect(c.messages).toHaveLength(1);
    expect(c.title).toBe('Question one');
    expect(c.messages[0]?.attachments).toHaveLength(2);
    for (const a of c.messages[0]?.attachments ?? []) {
      expect(a.dataUrl).toBeUndefined();
      expect(a.dropped).toBe(true);
    }
  });
  it('merges: new ids are added, older duplicates skipped, newer duplicates replace', () => {
    const cur: ChatStoreData = { version: 1, conversations: [conv('a', 10), conv('b', 10)] };
    const inc: ChatStoreData = { version: 1, conversations: [conv('a', 5, [], { title: 'older' }), conv('b', 20, [], { title: 'newer' }), conv('c', 1)] };
    const r = mergeImport(cur, inc);
    expect(r.added).toBe(2);
    expect(r.skipped).toBe(1);
    expect(r.data.conversations.map((c) => [c.id, c.title])).toEqual([['b', 'newer'], ['a', 'Chat a'], ['c', 'Chat c']]);
  });
});

describe('export', () => {
  it('names the Markdown file moonpie-chat-YYYY-MM-DD-HH-MM.md in local time', () => {
    expect(exportFileName('md', new Date(2026, 0, 5, 9, 7))).toBe('moonpie-chat-2026-01-05-09-07.md');
    expect(exportFileName('json', new Date(2026, 10, 23, 18, 30))).toBe('moonpie-chats-2026-11-23-18-30.json');
  });
  it('picks a fence longer than any backtick run in the text', () => {
    expect(fenceFor('plain')).toBe('```');
    expect(fenceFor('a ``` b')).toBe('````');
    expect(fenceFor('a ````` b')).toBe('``````');
  });
  it('writes a readable Markdown transcript', () => {
    const c = conv('a', Date.UTC(2026, 10, 23, 12, 0), [
      msg('1', 'user', 'Read this', { attachments: [{ id: 't', kind: 'text', name: 'notes.md', size: 9, text: 'a\n```\nb\n```\n' }, { id: 'i', kind: 'image', name: 'cat.png', size: 1, dataUrl: PNG }] }),
      msg('2', 'assistant', 'Done.', { model: 'qwen3.8-27b', reasoning: 'hmm', toolCalls: [{ id: 'c', name: 'web_search', arguments: '{"q":1}' }], stats: { tokens: 1234, tokPerSec: 52.34, ttftMs: 420, thinkingMs: 900 } }),
      msg('3', 'assistant', '', { error: 'The server went away.' }),
    ], { title: 'Notes' });
    const md = conversationToMarkdown(c, { modelLabel: () => 'Standard', includeThinking: true });
    expect(md.startsWith('# Notes\n')).toBe(true);
    expect(md).toContain('## You\n\nRead this');
    expect(md).toContain('File: notes.md\n````\na\n```\nb\n```\n````');
    expect(md).toContain('_Image: cat.png_');
    expect(md).not.toContain('base64');
    expect(md).toContain('## Moon-Pie (Standard)');
    expect(md).toContain('<details><summary>Thinking</summary>');
    expect(md).toContain('> Tool call: `web_search`');
    expect(md).toContain('_1,234 tokens · 52.3 tok/s · first token 0.4 s · 1 tool call_');
    expect(md).toContain('> Error: The server went away.');
    expect(conversationToMarkdown(c)).not.toContain('Thinking');
  });
  it('builds the footer parts', () => {
    expect(statsLine({ tokens: 1, tokPerSec: null, ttftMs: null, thinkingMs: null })).toEqual(['1 token']);
    expect(statsLine({ tokens: 300, tokPerSec: 120.4, ttftMs: 12_300, thinkingMs: null, stopped: true }, 2)).toEqual(['300 tokens', '120 tok/s', 'stopped', 'first token 12 s', '2 tool calls']);
    expect(statsLine({ tokens: 5, tokPerSec: 3, ttftMs: 100, thinkingMs: null, finish: 'length' })).toContain('hit the token limit');
    // with the server's usage: prompt in (cached part), completion out, the wait in the queue
    expect(statsLine({ tokens: 125, promptTokens: 38, cachedTokens: 34, tokPerSec: 93.73, ttftMs: 310, thinkingMs: 900, queuedMs: 3200 })).toEqual(['38 in (34 cached)', '125 out', '93.7 tok/s', 'first token 0.3 s', 'waited 3.2 s']);
    expect(statsLine({ tokens: 9, promptTokens: 20, cachedTokens: 0, tokPerSec: null, ttftMs: null, thinkingMs: null })).toEqual(['20 in', '9 out']);
    // a stopped answer has no usage chunk: the count is an estimate and says so
    expect(statsLine({ tokens: 40, estimated: true, tokPerSec: 50, ttftMs: 200, thinkingMs: null, stopped: true })).toEqual(['~40 tokens', '50.0 tok/s', 'stopped', 'first token 0.2 s']);
  });
});

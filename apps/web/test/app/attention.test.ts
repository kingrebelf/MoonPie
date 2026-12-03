/** UI-F01: "Waiting for you" beyond the page: tab title count, favicon dot, opt-in notifications. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ATTENTION_NOTIFY_KEY, attentionCount, attentionTitle, flashAttention, newItems, resetAttention, setAttention, shouldNotify } from '../../src/app/attention';
import { attentionItems, waitingItems } from '../../src/pages/agents/lib/waiting';
import type { AgentPermissionRequest } from '../../src/api';

describe('the pure parts', () => {
  it('puts the count in front of the title, replacing an old one', () => {
    expect(attentionTitle('Session · Moon-Pie', 2)).toBe('(2) Session · Moon-Pie');
    expect(attentionTitle('(2) Session · Moon-Pie', 3)).toBe('(3) Session · Moon-Pie');
    expect(attentionTitle('(3) Session · Moon-Pie', 0)).toBe('Session · Moon-Pie');
    expect(attentionTitle('Moon-Pie', 120)).toBe('(99+) Moon-Pie');
    expect(attentionTitle('(99+) Moon-Pie', 0)).toBe('Moon-Pie');
  });

  it('counts each item once, plus what flashed', () => {
    expect(attentionCount([{ label: 'a', items: [{ id: '1', text: '' }, { id: '2', text: '' }] }, { label: 'b', items: [{ id: '2', text: '' }] }], 1)).toBe(3);
  });

  it('notifies only new ids, opted in, allowed and hidden', () => {
    expect(newItems(new Set(['a']), [{ id: 'a', text: '' }, { id: 'b', text: '' }]).map((i) => i.id)).toEqual(['b']);
    expect(shouldNotify({ optedIn: true, permission: 'granted', hidden: true })).toBe(true);
    expect(shouldNotify({ optedIn: false, permission: 'granted', hidden: true })).toBe(false);
    expect(shouldNotify({ optedIn: true, permission: 'default', hidden: true })).toBe(false);
    expect(shouldNotify({ optedIn: true, permission: 'granted', hidden: false })).toBe(false);
  });

  it('words an agent session\'s waiting items', () => {
    const perm = { id: 'p1', session_id: 's1', tool_call_id: 't', tool: 'bash', args: {}, summary: 'rm -rf build', risk: 'exec', dangerous: false, created_at: 1 } as AgentPermissionRequest;
    const items = attentionItems(waitingItems([perm], [{ id: 'q1', session_id: 's1', tool_call_id: 't2', question: 'Which branch?', options: [], allow_multiple: false, created_at: 2 }]), 's1');
    expect(items).toEqual([{ id: 's1:p1', text: 'Allow? rm -rf build' }, { id: 's1:q1', text: 'Question: Which branch?' }]);
  });
});

describe('in a tab', () => {
  const shown: { title: string; body?: string }[] = [];
  let listeners: Record<string, () => void> = {};
  const doc = { title: 'Session · Moon-Pie', hidden: false, querySelector: () => null, querySelectorAll: () => [], addEventListener: (name: string, fn: () => void) => { listeners[name] = fn; } };
  const store = new Map<string, string>();

  beforeEach(() => {
    shown.length = 0;
    listeners = {};
    store.clear();
    doc.title = 'Session · Moon-Pie';
    doc.hidden = false;
    vi.stubGlobal('document', doc);
    vi.stubGlobal('window', { focus: () => {} });
    vi.stubGlobal('localStorage', { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v), removeItem: (k: string) => store.delete(k) });
    vi.stubGlobal('Notification', class {
      static permission = 'granted';
      onclick: (() => void) | null = null;
      constructor(title: string, options?: { body?: string }) { shown.push({ title, body: options?.body }); }
      close() {}
    });
    resetAttention();
  });
  afterEach(() => {
    resetAttention();
    vi.unstubAllGlobals();
  });

  it('counts in the title while items wait, and clears it after', () => {
    setAttention('s1', { label: 'An agent is waiting for you', items: [{ id: 'a', text: 'Allow? ls' }] });
    expect(doc.title).toBe('(1) Session · Moon-Pie');
    setAttention('s1', null);
    expect(doc.title).toBe('Session · Moon-Pie');
  });

  it('notifies once per new item, and only when opted in and hidden', () => {
    setAttention('s1', { label: 'L', items: [{ id: 'a', text: 'first' }] });
    expect(shown).toHaveLength(0); // visible tab, not opted in
    store.set(ATTENTION_NOTIFY_KEY, '1');
    doc.hidden = true;
    setAttention('s1', { label: 'L', items: [{ id: 'a', text: 'first' }, { id: 'b', text: 'second' }] });
    setAttention('s1', { label: 'L', items: [{ id: 'a', text: 'first' }, { id: 'b', text: 'second' }] });
    expect(shown).toEqual([{ title: 'L', body: 'second' }]);
  });

  it('counts a job that finished in a background tab until the tab is shown', () => {
    flashAttention('A studio job is ready', { id: 'job:1', text: 'Picture finished' });
    expect(doc.title).toBe('Session · Moon-Pie'); // the tab was visible: nothing to catch up on
    doc.hidden = true;
    store.set(ATTENTION_NOTIFY_KEY, '1');
    flashAttention('A studio job is ready', { id: 'job:2', text: 'Picture finished' });
    expect(doc.title).toBe('(1) Session · Moon-Pie');
    expect(shown).toEqual([{ title: 'A studio job is ready', body: 'Picture finished' }]);
    doc.hidden = false;
    listeners.visibilitychange?.();
    expect(doc.title).toBe('Session · Moon-Pie');
  });
});

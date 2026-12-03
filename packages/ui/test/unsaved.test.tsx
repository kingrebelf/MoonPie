import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConfirmFooter, closeStep, createConfirmStore, isTopLayer, popLayer, pushLayer } from '../src/components/overlays';
import { COPY_FAILED_HINT, copyText } from '../src/lib/clipboard';
import { DRAFT_MAX_CHARS, clearDraft, readDraft, useDraft, writeDraft } from '../src/lib/useDraft';
import { addUnloadGuard, hasUnsavedWork } from '../src/lib/useUnsavedGuard';

function memoryStorage(): Storage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    get length() { return data.size; },
    key: (i: number) => [...data.keys()][i] ?? null,
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => { data.set(k, v); },
    removeItem: (k: string) => { data.delete(k); },
    clear: () => data.clear(),
  };
}

describe('copyText works without the async Clipboard API (plain-HTTP LAN installs)', () => {
  afterEach(() => vi.unstubAllGlobals());

  function fakeDocument(execResult: boolean | 'throw') {
    const removed: unknown[] = [];
    const ta = { value: '', style: { cssText: '' }, setAttribute: () => {}, select: vi.fn(), remove: () => removed.push(ta) };
    const doc = {
      activeElement: null,
      createElement: vi.fn(() => ta),
      body: { appendChild: vi.fn() },
      execCommand: vi.fn(() => {
        if (execResult === 'throw') throw new Error('denied');
        return execResult;
      }),
    };
    return { doc, ta, removed };
  }

  it('uses navigator.clipboard when it exists', async () => {
    const writeText = vi.fn(async () => {});
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    expect(await copyText('k')).toBe(true);
    expect(writeText).toHaveBeenCalledWith('k');
  });

  it('falls back to a textarea and execCommand when navigator.clipboard is undefined', async () => {
    vi.stubGlobal('navigator', {});
    const { doc, ta, removed } = fakeDocument(true);
    vi.stubGlobal('document', doc);
    expect(await copyText('secret')).toBe(true);
    expect(ta.value).toBe('secret');
    expect(doc.execCommand).toHaveBeenCalledWith('copy');
    expect(removed).toEqual([ta]);
  });

  it('falls back when writeText rejects, and returns false when both fail', async () => {
    vi.stubGlobal('navigator', { clipboard: { writeText: async () => { throw new Error('NotAllowed'); } } });
    vi.stubGlobal('document', fakeDocument(false).doc);
    expect(await copyText('x')).toBe(false);
    vi.stubGlobal('document', fakeDocument('throw').doc);
    expect(await copyText('x')).toBe(false);
    expect(COPY_FAILED_HINT).toMatch(/Ctrl\+C/);
  });
});

describe('useDraft storage', () => {
  it('persists, reads back and clears a draft', () => {
    const st = memoryStorage();
    writeDraft('chat:1', 'half a message', st);
    expect(readDraft('chat:1', st)).toBe('half a message');
    clearDraft('chat:1', st);
    expect(readDraft('chat:1', st)).toBeUndefined();
  });

  it('survives a quota error and blocked storage', () => {
    const st = memoryStorage();
    st.setItem = () => { throw new DOMException('full', 'QuotaExceededError'); };
    expect(() => writeDraft('k', 'v', st)).not.toThrow();
    expect(readDraft('k', st)).toBeUndefined();
    const blocked = { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('blocked'); }, removeItem: () => { throw new Error('blocked'); } };
    expect(readDraft('k', blocked)).toBeUndefined();
    expect(() => clearDraft('k', blocked)).not.toThrow();
  });

  it('does not store drafts above the size cap (and drops an older copy)', () => {
    const st = memoryStorage();
    writeDraft('big', 'small', st);
    writeDraft('big', 'x'.repeat(DRAFT_MAX_CHARS + 1), st);
    expect(readDraft('big', st)).toBeUndefined();
  });

  it('a component starts from the stored draft for its key; a null key keeps it in memory only', () => {
    const st = memoryStorage();
    writeDraft('agent:a', 'typed before the reload', st);
    function Probe({ k }: { k: string | null }) {
      const [v] = useDraft(k, '', { storage: st });
      return <span>{v || '(empty)'}</span>;
    }
    expect(renderToStaticMarkup(<Probe k="agent:a" />)).toContain('typed before the reload');
    expect(renderToStaticMarkup(<Probe k="agent:b" />)).toContain('(empty)');
    expect(renderToStaticMarkup(<Probe k={null} />)).toContain('(empty)');
  });
});

describe('unload guards', () => {
  it('report unsaved work only while a guard says so, and are removable', () => {
    let dirty = false;
    const remove = addUnloadGuard(() => dirty);
    expect(hasUnsavedWork()).toBe(false);
    dirty = true;
    expect(hasUnsavedWork()).toBe(true);
    remove();
    expect(hasUnsavedWork()).toBe(false);
  });
});

describe('Dialog confirmClose', () => {
  it('closes at once without unsaved work', () => {
    expect(closeStep('open', 'request', false)).toBe('closed');
  });
  it('asks first with unsaved work: Escape opens the question, its Cancel goes back, Discard closes', () => {
    expect(closeStep('open', 'request', true)).toBe('asking');
    expect(closeStep('asking', 'keep', true)).toBe('open');
    expect(closeStep('asking', 'discard', true)).toBe('closed');
  });
  it('the question is its own layer, so a second Escape reaches only it', () => {
    const dialog = pushLayer();
    const question = pushLayer();
    expect(isTopLayer(question)).toBe(true);
    expect(isTopLayer(dialog)).toBe(false);
    popLayer(question);
    expect(isTopLayer(dialog)).toBe(true);
    popLayer(dialog);
  });
});

describe('ConfirmDialog focus', () => {
  const html = (danger: boolean) =>
    renderToStaticMarkup(<ConfirmFooter onCancel={() => {}} onConfirm={() => {}} confirmLabel="Delete" cancelLabel="Cancel" danger={danger} />);
  it('starts on Cancel when the action is destructive', () => {
    expect(html(true)).toMatch(/<button[^>]*data-autofocus[^>]*>.*Cancel/);
    expect(html(true)).not.toMatch(/data-autofocus[^>]*>(<[^>]+>)*Delete/);
  });
  it('starts on the confirm button otherwise', () => {
    expect(html(false)).toMatch(/data-autofocus[^>]*>(<[^>]+>)*Delete/);
  });
});

describe('useConfirm store', () => {
  it('resolves true on confirm and false on cancel', async () => {
    const s = createConfirmStore();
    const a = s.ask({ title: 'Delete?' });
    expect(s.current()?.title).toBe('Delete?');
    s.answer(true);
    expect(await a).toBe(true);
    expect(s.current()).toBeNull();
    const b = s.ask({ title: 'Again?' });
    s.answer(false);
    expect(await b).toBe(false);
  });
  it('a second question answers the open one with no', async () => {
    const s = createConfirmStore();
    const first = s.ask({ title: 'one' });
    const second = s.ask({ title: 'two' });
    expect(await first).toBe(false);
    expect(s.current()?.title).toBe('two');
    s.answer(true);
    expect(await second).toBe(true);
  });
});

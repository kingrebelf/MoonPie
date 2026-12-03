/**
 * UI-01 / UI-02: the desktop window's provider tree. @moonpie/ui components that call `useToast` (UsersManager on the
 * Server screen for admin keys) must find a ToastProvider, and the store's toasts go through that one provider.
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/renderer/lib/ipc', () => ({ call: vi.fn(async () => ({ users: [] })), platform: 'linux', errorMessage: (e: unknown) => String(e), onAppEvent: () => () => {} }));
const { AppProviders } = await import('../src/renderer/Root');
const { UsersAdmin } = await import('../src/renderer/screens/Server');
const { setToastSink, useApp } = await import('../src/renderer/lib/store');

describe('desktop provider tree (UI-01)', () => {
  it('draws the admin Users section inside the providers main.tsx mounts', () => {
    const html = renderToStaticMarkup(createElement(AppProviders, null, createElement(UsersAdmin, { serverId: 's1' })));
    expect(html).toContain('Users');
  });

  it('fails without the toast provider, which is what crashed the window before', () => {
    expect(() => renderToStaticMarkup(createElement(UsersAdmin, { serverId: 's1' }))).toThrow(/ToastProvider/);
  });
});

describe('store toasts go to the ui toast provider', () => {
  afterEach(() => setToastSink(null));

  it('forwards tone, title and body, and holds toasts raised before the provider is up', () => {
    useApp.getState().toast('danger', 'early', 'before mount');
    const got: unknown[] = [];
    setToastSink((t) => got.push(t));
    useApp.getState().toast('ok', 'Saved');
    expect(got).toEqual([{ tone: 'danger', title: 'early', body: 'before mount' }, { tone: 'ok', title: 'Saved' }]);
  });

  it('keeps the store free of toast state (one toast system)', () => {
    expect('toasts' in useApp.getState()).toBe(false);
  });
});

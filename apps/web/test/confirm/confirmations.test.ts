/**
 * Destructive actions ask first (UI-16, UI-17) and stopping the tunnel says when it locks the admin out (UI-28).
 * The dialogs themselves are `useConfirm` / `ConfirmDialog` of @moonpie/ui (tested there); these are the decisions.
 */
import { describe, expect, it, vi } from 'vitest';
import type { ConfirmOptions } from '@moonpie/ui';
import { dismissPlan } from '../../src/pages/settings/sections/ModelDownloads';
import { dropLeftover } from '../../src/pages/models/AddFromFileTab';
import { rotatePush } from '../../src/pages/settings/sections/NotificationsSection';
import { tunnelLockoutItem, viaTunnel } from '../../src/pages/settings/tunnel-lockout';
import type { Config } from '../../src/api';

const answering = (yes: boolean) => vi.fn(async (_o: ConfirmOptions) => yes);

describe('Dismiss on a model download (UI-16)', () => {
  it('asks, with "keep what has arrived" on, when an unfinished download has bytes on disk', () => {
    expect(dismissPlan({ state: 'interrupted', partial_bytes: 35e9 })).toEqual({ ask: true, keepPart: true });
    expect(dismissPlan({ state: 'failed', partial_bytes: 1 })).toEqual({ ask: true, keepPart: true });
  });
  it('stays one click for a finished download or one with nothing on disk', () => {
    expect(dismissPlan({ state: 'done', partial_bytes: 0 })).toEqual({ ask: false, keepPart: false });
    expect(dismissPlan({ state: 'cancelled', partial_bytes: 0 })).toEqual({ ask: false, keepPart: false });
  });
});

describe('leftover upload Cancel / Forget (UI-17)', () => {
  const u = { id: 'up1', filename: 'big.gguf', received: 12e9, state: 'partial' as const };
  it('asks first and deletes nothing on no', async () => {
    const confirm = answering(false);
    const cancel = vi.fn(async () => undefined);
    expect(await dropLeftover(u as never, { confirm, cancel })).toBe(false);
    expect(confirm).toHaveBeenCalledOnce();
    expect(confirm.mock.calls[0]?.[0]).toMatchObject({ danger: true });
    expect(String(confirm.mock.calls[0]?.[0].description)).toContain('11.2 GiB');
    expect(cancel).not.toHaveBeenCalled();
  });
  it('deletes on yes, and a failure reaches the caller instead of being lost', async () => {
    const cancel = vi.fn(async () => undefined);
    expect(await dropLeftover(u as never, { confirm: answering(true), cancel })).toBe(true);
    expect(cancel).toHaveBeenCalledWith('up1');
    await expect(dropLeftover(u as never, { confirm: answering(true), cancel: async () => { throw new Error('busy'); } })).rejects.toThrow('busy');
  });
});

describe('push "New topic" (UI-17)', () => {
  it('rotates only after a yes', async () => {
    const rotate = vi.fn(async () => undefined);
    expect(await rotatePush(answering(false), rotate)).toBe(false);
    expect(rotate).not.toHaveBeenCalled();
    const confirm = answering(true);
    expect(await rotatePush(confirm, rotate)).toBe(true);
    expect(rotate).toHaveBeenCalledOnce();
    expect(String(confirm.mock.calls[0]?.[0].description)).toMatch(/phone/);
  });
});

describe('stopping the tunnel this page comes through (UI-28)', () => {
  const ingress = [{ hostname: 'ai.example.com' }, { hostname: null }];
  it('knows when the page is reached through one of the tunnel hostnames', () => {
    expect(viaTunnel(ingress, 'ai.example.com')).toBe(true);
    expect(viaTunnel(ingress, 'AI.Example.com')).toBe(true);
    expect(viaTunnel(ingress, '192.168.1.20')).toBe(false);
    expect(viaTunnel(ingress, '')).toBe(false);
    expect(viaTunnel([], 'ai.example.com')).toBe(false);
  });
  it('saving tunnel.enabled = false through the tunnel adds a danger item; elsewhere it does not', async () => {
    const on = { settings: { tunnel: { enabled: true } } } as unknown as Config;
    const off = { settings: { tunnel: { enabled: false } } } as unknown as Config;
    vi.stubGlobal('location', { hostname: 'ai.example.com' });
    try {
      const item = await tunnelLockoutItem(on, off, async () => ({ ingress }));
      expect(item?.id).toBe('settings.tunnel.enabled');
      expect(item?.help.risk).toBe('danger');
      expect(item?.help.details).toMatch(/local network/);
      expect(await tunnelLockoutItem(on, on, async () => ({ ingress }))).toBeNull();
      expect(await tunnelLockoutItem(off, off, async () => ({ ingress }))).toBeNull();
      expect(await tunnelLockoutItem(on, off, async () => { throw new Error('down'); })).toBeNull();
      vi.stubGlobal('location', { hostname: '192.168.1.20' });
      expect(await tunnelLockoutItem(on, off, async () => ({ ingress }))).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

import { describe, expect, it } from 'vitest';
import { channelHooks } from '../../src/channels/hooks.js';
import { sessionNotifier } from '../../src/agents/notify-schedule.js';
import type { AppContext } from '../../src/context.js';

/** SEC-26: `notify_me` from a key session falls back to the key creator's chats only while channels.notify_key_creator is on. */
function fakeCtx(channels: Record<string, unknown> | undefined) {
  const sent: string[] = [];
  const ctx = {
    config: { value: channels === undefined ? {} : { channels } },
    keys: { get: (id: string) => (id === 'k1' ? { created_by: 'user:u1' } : null) },
    audit: { record: () => undefined },
  } as unknown as AppContext;
  channelHooks(ctx).attach({ notify: async (owner: string) => (sent.push(owner), owner === 'user:u1' ? 2 : 0), services: () => [] } as never);
  const notifier = sessionNotifier({ ctx, owner: 'key:k1', sessionId: 's1', principal: () => ({}) as never });
  return { sent, notifier };
}

describe('notify_me key-creator fallback', () => {
  it('reaches the creator by default (compatible with earlier releases)', async () => {
    const { sent, notifier } = fakeCtx(undefined);
    expect(await notifier.notify({ text: 'x', level: 'info' }, {})).toBe(2);
    expect(sent).toEqual(['key:k1', 'user:u1']);
  });

  it('sends nothing to the creator when channels.notify_key_creator is off', async () => {
    const { sent, notifier } = fakeCtx({ notify_key_creator: false });
    expect(await notifier.notify({ text: 'x', level: 'info' }, {})).toBe(0);
    expect(sent).toEqual(['key:k1']);
  });
});

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ChannelAllowSchema, ChannelOptionsSchema } from '@moonpie/shared';
import { login } from '../helpers.js';
import { startChannelServer, type ChannelServer } from './helpers.js';

const PASSWORD = 'operator-password-1';

describe('channels: a disabled chat identity', () => {
  let server: ChannelServer;
  let identityId = '';
  let operator: { cookie: string; csrf: string };

  beforeAll(async () => {
    // No model is called here; the address only has to be valid.
    server = await startChannelServer({ llmUrl: 'http://127.0.0.1:9/v1' });
    const store = server.channels.service!.store;
    const user = await server.app.ctx.users.create('chatop', PASSWORD, 'operator');
    // Disabled, so nothing polls a platform.
    const connector = store.insertConnector({
      platform: 'telegram', name: 'test', enabled: false, owner_only: false, options: ChannelOptionsSchema.parse({}), allow: ChannelAllowSchema.parse({}),
      token: null, app_token: null, bot: null, created_by: null,
    });
    identityId = store.upsertIdentity({
      connector_id: connector.id, platform_user_id: '42', platform_name: 'op', acts_kind: 'user', acts_id: user.id, scopes: ['agents'], max_mode: 'ask',
      messages_per_minute: 10, notify: false, enabled: true, dm_chat_id: null, created_by: `user:${server.owner.id}`,
    }).id;
    operator = await login({ call: server.call } as never, 'chatop', PASSWORD, { ip: '192.0.2.90' });
  });
  afterAll(() => server.close());

  const patch = (body: unknown, session: { cookie: string; csrf: string }) => server.call(`/api/channels/identities/${identityId}`, { method: 'PATCH', body, session });

  it('is turned back on only by an admin', async () => {
    expect((await patch({ enabled: false }, operator)).status).toBe(200);
    const back = await patch({ enabled: true }, operator);
    expect(back.status).toBe(403);
    expect(back.json.error.message).toMatch(/only an admin/);
    expect(server.channels.service!.store.getIdentity(identityId)?.enabled).toBe(false);
    // Narrowing it while off is still the owner of the link's to do.
    expect((await patch({ messages_per_minute: 5 }, operator)).status).toBe(200);
    expect((await patch({ enabled: true }, server.owner)).status).toBe(200);
    expect(server.channels.service!.store.getIdentity(identityId)?.enabled).toBe(true);
  });
});

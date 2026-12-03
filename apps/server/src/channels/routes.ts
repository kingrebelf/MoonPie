import {
  CHANNEL_COMMANDS, CHANNEL_PLATFORM_INFO, CHANNEL_ROUTES, ChannelConnectorCreateSchema, ChannelConnectorPatchSchema, ChannelIdentityPatchSchema,
  ChannelLinkCodeCreateSchema, ChannelNotifySchema, ChannelTestSchema, ChannelVerifySchema, PERMISSION_MODE_RANK,
  type ChannelLinkCode, type ChannelScope, type ChannelVerifyResult, type ChannelsOverview,
} from '@moonpie/shared';
import { isAdmin, principalActor, principalAllows, type Principal } from '../auth/principal.js';
import type { AppContext } from '../context.js';
import { ApiError, notFound } from '../http/errors.js';
import { ADMIN_PROFILES, API_PROFILES, type RouteContext, type RouteDef } from '../http/registry.js';
import { constantTimeEqual } from '../util/crypto.js';
import { errorMessage, nowS } from '../util/misc.js';
import { scrubber } from './connector.js';
import { LINK_CODE_MAX_TTL_S, formatLinkCode, newLinkCode } from './link-code.js';
import type { ChannelService } from './service.js';
import type { ConnectorRow, IdentityRow } from './store.js';

function principalOf(rc: RouteContext): Principal {
  if (!rc.principal) throw new ApiError(401, 'unauthorized', 'a credential is required');
  return rc.principal;
}

const params = (rc: RouteContext): Record<string, string> => (rc.req.params ?? {}) as Record<string, string>;

/** Is this identity the caller's own (it acts as the caller's user or key)? */
function owns(principal: Principal, identity: IdentityRow): boolean {
  return principal.kind === 'key' ? identity.acts_kind === 'key' && identity.acts_id === principal.key.id : identity.acts_kind === 'user' && identity.acts_id === principal.user.id;
}

export function channelRoutes(service: ChannelService): RouteDef[] {
  const { ctx, store } = service.deps;
  const audit = (rc: RouteContext, action: string, target: string, detail: Record<string, unknown> = {}): void =>
    ctx.audit.record({ action, actor: rc.principal, target, ip: rc.client.ip, detail });
  const admin = { scope: 'admin' } as const;
  const agents = { scope: 'agents' } as const;

  const connector = (id: string): ConnectorRow => {
    const row = store.getConnector(id);
    if (!row) throw notFound('no such connector');
    return row;
  };

  const identity = (principal: Principal, id: string): IdentityRow => {
    const row = store.getIdentity(id);
    if (!row || (!isAdmin(principal) && !owns(principal, row))) throw notFound('no such identity');
    return row;
  };

  /** Ask the platform whether the token works. The token never appears in what comes back. */
  const verify = async (row: Pick<ConnectorRow, 'platform' | 'token' | 'app_token' | 'options'>): Promise<ChannelVerifyResult> => {
    const scrub = scrubber(() => [row.token, row.app_token]);
    try {
      const connector = service.deps.factory({
        id: 'verify', name: 'verify', enabled: true, owner_only: true, allow: { user_ids: [], chat_ids: [], guild_ids: [] }, webhook_secret: null, bot: null, state: {},
        created_by: null, created_at: 0, updated_at: 0, ...row,
      });
      const result = await connector.verify();
      return { ok: true, bot: result.bot, invite_url: result.inviteUrl, warnings: result.warnings, error: null };
    } catch (error) {
      return { ok: false, bot: null, invite_url: null, warnings: [], error: scrub(errorMessage(error)) };
    }
  };

  const overview = (principal: Principal): ChannelsOverview => {
    const config = service.config;
    const manage = isAdmin(principal);
    const connectors = store.listConnectors().map((row) => {
      const api = service.connectorApi(row);
      // People who cannot manage connectors see what they need to link, not how a connector is set up.
      return manage ? api : { ...api, options: {}, allow: { user_ids: [], chat_ids: [], guild_ids: [] } };
    });
    const identities = store.listIdentities().filter((row) => manage || owns(principal, row)).map((row) => service.identityApi(row));
    return {
      enabled: config.enabled,
      platforms: [...CHANNEL_PLATFORM_INFO],
      connectors,
      identities,
      commands: [...CHANNEL_COMMANDS],
      defaults: config.defaults,
      allow_bypass: config.allow_bypass,
      router: { enabled: config.router.enabled, model: config.router.model },
      media_available: service.deps.media.installed,
      public_base_url: config.public_base_url,
      can_manage: manage,
    };
  };

  return [
    { method: 'GET', path: CHANNEL_ROUTES.overview, profiles: ADMIN_PROFILES, auth: agents, handler: (rc) => overview(principalOf(rc)) },
    {
      method: 'POST', path: CHANNEL_ROUTES.verify, profiles: ADMIN_PROFILES, auth: admin,
      handler: async (rc) => {
        const input = ChannelVerifySchema.parse(rc.req.body ?? {});
        const result = await verify({ platform: input.platform, token: input.token, app_token: input.app_token ?? null, options: input.options });
        audit(rc, 'channel.verify', input.platform, { ok: result.ok });
        return result;
      },
    },
    {
      method: 'POST', path: CHANNEL_ROUTES.connectors, profiles: ADMIN_PROFILES, auth: admin,
      handler: async (rc) => {
        const input = ChannelConnectorCreateSchema.parse(rc.req.body ?? {});
        if (input.platform === 'slack' && !input.app_token) throw new ApiError(400, 'invalid_request', 'Slack needs the app-level token (xapp-…) for Socket Mode as well as the bot token', { param: 'app_token' });
        if (input.platform === 'matrix' && !input.options.api_base) throw new ApiError(400, 'invalid_request', 'Matrix needs the homeserver address in options.api_base (https://matrix.example.org)', { param: 'options.api_base' });
        let bot = null;
        if (!input.skip_verify) {
          const result = await verify({ platform: input.platform, token: input.token, app_token: input.app_token ?? null, options: input.options });
          if (!result.ok) throw new ApiError(422, 'invalid_request', `the platform did not accept the token: ${result.error ?? 'unknown error'}`, { param: 'token' });
          bot = result.bot;
        }
        const row = store.insertConnector({
          platform: input.platform, name: input.name, enabled: input.enabled, owner_only: input.owner_only, options: input.options, allow: input.allow,
          token: input.token, app_token: input.app_token ?? null, bot, created_by: principalActor(principalOf(rc)),
        });
        audit(rc, 'channel.connector.create', row.id, { platform: row.platform, name: row.name, owner_only: row.owner_only });
        service.reconcile();
        void rc.reply.code(201);
        return service.connectorApi(row);
      },
    },
    {
      method: 'PATCH', path: CHANNEL_ROUTES.connector, profiles: ADMIN_PROFILES, auth: admin,
      handler: async (rc) => {
        const row = connector(params(rc).id ?? '');
        const patch = ChannelConnectorPatchSchema.parse(rc.req.body ?? {});
        let bot = undefined;
        if (patch.token || patch.app_token) {
          const result = await verify({ platform: row.platform, token: patch.token ?? row.token, app_token: patch.app_token ?? row.app_token, options: patch.options ?? row.options });
          if (!result.ok) throw new ApiError(422, 'invalid_request', `the platform did not accept the token: ${result.error ?? 'unknown error'}`, { param: 'token' });
          bot = result.bot;
        }
        store.updateConnector(row.id, {
          ...(patch.name !== undefined ? { name: patch.name } : {}),
          ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
          ...(patch.owner_only !== undefined ? { owner_only: patch.owner_only } : {}),
          ...(patch.options !== undefined ? { options: patch.options } : {}),
          ...(patch.allow !== undefined ? { allow: patch.allow } : {}),
          ...(patch.token ? { token: patch.token } : {}),
          ...(patch.app_token ? { app_token: patch.app_token } : {}),
          ...(bot ? { bot } : {}),
        });
        audit(rc, 'channel.connector.update', row.id, { fields: Object.keys(patch).filter((key) => key !== 'token' && key !== 'app_token'), token_replaced: Boolean(patch.token || patch.app_token) });
        // Anything but the name and the allow-list changes how the connector talks to its platform.
        const reconnect = patch.token || patch.app_token || patch.options || patch.enabled !== undefined;
        if (reconnect) await service.restartConnector(row.id);
        else if (service.runtimes.get(row.id)) (service.runtimes.get(row.id) as { row: ConnectorRow }).row = connector(row.id);
        service.reconcile();
        return service.connectorApi(connector(row.id));
      },
    },
    {
      method: 'DELETE', path: CHANNEL_ROUTES.connector, profiles: ADMIN_PROFILES, auth: admin,
      handler: async (rc) => {
        const row = connector(params(rc).id ?? '');
        await service.stopConnector(row.id);
        store.deleteConnector(row.id);
        audit(rc, 'channel.connector.delete', row.id, { platform: row.platform, name: row.name });
        return { deleted: true };
      },
    },
    {
      method: 'POST', path: CHANNEL_ROUTES.connectorRestart, profiles: ADMIN_PROFILES, auth: admin,
      handler: async (rc) => {
        const row = connector(params(rc).id ?? '');
        await service.restartConnector(row.id);
        audit(rc, 'channel.connector.restart', row.id);
        return service.connectorApi(connector(row.id));
      },
    },
    {
      method: 'POST', path: CHANNEL_ROUTES.connectorTest, profiles: ADMIN_PROFILES, auth: admin,
      handler: async (rc) => {
        const row = connector(params(rc).id ?? '');
        const input = ChannelTestSchema.parse(rc.req.body ?? {});
        const result = await service.test(row.id, input.identity_id, input.text?.trim() || '👋 Test message from Moon-Pie: this chat is connected.');
        audit(rc, 'channel.connector.test', row.id, { sent: result.sent });
        return result;
      },
    },
    {
      method: 'POST', path: CHANNEL_ROUTES.linkCodes, profiles: ADMIN_PROFILES, auth: agents,
      handler: (rc): ChannelLinkCode => {
        const principal = principalOf(rc);
        const input = ChannelLinkCodeCreateSchema.parse(rc.req.body ?? {});
        const config = service.config;
        if (input.connector_id) connector(input.connector_id);
        let actsKind: 'user' | 'key' = principal.kind === 'key' ? 'key' : 'user';
        let actsId = principal.kind === 'key' ? principal.key.id : principal.user.id;
        let subject: Principal = principal;
        if (input.key_id) {
          if (!isAdmin(principal)) throw new ApiError(403, 'forbidden', 'only an admin can link a chat account to an API key');
          const key = ctx.keys.get(input.key_id);
          if (!key) throw notFound('no such key');
          actsKind = 'key';
          actsId = key.id;
          subject = { kind: 'key', key: ctx.keys.cap(key) };
        }
        const scopes = input.scopes ?? config.defaults.scopes;
        // A chat identity never gets more than its credential: a scope the credential lacks is refused here.
        const lacking = scopes.filter((scope) => !principalAllows(subject, scope as ChannelScope));
        if (lacking.length) throw new ApiError(403, 'forbidden', `the linked account would lack ${lacking.join(', ')}`);
        const maxMode = input.max_mode ?? config.defaults.max_mode;
        if (maxMode === 'bypass' && (!config.allow_bypass || !isAdmin(principal))) throw new ApiError(403, 'forbidden', '"bypass" from a chat needs channels.allow_bypass and an admin');
        let code = '';
        for (let attempt = 0; attempt < 20; attempt += 1) {
          code = newLinkCode();
          if (!store.codeExists(ctx.secrets.mac(`channel-link:${code}`))) break;
        }
        const now = nowS();
        const ttl = Math.min(config.link_code_ttl_s, LINK_CODE_MAX_TTL_S);
        store.insertLinkCode({
          code_mac: ctx.secrets.mac(`channel-link:${code}`), connector_id: input.connector_id ?? null, acts_kind: actsKind, acts_id: actsId, scopes, max_mode: maxMode,
          created_by: principalActor(principal), created_at: now, expires_at: now + ttl,
        });
        audit(rc, 'channel.link_code', input.connector_id ?? 'any', { acts_as: `${actsKind}:${actsId}`, scopes, max_mode: maxMode });
        void rc.reply.code(201);
        const shown = formatLinkCode(code);
        return { code: shown, expires_at: now + ttl, command: `/link ${shown}` };
      },
    },
    {
      method: 'GET', path: CHANNEL_ROUTES.identities, profiles: ADMIN_PROFILES, auth: agents,
      handler: (rc) => {
        const principal = principalOf(rc);
        return { identities: store.listIdentities().filter((row) => isAdmin(principal) || owns(principal, row)).map((row) => service.identityApi(row)) };
      },
    },
    {
      method: 'PATCH', path: CHANNEL_ROUTES.identity, profiles: ADMIN_PROFILES, auth: agents,
      handler: (rc) => {
        const principal = principalOf(rc);
        const row = identity(principal, params(rc).id ?? '');
        const patch = ChannelIdentityPatchSchema.parse(rc.req.body ?? {});
        if (!isAdmin(principal)) {
          // Your own link: you may narrow it, never widen it.
          if (patch.scopes?.some((scope) => !row.scopes.includes(scope))) throw new ApiError(403, 'forbidden', 'only an admin can add scopes to a chat identity');
          if (patch.max_mode && PERMISSION_MODE_RANK[patch.max_mode] > PERMISSION_MODE_RANK[row.max_mode]) throw new ApiError(403, 'forbidden', 'only an admin can raise the mode of a chat identity');
          if (patch.messages_per_minute && patch.messages_per_minute > row.messages_per_minute) throw new ApiError(403, 'forbidden', 'only an admin can raise the rate of a chat identity');
          // An admin may have switched this link off; turning it back on is theirs to decide.
          if (patch.enabled === true && !row.enabled) throw new ApiError(403, 'forbidden', 'only an admin can turn a disabled chat identity back on');
        }
        if (patch.max_mode === 'bypass' && !service.config.allow_bypass) throw new ApiError(403, 'forbidden', '"bypass" from a chat needs channels.allow_bypass turned on first');
        store.updateIdentity(row.id, patch);
        audit(rc, 'channel.identity.update', row.id, { ...patch });
        return service.identityApi(store.getIdentity(row.id) as IdentityRow);
      },
    },
    {
      method: 'DELETE', path: CHANNEL_ROUTES.identity, profiles: ADMIN_PROFILES, auth: agents,
      handler: (rc) => {
        const row = identity(principalOf(rc), params(rc).id ?? '');
        store.deleteIdentity(row.id);
        audit(rc, 'channel.unlink', row.id, { connector: row.connector_id, platform_user_id: row.platform_user_id });
        return { deleted: true };
      },
    },
    {
      method: 'POST', path: CHANNEL_ROUTES.notify, profiles: API_PROFILES, auth: agents,
      handler: async (rc) => {
        const principal = principalOf(rc);
        const input = ChannelNotifySchema.parse(rc.req.body ?? {});
        const delivered = await service.notify(principalActor(principal), input);
        audit(rc, 'channel.notify', principalActor(principal), { delivered });
        return { delivered };
      },
    },
    {
      // Telegram webhook mode only. Public (Telegram has no credential of ours), so it proves itself with the secret
      // token we gave Telegram in setWebhook; anything else is a 404 that says nothing.
      method: 'POST', path: CHANNEL_ROUTES.telegramWebhook, profiles: API_PROFILES, auth: 'public', bodyLimit: 1024 * 1024,
      handler: (rc) => {
        const runtime = service.runtimes.get(params(rc).id ?? '');
        const presented = rc.req.headers['x-telegram-bot-api-secret-token'];
        const row = runtime?.row;
        if (!runtime || !row || row.platform !== 'telegram' || row.options.mode !== 'webhook' || !row.webhook_secret || typeof presented !== 'string' || !constantTimeEqual(presented, row.webhook_secret)) {
          throw notFound();
        }
        runtime.connector.pushUpdate?.(rc.req.body);
        return { ok: true };
      },
    },
  ];
}

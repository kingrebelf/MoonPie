/**
 * IPC channels of a server's incoming webhooks (spread into the contract in ./api.ts): `/api/webhooks*` over HTTP with
 * the server profile's key. Webhooks live on the server only: the inbound URL must be reachable when this app is closed.
 * Request and answer shapes are the server's (`@moonpie/shared` webhooks.ts).
 */
import { z } from 'zod';
import {
  WebhookCreateSchema, WebhookRotateSchema, WebhookTestSchema, WebhookUpdateSchema,
  type Webhook, type WebhookDeliveryList, type WebhookDisableResult, type WebhookInfo, type WebhookTestResult, type WebhookWithSecrets,
} from '@moonpie/shared';

const id = z.string().min(1).max(200);

interface ChannelDef<S extends z.ZodType, R> {
  schema: S;
  readonly __res?: R;
}
function ch<R>() {
  return <S extends z.ZodType>(schema: S): ChannelDef<S, R> => ({ schema });
}

const server = { serverId: id };

export const webhookChannels = {
  'webhooks.info': ch<WebhookInfo>()(z.object(server)),
  'webhooks.list': ch<{ webhooks: Webhook[] }>()(z.object(server)),
  /** The answer carries the token (and a server-made signing secret) once: show them now or never. */
  'webhooks.create': ch<WebhookWithSecrets>()(z.object({ ...server, webhook: WebhookCreateSchema })),
  'webhooks.update': ch<WebhookWithSecrets>()(z.object({ ...server, id, patch: WebhookUpdateSchema })),
  'webhooks.remove': ch<void>()(z.object({ ...server, id })),
  'webhooks.rotate': ch<WebhookWithSecrets>()(z.object({ ...server, id, request: WebhookRotateSchema })),
  /** The kill switch: switch it off and stop every run and job it started that is still going. */
  'webhooks.disable': ch<WebhookDisableResult>()(z.object({ ...server, id })),
  'webhooks.test': ch<WebhookTestResult>()(z.object({ ...server, id, request: WebhookTestSchema })),
  'webhooks.deliveries': ch<WebhookDeliveryList>()(z.object({ ...server, id, limit: z.number().int().min(1).max(200).optional(), before: z.number().optional() })),
} as const;

export type WebhookChannel = keyof typeof webhookChannels;

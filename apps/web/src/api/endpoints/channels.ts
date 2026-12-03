/** Chat connectors (`/api/channels*`): Telegram, Discord, Slack and Matrix bots, link codes and linked identities. */
import {
  CHANNEL_ROUTES,
  type ChannelConnector, type ChannelConnectorCreate, type ChannelConnectorPatch, type ChannelIdentity, type ChannelIdentityPatch, type ChannelLinkCode,
  type ChannelLinkCodeCreate, type ChannelVerify, type ChannelVerifyResult, type ChannelsOverview,
} from '@moonpie/shared';
import { del, get, patch, path, post } from './core';
import type { CallOptions } from './core';

export const channels = {
  overview: (o?: CallOptions) => get<ChannelsOverview>(CHANNEL_ROUTES.overview, o),
  /** Ask the platform whether a token works (bot name, invite URL, warnings). The token is not stored. */
  verify: (body: ChannelVerify) => post<ChannelVerifyResult>(CHANNEL_ROUTES.verify, body),
  create: (body: ChannelConnectorCreate) => post<ChannelConnector>(CHANNEL_ROUTES.connectors, body),
  update: (id: string, body: ChannelConnectorPatch) => patch<ChannelConnector>(path(CHANNEL_ROUTES.connector, { id }), body),
  remove: (id: string) => del<{ deleted: boolean }>(path(CHANNEL_ROUTES.connector, { id })),
  restart: (id: string) => post<ChannelConnector>(path(CHANNEL_ROUTES.connectorRestart, { id }), {}),
  test: (id: string, body: { identity_id?: string; text?: string } = {}) => post<{ sent: number; problems: string[] }>(path(CHANNEL_ROUTES.connectorTest, { id }), body),
  linkCode: (body: ChannelLinkCodeCreate = {}) => post<ChannelLinkCode>(CHANNEL_ROUTES.linkCodes, body),
  updateIdentity: (id: string, body: ChannelIdentityPatch) => patch<ChannelIdentity>(path(CHANNEL_ROUTES.identity, { id }), body),
  unlink: (id: string) => del<{ deleted: boolean }>(path(CHANNEL_ROUTES.identity, { id })),
};

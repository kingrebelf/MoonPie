/** The health watchdog (`/api/watchdog/*`): checks, incidents with log excerpts, mutes, test notifications and the live alert stream. */
import { WATCHDOG_ROUTES, watchdogIncidentPath, watchdogMutePath } from '@moonpie/shared';
import type { BandwidthStatus, WatchdogEvent, WatchdogIncident, WatchdogIncidentList, WatchdogMute, WatchdogStatus, WatchdogTestResult } from '@moonpie/shared';
import { del, get, post, sseStream } from './core';
import type { CallOptions } from './core';

export { WATCHDOG_ROUTES };

/** Channels a test notification can go to (`POST /api/watchdog/test`). */
export type WatchdogTestChannel = 'web' | 'desktop' | 'email' | 'webhook' | 'chat' | 'push';

export interface WatchdogIncidentsQuery {
  state?: 'open' | 'resolved';
  limit?: number;
  /** Epoch seconds: incidents opened before this (the `next_before` of the previous page). */
  before?: number;
}

/** `GET /api/watchdog/push` (shared type): `server` and `url` are null while no public base URL is set. */
export type { WatchdogPushInfo } from '@moonpie/shared';
import type { WatchdogPushInfo } from '@moonpie/shared';

export const watchdog = {
  /** Every check, open incidents, channels, mutes and the probes' latest readings (`monitor:read`). */
  status: (o?: CallOptions) => get<WatchdogStatus>(WATCHDOG_ROUTES.status, o),
  /** Run every probe now and evaluate. Owner only. */
  run: () => post<WatchdogStatus>(WATCHDOG_ROUTES.run, {}),
  /** Newest first, without excerpts. Page on with `before: next_before`. */
  incidents: (q?: WatchdogIncidentsQuery, o?: CallOptions) => get<WatchdogIncidentList>(WATCHDOG_ROUTES.incidents, o, q ? { ...q } : undefined),
  /** One incident with its log excerpts and notifications. */
  incident: (id: string, o?: CallOptions) => get<WatchdogIncident>(watchdogIncidentPath(id), o),
  /** Acknowledge: no more reminders for it. Owner only. */
  ack: (id: string) => post<WatchdogIncident>(watchdogIncidentPath(id, true), {}),
  mutes: (o?: CallOptions) => get<{ mutes: WatchdogMute[] }>(WATCHDOG_ROUTES.mutes, o),
  /** Mute a rule or alert id for `minutes`, or until unmuted (`null`). Owner only. */
  mute: (id: string, minutes: number | null) => post<{ mutes: WatchdogMute[] }>(WATCHDOG_ROUTES.mutes, { id, minutes }),
  unmute: (id: string) => del<{ mutes: WatchdogMute[] }>(watchdogMutePath(id)),
  /** Send a test notification to one channel, or to every enabled one. Owner only. */
  test: (channel?: WatchdogTestChannel) => post<WatchdogTestResult>(WATCHDOG_ROUTES.test, channel ? { channel } : {}),
  /** The push topic (signed-in owner). */
  push: (o?: CallOptions) => get<WatchdogPushInfo>(WATCHDOG_ROUTES.push, o),
  /** Make a new push topic; the old one stops working. */
  rotatePush: () => post<WatchdogPushInfo>(WATCHDOG_ROUTES.push, {}),
  /** What Moon-Pie's own downloads may use and use now. Owner only. */
  bandwidth: (o?: CallOptions) => get<BandwidthStatus>(WATCHDOG_ROUTES.bandwidth, o),
  /** Live notifications (`event: notification`). */
  async *events(o?: CallOptions): AsyncGenerator<WatchdogEvent, void, void> {
    for await (const msg of sseStream<WatchdogEvent>(WATCHDOG_ROUTES.events, o)) if (msg.event === 'notification') yield msg.data;
  },
};

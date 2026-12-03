import type { ServiceStatus } from '@moonpie/shared';
import type { AppContext } from '../context.js';

export interface ChannelNotification {
  title?: string;
  text: string;
  level?: 'info' | 'success' | 'failure';
  /** Sent after the text as native files (photos, audio, video or documents by `kind`). */
  files?: { kind: 'photo' | 'audio' | 'voice' | 'video' | 'document'; name: string; mime: string; data: Buffer; caption?: string }[];
}

/**
 * How other modules reach the chats, whether or not the channels module is installed (calls before it registers,
 * or without it, deliver nothing and resolve 0).
 *
 * Scheduled tasks: when a run reaches its final state and the schedule asks for a notification, call
 * `channelHooks(ctx).notify(schedule.owner, { title, text, level })`; the answer is how many chats got it, so the
 * run record can say `sent` or `skipped: no linked chat`.
 */
export interface ChannelHooks {
  /** Message every linked chat (with notifications on) of `owner` (`user:<id>` or `key:<id>`). */
  notify(owner: string, message: ChannelNotification): Promise<number>;
  /** Connector health for the monitor's services list (`kind: "channel"`). */
  services(): ServiceStatus[];
  /** Set by the channels module. */
  attach(impl: { notify: ChannelHooks['notify']; services: ChannelHooks['services'] } | null): void;
}

const registry = new WeakMap<AppContext, ChannelHooks>();

export function channelHooks(ctx: AppContext): ChannelHooks {
  let hooks = registry.get(ctx);
  if (!hooks) {
    let impl: { notify: ChannelHooks['notify']; services: ChannelHooks['services'] } | null = null;
    const created: ChannelHooks = {
      notify: (owner, message) => (impl ? impl.notify(owner, message) : Promise.resolve(0)),
      services: () => (impl ? impl.services() : []),
      attach(next) {
        impl = next;
      },
    };
    hooks = created;
    registry.set(ctx, hooks);
  }
  return hooks;
}

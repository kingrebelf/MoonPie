/** Oven Window (`/api/oven*`, scope `monitor:read`): the read-only wall view of the GPUs and their jobs. */
import { OVEN_ROUTES } from '@moonpie/shared';
import type { OvenView } from '@moonpie/shared';
import { get, sseStream } from './core';
import type { CallOptions } from './core';

export const oven = {
  view: (o?: CallOptions) => get<OvenView>(OVEN_ROUTES.view, o),
  /** SSE: an `oven` event at once, then one after every change. `off` when an owner switches the window off. */
  events: (o?: CallOptions) => sseStream<OvenView | { message: string }>(OVEN_ROUTES.events, o) as AsyncGenerator<{ event: 'oven'; data: OvenView } | { event: 'off'; data: { message: string } }, void, void>,
};

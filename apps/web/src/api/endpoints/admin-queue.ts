/** The admin job queue (`/api/admin/queue*`, docs/ADMIN-QUEUE.md). Owner/admin only. */
import { ADMIN_QUEUE_ROUTES } from '@moonpie/shared';
import type { AdminQueueCancelWaiting, AdminQueueCancelWaitingBody, AdminQueueCancelWaitingUndo, AdminQueueCancelResult, AdminQueueMoveResult, AdminQueueSnapshot, OwnerView, PriorityClass } from '@moonpie/shared';
import { get, path, post, sseStream } from './core';
import type { CallOptions } from './core';

export type AdminQueueEvent = { event: 'snapshot'; data: AdminQueueSnapshot };

export const adminQueue = {
  /** `owner`: whose jobs (`me`, the default, or `all`; docs/API.md). Models and "who is waiting" stay server-wide. */
  snapshot: (o?: CallOptions, owner?: OwnerView) => get<AdminQueueSnapshot>(ADMIN_QUEUE_ROUTES.queue, o, owner ? { owner } : undefined),
  /** SSE: a `snapshot` at once, then whenever jobs change (and every few seconds). */
  events: (o?: CallOptions, owner?: OwnerView) =>
    sseStream<AdminQueueSnapshot>(ADMIN_QUEUE_ROUTES.events, o, owner ? { owner } : undefined) as AsyncGenerator<AdminQueueEvent, void, void>,
  cancel: (id: string) => post<AdminQueueCancelResult>(path(ADMIN_QUEUE_ROUTES.cancel, { id }), {}),
  cancelMany: (ids: readonly string[]) => post<AdminQueueCancelResult>(ADMIN_QUEUE_ROUTES.cancelMany, { ids }),
  /** Cancel every job waiting for a model and/or an owner after an Undo window (`undo_s`, default 10 s). */
  cancelWaiting: (body: AdminQueueCancelWaitingBody) => post<AdminQueueCancelWaiting>(ADMIN_QUEUE_ROUTES.cancelWaiting, body),
  undoCancelWaiting: (batch: string) => post<AdminQueueCancelWaitingUndo>(path(ADMIN_QUEUE_ROUTES.cancelWaitingUndo, { batch }), {}),
  top: (id: string) => post<AdminQueueMoveResult>(path(ADMIN_QUEUE_ROUTES.top, { id }), {}),
  priority: (id: string, cls: PriorityClass) => post<AdminQueueMoveResult>(path(ADMIN_QUEUE_ROUTES.priority, { id }), { class: cls }),
};

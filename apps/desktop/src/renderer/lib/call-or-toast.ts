/**
 * `call` for fire-and-forget actions (UI-31): a failure shows a danger toast instead of vanishing as an unhandled
 * rejection. `sticky` keeps the toast until it is dismissed (a failed "Stop all" must not slip by).
 * test/call-lint.test.ts refuses a fire-and-forget IPC call without a `.catch` or a rejection handler.
 */
import type { Channel, Req, Res } from '../../shared/api';
import { call, errorMessage } from './ipc';
import { useApp } from './store';

export async function callOrToast<K extends Channel>(channel: K, request: Req<K>, failTitle: string, opts: { sticky?: boolean } = {}): Promise<Res<K> | undefined> {
  try {
    return await (call as (c: K, r: Req<K>) => Promise<Res<K>>)(channel, request);
  } catch (err) {
    useApp.getState().toast('danger', failTitle, errorMessage(err), opts.sticky ? { sticky: true } : undefined);
    return undefined;
  }
}

/** "Stop all": stop every agent and computer-use run; a failure stays on screen. */
export function stopAll(): Promise<unknown> {
  return callOrToast('app.panic', undefined as Req<'app.panic'>, 'Could not stop: agents may still be running', { sticky: true });
}

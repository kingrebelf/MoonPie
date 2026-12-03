/**
 * The one IPC entry point. Every call from the renderer arrives on `mp:invoke` as (channel, payload):
 *   1. the sender must be the app's own page in the main window (not a sub-frame, not another origin);
 *   2. the channel must exist in the contract;
 *   3. the payload must match the channel's zod schema;
 * and only then the handler runs. Errors are returned as `{ ok: false, error }` and never carry a stack.
 */
import { ipcMain, type IpcMainInvokeEvent } from 'electron';
import { ZodError } from 'zod';
import { api, IPC_INVOKE, isChannel, type Channel, type InvokeResult, type Res } from '../shared/api.js';
import type { z } from 'zod';
import { redactString } from '../shared/redact.js';

export type Handlers = {
  [K in Channel]: (req: z.output<(typeof api)[K]['schema']>, event: IpcMainInvokeEvent) => Promise<Res<K>> | Res<K>;
};

export function describeZodError(err: ZodError): string {
  return err.issues
    .slice(0, 4)
    .map((i) => `${i.path.length ? `${i.path.join('.')}: ` : ''}${i.message}`)
    .join('; ');
}

export function toInvokeError(err: unknown): { code: string; message: string } {
  if (err instanceof ZodError) return { code: 'invalid_request', message: describeZodError(err) };
  const e = err as { code?: unknown; message?: unknown; status?: unknown };
  const code = typeof e?.code === 'string' ? e.code : typeof e?.status === 'number' ? `http_${e.status}` : 'error';
  const message = typeof e?.message === 'string' && e.message ? e.message : 'Something went wrong.';
  return { code, message: redactString(message).slice(0, 2000) };
}

export function registerIpc(handlers: Handlers, isTrustedSender: (event: IpcMainInvokeEvent) => boolean, log: (msg: string) => void): void {
  ipcMain.handle(IPC_INVOKE, async (event, channel: unknown, payload: unknown): Promise<InvokeResult<unknown>> => {
    if (!isTrustedSender(event)) {
      log(`ipc: rejected call from untrusted frame ${event.senderFrame?.url ?? '(gone)'}`);
      return { ok: false, error: { code: 'forbidden', message: 'This page may not call the app.' } };
    }
    if (!isChannel(channel)) return { ok: false, error: { code: 'unknown_channel', message: 'Unknown request.' } };
    try {
      const request = api[channel].schema.parse(payload);
      const handler = handlers[channel] as (req: unknown, event: IpcMainInvokeEvent) => unknown;
      const value = await handler(request, event);
      return { ok: true, value };
    } catch (err) {
      const error = toInvokeError(err);
      if (error.code !== 'invalid_request') log(`ipc: ${channel} failed: ${error.code} ${error.message}`);
      return { ok: false, error };
    }
  });
}

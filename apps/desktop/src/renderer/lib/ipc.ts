/** Typed access to the main process. `call` throws `IpcError` when the main process refuses or fails. */
import type { Channel, InvokeResult, Req, Res } from '../../shared/api';
import type { AppEvent } from '../../shared/types';

declare global {
  interface Window {
    moonpie: {
      invoke(channel: string, payload?: unknown): Promise<InvokeResult<unknown>>;
      on(listener: (event: unknown) => void): () => void;
      pathForFile(file: File): string;
      platform: string;
    };
  }
}

export class IpcError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'IpcError';
  }
}

type Args<K extends Channel> = undefined extends Req<K> ? [request?: Req<K>] : [request: Req<K>];

export async function call<K extends Channel>(channel: K, ...args: Args<K>): Promise<Res<K>> {
  const result = (await window.moonpie.invoke(channel, args[0])) as InvokeResult<Res<K>>;
  if (!result.ok) throw new IpcError(result.error.code, result.error.message);
  return result.value;
}

export function onAppEvent(listener: (event: AppEvent) => void): () => void {
  return window.moonpie.on((e) => listener(e as AppEvent));
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export const platform = typeof window !== 'undefined' && window.moonpie ? window.moonpie.platform : 'linux';

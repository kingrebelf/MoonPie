/**
 * The only bridge between the sandboxed renderer and the main process. It exposes two functions and nothing of
 * Electron or Node: `invoke(channel, payload)` and `on(listener)`. Channels and payloads are validated in main.
 */
import { contextBridge, ipcRenderer, webUtils } from 'electron';

const IPC_INVOKE = 'mp:invoke';
const IPC_EVENT = 'mp:event';

type Listener = (event: unknown) => void;
const listeners = new Set<Listener>();

ipcRenderer.on(IPC_EVENT, (_e, payload: unknown) => {
  for (const l of listeners) {
    try {
      l(payload);
    } catch {
      /* a listener must not break the others */
    }
  }
});

contextBridge.exposeInMainWorld('moonpie', {
  invoke: (channel: string, payload?: unknown): Promise<unknown> => {
    if (typeof channel !== 'string' || channel.length > 64) return Promise.resolve({ ok: false, error: { code: 'unknown_channel', message: 'Unknown request.' } });
    return ipcRenderer.invoke(IPC_INVOKE, channel, payload);
  },
  on: (listener: Listener): (() => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
  /** Path of a file the user dropped or picked. The renderer cannot read it; it can only hand the path back. */
  pathForFile: (file: File): string => {
    try {
      return webUtils.getPathForFile(file);
    } catch {
      return '';
    }
  },
  platform: process.platform,
});

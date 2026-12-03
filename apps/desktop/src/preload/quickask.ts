/** Bridge for the quick-ask window: one function, one channel; main checks the sender and the message. */
import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('moonpieQuickAsk', {
  call: (message: unknown): Promise<unknown> => ipcRenderer.invoke('mp:quickask', message),
  platform: process.platform,
});

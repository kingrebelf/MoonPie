/** Bridge for the computer-control overlay window: it only receives status text. */
import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('moonpieOverlay', {
  on: (listener: (state: unknown) => void): void => {
    ipcRenderer.on('mp:overlay', (_e, payload: unknown) => listener(payload));
  },
});

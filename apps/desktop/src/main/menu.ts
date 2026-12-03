/**
 * The macOS application menu. macOS shows a menu bar for the app in front, and the standard Edit roles are what
 * make Cmd+C, Cmd+V, Cmd+X, Cmd+A and Cmd+Z work in text fields. Linux and Windows keep no menu (the app draws
 * its own title bar). The template is plain data so it can be unit-tested without Electron.
 */
import type { MenuItemConstructorOptions } from 'electron';

export interface MacMenuActions {
  openSettings(): void;
  openPalette(): void;
  openSessions(): void;
  stopAll(): void;
  checkUpdates(): void;
}

export function macMenuTemplate(appName: string, actions: MacMenuActions): MenuItemConstructorOptions[] {
  return [
    {
      label: appName,
      submenu: [
        { role: 'about', label: `About ${appName}` },
        { label: 'Check for Updates…', click: () => actions.checkUpdates() },
        { type: 'separator' },
        { label: 'Settings…', accelerator: 'Command+,', click: () => actions.openSettings() },
        { type: 'separator' },
        { role: 'services' },
        { type: 'separator' },
        { role: 'hide', label: `Hide ${appName}` },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit', label: `Quit ${appName}` },
      ],
    },
    {
      label: 'File',
      submenu: [
        { label: 'Sessions', accelerator: 'Command+1', click: () => actions.openSessions() },
        { label: 'Search…', accelerator: 'Command+K', click: () => actions.openPalette() },
        { type: 'separator' },
        { label: 'Stop All Agents', accelerator: 'Command+.', click: () => actions.stopAll() },
        { type: 'separator' },
        { role: 'close' },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'pasteAndMatchStyle' },
        { role: 'delete' },
        { role: 'selectAll' },
      ],
    },
    {
      label: 'View',
      submenu: [{ role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { type: 'separator' }, { role: 'togglefullscreen' }, { type: 'separator' }, { role: 'toggleDevTools' }],
    },
    { role: 'windowMenu' },
  ];
}

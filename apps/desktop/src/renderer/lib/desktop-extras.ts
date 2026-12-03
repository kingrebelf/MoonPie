/**
 * Renderer side of the desktop extras (main/desktop-extras.ts): a `moonpie://new` link the person chose to open
 * without running arrives as a new, empty session plus its prompt, which goes into that session's message box for
 * them to read, change and send.
 */
import { queueComposerText } from '../screens/studio/bus';
import { onAppEvent } from './ipc';
import { useApp } from './store';

let started = false;

export function startDesktopExtras(): void {
  if (started) return;
  started = true;
  onAppEvent((e) => {
    // "New session" in the tray menu: the Sessions screen with an empty composer.
    if (e.type === 'navigate' && e.to === 'new-session') {
      void useApp.getState().openSession(null);
      return;
    }
    if (e.type !== 'deeplink.draft') return;
    if (e.prompt) queueComposerText(e.sessionId, e.prompt);
    void useApp.getState().openSession(e.sessionId);
    useApp.getState().toast('info', 'Opened from a link', e.prompt ? 'The prompt is in the message box. Read it, then press Enter to run it.' : 'A new session is ready.');
  });
}

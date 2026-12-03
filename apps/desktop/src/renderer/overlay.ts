import '@moonpie/ui/styles.css';
import { prettyAccelerator } from '../shared/accelerator';
import './overlay.css';

interface OverlayState {
  hotkey: string;
  hotkeyOk: boolean;
  action: string | null;
  agents: number;
}

declare global {
  interface Window {
    moonpieOverlay?: { on(listener: (state: OverlayState) => void): void };
  }
}

const action = document.getElementById('action')!;
const stop = document.getElementById('stop')!;

function pretty(hotkey: string): string {
  return prettyAccelerator(hotkey, /Macintosh|Mac OS X/.test(navigator.userAgent) ? 'darwin' : 'other');
}

window.moonpieOverlay?.on((state) => {
  action.textContent = state.action ? ` · ${state.action}` : '';
  stop.textContent = state.hotkeyOk ? `Stop: ${pretty(state.hotkey)}` : 'Stop from the Moon-Pie window';
});

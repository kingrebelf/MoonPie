import { Copy, Minus, Square, X } from 'lucide-react';
import { call } from '../lib/ipc';
import { useApp } from '../lib/store';

/** Minimize, maximize and close for the frameless window on Windows and Linux (hidden on macOS by styles/app.css). */
export function WindowControls() {
  const maximized = useApp((s) => s.windowState.maximized);
  const act = (action: 'minimize' | 'maximize' | 'close') => void call('app.window', { action }).catch(() => undefined);
  return (
    <div className="winctl">
      <button type="button" aria-label="Minimize" onClick={() => act('minimize')}>
        <Minus size={15} />
      </button>
      <button type="button" aria-label={maximized ? 'Restore' : 'Maximize'} onClick={() => act('maximize')}>
        {maximized ? <Copy size={13} /> : <Square size={12} />}
      </button>
      <button type="button" aria-label="Close" data-close onClick={() => act('close')}>
        <X size={16} />
      </button>
    </div>
  );
}

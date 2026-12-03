/**
 * The quick-ask window (main/desktop-extras.ts): one question box, opened by the global shortcut or the tray. Enter
 * starts a new session with the question (and the clipboard or screenshot, when one is attached); Esc closes.
 */
import '@moonpie/ui/styles.css';
import './quickask.css';
import { StrictMode, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { AlertTriangle, Camera, ClipboardPaste, CornerDownLeft, FolderOpen, Loader2, Sparkles, X } from 'lucide-react';
import { Decor, IconTile } from '@moonpie/ui';
import type { QuickAskMessage, QuickAskState } from '../shared/desktop-extras';
import { prettyAccelerator } from '../shared/accelerator';

declare global {
  interface Window {
    moonpieQuickAsk?: { call(message: QuickAskMessage): Promise<{ ok: boolean; error?: string; state?: QuickAskState }>; platform: string };
  }
}

const bridge = window.moonpieQuickAsk;

function QuickAsk() {
  const [state, setState] = useState<QuickAskState | null>(null);
  const [text, setText] = useState('');
  const [keep, setKeep] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const box = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    void bridge?.call({ action: 'ready' }).then((res) => {
      if (res.state) setState(res.state);
      setTimeout(() => box.current?.focus(), 30);
    });
  }, []);

  const close = () => void bridge?.call({ action: 'cancel' });
  const attached = !!(state?.clipboardPreview || state?.screenshotPreview);

  const submit = async () => {
    if (busy || state?.error) return;
    setBusy(true);
    setError(null);
    const res = await bridge?.call({ action: 'submit', text, keepAttachment: keep });
    setBusy(false);
    if (res && !res.ok) setError(res.error ?? 'That did not work.');
  };

  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      close();
    } else if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void submit();
    }
  };

  const platform = bridge?.platform ?? 'linux';
  return (
    <div className="qa mp-decor-host" onKeyDown={onKey} data-testid="quickask">
      <Decor variant="moon" placement="top-right" size={96} opacity={0.22} />
      <header className="qa__head">
        <IconTile icon={Sparkles} tone="violet" size="sm" variant="solid" className="qa__logo" />
        <strong>Ask Moon-Pie</strong>
        {state?.hotkey && <span className="qa__keys" title="The quick-ask shortcut">{prettyAccelerator(state.hotkey, platform)}</span>}
        <button type="button" className="qa__close" onClick={close} aria-label="Close" title="Close (Esc)">
          <X size={15} />
        </button>
      </header>

      {state?.error ? (
        <div className="qa__error" role="alert">
          <AlertTriangle size={16} /> {state.error}
        </div>
      ) : (
        <>
          {state?.clipboardPreview && (
            <label className="qa__attach">
              <input type="checkbox" checked={keep} onChange={(e) => setKeep(e.target.checked)} />
              <IconTile icon={ClipboardPaste} tone="ice" size="sm" />
              <span className="qa__attachtext">
                <span className="qa__attachtitle">Clipboard attached · {state.clipboardChars.toLocaleString()} characters</span>
                <span className="qa__snippet">{state.clipboardPreview}</span>
              </span>
            </label>
          )}
          {state?.screenshotPreview && (
            <label className="qa__attach">
              <input type="checkbox" checked={keep} onChange={(e) => setKeep(e.target.checked)} />
              <IconTile icon={Camera} tone="rose" size="sm" />
              <img className="qa__shot" src={state.screenshotPreview} alt="Screenshot that will be attached" />
              <span className="qa__attachtitle">Screenshot attached</span>
            </label>
          )}
          <textarea
            ref={box}
            className="qa__box"
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder={state?.placeholder ?? 'Ask anything.'}
            rows={attached ? 2 : 4}
            maxLength={20_000}
            spellCheck
            aria-label="Your question"
          />
          {error && (
            <div className="qa__error" role="alert">
              <AlertTriangle size={15} /> {error}
            </div>
          )}
        </>
      )}

      <footer className="qa__foot">
        <span className="qa__folder" title="The new session works in this folder. Change it in Settings → Desktop.">
          <FolderOpen size={14} /> {state?.folderLabel ?? '…'}
        </span>
        <span className="qa__hint">Shift+Enter for a new line</span>
        <button type="button" className="qa__go" onClick={() => void submit()} disabled={busy || !!state?.error || (!text.trim() && !(attached && keep))}>
          {busy ? <Loader2 size={15} className="qa__spin" /> : <CornerDownLeft size={15} />} Start session
        </button>
      </footer>
    </div>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <QuickAsk />
  </StrictMode>,
);

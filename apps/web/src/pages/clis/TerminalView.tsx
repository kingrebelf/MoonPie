import { useEffect, useRef, useState } from 'react';
import { Badge, Button } from '@moonpie/ui';
import { X } from 'lucide-react';
import type { FrontierTerminalInfo } from '@moonpie/shared';
import '@xterm/xterm/css/xterm.css';
import { terminalSocket } from './api';

/** The page's own colours for the terminal (xterm.js needs them as values, not CSS variables). */
function terminalTheme(): { background?: string; foreground?: string } {
  const css = getComputedStyle(document.documentElement);
  const background = css.getPropertyValue('--mp-surface-inset').trim();
  const foreground = css.getPropertyValue('--mp-ink-1').trim();
  return { ...(background && !background.includes('(') ? { background } : {}), ...(foreground && !foreground.includes('(') ? { foreground } : {}) };
}

/**
 * The CLI's own screen (xterm.js over the terminal WebSocket): keystrokes go to the CLI as typed, the window size
 * follows the panel. The process keeps running when this view closes; "Close" ends it.
 */
export function TerminalView({ terminal, onClose, onEnd }: { terminal: FrontierTerminalInfo; onClose: () => void; onEnd: () => void }) {
  const host = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<'connecting' | 'open' | 'closed'>('connecting');
  const [reason, setReason] = useState('');

  useEffect(() => {
    let disposed = false;
    let cleanup = (): void => undefined;
    void (async () => {
      const [{ Terminal }, { FitAddon }] = await Promise.all([import('@xterm/xterm'), import('@xterm/addon-fit')]);
      if (disposed || !host.current) return;
      const term = new Terminal({ cursorBlink: true, fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace', fontSize: 13, theme: terminalTheme(), scrollback: 5000, allowProposedApi: false });
      const fit = new FitAddon();
      term.loadAddon(fit);
      term.open(host.current);
      fit.fit();
      const socket = terminalSocket(terminal.id);
      const encoder = new TextEncoder();
      const sendSize = (): void => {
        if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ resize: [term.cols, term.rows] }));
      };
      socket.onopen = () => {
        setState('open');
        sendSize();
        term.focus();
      };
      socket.onmessage = (event) => {
        if (event.data instanceof ArrayBuffer) term.write(new Uint8Array(event.data));
        else term.write(String(event.data));
      };
      socket.onclose = (event) => {
        setState('closed');
        setReason(event.reason || (event.code === 1000 ? 'ended' : `closed (${event.code})`));
      };
      // Keystrokes as binary frames, so text that looks like a command is never taken for one.
      const typing = term.onData((data) => {
        if (socket.readyState === WebSocket.OPEN) socket.send(encoder.encode(data));
      });
      const observer = new ResizeObserver(() => {
        try {
          fit.fit();
          sendSize();
        } catch {
          /* not laid out yet */
        }
      });
      observer.observe(host.current);
      cleanup = () => {
        observer.disconnect();
        typing.dispose();
        socket.close();
        term.dispose();
      };
    })();
    return () => {
      disposed = true;
      cleanup();
    };
  }, [terminal.id]);

  return (
    <div className="clis-term">
      <div className="clis-term__bar">
        <strong>{terminal.title}</strong>
        <Badge tone={state === 'open' ? 'ok' : state === 'connecting' ? 'info' : 'neutral'} size="sm" dot>{state === 'closed' ? reason : state}</Badge>
        <span className="mp-grow" />
        <Button size="sm" variant="ghost" onClick={onClose} title="Hide the terminal; the CLI keeps running">Hide</Button>
        <Button size="sm" variant="danger" icon={<X size={14} />} onClick={onEnd}>End</Button>
      </div>
      <div ref={host} className="clis-term__screen" />
    </div>
  );
}

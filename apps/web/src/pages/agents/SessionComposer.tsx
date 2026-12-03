/** The message box of a session (SessionPage.tsx): send, or steer a running agent; the draft is kept per session. */
import { useRef, useState } from 'react';
import clsx from 'clsx';
import { CircleStop, CornerDownRight, SendHorizontal } from 'lucide-react';
import { IconButton, useDraft, useToast } from '@moonpie/ui';
import { api } from '../../api';
import { ComposerInput } from './ComposerInput';

export function SessionComposer({ sessionId, busy, waiting, onSent, onInterrupt, interrupting }: {
  sessionId: string; busy: boolean; waiting: boolean; onSent: (delivery: 'started' | 'steered', text: string) => void; onInterrupt: () => void; interrupting: boolean;
}) {
  const toast = useToast();
  // The draft survives opening a worker's tab (this composer unmounts), leaving the page and a reload.
  const [text, setText, clearText] = useDraft(`agent:${sessionId}`, '');
  const [sending, setSending] = useState(false);
  const ref = useRef<HTMLTextAreaElement>(null);
  const send = async (): Promise<void> => {
    const body = text.trim();
    if (!body || sending) return;
    setSending(true);
    try {
      const res = await api.sessions.postMessage(sessionId, { text: body });
      clearText();
      onSent(res.delivery, body);
    } catch (e) {
      toast.error('Could not send the message', e instanceof Error ? e.message : undefined);
    } finally {
      setSending(false);
      ref.current?.focus();
    }
  };
  return (
    <div className="ag-composerwrap">
      {busy && <p className="ag-composer__hint"><CornerDownRight size={12} aria-hidden /> The agent is working. A message now steers it: it reads it at its next step{waiting ? ', after you answer the request above' : ''}.</p>}
      <form
        className={clsx('ag-composer', busy && 'is-busy')}
        onSubmit={(e) => {
          e.preventDefault();
          void send();
        }}
      >
        <ComposerInput
          ref={ref}
          value={text}
          onChange={setText}
          onSend={() => void send()}
          placeholder={busy ? 'Steer the agent while it works…' : 'Send a message…'}
          label="Message to the agent"
        />
        {busy && (
          <IconButton label="Interrupt the agent" variant="outline" className="ag-composer__stop" loading={interrupting} onClick={onInterrupt}><CircleStop size={17} /></IconButton>
        )}
        <IconButton label={busy ? 'Steer' : 'Send'} variant="primary" type="submit" loading={sending} disabled={!text.trim()}><SendHorizontal size={17} /></IconButton>
      </form>
    </div>
  );
}

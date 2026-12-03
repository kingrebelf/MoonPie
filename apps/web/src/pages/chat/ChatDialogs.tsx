import { Fragment, useEffect, useId, useState } from 'react';
import { Button, Dialog, Field, Kbd, Textarea, isMac } from '@moonpie/ui';
import { SYSTEM_PROMPT_LIMIT } from './lib/model';
import { SHORTCUTS, keyLabel } from './lib/shortcuts';

export interface InstructionsDialogProps {
  open: boolean;
  onClose: () => void;
  /** The instructions of this chat ('' = none of its own). */
  value: string;
  /** The default from the sampling settings, used when this chat has none. */
  fallback: string;
  /** True before the first message: the instructions go with the chat that is about to start. */
  isNew: boolean;
  onSave: (text: string) => void;
}

/** The system prompt of one conversation. Empty means "use the default from Sampling". */
export function InstructionsDialog({ open, onClose, value, fallback, isNew, onSave }: InstructionsDialogProps) {
  const [draft, setDraft] = useState(value);
  const id = useId();
  useEffect(() => {
    if (open) setDraft(value);
  }, [open, value]);
  const save = () => {
    onSave(draft.trim());
    onClose();
  };
  return (
    <Dialog
      open={open} onClose={onClose} width={560} title="Instructions for this chat"
      description={isNew ? 'A system prompt for the chat you are about to start. Other chats are not affected.' : 'A system prompt for this chat only. It is sent with every message from now on; earlier answers stay as they are.'}
      footer={(
        <>
          {draft.trim() !== '' && <Button variant="ghost" onClick={() => setDraft('')}>Clear</Button>}
          <span className="chat-dock__grow" />
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button variant="primary" data-testid="chat-instructions-save" onClick={save}>Save</Button>
        </>
      )}
    >
      <Field
        label="Instructions" htmlFor={id}
        hint={draft.trim() === ''
          ? (fallback.trim() ? 'Empty: this chat uses the default system prompt from Sampling.' : 'Empty: no system prompt is sent.')
          : `${draft.length.toLocaleString('en-US')} of ${SYSTEM_PROMPT_LIMIT.toLocaleString('en-US')} characters. Replaces the default system prompt in this chat.`}
      >
        <Textarea
          id={id} data-testid="chat-instructions-input" rows={7} value={draft} maxLength={SYSTEM_PROMPT_LIMIT} placeholder={fallback.trim() || 'For example: Answer in one short paragraph. Use British spelling.'}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); save(); } }}
        />
      </Field>
    </Dialog>
  );
}


export function ShortcutsDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const mac = isMac();
  return (
    <Dialog open={open} onClose={onClose} width={460} title="Keyboard shortcuts" description="They work anywhere on the chat page.">
      <dl className="chat-keys" data-testid="chat-shortcuts">
        {SHORTCUTS.map((s) => (
          <div key={s.id} className="chat-keys__row">
            <dt>{s.label}</dt>
            <dd>
              {s.keys.map((combo, i) => (
                <Fragment key={combo.join('+')}>
                  {i > 0 && <span className="chat-keys__or">or</span>}
                  <span className="chat-keys__combo">{combo.map((k) => <Kbd key={k}>{keyLabel(k, mac)}</Kbd>)}</span>
                </Fragment>
              ))}
            </dd>
          </div>
        ))}
        <div className="chat-keys__row"><dt>Send</dt><dd><span className="chat-keys__combo"><Kbd>Enter</Kbd></span></dd></div>
        <div className="chat-keys__row"><dt>New line</dt><dd><span className="chat-keys__combo"><Kbd>Shift</Kbd><Kbd>Enter</Kbd></span></dd></div>
        <div className="chat-keys__row"><dt>Command palette</dt><dd><span className="chat-keys__combo"><Kbd>{keyLabel('Mod', mac)}</Kbd><Kbd>K</Kbd></span></dd></div>
      </dl>
    </Dialog>
  );
}

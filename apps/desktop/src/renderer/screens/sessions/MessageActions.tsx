/**
 * The hover toolbar of a message in a session: copy, edit and send again, regenerate, fork from here, delete the
 * exchange, and `‹ 2 / 3 ›` to step between the versions of that point in the conversation (shared/branches.ts).
 * The session screen provides the actions through `MessageActionsContext`; without it (sub-agent transcripts, fleet
 * agents) messages show only Copy.
 */
import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, CornerDownLeft, GitBranch, History, Pencil, RefreshCw, Trash2, X } from 'lucide-react';
import { Button, ConfirmDialog, IconButton, Tooltip } from '@moonpie/ui';
import { CopyButton } from '@moonpie/ui/markdown';
import type { SessionVersions } from '../../../shared/branches';

export interface MessageActions {
  versions: SessionVersions | null;
  /** The agent is working or a change is being made: every action waits. */
  busy: boolean;
  onEdit(messageId: string, text: string): void;
  onRegenerate(messageId: string): void;
  onSwitch(key: string, index: number): void;
  onDelete(messageId: string): void;
  onFork(messageId: string): void;
}

export const MessageActionsContext = createContext<MessageActions | null>(null);

export function useMessageActions(): MessageActions | null {
  return useContext(MessageActionsContext);
}

/** Can this message be edited, regenerated, forked or deleted? (It is still in the stored conversation.) */
export function canChange(actions: MessageActions | null, messageId: string): boolean {
  return !!actions?.versions?.enabled && actions.versions.messageIds.includes(messageId);
}

/** `‹ 2 / 3 ›`: step between the versions that start at this message. */
export function VersionSwitcher({ messageId }: { messageId: string }) {
  const actions = useMessageActions();
  const info = actions?.versions?.branches[messageId];
  if (!actions || !info) return null;
  const disabled = actions.busy;
  return (
    <span className="msg-versions" role="group" aria-label={`Version ${info.index + 1} of ${info.count}`} data-testid="msg-versions">
      <History size={13} className="msg-versions__icon" aria-hidden />
      <IconButton label="Previous version" size="sm" disabled={disabled || info.index === 0} onClick={() => actions.onSwitch(info.key, info.index - 1)} data-testid="msg-version-prev">
        <ChevronLeft size={14} />
      </IconButton>
      <span className="msg-versions__n mp-num" aria-hidden data-testid="msg-version-label">
        {info.index + 1} / {info.count}
      </span>
      <IconButton label="Next version" size="sm" disabled={disabled || info.index >= info.count - 1} onClick={() => actions.onSwitch(info.key, info.index + 1)} data-testid="msg-version-next">
        <ChevronRight size={14} />
      </IconButton>
    </span>
  );
}

function DeleteButton({ messageId, disabled }: { messageId: string; disabled: boolean }) {
  const actions = useMessageActions();
  const [asking, setAsking] = useState(false);
  if (!actions) return null;
  return (
    <>
      <Tooltip content="Delete this exchange: the question and the whole answer">
        <IconButton label="Delete exchange" size="sm" disabled={disabled} onClick={() => setAsking(true)} data-testid="msg-delete">
          <Trash2 size={14} />
        </IconButton>
      </Tooltip>
      <ConfirmDialog
        open={asking}
        onClose={() => setAsking(false)}
        title="Delete this exchange?"
        description="The question and everything the agent said and did to answer it are removed from the conversation. Files the agent changed stay as they are."
        confirmLabel="Delete"
        danger
        onConfirm={() => {
          setAsking(false);
          actions.onDelete(messageId);
        }}
      />
    </>
  );
}

/** Toolbar under a message you sent. `onEdit` opens the editor in place of the bubble. */
export function UserToolbar({ messageId, text, onEdit }: { messageId: string; text: string; onEdit: () => void }) {
  const actions = useMessageActions();
  const changeable = canChange(actions, messageId);
  const disabled = !actions || actions.busy;
  return (
    <div className="msg__tools msg__tools--user" data-testid="user-tools">
      <CopyButton text={text} label="Copy" />
      {changeable && (
        <>
          <Tooltip content="Edit and send again. The earlier version stays: step back to it with the arrows.">
            <IconButton label="Edit message" size="sm" disabled={disabled} onClick={onEdit} data-testid="msg-edit">
              <Pencil size={14} />
            </IconButton>
          </Tooltip>
          <DeleteButton messageId={messageId} disabled={disabled} />
        </>
      )}
    </div>
  );
}

/** Extra buttons under an answer: regenerate, fork from here, delete. */
export function AssistantActions({ messageId }: { messageId: string }) {
  const actions = useMessageActions();
  if (!actions || !canChange(actions, messageId)) return null;
  const disabled = actions.busy;
  return (
    <>
      <Tooltip content="Answer the same question again. The earlier answer stays as a version.">
        <IconButton label="Regenerate answer" size="sm" disabled={disabled} onClick={() => actions.onRegenerate(messageId)} data-testid="msg-regenerate">
          <RefreshCw size={14} />
        </IconButton>
      </Tooltip>
      <Tooltip content="Fork from here: a new session with the conversation up to this answer">
        <IconButton label="Fork from here" size="sm" disabled={disabled} onClick={() => actions.onFork(messageId)} data-testid="msg-fork">
          <GitBranch size={14} />
        </IconButton>
      </Tooltip>
      <DeleteButton messageId={messageId} disabled={disabled} />
    </>
  );
}

/** Edit a sent message in place. Enter sends, Shift+Enter is a new line, Esc cancels. */
export function EditBox({ messageId, initial, onDone }: { messageId: string; initial: string; onDone: () => void }) {
  const actions = useMessageActions();
  const [draft, setDraft] = useState(initial);
  const ta = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const el = ta.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 320)}px`;
  }, [draft]);
  useEffect(() => {
    const el = ta.current;
    el?.focus();
    el?.setSelectionRange(el.value.length, el.value.length);
  }, []);
  const save = () => {
    const text = draft.trim();
    if (!text || !actions || actions.busy) return;
    onDone();
    if (text !== initial.trim()) actions.onEdit(messageId, text);
  };
  return (
    <div className="msg-edit" data-testid="msg-edit-box">
      <textarea
        ref={ta}
        className="msg-edit__ta"
        value={draft}
        aria-label="Edit message"
        rows={1}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.preventDefault();
            onDone();
          }
          if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            save();
          }
        }}
      />
      <div className="msg-edit__foot">
        <span className="msg-edit__hint">
          <History size={12} /> The agent answers the new text. The earlier version stays as a version you can switch back to.
        </span>
        <Button size="sm" variant="ghost" icon={<X size={14} />} onClick={onDone}>
          Cancel
        </Button>
        <Button size="sm" variant="primary" icon={<CornerDownLeft size={14} />} onClick={save} disabled={!draft.trim() || !actions || actions.busy} data-testid="msg-edit-send">
          Send again
        </Button>
      </div>
    </div>
  );
}

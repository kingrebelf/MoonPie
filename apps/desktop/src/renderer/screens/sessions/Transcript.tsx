import { Fragment, memo, useMemo, useRef, useState, type ReactNode } from 'react';
import { FollowToggle, useFollow, useFollowBox } from '@moonpie/ui/follow';
import { AlertTriangle, ChevronDown, ChevronRight, CornerDownRight, Gauge, Hourglass, Image as ImageIcon, Info, KeyRound, Layers, Lightbulb, RefreshCw, Scissors, ShieldCheck, ShieldX, Webhook, XCircle } from 'lucide-react';
import { IconThinking, Logo } from '@moonpie/ui';
import { CopyButton, Markdown } from '@moonpie/ui/markdown';
import { formatClock, formatDuration } from '@moonpie/ui/format';
import type { PermissionAnswer } from '../../../shared/api';
import type { ImageData } from '../../../shared/types';
import { modelErrorStatus } from '../../../shared/model-errors';
import { activityLine, isBusy, type AssistantItem, type NoticeItem, type Transcript, type TranscriptItem, type UserItem } from '../../../shared/transcript';
import { ToolCard, type TranscriptActions } from './ToolCard';
import { changedFilesByTurn, type TouchedFile } from '../../../shared/file-links';
import { ReadAloudButton } from '../../components/VoiceIo';
import { FilesRow, MessageFileHooks, useFileLinks, useMessageFileHooks } from './FileLinks';
import { AssistantActions, EditBox, MessageActionsContext, UserToolbar, VersionSwitcher } from './MessageActions';
import { checkpointsByTurn } from '../../../shared/checkpoints';
import { RevertTurnButton } from './RevertTurn';

const Thinking = memo(function Thinking({ item }: { item: AssistantItem }) {
  const live = item.streaming && !item.text;
  const [open, setOpen] = useState<boolean | null>(null);
  // Open while the model thinks so its reasoning can be watched; folds away once the answer starts.
  const isOpen = open ?? live;
  const body = useRef<HTMLDivElement>(null);
  const [follow] = useFollow('thinking');
  const { onScroll } = useFollowBox(body, `${item.thinking.length}:${isOpen}`, live && isOpen, follow);
  const label = live ? 'Thinking…' : item.thinkingMs !== null && item.thinkingMs >= 1000 ? `Thought for ${formatDuration(item.thinkingMs)}` : 'Thought';
  // While the model thinks, show the tail of its reasoning as a single moving line.
  const tail = useMemo(() => (live ? item.thinking.replace(/\s+/g, ' ').slice(-140) : ''), [live, item.thinking]);
  return (
    <div className="thinking" data-open={isOpen} data-live={live} data-testid="thinking">
      <button type="button" className="thinking__head" onClick={() => setOpen(!isOpen)} aria-expanded={isOpen}>
        <IconThinking size={15} className={live ? 'thinking__pulse' : undefined} />
        <span>{label}</span>
        {live && !isOpen && <span className="thinking__tail truncate">{tail}</span>}
        {isOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
      </button>
      {isOpen && live && <div className="thinking__tools"><FollowToggle kind="thinking" /></div>}
      {isOpen && <div className="thinking__body selectable" ref={body} onScroll={onScroll} tabIndex={0} role="region" aria-label="Thinking">{item.thinking}</div>}
    </div>
  );
});

const AssistantMessage = memo(function AssistantMessage({ item }: { item: AssistantItem }) {
  // File names the main process confirmed become links (sessions only).
  const fileHooks = useMessageFileHooks(item.text, item.streaming);
  return (
    <div className="msg msg--assistant" data-testid="assistant-message" data-streaming={item.streaming || undefined}>
      {item.thinking && <Thinking item={item} />}
      {item.text && (
        <div className="msg__text selectable">
          <MessageFileHooks hooks={fileHooks}>
            <Markdown source={item.text} streaming={item.streaming} relativeLinks={false} />
          </MessageFileHooks>
        </div>
      )}
      {!item.streaming && item.text && (
        <div className="msg__tools">
          <CopyButton text={item.text} label="Copy" />
          <ReadAloudButton id={item.id} text={item.text} />
          <AssistantActions messageId={item.id} />
          {item.interrupted && <span className="msg__flag">Interrupted</span>}
          {item.finishReason === 'length' && <span className="msg__flag">Cut off at the output limit</span>}
        </div>
      )}
    </div>
  );
});

const UserMessage = memo(function UserMessage({ item }: { item: UserItem }) {
  const [editing, setEditing] = useState(false);
  if (editing) {
    return (
      <div className="msg msg--user" data-testid="user-message" data-editing="true">
        <EditBox messageId={item.id} initial={item.text} onDone={() => setEditing(false)} />
      </div>
    );
  }
  return (
    <div className="msg msg--user" data-testid="user-message" data-steered={item.steered || undefined}>
      <div className="msg__bubble selectable">
        {item.steered && (
          <span className="msg__steer">
            <CornerDownRight size={12} /> Sent while the agent was working
          </span>
        )}
        {item.text}
        {item.imageCount > 0 && (
          <span className="msg__images">
            <ImageIcon size={13} /> {item.imageCount} image{item.imageCount === 1 ? '' : 's'}
          </span>
        )}
      </div>
      <div className="msg__meta">
        <UserToolbar messageId={item.id} text={item.text} onEdit={() => setEditing(true)} />
        <VersionSwitcher messageId={item.id} />
        {item.ts > 0 && <time className="msg__time">{formatClock(item.ts)}</time>}
      </div>
    </div>
  );
});

const NOTICE_ICONS = { compact: Scissors, error: XCircle, retry: RefreshCw, mode: ShieldCheck, info: Info, hook: Webhook, key: KeyRound, scope: ShieldX, rate: Gauge } as const;

function Notice({ item }: { item: NoticeItem }) {
  const Icon = NOTICE_ICONS[item.icon];
  const chip = (
    <div className="notice" data-tone={item.tone} data-kind={item.icon} data-testid={`notice-${item.icon}`}>
      <span className="notice__line" />
      <span className="notice__chip">
        <Icon size={13} />
        <strong>{item.title}</strong>
        {item.detail && <span className="selectable">{item.detail}</span>}
      </span>
      <span className="notice__line" />
    </div>
  );
  if (!item.hint) return chip;
  return (
    <>
      {chip}
      <p className="notice__hint" data-testid="notice-hint">
        <Lightbulb size={12} />
        <span>{item.hint}</span>
      </p>
    </>
  );
}

function StatusLine({ t }: { t: Transcript }) {
  if (!isBusy(t.status) && !t.queuePosition && !t.retry) return null;
  // Tool cards, permission prompts and the streaming message already show what is happening.
  if (t.status === 'running_tools' || t.status === 'waiting_permission' || t.status === 'waiting_user') return null;
  const last = t.items[t.items.length - 1];
  if (last?.kind === 'assistant' && last.streaming && !t.queuePosition && !t.retry) return null;
  return (
    <div className="statusline" data-testid="status-line" data-queued={t.queuePosition ? 'true' : undefined}>
      {t.queuePosition ? (
        <>
          <Hourglass size={15} className="statusline__hourglass" />
          <span>
            Waiting for the model · <strong data-testid="queue-position">position {t.queuePosition}</strong> in the {t.queueSource === 'client' ? 'local' : "server's"} queue
          </span>
        </>
      ) : t.retry && modelErrorStatus(t.retry.reason) === 429 ? (
        <>
          <Gauge size={15} style={{ color: 'var(--mp-warn)' }} />
          <span data-testid="status-rate-limited">
            The server is rate limiting your key. Waiting {Math.max(1, Math.round(t.retry.delayMs / 1000))} s, then retrying (attempt {t.retry.attempt})…
          </span>
        </>
      ) : t.retry ? (
        <>
          <AlertTriangle size={15} style={{ color: 'var(--mp-warn)' }} />
          <span>
            The server did not answer ({t.retry.reason}). Retrying, attempt {t.retry.attempt}…
          </span>
        </>
      ) : (
        <>
          <Logo size={18} variant="bare" state="loading" />
          <span>{activityLine(t) || 'Working'}…</span>
        </>
      )}
    </div>
  );
}

export interface TranscriptViewProps {
  transcript: Transcript;
  onPermission(requestId: string, answer: PermissionAnswer): void;
  onAnswer(requestId: string, answer: string | string[], cancelled?: boolean): void;
  loadImages?(toolCallId: string): Promise<ImageData[]>;
  cwd?: string;
  readOnly?: boolean;
  nested?: boolean;
  offerWorkspaceRule?: boolean;
  empty?: ReactNode;
}

function renderItem(item: TranscriptItem, actions: TranscriptActions, turnFiles?: Map<string, TouchedFile[]>, turnCheckpoints?: Map<string, string>, busy = false): ReactNode {
  switch (item.kind) {
    case 'user':
      return <UserMessage key={item.id} item={item} />;
    case 'assistant': {
      const files = turnFiles?.get(item.id);
      // Undo for the turn's file edits (docs/AGENT-UNDO.md), under its "Files" row.
      const checkpoint = actions.readOnly ? undefined : turnCheckpoints?.get(item.id);
      if (!files && !checkpoint) return <AssistantMessage key={item.id} item={item} />;
      return (
        <Fragment key={item.id}>
          <AssistantMessage item={item} />
          {files && <FilesRow files={files} />}
          {checkpoint && <RevertTurnButton turnId={checkpoint} busy={busy} />}
        </Fragment>
      );
    }
    case 'tool':
      return <ToolCard key={item.id} tool={item} actions={actions} />;
    case 'notice':
      return <Notice key={item.id} item={item} />;
  }
}

/** The conversation: messages, thinking, tool cards, approvals, questions and notices, in order. */
export function TranscriptView(props: TranscriptViewProps) {
  const { transcript: t, onPermission, onAnswer, loadImages, cwd, readOnly, nested, offerWorkspaceRule, empty } = props;
  const actions = useMemo<TranscriptActions>(
    () => ({
      onPermission,
      onAnswer,
      loadImages: nested ? undefined : loadImages,
      cwd,
      readOnly,
      offerWorkspaceRule,
      busy: isBusy(t.status),
      renderTranscript: (sub) => <TranscriptView transcript={sub} onPermission={onPermission} onAnswer={onAnswer} cwd={cwd} readOnly={readOnly} nested offerWorkspaceRule={offerWorkspaceRule} />,
    }),
    [onPermission, onAnswer, loadImages, cwd, readOnly, nested, offerWorkspaceRule, isBusy(t.status)], // eslint-disable-line react-hooks/exhaustive-deps
  );
  const fileLinks = useFileLinks();
  const busy = isBusy(t.status);
  // "Files" rows under each finished turn's final answer (sessions only; not inside sub-agent transcripts).
  const turnFiles = useMemo(() => (fileLinks && !nested ? changedFilesByTurn(t, busy) : undefined), [fileLinks && !nested, t.items, busy]); // eslint-disable-line react-hooks/exhaustive-deps
  const turnCheckpoints = useMemo(() => (fileLinks && !nested ? checkpointsByTurn(t, busy) : undefined), [fileLinks && !nested, t.items, busy]); // eslint-disable-line react-hooks/exhaustive-deps
  if (t.items.length === 0 && !isBusy(t.status)) return <>{empty ?? null}</>;
  const body = (
    <div className={`transcript${nested ? ' transcript--nested' : ''}`} data-testid={nested ? 'transcript-nested' : 'transcript'}>
      {nested
        ? t.items.map((item) => renderItem(item, actions, turnFiles, turnCheckpoints, busy))
        : t.items.map((item) => (
          // A box-less wrapper the find bar marks (UI-F06): `.find-row` is `display: contents`.
          <div key={item.id} className="find-row" data-find-id={item.id}>{renderItem(item, actions, turnFiles, turnCheckpoints, busy)}</div>
        ))}
      <StatusLine t={t} />
    </div>
  );
  // A sub-agent's messages belong to the sub-agent: no edit, regenerate or versions there.
  return nested ? <MessageActionsContext.Provider value={null}>{body}</MessageActionsContext.Provider> : body;
}

export function CompactionCount({ n }: { n: number }) {
  if (n === 0) return null;
  return (
    <span className="row tiny muted" title="Times the conversation was compacted to fit the model's context">
      <Layers size={12} /> compacted {n}×
    </span>
  );
}

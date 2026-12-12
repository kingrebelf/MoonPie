/** The pieces of a session transcript (SessionPage.tsx, and the workers' panes in TeamView.tsx). */
import { memo, useState, type ReactNode } from 'react';
import clsx from 'clsx';
import { motion } from 'motion/react';
import { Ban, Check, CornerDownRight, Image as ImageIcon, Info, TriangleAlert, Webhook } from 'lucide-react';
import { Callout, ErrorBoundary, IconAgent, formatClock } from '@moonpie/ui';
import { FollowToggle } from '@moonpie/ui/follow';
import { Markdown } from '@moonpie/ui/markdown';
import type { AgentSession } from '../../api';
import { ThinkingBlock, ToolCard } from './ToolCard';
import { projectPath, type AgentBlock, type Block, type NoticeItem, type Transcript, type UserItem } from './lib/reduce';
import { RevertTurnButton } from './RevertTurn';
import { checkpointOfBlock } from './lib/checkpoints';

/** One block of a worker's conversation, drawn like the main transcript (TeamView.tsx). */
export function renderBlock(b: Block, busy: boolean, streamingId: string | null): ReactNode {
  return b.kind === 'user' ? <UserMessage key={b.id} item={b} />
    : b.kind === 'notice' ? <Notice key={b.id} item={b} />
      : <AgentTurn key={b.id} block={b} busy={busy} streamingId={streamingId} />;
}

export const UserMessage = memo(function UserMessage({ item }: { item: UserItem }) {
  return (
    <motion.div className="ag-msg ag-msg--user" initial={{ opacity: 0, y: 12 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.28 }}>
      <div className="ag-bubble">
        <Markdown source={item.text} />
        {item.images > 0 && <span className="ag-bubble__images"><ImageIcon size={12} aria-hidden /> {item.images} {item.images === 1 ? 'image' : 'images'} attached</span>}
      </div>
      <span className="ag-msg__time mp-num">
        {item.steered && <span title="Sent while the agent was working; it read it at its next step"><CornerDownRight size={11} aria-hidden /> steered · </span>}
        {item.ts !== null ? <time>{formatClock(item.ts)}</time> : null}
      </span>
    </motion.div>
  );
});

export function Notice({ item }: { item: NoticeItem }) {
  const [open, setOpen] = useState(item.tone === 'danger');
  const long = item.text.length > 160;
  return (
    <div className={clsx('ag-notice', `ag-notice--${item.tone}`)}>
      {item.icon === 'hook' ? <Webhook size={14} aria-hidden /> : item.tone === 'danger' ? <TriangleAlert size={14} aria-hidden /> : <Info size={14} aria-hidden />}
      <div className="mp-grow">
        <strong>{item.title}</strong>
        {item.text && (!long || open) && <div className="ag-notice__text">{item.text}</div>}
      </div>
      {long && <button type="button" className="ag-linkbtn" aria-expanded={open} onClick={() => setOpen((v) => !v)}>{open ? 'Hide' : 'Show'}</button>}
    </div>
  );
}

export const AgentTurn = memo(function AgentTurn({ block, busy, streamingId }: { block: AgentBlock; busy: boolean; streamingId: string | null }) {
  const streaming = busy && block.parts.some((p) => p.kind === 'assistant' && p.id === streamingId);
  // Undo for this turn's file edits (docs/AGENT-UNDO.md); hidden while it is still being written.
  const checkpoint = streaming ? null : checkpointOfBlock(block);
  return (
    <motion.div className={clsx('ag-msg ag-msg--agent', streaming && 'is-streaming')} initial={{ opacity: 0, y: 12 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.28 }}>
      <span className="ag-msg__avatar" aria-hidden><IconAgent size={18} /></span>
      <div className="ag-msg__parts">
        {block.parts.map((p) => {
          if (p.kind === 'tool') {
            // One card that fails to draw (an odd tool result) must not take the whole session view down.
            return (
              <ErrorBoundary key={p.id} fallback={(e) => <div className="ag-msg__message dim">This tool card could not be shown: {e.message}</div>}>
                <ToolCard tool={p} busy={busy} />
              </ErrorBoundary>
            );
          }
          const live = busy && !p.done && p.id === streamingId;
          return (
            <div key={p.id} className="ag-msg__message">
              {p.thinking && <ThinkingBlock text={p.thinking} durationMs={p.thinkingMs} live={live && p.text === ''} />}
              {p.text && <div className="ag-text" data-testid="agents-answer"><Markdown source={projectPath(p.text)} streaming={live} relativeLinks={false} /></div>}
              {p.interrupted && <span className="ag-cut"><Ban size={11} aria-hidden /> cut short</span>}
            </div>
          );
        })}
        {checkpoint && !busy && <RevertTurnButton turnId={checkpoint} />}
      </div>
    </motion.div>
  );
});

const ACTIVITY: Record<string, string> = { thinking: 'Thinking', streaming: 'Writing', running_tools: 'Running tools', compacting: 'Compacting the conversation to free context', waiting_permission: 'Waiting for approval', waiting_user: 'Waiting for an answer' };

export function Working({ transcript: t, state }: { transcript: Transcript; state: string }) {
  let text = t.activity ? (t.activity.status === 'running_tools' && t.activity.detail ? t.activity.detail : ACTIVITY[t.activity.status] ?? 'Working') : 'Working';
  if (state === 'queued') text = 'Waiting for a free agent slot on this server';
  else if (t.retry) text = `The model did not answer (${t.retry.reason}). Trying again, attempt ${t.retry.attempt + 1}`;
  else if (t.queue !== null) text = `Waiting in the model queue, position ${t.queue}`;
  return (
    <div className="ag-working" aria-label="The agent is working">
      <span className="ag-working__dots" aria-hidden><i /><i /><i /></span>
      <span className="ag-working__text">{text}</span>
      <FollowToggle kind="answer" className="ag-working__follow" />
    </div>
  );
}

const RUN_STATUS: Record<string, string> = { max_turns: 'It reached the turn limit.', aborted: 'It was stopped.', error: 'The run ended with an error.' };

export function EndNote({ session: s, transcript: t }: { session: AgentSession; transcript: Transcript }) {
  if (s.state === 'failed') {
    return <Callout tone="danger" title="The run failed">{s.error ?? t.run?.error?.message ?? 'The server did not say why.'} Send a message to try again from here.</Callout>;
  }
  const text: Partial<Record<AgentSession['state'], string>> = {
    idle: 'Nothing has run yet.',
    finished: 'The agent finished. Send a message to continue.',
    interrupted: `${s.error ? (/^interrupted/i.test(s.error) ? s.error.replace(/^./, (c) => c.toUpperCase()) : `Interrupted: ${s.error}`) : `Interrupted${t.run && RUN_STATUS[t.run.status] ? `. ${RUN_STATUS[t.run.status]}` : ''}`}. Send a message to pick it up again.`.replace(/\.\./, '.'),
  };
  return (
    <div className={clsx('ag-endnote', `ag-endnote--${s.state === 'finished' ? 'done' : s.state}`)} data-testid="agents-endnote" data-state={s.state}>
      <span className="ag-endnote__line" aria-hidden />
      {s.state === 'finished' ? <Check size={13} aria-hidden /> : s.state === 'interrupted' ? <Ban size={13} aria-hidden /> : null}
      <span>{text[s.state] ?? ''}</span>
      <span className="ag-endnote__line" aria-hidden />
    </div>
  );
}

/**
 * Swarm and orchestrator sessions: a tab strip over the conversation (the coordinator first, one tab per worker, then
 * the message traffic), like the desktop app's. A worker tab shows that worker's own conversation with its tool
 * cards, and a composer that writes to it directly (`POST /api/sessions/{id}/workers/{worker}/messages`).
 */
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import clsx from 'clsx';
import { motion } from 'motion/react';
import { MessagesSquare, SendHorizontal } from 'lucide-react';
import { Badge, Button, IconAgent, useDraft, useToast } from '@moonpie/ui';
import { Markdown } from '@moonpie/ui/markdown';
import { api } from '../../api';
import { ComposerInput } from './ComposerInput';
import { groupItems, type Block } from './lib/reduce';
import { isWorkerDone, workerName, workerTone, type TeamState } from './lib/team';

/** `main` (the coordinator / the session itself), `messages`, or `w:<worker id>`. */
export type TeamTab = 'main' | 'messages' | `w:${string}`;

const TONE_COLOR: Record<ReturnType<typeof workerTone>, string> = {
  ok: 'var(--mp-ok)', warn: 'var(--mp-warn)', danger: 'var(--mp-danger)', busy: 'var(--mp-accent)', idle: 'var(--mp-ink-3)',
};

export function TeamTabs({ team, tab, onTab, unread, waiting = 0 }: { team: TeamState; tab: TeamTab; onTab: (tab: TeamTab) => void; unread: Record<string, number>; waiting?: number }) {
  return (
    <div className="ag-teamtabs" role="tablist" aria-label="Swarm workers" data-testid="team-tabs">
      <button type="button" role="tab" className="ag-teamtab" aria-selected={tab === 'main'} onClick={() => onTab('main')}>
        <IconAgent size={13} /> Coordinator
        {/* Approvals, questions and plans are answered here: count them while another tab is open. */}
        {waiting > 0 && tab !== 'main' && <Badge size="sm" tone="gold" data-testid="team-tab-waiting" aria-label={`${waiting} waiting for you`}>{waiting}</Badge>}
      </button>
      {team.order.map((id) => {
        const w = team.workers[id];
        if (!w) return null;
        const tone = workerTone(w.snap.state);
        const count = unread[id] ?? 0;
        return (
          <button
            key={id}
            type="button"
            role="tab"
            className="ag-teamtab"
            aria-selected={tab === `w:${id}`}
            onClick={() => onTab(`w:${id}`)}
            title={`${w.snap.title || w.snap.name} · ${w.snap.state}${w.snap.activity ? ` · ${w.snap.activity}` : ''}`}
            data-testid={`team-tab-${id}`}
          >
            <span className={clsx('mp-dot', tone === 'busy' && 'mp-dot--pulse')} style={{ color: TONE_COLOR[tone] }} aria-hidden />
            <span className="mp-truncate">{w.snap.name || id}</span>
            {count > 0 && <span className="ag-teamtab__unread" aria-label={`${count} new`}>{count}</span>}
          </button>
        );
      })}
      <button type="button" role="tab" className="ag-teamtab" aria-selected={tab === 'messages'} onClick={() => onTab('messages')}>
        <MessagesSquare size={13} aria-hidden /> Messages {team.messages.length > 0 && <span className="mp-num">{team.messages.length}</span>}
      </button>
    </div>
  );
}

/** One worker's conversation, a status line, and a composer that talks to it directly. */
export function WorkerPane({ team, workerId, renderBlock }: {
  team: TeamState; workerId: string; renderBlock: (block: Block, busy: boolean, streamingId: string | null) => ReactNode;
}) {
  const w = team.workers[workerId];
  const blocks = useMemo(() => groupItems(w?.transcript.items ?? []), [w?.transcript.items]);
  if (!w) return <p className="ag-team__empty">This worker is gone.</p>;
  const busy = !isWorkerDone(w.snap.state) && w.snap.state !== 'queued';
  return (
    <div className="ag-team" data-testid={`worker-pane-${workerId}`}>
      <div className="ag-team__head">
        <Badge tone={w.snap.state === 'failed' ? 'danger' : w.snap.state === 'done' ? 'ok' : 'neutral'} size="sm">{w.snap.state}</Badge>
        <strong className="mp-truncate">{w.snap.title || w.snap.name}</strong>
        <span className="ag-team__meta mp-num">
          {w.snap.model && <>{w.snap.model} · </>}{w.snap.turns} turns · {w.snap.toolCalls} tools
          {w.snap.contextWindow > 0 && <> · context {Math.round((w.snap.contextTokens / w.snap.contextWindow) * 100)}%</>}
        </span>
      </div>
      {w.snap.activity && busy && <p className="ag-team__activity"><span className="mp-dot mp-dot--pulse" aria-hidden /> {w.snap.activity}</p>}
      {w.context?.brief && (
        <details className="ag-team__brief">
          <summary>The brief it was given</summary>
          <Markdown source={w.context.brief} />
        </details>
      )}
      {blocks.length === 0 && <p className="ag-team__empty">Waiting for the worker to start…</p>}
      {blocks.map((b) => renderBlock(b, busy, w.transcript.streamingId))}
      {w.snap.error && <p className="ag-team__error">{w.snap.error}</p>}
    </div>
  );
}

export function WorkerComposer({ sessionId, workerId, name }: { sessionId: string; workerId: string; name: string }) {
  const toast = useToast();
  const [text, setText, clearText] = useDraft(`agent:${sessionId}:worker:${workerId}`, '');
  const [sending, setSending] = useState(false);
  const send = async (): Promise<void> => {
    const body = text.trim();
    if (!body || sending) return;
    setSending(true);
    try {
      await api.sessions.messageWorker(sessionId, workerId, body);
      clearText();
      toast.ok(`Sent to ${name}`, 'It reads it at its next step.');
    } catch (e) {
      toast.error('Could not reach the worker', e instanceof Error ? e.message : undefined);
    } finally {
      setSending(false);
    }
  };
  return (
    <form className="ag-composer" onSubmit={(e) => { e.preventDefault(); void send(); }} data-testid="worker-composer">
      <ComposerInput value={text} onChange={setText} onSend={() => void send()} placeholder={`Message ${name} directly…`} label={`Message ${name}`} />
      <Button type="submit" variant="primary" size="sm" icon={<SendHorizontal size={15} />} loading={sending} disabled={!text.trim()}>Send</Button>
    </form>
  );
}

/** Everything passed between the coordinator, the workers and you. */
export function MessagesPane({ team, onJump }: { team: TeamState; onJump: (tab: TeamTab) => void }) {
  const [filter, setFilter] = useState<string>('all');
  const shown = filter === 'all' ? team.messages : team.messages.filter((m) => m.from === filter || m.to === filter);
  useEffect(() => {
    if (filter !== 'all' && !team.workers[filter]) setFilter('all');
  }, [filter, team.workers]);
  return (
    <div className="ag-team" data-testid="team-messages">
      <div className="ag-team__head">
        <strong>Messages</strong>
        <select aria-label="Show messages of" value={filter} onChange={(e) => setFilter(e.target.value)}>
          <option value="all">Everyone</option>
          {team.order.map((id) => <option key={id} value={id}>{workerName(team, id)}</option>)}
        </select>
      </div>
      {shown.length === 0 && <p className="ag-team__empty">No messages yet.</p>}
      {shown.map((m, i) => (
        <motion.div key={`${m.ts}-${i}`} className="ag-teammsg" data-kind={m.kind} initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }}>
          <div className="ag-teammsg__head">
            <button type="button" className="ag-linkbtn" onClick={() => team.workers[m.from] && onJump(`w:${m.from}`)}>{workerName(team, m.from)}</button>
            <span aria-hidden>→</span>
            <button type="button" className="ag-linkbtn" onClick={() => team.workers[m.to] && onJump(`w:${m.to}`)}>{workerName(team, m.to)}</button>
            <Badge size="sm" tone="neutral">{m.kind.replace(/_/g, ' ')}</Badge>
          </div>
          <pre className="ag-teammsg__text">{m.text}</pre>
        </motion.div>
      ))}
    </div>
  );
}

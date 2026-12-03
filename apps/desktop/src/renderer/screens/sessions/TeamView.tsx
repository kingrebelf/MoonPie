/**
 * Swarm and orchestrator sessions: a tab strip over the conversation (the coordinator first, one tab per worker,
 * the message traffic, the shared notes, the board), each worker tab a full session view with its own composer.
 * Everything is reduced from the session's events (shared/team.ts), so a reopened session shows the same.
 */
import { memo, useEffect, useMemo, useState } from 'react';
import { ArrowRight, Bot, FileText, LayoutGrid, MessagesSquare, Network, Send, Square, StickyNote, X } from 'lucide-react';
import { AnimatedNumber, Badge, Button, Tabs, Tooltip, type TabItem } from '@moonpie/ui';
import { formatTokens } from '@moonpie/ui/format';
import type { PermissionAnswer } from '../../../shared/api';
import type { SessionInfo } from '../../../shared/types';
import type { TeamMessage, TeamState, TeamWorker } from '../../../shared/team';
import { call } from '../../lib/ipc';
import { rateMeter, useApp } from '../../lib/store';
import { useInterval, useNow } from '../../components/common';
import { RateMeter } from '../../../shared/rate';
import { TranscriptView } from './Transcript';
import { FileLinksProvider } from './FileLinks';
import '../fleet.css';
import './team.css';
import { callOrToast } from '../../lib/call-or-toast';

/**
 * Combined output tokens per second of every agent of a session that is generating right now (smoothed over 2.5 s),
 * shown only while two or more generate; a click shows the agents one by one and the running total.
 */
export function CombinedRate({ sessionId, team, always = false }: { sessionId: string; team?: TeamState; always?: boolean }) {
  useNow(500);
  const [open, setOpen] = useState(false);
  const snap = rateMeter(sessionId).snapshot(Date.now());
  if (!always && !RateMeter.visible(snap)) return null;
  const name = (id: string) => (id === 'main' ? 'coordinator' : (team?.workers[id]?.snap.name ?? id));
  return (
    <span className="combrate" data-testid="combined-rate">
      <button type="button" className="combrate__btn" onClick={() => setOpen((v) => !v)} title="Output tokens per second, summed over every agent of this session that is generating">
        <AnimatedNumber value={snap.combined} duration={450} /> <small>tok/s</small>
        <span className="combrate__cap">combined · {snap.generating} {snap.generating === 1 ? 'session' : 'sessions'}</span>
      </button>
      {open && (
        <span className="combrate__pop" role="dialog" data-testid="combined-rate-breakdown">
          {snap.agents.map((a) => (
            <span key={a.id} className="combrate__row" data-active={a.generating || undefined}>
              <span className="truncate">{name(a.id)}</span>
              <span className="mp-num">{a.rate.toFixed(1)} tok/s</span>
              <span className="mp-num muted">{formatTokens(a.total)}</span>
            </span>
          ))}
          <span className="combrate__row combrate__total">
            <span>Running total</span>
            <span />
            <span className="mp-num">{formatTokens(snap.total)} tokens</span>
          </span>
        </span>
      )}
    </span>
  );
}

export type TeamTab = 'main' | 'messages' | 'notes' | 'board' | `w:${string}`;

const STATE_TONE: Record<string, 'neutral' | 'ok' | 'warn' | 'danger' | 'accent'> = {
  queued: 'neutral', running: 'accent', 'waiting-permission': 'warn', idle: 'neutral', done: 'ok', failed: 'danger', cancelled: 'neutral', blocked: 'warn',
};

function nameOf(team: TeamState, id: string): string {
  if (id === 'orchestrator') return 'Orchestrator';
  if (id === 'user') return 'You';
  if (id === 'notes') return 'Notes';
  if (id === 'planner') return 'Planner';
  return team.workers[id]?.snap.name ?? id;
}

/** The strip: coordinator, workers (status dot, unread badge; closing only hides), traffic, notes, board. */
export function TeamTabs({ session, team, tab, onTab }: { session: SessionInfo; team: TeamState; tab: TeamTab; onTab: (tab: TeamTab) => void }) {
  const [hidden, setHidden] = useState<Set<string>>(new Set());
  const markRead = useApp((s) => s.markWorkerRead);
  useEffect(() => {
    if (tab.startsWith('w:')) markRead(session.id, tab.slice(2));
  }, [tab, session.id, markRead, team.workers[tab.slice(2)]?.unread]);
  const main = session.kind === 'orchestrator' ? 'Orchestrator' : 'Conversation';
  // @moonpie/ui's Tabs: arrow keys, Home/End, Delete hides a worker tab, and focus stays on the strip (UI-40).
  const tabs: TabItem<TeamTab>[] = [
    { id: 'main', icon: <Network size={13} />, label: main, testId: 'team-tab-main' },
    ...team.order
      .filter((id) => !hidden.has(id) || tab === `w:${id}`)
      .map((id): TabItem<TeamTab> => {
        const w = team.workers[id] as TeamWorker;
        const key = `w:${id}` as TeamTab;
        return {
          id: key,
          testId: `team-tab-${id}`,
          title: `${w.snap.title} · ${w.snap.state}`,
          label: (
            <>
              <span className="statusdot" data-tone={STATE_TONE[w.snap.state] ?? 'neutral'} data-pulse={w.snap.state === 'running' || undefined} />
              <span className="truncate teamtab__name">{w.snap.name}</span>
              {w.unread > 0 && tab !== key && <span className="teamtab__unread">{w.unread}</span>}
              {(w.snap.pendingPermissions > 0 || w.snap.pendingQuestion) && <span className="teamtab__unread" data-tone="warn">!</span>}
            </>
          ),
          closeLabel: `Hide ${w.snap.name}`,
          onClose: () => {
            setHidden((h) => new Set(h).add(id));
            if (tab === key) onTab('main');
          },
        };
      }),
    { id: 'messages', icon: <MessagesSquare size={13} />, label: <>Messages <small className="muted">{team.messages.length}</small></>, testId: 'team-tab-messages', className: 'teamtab--push' },
    { id: 'notes', icon: <StickyNote size={13} />, label: 'Notes', testId: 'team-tab-notes' },
    { id: 'board', icon: <LayoutGrid size={13} />, label: 'Board', testId: 'team-tab-board' },
  ];
  return (
    <nav className="teamtabs" aria-label="Team" data-testid="team-tabs">
      <Tabs<TeamTab> className="teamtabs__list" aria-label="Team views" tabs={tabs} value={tab} onChange={onTab} />
      {hidden.size > 0 && (
        <button type="button" className="teamtab" onClick={() => setHidden(new Set())} title="Show hidden worker tabs">
          +{hidden.size}
        </button>
      )}
    </nav>
  );
}

/** One worker: its transcript with tool cards, its context, and a composer that writes to it directly. */
export function WorkerPane({ session, team, workerId, onJump }: { session: SessionInfo; team: TeamState; workerId: string; onJump: (tab: TeamTab) => void }) {
  const w = team.workers[workerId];
  const [view, setView] = useState<'transcript' | 'context'>('transcript');
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const fail = useApp((s) => s.fail);
  if (!w) return <div className="center muted">This worker is gone.</div>;
  const onPermission = (requestId: string, answer: PermissionAnswer) => void call('sessions.permission', { sessionId: session.id, requestId, response: answer }).catch(fail);
  const onAnswer = (requestId: string, answer: string | string[]) => void call('sessions.messageWorker', { sessionId: session.id, workerId, text: Array.isArray(answer) ? answer.join(', ') : answer }).catch(fail);
  const send = async () => {
    if (!text.trim()) return;
    setSending(true);
    try {
      await call('sessions.messageWorker', { sessionId: session.id, workerId, text: text.trim() });
      setText('');
    } catch (err) {
      fail(err, 'Could not reach the worker');
    } finally {
      setSending(false);
    }
  };
  const received = team.messages.filter((m) => m.to === workerId);
  return (
    <div className="teampane" data-testid={`worker-pane-${workerId}`}>
      <div className="teampane__head">
        <span className="statusdot" data-tone={STATE_TONE[w.snap.state] ?? 'neutral'} data-pulse={w.snap.state === 'running' || undefined} />
        <strong>{w.snap.name}</strong>
        <span className="truncate muted">{w.snap.title}</span>
        <span className="grow" />
        <Badge size="sm">{w.snap.model}</Badge>
        <span className="tiny muted mp-num">{formatTokens(w.snap.usage.totalTokens)} tokens · {w.snap.turns} turns</span>
        <div className="seg">
          <button type="button" aria-pressed={view === 'transcript'} onClick={() => setView('transcript')}>Transcript</button>
          <button type="button" aria-pressed={view === 'context'} onClick={() => setView('context')} data-testid="worker-context-toggle">Context</button>
        </div>
      </div>
      {w.snap.worktree && <div className="tiny muted mono teampane__note">Works in git worktree {w.snap.worktree}</div>}
      <div className="teampane__body">
        {view === 'transcript' ? (
          // File links resolve against the session: a worker's files are in its folder or in the session's tool log.
          <FileLinksProvider sessionId={session.id} transcript={w.transcript}>
            <TranscriptView transcript={w.transcript} onPermission={onPermission} onAnswer={onAnswer} empty={<p className="muted center">Waiting for the worker to start…</p>} />
          </FileLinksProvider>
        ) : (
          <div className="teamctx" data-testid="worker-context">
            <p className="tiny muted">Exactly what entered this worker's context, in order.</p>
            {w.context ? (
              <>
                <details>
                  <summary>System prompt ({formatTokens(Math.ceil(w.context.systemPrompt.length / 3.5))} tokens)</summary>
                  <pre className="teamctx__pre">{w.context.systemPrompt}</pre>
                </details>
                <details open>
                  <summary>Shared prefix (identical for every worker, so the server's prompt cache reuses it)</summary>
                  <pre className="teamctx__pre">{w.context.sharedPrefix}</pre>
                </details>
              </>
            ) : (
              <p className="muted small">The system prompt appears once the worker starts.</p>
            )}
            {received.map((m) => (
              <MessageRow key={m.messageId} team={team} m={m} onJump={onJump} />
            ))}
          </div>
        )}
      </div>
      <div className="teampane__composer">
        <textarea
          value={text}
          placeholder={w.snap.pendingQuestion ? `Answer ${w.snap.name}: ${w.snap.pendingQuestion.question}` : `Message ${w.snap.name} directly (the orchestrator is told)`}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              void send();
            }
          }}
          rows={2}
          data-testid="worker-composer"
        />
        <Button variant="primary" size="sm" icon={<Send size={14} />} onClick={() => void send()} disabled={sending || !text.trim()}>
          Send
        </Button>
      </div>
    </div>
  );
}

const MessageRow = memo(function MessageRow({ team, m, onJump }: { team: TeamState; m: TeamMessage; onJump: (tab: TeamTab) => void }) {
  const [open, setOpen] = useState(m.text.length < 400);
  const target = team.workers[m.to] ? (`w:${m.to}` as TeamTab) : m.to === 'orchestrator' ? 'main' : null;
  return (
    <div className="teammsg" data-kind={m.kind} data-testid="team-message">
      <div className="teammsg__head">
        <span className="teammsg__who">{nameOf(team, m.from)}</span>
        <ArrowRight size={12} />
        <span className="teammsg__who">{nameOf(team, m.to)}</span>
        <Badge size="sm">{m.kind.replace('_', ' ')}</Badge>
        <span className="grow" />
        <span className="tiny muted mp-num">{new Date(m.ts).toLocaleTimeString()} · {m.tokens} tokens</span>
        {target && (
          <button type="button" className="linkbtn tiny" onClick={() => onJump(target)}>
            open
          </button>
        )}
      </div>
      <pre className="teammsg__text selectable" data-open={open} onClick={() => setOpen(true)}>
        {m.text}
      </pre>
    </div>
  );
});

/** Everything passed between orchestrator, workers, notes and you: the exact text, filterable. */
export function MessagesPane({ team, onJump }: { team: TeamState; onJump: (tab: TeamTab) => void }) {
  const [who, setWho] = useState('');
  const [kind, setKind] = useState('');
  const parties = useMemo(() => [...new Set(team.messages.flatMap((m) => [m.from, m.to]))], [team.messages]);
  const list = team.messages.filter((m) => (!who || m.from === who || m.to === who) && (!kind || m.kind === kind));
  return (
    <div className="teampane" data-testid="messages-pane">
      <div className="teampane__head">
        <strong>Messages</strong>
        <span className="muted small">{list.length} of {team.messages.length}</span>
        <span className="grow" />
        <select value={who} onChange={(e) => setWho(e.target.value)} aria-label="Filter by party">
          <option value="">Everyone</option>
          {parties.map((p) => (
            <option key={p} value={p}>{nameOf(team, p)}</option>
          ))}
        </select>
        <select value={kind} onChange={(e) => setKind(e.target.value)} aria-label="Filter by kind">
          <option value="">Every kind</option>
          {['brief', 'relay', 'summary', 'question', 'answer', 'user_direct', 'note'].map((k) => (
            <option key={k} value={k}>{k.replace('_', ' ')}</option>
          ))}
        </select>
      </div>
      <div className="teampane__body">{list.length ? list.map((m) => <MessageRow key={m.messageId} team={team} m={m} onJump={onJump} />) : <p className="muted center">Nothing has been passed between them yet.</p>}</div>
    </div>
  );
}

export function NotesPane({ team }: { team: TeamState }) {
  return (
    <div className="teampane" data-testid="notes-pane">
      <div className="teampane__head">
        <FileText size={14} /> <strong>Project notes</strong>
        <span className="muted small">shared by every worker · version {team.notesHistory.length}</span>
      </div>
      <div className="teampane__body">
        <pre className="teamctx__pre selectable">{team.notes || '(empty)'}</pre>
        <h4>History</h4>
        {[...team.notesHistory].reverse().map((c) => (
          <div key={c.version} className="teammsg">
            <div className="teammsg__head">
              <Badge size="sm">v{c.version}</Badge>
              <span className="teammsg__who">{nameOf(team, c.by)}</span>
              <span className="muted small">{c.action}</span>
              <span className="grow" />
              <span className="tiny muted">{new Date(c.ts).toLocaleTimeString()}</span>
            </div>
            <pre className="teammsg__text">{c.text}</pre>
          </div>
        ))}
      </div>
    </div>
  );
}

interface CapacityModel {
  id: string;
  replicas: number;
  slots_per_replica: number;
  slots_busy: number;
  slots_total: number;
  can_add_now: number;
  can_add_max: number;
  parallel_max: number;
  ctx_per_slot: number;
  gpus: { index: number; status: string; reason?: string }[];
}

/** The live board: plan, a card per worker, GPUs and replicas from the server's capacity, throughput. */
export function BoardPane({ session, team, onJump }: { session: SessionInfo; team: TeamState; onJump: (tab: TeamTab) => void }) {
  const [capacity, setCapacity] = useState<{ models: CapacityModel[]; swarm: { max_sessions: number } } | null>(null);
  const load = () => void call('server.capacity', { serverId: session.serverId }).then((c) => setCapacity(c as never)).catch(() => setCapacity(null));
  useEffect(load, [session.serverId]);
  useInterval(load, 5000);
  const workers = team.order.map((id) => team.workers[id] as TeamWorker);
  const running = workers.filter((w) => w.snap.state === 'running' || w.snap.state === 'waiting-permission').length;
  const out = workers.reduce((n, w) => n + w.snap.usage.completionTokens, 0);
  const started = Math.min(...workers.map((w) => w.snap.startedAt ?? Infinity));
  const elapsed = Number.isFinite(started) ? (Date.now() - started) / 1000 : 0;
  const model = capacity?.models.find((m) => workers.some((w) => w.snap.model === m.id)) ?? capacity?.models[0];
  return (
    <div className="teampane" data-testid="board-pane">
      <div className="teampane__head">
        <strong>Board</strong>
        {team.decision && <Badge tone={team.decision.split ? 'accent' : 'neutral'} size="sm">{team.decision.split ? `split into ${team.plan?.subtasks.length ?? workers.length}` : 'one agent'}</Badge>}
        <span className="muted small truncate">{team.decision?.reason}</span>
        <span className="grow" />
        <CombinedRate sessionId={session.id} team={team} />
        <span className="tiny muted mp-num">{running} running · {formatTokens(out)} tokens out{elapsed > 5 ? ` · ${(out / elapsed).toFixed(1)} tok/s on average` : ''}</span>
        <Tooltip content="Stop the orchestrator and every worker">
          <Button size="sm" variant="ghost" icon={<Square size={13} />} onClick={() => void callOrToast('sessions.stopTeam', { sessionId: session.id }, 'Could not stop the team: workers may still be running', { sticky: true })}>
            Stop all
          </Button>
        </Tooltip>
      </div>
      <div className="teampane__body">
        {team.capacity && <p className="small muted">{team.capacity.concurrency} at once ({team.capacity.detail})</p>}
        {model && (
          <div className="teamgpus" data-testid="board-gpus">
            <span className="small">
              <strong>{model.id}</strong>: {model.replicas} replica{model.replicas === 1 ? '' : 's'}, {model.slots_busy}/{model.slots_total} slots busy, up to {model.parallel_max} sessions
              {capacity ? ` (your limit ${capacity.swarm.max_sessions})` : ''} · {model.ctx_per_slot} tokens per slot
            </span>
            <div className="row" style={{ flexWrap: 'wrap', gap: 6 }}>
              {model.gpus.map((g) => (
                <Tooltip key={g.index} content={g.reason ?? g.status}>
                  <Badge size="sm" tone={g.status === 'resident' ? 'ok' : g.status === 'free' ? 'accent' : g.status === 'busy' ? 'gold' : 'neutral'}>
                    GPU {g.index}: {g.status.replace('_', ' ')}
                  </Badge>
                </Tooltip>
              ))}
            </div>
          </div>
        )}
        {team.plan && (
          <div className="teamplan small">
            {team.plan.subtasks.map((st) => (
              <span key={st.id} className="teamplan__node">
                <strong>{st.id}</strong> {st.title}
                {st.dependsOn.length > 0 && <span className="muted"> ← {st.dependsOn.join(', ')}</span>}
              </span>
            ))}
          </div>
        )}
        <div className="fgrid">
          {workers.map((w) => (
            <button key={w.snap.id} type="button" className="fcard" data-state={w.snap.state === 'waiting-permission' ? 'waiting-permission' : w.snap.state} onClick={() => onJump(`w:${w.snap.id}`)} data-testid="team-card">
              <div className="fcard__top">
                <span className="statusdot" data-tone={STATE_TONE[w.snap.state] ?? 'neutral'} data-pulse={w.snap.state === 'running' || undefined} />
                <span className="fcard__label truncate">{w.snap.name}</span>
                <span className="fcard__statetext">{w.snap.state}</span>
              </div>
              <div className="fcard__activity" title={w.snap.activity}>{w.snap.title}</div>
              <div className="fcard__activity muted" title={w.snap.activity}>{w.snap.pendingQuestion ? `Asks: ${w.snap.pendingQuestion.question}` : w.snap.activity}</div>
              <div className="fcard__foot mp-num">
                <span><Bot size={11} /> {w.snap.model}</span>
                <span>{w.snap.turns} turns</span>
                <span>{formatTokens(w.snap.usage.totalTokens)}</span>
              </div>
            </button>
          ))}
        </div>
        {team.merges.length > 0 && (
          <div className="small">
            <h4>Merges</h4>
            {team.merges.map((m) => (
              <div key={`${m.workerId}-${m.ts}`} className={m.ok ? '' : 'text-danger'}>
                {nameOf(team, m.workerId)}: {m.ok ? `${m.files.length} file(s) merged` : `conflict, left to the integrator: ${m.conflict ?? ''}`}
              </div>
            ))}
          </div>
        )}
        {team.finished && (
          <p className="small">
            Finished: <strong>{team.finished.status}</strong> in {Math.round(team.finished.durationMs / 1000)} s, {formatTokens(team.finished.tokens)} tokens{team.finished.detail ? ` (${team.finished.detail})` : ''}
          </p>
        )}
      </div>
    </div>
  );
}

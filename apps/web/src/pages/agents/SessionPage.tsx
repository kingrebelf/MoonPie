import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import clsx from 'clsx';
import { AnimatePresence, motion } from 'motion/react';
import {
  Archive, ArchiveRestore, ArrowDown, ArrowLeft, Check, CircleStop, CornerDownRight, Eye,
  MoreHorizontal, PanelRight, Pencil, Search, Trash2, TriangleAlert,
} from 'lucide-react';
import {
  Button, Callout, ConfirmDialog, Drawer, EmptyScene, EmptyState, IconAgent, IconButton, IconFleet,
  Menu, NotFoundCrater, Skeleton, Tooltip, useToast, type MenuEntry,
} from '@moonpie/ui';
import { Markdown } from '@moonpie/ui/markdown';
import { ApiError, PERMISSION_MODE_RANK, api, invalidateQueries, useQuery } from '../../api';
import { attentionItems, waitingBar, waitingItems } from './lib/waiting';
import { useAttention } from '../../app/attention';
import { useInfoPanel } from '../../app/infoPanel';
import { SessionInfo, useSessionContext } from './SessionInfo';
import type { AgentPermissionMode, AgentPermissionRequest, AgentQuestion, PermissionAnswer, QuestionAnswer } from '../../api';
import { useAuth } from '../../app/auth';
import { Page } from '../../components/Page';
import { PermissionCard, QuestionCard, type PermissionChoice } from './ToolCard';
import {
  AgentsGate, PERMISSION_META, allowedModes, modelEngine, modelLabel, ownerLabel, useAgentsInfo, useCanControl, useLlmModels,
} from './shared';
import { groupItems, isBusy, type Block, type UserItem } from './lib/reduce';
import { hasTeam, workerName } from './lib/team';
import { MessagesPane, TeamTabs, WorkerComposer, WorkerPane, type TeamTab } from './TeamView';
import { useLiveSession } from './useLiveSession';
import { SessionMediaProvider } from './MediaParts';
import { RevertProvider } from './RevertTurn';
import './agents.css';
import { PlanApprovalCard, isPlanQuestion } from './PlanCard';
import { RenameDialog, SessionStats } from './SessionHeader';
import { AgentTurn, EndNote, Notice, UserMessage, Working, renderBlock } from './SessionTranscript';
import { SessionComposer } from './SessionComposer';
import { TodoPanel } from './SessionRail';
import { WaitingBar } from './WaitingBar';
import { TranscriptFind, useFindKey } from '@moonpie/ui/transcript-find';
import { useFollow } from '@moonpie/ui/follow';
import { agentFindEntries } from './lib/find';

export default function SessionPage() {
  return <AgentsGate><SessionView /></AgentsGate>;
}

function SessionView() {
  const { sessionId = '' } = useParams();
  const navigate = useNavigate();
  const toast = useToast();
  const { user } = useAuth();
  const live = useLiveSession(sessionId);
  const t = live.transcript;
  const team = live.team;
  const showTeam = hasTeam(team);
  // Swarm and orchestrator sessions: which tab of the team is open, and what each worker received since it was looked at.
  const [tab, setTab] = useState<TeamTab>('main');
  const [seenMessages, setSeenMessages] = useState<Record<string, number>>({});
  const workerTab = showTeam && tab.startsWith('w:') ? tab.slice(2) : null;
  const unread = useMemo(() => {
    const out: Record<string, number> = {};
    for (const id of team.order) out[id] = Math.max(0, (team.workers[id]?.unread ?? 0) - (seenMessages[id] ?? 0));
    return out;
  }, [team, seenMessages]);
  useEffect(() => {
    if (workerTab && team.workers[workerTab]) setSeenMessages((cur) => (cur[workerTab] === team.workers[workerTab]?.unread ? cur : { ...cur, [workerTab]: team.workers[workerTab]?.unread ?? 0 }));
  }, [workerTab, team]);
  useEffect(() => setTab('main'), [sessionId]);
  const s = t.session;
  const canControl = useCanControl(s);
  // The stream ended for good (the session was deleted elsewhere, access was revoked): stop looking live (UI-19).
  const dead = live.status === 'error' && !!s;
  const readOnlyReason = s && !canControl ? `This session belongs to ${ownerLabel(s.owner, user?.id)}. Only its owner or an admin can message, approve or interrupt it.` : undefined;
  const { models } = useLlmModels();
  const info = useAgentsInfo();
  // The session info panel: a column on wide screens (remembered per user), a drawer on narrow ones.
  const panel = useInfoPanel('agents');
  const narrow = panel.narrow;
  const context = useSessionContext(t, s ?? null);
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.defaultPrevented || e.altKey || e.shiftKey || !(e.ctrlKey || e.metaKey) || e.key !== '.') return;
      e.preventDefault();
      panel.toggle();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [panel]);
  const project = useQuery(['agents:project', s?.project_id ?? ''], (signal) => api.projects.get(s?.project_id ?? '', { signal }), { enabled: !!s?.project_id });

  // ---- actions
  const [answering, setAnswering] = useState<{ id: string; choice: PermissionChoice } | null>(null);
  const answer = useCallback(async (req: AgentPermissionRequest, body: PermissionAnswer) => {
    setAnswering({ id: req.id, choice: body.decision === 'deny' ? 'deny' : body.decision === 'allow_always' ? 'allow_always' : 'allow_once' });
    try {
      await api.sessions.answerPermission(sessionId, req.id, body);
      if (body.decision === 'allow_always' && body.rule) toast.ok('Rule added', `${body.rule} is allowed ${body.scope === 'persistent' ? 'in all your sessions' : 'for this session'}.`);
    } catch (e) {
      // 404: someone else (or another tab) already answered; the stream removes the card.
      if (!(e instanceof ApiError && e.status === 404)) toast.error('Could not send your answer', e instanceof Error ? e.message : undefined);
    } finally {
      setAnswering(null);
    }
  }, [sessionId, toast]);
  const [answeringQuestion, setAnsweringQuestion] = useState<string | null>(null);
  const answerQuestion = useCallback(async (q: AgentQuestion, body: QuestionAnswer) => {
    setAnsweringQuestion(q.id);
    try {
      await api.sessions.answerQuestion(sessionId, q.id, body);
    } catch (e) {
      if (!(e instanceof ApiError && e.status === 404)) toast.error('Could not send your answer', e instanceof Error ? e.message : undefined);
    } finally {
      setAnsweringQuestion(null);
    }
  }, [sessionId, toast]);
  const [interrupting, setInterrupting] = useState(false);
  const interrupt = async (): Promise<void> => {
    setInterrupting(true);
    try {
      const res = await api.sessions.interrupt(sessionId);
      if (!res.interrupted) toast.toast({ title: 'Nothing to interrupt', description: 'The agent had already stopped.' });
    } catch (e) {
      toast.error('Could not interrupt', e instanceof Error ? e.message : undefined);
    } finally {
      setInterrupting(false);
    }
  };
  const [renaming, setRenaming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [raising, setRaising] = useState<AgentPermissionMode | null>(null);
  /** True when the change was saved (the rename dialog stays open when it was not). */
  const patch = async (body: { title?: string; archived?: boolean; permission_mode?: AgentPermissionMode }, done: string): Promise<boolean> => {
    try {
      await api.sessions.update(sessionId, body);
      invalidateQueries('agents:sessions');
      toast.ok(done);
      return true;
    } catch (e) {
      const capped = e instanceof ApiError && e.status === 403 && body.permission_mode;
      toast.error(capped ? 'That mode is not allowed for you' : 'Could not update the session', e instanceof Error ? e.message : undefined);
      return false;
    }
  };

  // ---- messages delivered to a running agent wait until its next step
  const [steers, setSteers] = useState<{ key: number; text: string }[]>([]);
  useEffect(() => {
    if (steers.length === 0) return;
    const seen = new Set(t.items.filter((i): i is UserItem => i.kind === 'user' && i.steered).map((i) => i.text));
    const left = steers.filter((x) => !seen.has(x.text));
    if (left.length !== steers.length || !isBusy(s?.state)) setSteers(isBusy(s?.state) ? left : []);
  }, [t.items, s?.state, steers]);

  // ---- media result chips send a follow-up message
  const sendFollowUp = useCallback(async (text: string): Promise<void> => {
    try {
      const res = await api.sessions.postMessage(sessionId, { text });
      if (res.delivery === 'steered') setSteers((cur) => [...cur, { key: Date.now(), text }]);
      else toast.ok('Sent to the agent');
    } catch (e) {
      toast.error('Could not send the message', e instanceof Error ? e.message : undefined);
    }
  }, [sessionId, toast]);

  // ---- scrolling
  const scroller = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const [away, setAway] = useState(false);
  const onScroll = (): void => {
    const el = scroller.current;
    if (!el) return;
    const near = el.scrollHeight - el.scrollTop - el.clientHeight < 90;
    stick.current = near;
    setAway(!near);
  };
  const toBottom = useCallback((smooth: boolean) => {
    const el = scroller.current;
    if (!el) return;
    stick.current = true;
    el.scrollTo({ top: el.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
  }, []);
  // "Auto-scroll" on the working line: off, new output arrives without moving the view.
  const [followAnswer] = useFollow('answer');
  const follow = useRef(followAnswer);
  follow.current = followAnswer;
  useLayoutEffect(() => {
    if (stick.current && follow.current) toBottom(false);
  }, [t, steers, toBottom]);
  // Cards grow after they appear (animations, highlighted code): keep the latest line in view while following.
  const inner = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = inner.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      if (stick.current && follow.current) toBottom(false);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [toBottom]);

  // ---- what waits for the person, and is its card on screen? (UI-06)
  const pending = s?.pending_permissions ?? [];
  const questions = s?.pending_questions ?? [];
  const waiting = useMemo(() => waitingItems(s?.pending_permissions ?? [], s?.pending_questions ?? []), [s?.pending_permissions, s?.pending_questions]);
  // Cards are mounted only in the main view: a worker's tab or the Messages tab has none.
  const cardsMounted = !workerTab && !(showTeam && tab === 'messages');
  const [visibleIds, setVisibleIds] = useState<ReadonlySet<string>>(() => new Set());
  const observer = useRef<IntersectionObserver | null>(null);
  const cardEls = useRef(new Map<string, HTMLElement>());
  const cardRefs = useRef(new Map<string, (el: HTMLDivElement | null) => void>());
  const watch = useCallback((): IntersectionObserver | null => {
    if (!observer.current && typeof IntersectionObserver !== 'undefined') {
      observer.current = new IntersectionObserver((entries) => setVisibleIds((cur) => {
        const next = new Set(cur);
        for (const e of entries) {
          const id = (e.target as HTMLElement).dataset['waitId'];
          if (!id) continue;
          if (e.isIntersecting) next.add(id);
          else next.delete(id);
        }
        return next;
      }), { root: scroller.current, threshold: 0.35 });
    }
    return observer.current;
  }, []);
  /** One stable ref callback per waiting card: observed while mounted, and not "seen" once it unmounts. */
  const cardRef = useCallback((id: string) => {
    let fn = cardRefs.current.get(id);
    if (!fn) {
      fn = (el) => {
        const prev = cardEls.current.get(id);
        if (prev) {
          watch()?.unobserve(prev);
          cardEls.current.delete(id);
        }
        if (el) {
          el.dataset['waitId'] = id;
          cardEls.current.set(id, el);
          watch()?.observe(el);
        } else {
          setVisibleIds((cur) => {
            if (!cur.has(id)) return cur;
            const next = new Set(cur);
            next.delete(id);
            return next;
          });
        }
      };
      cardRefs.current.set(id, fn);
    }
    return fn;
  }, [watch]);
  useEffect(() => () => observer.current?.disconnect(), []);
  const bar = waitingBar(waiting, cardsMounted, visibleIds);
  // Beyond the page (UI-F01): a count in the tab title, a dot on the favicon, and a notification if opted in.
  useAttention(`session:${sessionId}`, waiting.length ? { label: 'An agent is waiting for you', link: `/agents/sessions/${encodeURIComponent(sessionId)}`, items: attentionItems(waiting, sessionId) } : null);
  // "Show": back to the main view, then bring the card into view once it is mounted.
  const [showing, setShowing] = useState<string | null>(null);
  useEffect(() => {
    if (!showing) return;
    const el = cardEls.current.get(showing);
    if (!el) return;
    stick.current = false;
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    (el.querySelector<HTMLElement>('button, textarea, input') ?? el).focus({ preventScroll: true });
    setShowing(null);
  });
  const showWaiting = (id: string): void => {
    setTab('main');
    setShowing(id);
  };

  // Turns that did not change keep their block object (and their memoised drawing) while another turn streams.
  const prevBlocks = useRef<Block[]>([]);
  const blocks = useMemo(() => (prevBlocks.current = groupItems(t.items, prevBlocks.current)), [t.items]);
  // Find in this session (UI-F06): Ctrl+F on the main view; jump to a turn, filter by tool or file.
  const [findOpen, setFindOpen] = useState(false);
  const [findFocus, setFindFocus] = useState(0);
  const findable = !!s && cardsMounted;
  useFindKey(() => { setFindOpen(true); setFindFocus((n) => n + 1); }, findable);
  useEffect(() => setFindOpen(false), [sessionId]);
  const findEntries = useMemo(() => (findOpen ? agentFindEntries(blocks) : []), [findOpen, blocks]);

  if (live.status === 'error' && !s) {
    const missing = live.error instanceof ApiError && live.error.status === 404;
    return (
      <Page title="Session" eyebrow={<Link to="/agents" className="ag-crumb"><ArrowLeft size={12} aria-hidden /> Projects</Link>}>
        <EmptyState
          illustration={<NotFoundCrater />}
          artWidth={280}
          title={missing ? 'No such session' : 'Could not open this session'}
          description={missing ? 'It may have been deleted, its project may be in the trash, or it belongs to someone else.' : live.error?.message}
          action={<Button onClick={() => navigate('/agents')}>Back to projects</Button>}
        />
      </Page>
    );
  }

  const busy = isBusy(s?.state);
  const modes = allowedModes(info.data?.policy.max_mode);
  const rail = s ? <SessionInfo transcript={t} session={s} context={context} modelName={modelLabel(models, s.model)} engine={modelEngine(models, s.model)} panel={panel} plan={t.todos.length > 0 ? <TodoPanel todos={t.todos} /> : null} /> : null;
  const doneTodos = t.todos.filter((x) => x.status === 'completed').length;
  const menu: MenuEntry[] = s && canControl ? [
    { id: 'rename', label: 'Rename', icon: <Pencil size={15} />, onSelect: () => setRenaming(true) },
    { heading: 'Permission mode' },
    ...modes.map((m) => ({
      id: `mode-${m}`, label: PERMISSION_META[m].label, icon: s.permission_mode === m ? <Check size={15} /> : PERMISSION_META[m].icon,
      disabled: s.permission_mode === m,
      // Raising the mode lets the agent do more without asking: confirm it. Lowering stays one click (UI-07).
      onSelect: () => (PERMISSION_MODE_RANK[m] > PERMISSION_MODE_RANK[s.permission_mode] ? setRaising(m) : void patch({ permission_mode: m }, `Permission mode: ${PERMISSION_META[m].label}`)),
    })),
    { separator: true as const },
    s.archived
      ? { id: 'unarchive', label: 'Move out of the archive', icon: <ArchiveRestore size={15} />, onSelect: () => void patch({ archived: false }, 'Session restored') }
      : { id: 'archive', label: 'Archive', icon: <Archive size={15} />, disabled: busy, hint: busy ? 'busy' : undefined, onSelect: () => void patch({ archived: true }, 'Session archived') },
    { id: 'delete', label: 'Delete session', icon: <Trash2 size={15} />, danger: true, onSelect: () => setDeleting(true) },
  ] : [];

  return (
    <Page
      width="wide"
      fill
      className="ag-session"
      eyebrow={
        <span className="ag-crumbs">
          <Link to={s?.project_id ? `/agents/projects/${s.project_id}` : '/agents'} className="ag-crumb">
            <ArrowLeft size={12} aria-hidden /> {project.data?.name ?? 'Project'}
          </Link>
          {s?.fleet_id && (
            <Link to={`/agents/fleets/${s.fleet_id}`} className="ag-crumb"><IconFleet size={13} /> Fleet board</Link>
          )}
        </span>
      }
      icon={<IconAgent size={22} />}
      title={s ? <span className="ag-session__title">{s.title}</span> : <Skeleton style={{ width: 280, height: 30 }} />}
      docTitle={s?.title || 'Session'}
      actions={
        <>
          {s && (
            <Tooltip content={`${panel.shown ? 'Hide' : 'Show'} the session info (Ctrl+.)`}>
              <Button icon={<PanelRight size={16} />} aria-expanded={panel.shown} onClick={panel.toggle} data-testid="session-info-toggle">
                {t.todos.length > 0 ? `Plan ${doneTodos}/${t.todos.length}` : 'Info'}
              </Button>
            </Tooltip>
          )}
          {findable && (
            <Tooltip content="Find in this session (Ctrl+F)">
              <IconButton label="Find in this session" variant="outline" aria-expanded={findOpen} onClick={() => { setFindOpen((o) => !o); setFindFocus((n) => n + 1); }} data-testid="session-find-toggle"><Search size={16} /></IconButton>
            </Tooltip>
          )}
          {canControl && busy && !dead && (
            <Button variant="danger" icon={<CircleStop size={16} />} loading={interrupting} onClick={() => void interrupt()}>Interrupt</Button>
          )}
          {menu.length > 0 && <Menu label="Session actions" trigger={<IconButton label="Session actions" variant="outline"><MoreHorizontal size={17} /></IconButton>} items={menu} />}
        </>
      }
      toolbar={s ? <SessionStats session={s} model={modelLabel(models, s.model)} reconnecting={live.status === 'reconnecting'} readOnly={!canControl} context={context.view} onContext={() => panel.show('context')} /> : <Skeleton style={{ width: 'min(100%, 520px)', height: 30 }} />}
    >
      <div className={clsx('ag-live', !narrow && !panel.open && 'ag-live--norail')}>
        <div className="ag-live__main">
          <AnimatePresence>
            {bar && !dead && (
              <WaitingBar
                bar={bar}
                canControl={canControl}
                answering={answering != null}
                onAnswer={(req, body) => void answer(req, body)}
                onShow={showWaiting}
              />
            )}
          </AnimatePresence>
          {showTeam && <TeamTabs team={team} tab={tab} onTab={setTab} unread={unread} waiting={waiting.length} />}
          {findable && (
            <TranscriptFind
              className="ag-find" entries={findEntries} root={scroller} open={findOpen} focusKey={findFocus} onClose={() => setFindOpen(false)}
              label="Find in this session" tools onJump={() => { stick.current = false; }}
            />
          )}
          <div className="ag-transcript" ref={scroller} onScroll={onScroll} role="log" aria-live="polite" aria-label="Session transcript" tabIndex={0}>
            <div className="ag-transcript__inner" ref={inner}>
              {workerTab ? (
                <SessionMediaProvider projectId={s?.project_id ?? ''} send={(text) => void sendFollowUp(text)} interrupt={() => void interrupt()} interrupting={interrupting} canControl={canControl && !s?.archived}>
                  <WorkerPane team={team} workerId={workerTab} renderBlock={renderBlock} />
                </SessionMediaProvider>
              ) : showTeam && tab === 'messages' ? (
                <MessagesPane team={team} onJump={setTab} />
              ) : (<>
              {live.truncatedThrough !== null && (
                <p className="ag-truncated" role="note" data-testid="session-replay-truncated">
                  This is a long session: the server has cleared the oldest part of its event log. The conversation below is complete, but the early steps show without their diffs, timings and approvals.
                </p>
              )}
              {!s && [0, 1, 2].map((i) => <Skeleton key={i} style={{ height: i === 1 ? 140 : 60, borderRadius: 16, width: i === 0 ? '55%' : '100%', marginLeft: i === 0 ? 'auto' : 0 }} />)}
              {dead && (
                <div data-testid="agents-session-dead">
                  <Callout tone="danger" title="This session is no longer available" action={<Button size="sm" onClick={live.reload}>Reload</Button>}>
                    {live.error?.message ?? 'The connection to it ended.'} Nothing you send now would reach it.
                  </Callout>
                </div>
              )}
              {s && readOnlyReason && <Callout tone="info" icon={<Eye size={17} />} title="You are watching">{readOnlyReason}</Callout>}
              {s && s.sandbox.backend !== 'bubblewrap' && (
                <Callout tone={s.sandbox.backend === 'restricted' ? 'danger' : 'warn'} icon={<TriangleAlert size={17} />} title={s.sandbox.backend === 'restricted' ? 'INSECURE: commands in this session are not sandboxed' : 'This session cannot run commands'}>
                  {s.sandbox.backend === 'restricted'
                    ? 'They run as the server user, held back only by the working directory and the approvals you give. Read each command before you allow it.'
                    : info.data?.sandbox.detail ?? 'The server has no sandbox and unsandboxed commands are turned off. The agent can still read and edit files.'}
                </Callout>
              )}
              {s && blocks.length === 0 && !busy && (
                <EmptyState
                  illustration={<EmptyScene name={s.message_count > 0 ? 'no-results' : 'agents'} />}
                  artWidth={220}
                  title={s.message_count > 0 ? 'Nothing to show' : 'A fresh session'}
                  description={s.message_count > 0 ? 'The transcript of this session is empty on the server.' : canControl ? 'Tell the agent what to do. It reads the project first, then gets to work.' : 'Nothing has been sent to this agent yet.'}
                />
              )}
              <SessionMediaProvider projectId={s?.project_id ?? ''} send={(text) => void sendFollowUp(text)} interrupt={() => void interrupt()} interrupting={interrupting} canControl={canControl && !s?.archived}>
                <RevertProvider sessionId={s?.id ?? ''} canControl={!!s && canControl && !s.archived} busy={busy}>
                  {blocks.map((b) => (
                    // A box-less wrapper the find bar can mark (UI-F06); the turn itself stays memoised.
                    <div key={b.id} data-find-id={b.id} className="ag-findrow">
                      {b.kind === 'user' ? <UserMessage item={b} />
                        : b.kind === 'notice' ? <Notice item={b} />
                          : <AgentTurn block={b} busy={busy} streamingId={t.streamingId} />}
                    </div>
                  ))}
                </RevertProvider>
              </SessionMediaProvider>
              {steers.map((x) => (
                <div key={x.key} className="ag-msg ag-msg--user ag-msg--queued">
                  <div className="ag-bubble"><Markdown source={x.text} /></div>
                  <span className="ag-msg__time"><CornerDownRight size={11} aria-hidden /> delivered at the agent's next step</span>
                </div>
              ))}
              <AnimatePresence>
                {pending.map((req) => (
                  <PermissionCard
                    key={req.id}
                    request={req}
                    canAnswer={canControl}
                    {...(readOnlyReason ? { readOnlyReason } : {})}
                    busy={answering?.id === req.id ? answering.choice : null}
                    onAnswer={(body) => void answer(req, body)}
                    cardRef={cardRef(req.id)}
                  />
                ))}
                {questions.map((q) => isPlanQuestion(q) ? (
                  <PlanApprovalCard
                    key={q.id}
                    question={q}
                    canAnswer={canControl}
                    {...(readOnlyReason ? { readOnlyReason } : {})}
                    {...(info.data ? { maxMode: info.data.policy.max_mode } : {})}
                    busy={answeringQuestion === q.id}
                    onAnswer={(body) => void answerQuestion(q, body)}
                    cardRef={cardRef(q.id)}
                  />
                ) : (
                  <QuestionCard key={q.id} cardRef={cardRef(q.id)} question={q} canAnswer={canControl} {...(readOnlyReason ? { readOnlyReason } : {})} busy={answeringQuestion === q.id} onAnswer={(body) => void answerQuestion(q, body)} />
                ))}
              </AnimatePresence>
              {s && (s.state === 'running' || s.state === 'queued') && <Working transcript={t} state={s.state} />}
              {s && !busy && (blocks.length > 0 || s.state === 'failed' || s.state === 'interrupted') && <EndNote session={s} transcript={t} />}
              </>)}
            </div>
          </div>
          <AnimatePresence>
            {away && (
              <motion.button type="button" className="ag-jump" onClick={() => toBottom(true)} initial={{ opacity: 0, y: 10, scale: 0.9 }} animate={{ opacity: 1, y: 0, scale: 1 }} exit={{ opacity: 0, y: 10, scale: 0.9 }}>
                <ArrowDown size={14} aria-hidden /> Jump to latest
                {busy && <span className="mp-dot mp-dot--pulse ag-jump__dot" aria-hidden />}
              </motion.button>
            )}
          </AnimatePresence>
          {s && canControl && !s.archived && !dead && workerTab && team.workers[workerTab] && (
            <WorkerComposer sessionId={sessionId} workerId={workerTab} name={workerName(team, workerTab)} />
          )}
          {s && canControl && !s.archived && !dead && !workerTab && (
            <SessionComposer
              sessionId={sessionId}
              busy={busy}
              waiting={s.state === 'awaiting_permission' || s.state === 'awaiting_input'}
              onSent={(delivery, text) => {
                if (delivery === 'steered') setSteers((cur) => [...cur, { key: Date.now(), text }]);
                toBottom(true);
              }}
              onInterrupt={() => void interrupt()}
              interrupting={interrupting}
            />
          )}
          {s && canControl && s.archived && (
            <div className="ag-composer ag-composer--off">
              <span className="mp-grow">This session is archived.</span>
              <Button size="sm" icon={<ArchiveRestore size={14} />} onClick={() => void patch({ archived: false }, 'Session restored')}>Restore to continue</Button>
            </div>
          )}
        </div>
        {!narrow && panel.open && <div className="ag-live__rail">{rail ?? <Skeleton style={{ height: 260, borderRadius: 18 }} />}</div>}
      </div>
      <Drawer open={narrow && panel.shown} onClose={panel.close} title="Session info" width={380}>
        <div className="ag-rail ag-rail--drawer">{rail}</div>
      </Drawer>
      <ConfirmDialog
        open={raising !== null}
        onClose={() => setRaising(null)}
        danger={raising === 'bypass'}
        confirmLabel={raising ? `Switch to ${PERMISSION_META[raising].label}` : 'Switch'}
        title={raising ? `Let the agent do more: ${PERMISSION_META[raising].label}?` : ''}
        description={raising ? PERMISSION_META[raising].text : undefined}
        onConfirm={async () => {
          if (raising) await patch({ permission_mode: raising }, `Permission mode: ${PERMISSION_META[raising].label}`);
        }}
      />
      <RenameDialog open={renaming} title={s?.title ?? ''} onClose={() => setRenaming(false)} onSave={(title) => patch({ title }, 'Session renamed')} />
      <ConfirmDialog
        open={deleting}
        onClose={() => setDeleting(false)}
        danger
        confirmLabel="Delete session"
        title="Delete this session?"
        description="Its transcript and event log are removed. Files the agent wrote stay in the project."
        onConfirm={async () => {
          try {
            await api.sessions.remove(sessionId);
            invalidateQueries('agents:sessions');
            invalidateQueries('agents:project');
            toast.ok('Session deleted');
            navigate(s ? `/agents/projects/${s.project_id}` : '/agents');
          } catch (e) {
            toast.error('Could not delete the session', e instanceof Error ? e.message : undefined);
          }
        }}
      />
    </Page>
  );
}

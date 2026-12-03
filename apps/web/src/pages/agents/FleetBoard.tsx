/** The fleet board: one card per task, in kanban columns, a grid or a compact list. Cards are memoised; only changed tasks re-render. */
import { memo, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import clsx from 'clsx';
import { AnimatePresence, LayoutGroup, motion, useReducedMotionConfig } from 'motion/react';
import { ArrowDown, ArrowUp, Ban, Check, ChevronDown, Hand, Hourglass, Orbit, PowerOff, Repeat, TriangleAlert, Wrench } from 'lucide-react';
import { Badge, formatTokens, type Tone } from '@moonpie/ui';
import { Sparkline } from '@moonpie/ui/charts';
import type { FleetTask, FleetTaskState } from '../../api';
import { projectPath } from './lib/reduce';
import { clock, useNow } from './shared';

export type BoardView = 'board' | 'grid' | 'list';

export const TASK_STATE: Record<FleetTaskState, { label: string; tone: Tone; icon: ReactNode; color: string }> = {
  queued: { label: 'Queued', tone: 'neutral', icon: <Hourglass size={11} />, color: 'var(--mp-ink-4)' },
  running: { label: 'Running', tone: 'accent', icon: <Orbit size={11} />, color: 'var(--mp-violet)' },
  awaiting_permission: { label: 'Needs approval', tone: 'gold', icon: <Hand size={11} />, color: 'var(--mp-gold-strong)' },
  done: { label: 'Done', tone: 'ok', icon: <Check size={11} strokeWidth={3} />, color: 'var(--mp-ok)' },
  failed: { label: 'Failed', tone: 'danger', icon: <TriangleAlert size={11} />, color: 'var(--mp-danger)' },
  cancelled: { label: 'Cancelled', tone: 'neutral', icon: <Ban size={11} />, color: 'var(--mp-idle)' },
  interrupted: { label: 'Interrupted', tone: 'warn', icon: <PowerOff size={11} />, color: 'var(--mp-warn)' },
};

/** The rocket art knows these poses; the task states map onto them. */
type RocketPose = 'queued' | 'starting' | 'running' | 'waiting_permission' | 'done' | 'failed' | 'cancelled';
const POSE: Record<FleetTaskState, RocketPose> = { queued: 'queued', running: 'running', awaiting_permission: 'waiting_permission', done: 'done', failed: 'failed', cancelled: 'cancelled', interrupted: 'cancelled' };

export function TaskStateBadge({ state, short }: { state: FleetTaskState; short?: boolean }) {
  const m = TASK_STATE[state];
  return (
    <Badge size="sm" tone={m.tone} icon={m.icon} className={clsx('ag-astate', `ag-astate--${POSE[state]}`)}>
      {short && state === 'awaiting_permission' ? 'Needs you' : m.label}
    </Badge>
  );
}

/** A small rocket whose pose and glow follow the state. Pure CSS animation. */
export const Rocket = memo(function Rocket({ state, size = 30 }: { state: FleetTaskState | RocketPose; size?: number }) {
  const pose = (POSE as Record<string, RocketPose>)[state] ?? (state as RocketPose);
  return (
    <span className={clsx('ag-rocket', `is-${pose}`)} style={{ width: size, height: size }} aria-hidden>
      <span className="ag-rocket__glow" />
      <svg viewBox="0 0 32 32" width={size} height={size}>
        <path className="ag-rocket__pad" d="M7 29.5h18" />
        <g className="ag-rocket__ship">
          <path className="ag-rocket__flame" d="M13.2 21.5h5.6L16 29z" />
          <path className="ag-rocket__fin" d="M10.6 15.5L6.5 20.4v3.4l4.1-2.2zM21.4 15.5l4.1 4.9v3.4l-4.1-2.2z" />
          <path className="ag-rocket__hull" d="M16 2.6c3.9 3.3 5.6 7.600 5.600 12.100v6.800H10.400v-6.800C10.400 10.200 12.100 5.900 16 2.600z" />
          <circle className="ag-rocket__window" cx="16" cy="12.200" r="2.500" />
        </g>
      </svg>
    </span>
  );
});

export interface TaskCardProps {
  task: FleetTask;
  view: BoardView;
  /** Output tokens/s between updates, newest last. Mutated in place; `tick` says when. */
  spark: number[] | undefined;
  tick: number;
}

function same(a: TaskCardProps, b: TaskCardProps): boolean {
  if (a.view !== b.view || a.spark !== b.spark) return false;
  const x = a.task;
  const y = b.task;
  const quiet = x.state !== 'running';
  return (
    x.state === y.state && x.activity === y.activity && x.usage.total_tokens === y.usage.total_tokens && x.tool_calls === y.tool_calls && x.turns === y.turns &&
    x.queue_position === y.queue_position && x.error === y.error && x.prompt === y.prompt && x.session_id === y.session_id && x.attempts === y.attempts &&
    x.result_preview === y.result_preview && x.finished_at === y.finished_at && (quiet || a.tick === b.tick)
  );
}

function line(t: FleetTask): string {
  if (t.state === 'queued') return t.queue_position != null ? `Number ${t.queue_position} in the queue` : 'Waiting for a free slot';
  if ((t.state === 'failed' || t.state === 'interrupted' || t.state === 'cancelled') && t.error) return t.error;
  if (t.state === 'interrupted') return 'The server restarted while this task ran. Retry it.';
  if (t.state === 'cancelled') return 'Cancelled before it finished';
  if (t.state === 'done') return t.result_preview || 'Finished with no final text';
  return t.activity || (t.state === 'awaiting_permission' ? 'Waiting for your approval' : 'Working');
}

function Activity({ task: t }: { task: FleetTask }) {
  const text = projectPath(line(t));
  const pose = POSE[t.state];
  return (
    <div className={clsx('ag-activity', `ag-activity--${pose}`)} aria-live="off">
      <AnimatePresence mode="popLayout" initial={false}>
        <motion.span key={text} className="ag-activity__text mp-truncate" initial={{ y: 12, opacity: 0 }} animate={{ y: 0, opacity: 1 }} exit={{ y: -12, opacity: 0 }} transition={{ duration: 0.26, ease: [0.22, 1, 0.36, 1] }} title={text}>
          {text}
        </motion.span>
      </AnimatePresence>
    </div>
  );
}

const Counters = ({ task: t }: { task: FleetTask }) => (
  <span className="ag-acard__counters mp-num">
    <span title="Tokens in"><ArrowDown size={11} aria-hidden />{formatTokens(t.usage.prompt_tokens)}</span>
    <span title="Tokens out"><ArrowUp size={11} aria-hidden />{formatTokens(t.usage.completion_tokens)}</span>
    <span title="Tool calls"><Wrench size={11} aria-hidden />{t.tool_calls}</span>
    {t.attempts > 1 && <span title={`Attempt ${t.attempts}`}><Repeat size={11} aria-hidden />{t.attempts}</span>}
  </span>
);

/** Seconds a task has run (or ran). Server times are epoch seconds. */
function Elapsed({ task: t }: { task: FleetTask }) {
  const open = t.started_at !== null && t.finished_at === null && (t.state === 'running' || t.state === 'awaiting_permission');
  const now = useNow(1000, open);
  if (t.started_at === null) return <>{t.state === 'queued' && t.queue_position != null ? `#${t.queue_position}` : ''}</>;
  return <>{clock((t.finished_at ?? now / 1000) - t.started_at)}</>;
}

export const TaskCard = memo(function TaskCard({ task: t, view, spark, tick }: TaskCardProps) {
  const [open, setOpen] = useState(false);
  const pose = POSE[t.state];
  const num = (t.index + 1).toString().padStart(2, '0');
  const title = t.label && t.label !== t.prompt ? t.label : t.prompt;
  const prompt = (cls: string, tip?: string): ReactNode =>
    t.session_id
      ? <Link to={`/agents/sessions/${t.session_id}`} className={cls} title={tip}>{title}</Link>
      : <span className={cls} title={tip ?? 'The session opens when the task starts'}>{title}</span>;
  if (view === 'list') {
    return (
      <div className={clsx('ag-arow', `is-${pose}`)} data-task={t.id} data-state={t.state}>
        <Rocket state={t.state} size={24} />
        <span className="ag-arow__num mp-num">{num}</span>
        {prompt('ag-arow__prompt ag-stretch mp-truncate', t.prompt)}
        <span className="ag-arow__activity"><Activity task={t} /></span>
        <TaskStateBadge state={t.state} short />
        <Counters task={t} />
        <span className="ag-arow__time mp-num"><Elapsed task={t} /></span>
      </div>
    );
  }
  return (
    <article className={clsx('ag-acard', `is-${pose}`, open && 'is-open')} data-testid="agents-task" data-task={t.id} data-state={t.state}>
      <header className="ag-acard__head">
        <Rocket state={t.state} />
        <div className="ag-acard__id">
          <span className="ag-acard__num mp-num">Task {num}</span>
          <TaskStateBadge state={t.state} short />
        </div>
        <span className="ag-acard__time mp-num"><Elapsed task={t} /></span>
      </header>
      <div className="ag-acard__promptrow">
        {prompt(clsx('ag-acard__prompt ag-stretch', !open && 'is-clamped'), open ? undefined : t.prompt)}
        {(t.prompt.length > 54 || title !== t.prompt) && (
          <button type="button" className="ag-acard__more" aria-expanded={open} aria-label={open ? 'Show less of the prompt' : 'Show the whole prompt'} onClick={() => setOpen((v) => !v)}>
            <ChevronDown size={14} aria-hidden />
          </button>
        )}
      </div>
      {open && title !== t.prompt && <p className="ag-acard__full">{t.prompt}</p>}
      <Activity task={t} />
      {t.state === 'awaiting_permission' && t.session_id && <Link to={`/agents/sessions/${t.session_id}`} className="ag-acard__answer">Open the session to answer</Link>}
      <div className="ag-acard__foot">
        <Counters task={t} />
        <span className="ag-acard__spark">
          {t.state === 'running' && spark && spark.length > 2 ? (
            <Sparkline data={spark} version={tick} height={22} width={74} color="var(--mp-violet)" area dot min={0} ariaLabel="Output tokens per second" />
          ) : t.state === 'running' ? (
            <span className="ag-shimmer" />
          ) : null}
        </span>
      </div>
      {t.state === 'running' && <span className="ag-acard__beam" aria-hidden />}
    </article>
  );
}, same);

// ---------------------------------------------------------------- layouts

export const COLUMNS: { id: string; label: string; hint: string; states: FleetTaskState[]; glyph: FleetTaskState }[] = [
  { id: 'queued', label: 'Queued', hint: 'Nothing is waiting for a slot.', states: ['queued'], glyph: 'queued' },
  { id: 'active', label: 'Running', hint: 'Nothing in the air right now.', states: ['running'], glyph: 'running' },
  { id: 'waiting', label: 'Needs you', hint: 'No task is waiting for an approval.', states: ['awaiting_permission'], glyph: 'awaiting_permission' },
  { id: 'done', label: 'Done', hint: 'Finished tasks land here.', states: ['done'], glyph: 'done' },
  { id: 'stopped', label: 'Stopped', hint: 'No failures.', states: ['failed', 'cancelled', 'interrupted'], glyph: 'failed' },
];

export function Board({ tasks, view, sparks, tick, fleetId }: { tasks: FleetTask[]; view: BoardView; sparks: Map<string, number[]>; tick: number; fleetId: string }) {
  const reduce = useReducedMotionConfig();
  const animate = !reduce && tasks.length <= 60;
  const card = (t: FleetTask): ReactNode => (
    <motion.div
      key={t.id}
      {...(animate ? { layout: true, layoutId: t.id } : {})}
      className="ag-cardwrap"
      initial={{ opacity: 0, scale: 0.94 }}
      animate={{ opacity: 1, scale: 1 }}
      exit={{ opacity: 0, scale: 0.94 }}
      transition={{ type: 'spring', stiffness: 360, damping: 32 }}
    >
      <TaskCard task={t} view={view} spark={sparks.get(t.id)} tick={tick} />
    </motion.div>
  );
  return (
    <LayoutGroup id={`fleet-${fleetId}`}>
      {view === 'board' ? (
        <div className="ag-board" role="group" aria-label="Tasks by state">
          {COLUMNS.map((col) => {
            const list = tasks.filter((t) => col.states.includes(t.state));
            return (
              <section key={col.id} className={clsx('ag-col', `ag-col--${col.id}`, list.length === 0 && 'is-empty')} aria-label={`${col.label}: ${list.length}`} style={{ flexGrow: Math.min(3, Math.ceil(list.length / 4)) }}>
                <header className="ag-col__head">
                  <Rocket state={col.glyph} size={22} />
                  <h3 className="ag-col__title">{col.label}</h3>
                  <span className="ag-col__count mp-num">{list.length}</span>
                </header>
                <div className="ag-col__list">
                  <AnimatePresence mode="popLayout" initial={false}>{list.map(card)}</AnimatePresence>
                  {list.length === 0 && <p className="ag-col__none">{col.hint}</p>}
                </div>
              </section>
            );
          })}
        </div>
      ) : view === 'grid' ? (
        <div className="ag-agrid">
          <AnimatePresence mode="popLayout" initial={false}>{tasks.map(card)}</AnimatePresence>
        </div>
      ) : (
        <div className="ag-alist">
          <AnimatePresence mode="popLayout" initial={false}>{tasks.map(card)}</AnimatePresence>
        </div>
      )}
    </LayoutGroup>
  );
}

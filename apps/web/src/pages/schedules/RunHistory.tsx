/** The run history of one schedule: status, times, duration, tokens, errors, the final answer and transcript links. */
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router';
import clsx from 'clsx';
import { AnimatePresence, motion } from 'motion/react';
import { ChevronDown, CircleStop, ExternalLink, RotateCcw, Trash2 } from 'lucide-react';
import { Badge, Button, EmptyState, EmptyQueue, IconButton, Skeleton, formatTokens, useToast } from '@moonpie/ui';
import { api, formatRunTime, setQueryData } from '../../api';
import type { Schedule, ScheduleRun, ScheduleRunList } from '../../api';
import { REASON_LABEL, RUN_STATUS, channelSummary, excerpt, formatAgo, formatRunDuration, isOpenRun, runDuration } from '@moonpie/ui/schedules';
import { KEYS } from './useSchedules';

export function RunStatus({ status, size }: { status: ScheduleRun['status']; size?: 'sm' | 'md' }) {
  const meta = RUN_STATUS[status];
  return <Badge tone={meta.tone} dot pulse={meta.pulse} {...(size ? { size } : {})}>{meta.label}</Badge>;
}

function RunRow({ run, schedule, nowMs, open, onToggle, highlight, onDeleted }: { run: ScheduleRun; schedule: Schedule; nowMs: number; open: boolean; onToggle: () => void; highlight: boolean; onDeleted: () => void }) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const zone = schedule.timezone;
  const when = run.started_at ?? run.queued_at;
  const dur = runDuration(run, nowMs / 1000);
  const ref = useRef<HTMLLIElement>(null);
  useEffect(() => {
    if (highlight) ref.current?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }, [highlight]);

  const cancel = async (): Promise<void> => {
    setBusy(true);
    try {
      await api.schedules.cancelRun(schedule.id, run.id);
      toast.ok('Run cancelled');
    } catch (e) {
      toast.error('Could not cancel the run', e instanceof Error ? e.message : undefined);
    } finally {
      setBusy(false);
    }
  };
  const remove = async (): Promise<void> => {
    setBusy(true);
    try {
      await api.schedules.removeRun(schedule.id, run.id);
      toast.ok('Run deleted from the history');
      onDeleted();
    } catch (e) {
      toast.error('Could not delete the run', e instanceof Error ? e.message : undefined);
      setBusy(false);
    }
  };
  const panelId = `sc-run-${run.id}`;
  return (
    <motion.li ref={ref} layout="position" className={clsx('sc-run', open && 'is-open', highlight && 'is-target', `sc-run--${run.status}`)} initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, height: 0 }}>
      <button type="button" className="sc-run__row" aria-expanded={open} aria-controls={panelId} onClick={onToggle}>
        <span className="sc-run__status"><RunStatus status={run.status} size="sm" /></span>
        <span className="sc-run__when">
          <span className="mp-num">{formatRunTime(when * 1000, zone)}</span>
          <span className="sc-run__ago">{formatAgo(nowMs - when * 1000)}</span>
        </span>
        <span className="sc-run__reason">{REASON_LABEL[run.reason]}{run.attempt > 1 ? ` · try ${run.attempt}` : ''}</span>
        <span className="sc-run__dur mp-num">{formatRunDuration(dur)}</span>
        <span className="sc-run__tok mp-num">{run.usage ? formatTokens(run.usage.total_tokens) : '—'}</span>
        <span className="sc-run__gist">{run.error ? <span className="sc-run__error">{excerpt(run.error, 90)}</span> : run.final_text ? excerpt(run.final_text.split('\n').filter((line) => line.trim() && !line.startsWith('#')).join(' ') || run.final_text, 90) : isOpenRun(run.status) ? 'Working…' : ''}</span>
        <ChevronDown size={16} className={clsx('sc-run__chev', open && 'is-open')} aria-hidden />
      </button>
      <AnimatePresence initial={false}>
        {open && (
          <motion.div id={panelId} className="sc-run__more" initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.2 }}>
            <dl className="sc-facts">
              <div><dt>Due</dt><dd className="mp-num">{run.scheduled_for ? formatRunTime(run.scheduled_for * 1000, zone) : 'Run by hand'}</dd></div>
              <div><dt>Started</dt><dd className="mp-num">{run.started_at ? formatRunTime(run.started_at * 1000, zone) : run.not_before ? `waits until ${formatRunTime(run.not_before * 1000, zone)}` : '—'}</dd></div>
              <div><dt>Finished</dt><dd className="mp-num">{run.finished_at ? formatRunTime(run.finished_at * 1000, zone) : '—'}</dd></div>
              <div><dt>Turns</dt><dd className="mp-num">{run.turns}</dd></div>
              {run.usage && <div><dt>Tokens</dt><dd className="mp-num">{formatTokens(run.usage.prompt_tokens)} in · {formatTokens(run.usage.completion_tokens)} out · {run.usage.requests} calls</dd></div>}
              {Object.keys(run.notifications).length > 0 && <div><dt>Told you</dt><dd>{channelSummary(run.notifications)}</dd></div>}
            </dl>
            {run.error && <p className="sc-run__errtext" role="note">{run.error}</p>}
            {run.final_text && (
              <figure className="sc-answer">
                <figcaption>Final answer</figcaption>
                <p>{excerpt(run.final_text, 900)}</p>
              </figure>
            )}
            <div className="sc-run__actions">
              {run.links.session && <Link className="mp-btn mp-btn--sm" to={run.links.session}><ExternalLink size={14} aria-hidden /> Open the transcript</Link>}
              {run.session_ids.filter((s) => s !== run.session_id).map((s, i) => (
                <Link key={s} className="mp-btn mp-btn--sm mp-btn--ghost" to={`/agents/sessions/${s}`}>Worker {i + 1}</Link>
              ))}
              <span className="mp-grow" />
              {isOpenRun(run.status) ? (
                <Button size="sm" variant="danger" icon={<CircleStop size={14} />} loading={busy} onClick={() => void cancel()}>Cancel run</Button>
              ) : (
                <IconButton label="Delete this run from the history" size="sm" disabled={busy} onClick={() => void remove()}><Trash2 size={15} /></IconButton>
              )}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </motion.li>
  );
}

export function RunHistory({ schedule, runs, loading, error, onRetry, nowMs, focusRun }: {
  schedule: Schedule;
  runs: ScheduleRunList | undefined;
  loading: boolean;
  error: Error | null;
  onRetry: () => void;
  nowMs: number;
  focusRun: string | null;
}) {
  const [older, setOlder] = useState<ScheduleRun[]>([]);
  const [cursor, setCursor] = useState<number | null | undefined>(undefined);
  const [more, setMore] = useState(false);
  const [open, setOpen] = useState<Set<string>>(() => new Set(focusRun ? [focusRun] : []));
  useEffect(() => {
    setOlder([]);
    setCursor(undefined);
  }, [schedule.id]);
  useEffect(() => {
    if (focusRun) setOpen((s) => new Set([...s, focusRun]));
  }, [focusRun]);

  const all = useMemo(() => {
    const first = runs?.runs ?? [];
    const seen = new Set(first.map((r) => r.id));
    return [...first, ...older.filter((r) => !seen.has(r.id))];
  }, [runs, older]);
  const next = cursor === undefined ? runs?.next_before ?? null : cursor;

  const loadMore = async (): Promise<void> => {
    if (next === null) return;
    setMore(true);
    try {
      const page = await api.schedules.runs(schedule.id, { limit: 25, before: next });
      setOlder((o) => [...o, ...page.runs]);
      setCursor(page.next_before);
    } finally {
      setMore(false);
    }
  };
  // A deleted run leaves the list at once (the server sends no event for it).
  const drop = (id: string): void => {
    if (runs) setQueryData(KEYS.runs(schedule.id), { ...runs, runs: runs.runs.filter((r) => r.id !== id) });
    setOlder((o) => o.filter((r) => r.id !== id));
  };

  if (loading && !runs) return <div className="sc-runs">{[0, 1, 2, 3].map((i) => <Skeleton key={i} height={46} radius={12} />)}</div>;
  if (error && !runs) return <p className="sc-hint">Could not load the history: {error.message} <Button size="sm" variant="ghost" icon={<RotateCcw size={14} />} onClick={onRetry}>Retry</Button></p>;
  if (all.length === 0) {
    return <EmptyState compact illustration={<EmptyQueue />} artWidth={170} title="No runs yet" description={schedule.next_run_at ? `The first one is due ${formatRunTime(schedule.next_run_at * 1000, schedule.timezone)}.` : 'Run it now to see how it does.'} />;
  }
  return (
    <div className="sc-runs">
      <div className="sc-runs__head" aria-hidden>
        <span>Status</span><span>When</span><span>Why</span><span>Took</span><span>Tokens</span><span>Result</span><span />
      </div>
      <ul className="sc-runs__list" aria-label={`Runs of ${schedule.name}`}>
        <AnimatePresence initial={false}>
          {all.map((run) => (
            <RunRow
              key={run.id}
              run={run}
              schedule={schedule}
              nowMs={nowMs}
              highlight={run.id === focusRun}
              onDeleted={() => drop(run.id)}
              open={open.has(run.id)}
              onToggle={() => setOpen((s) => {
                const n = new Set(s);
                if (n.has(run.id)) n.delete(run.id);
                else n.add(run.id);
                return n;
              })}
            />
          ))}
        </AnimatePresence>
      </ul>
      {next !== null && <Button className="sc-runs__more" variant="ghost" loading={more} onClick={() => void loadMore()}>Show older runs</Button>}
    </div>
  );
}

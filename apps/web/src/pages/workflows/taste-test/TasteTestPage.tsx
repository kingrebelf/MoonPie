/**
 * Taste Test (docs/TASTE-TEST.md): ask once, get the answers of several models as A, B, C with the names hidden, pick
 * one, and watch the names turn over while your own leaderboard for that kind of task moves.
 */
import { useEffect, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import clsx from 'clsx';
import { Check, Equal, EyeOff, FlaskConical, History, Library, Moon, RefreshCw, Sparkles, Trash2, Trophy } from 'lucide-react';
import { Badge, Button, Callout, EmptyState, Segmented, Select, Skeleton, Spinner, Textarea, Tooltip, formatRelativeTime, useToast } from '@moonpie/ui';
import { Markdown } from '@moonpie/ui/markdown';
import { tasteTasksOf, type TasteAnswer, type TasteBoard, type TasteContestant, type TasteKind, type TasteRound } from '@moonpie/shared';
import { invalidateQueries, useQuery } from '../../../api';
import { taste } from '../../../api/endpoints/taste';
import { useAuth } from '../../../app/auth';
import { Page } from '../../../components/Page';
import { useBlobUrl } from '../../studio/blobs';
import { errorText } from '../../studio/util';
import { KIND_WORDS, canVote, deltaText, kindsFor, loraPairs, readLink, roundLine, rowNote, startBlocked, taskLabel } from './logic';
import './taste.css';

function AnswerAudio({ url }: { url: string }) {
  const audio = useBlobUrl(url);
  if (audio.error) return <p className="tt-answer__missing">The audio could not be loaded. {errorText(audio.error)}</p>;
  if (!audio.src) return <Skeleton height={44} radius={12} />;
  // eslint-disable-next-line jsx-a11y/media-has-caption
  return <audio className="tt-answer__audio" src={audio.src} controls preload="metadata" />;
}

function AnswerCard({ round, answer, busy, onPick, onKeep }: { round: TasteRound; answer: TasteAnswer; busy: boolean; onPick(): void; onKeep(): void }) {
  const voted = round.state === 'voted';
  const picked = voted && round.pick === answer.label;
  const going = answer.state === 'waiting' || answer.state === 'running';
  return (
    <article className={clsx('tt-answer', voted && 'tt-answer--open', picked && 'tt-answer--picked', answer.state === 'failed' && 'tt-answer--failed')} data-testid={`taste-answer-${answer.label}`}>
      <header className="tt-answer__head">
        <span className="tt-answer__letter" aria-hidden>{answer.label}</span>
        <div className="tt-answer__who">
          {voted ? (
            <>
              <b data-testid={`taste-name-${answer.label}`}>{answer.contestant_label ?? answer.contestant ?? 'Unknown'}</b>
              <small>{picked ? 'your pick' : round.pick === 'tie' ? 'tied' : answer.state === 'done' ? 'not picked' : 'did not answer'}</small>
            </>
          ) : (
            <>
              <b className="tt-answer__hidden"><EyeOff size={14} aria-hidden /> Answer {answer.label}</b>
              <small>name hidden</small>
            </>
          )}
        </div>
        {voted && answer.delta !== null && (
          <span className={clsx('tt-answer__delta mp-num', answer.delta > 0 && 'is-up', answer.delta < 0 && 'is-down')} title={`Rating now ${Math.round(answer.rating ?? 0)}`}>
            {deltaText(answer.delta)}
          </span>
        )}
      </header>
      <div className="tt-answer__body">
        {going && <div className="tt-answer__wait"><Spinner size={16} /> <span>Answering…</span><Skeleton height={12} /><Skeleton height={12} width="80%" /><Skeleton height={12} width="60%" /></div>}
        {answer.state === 'failed' && <p className="tt-answer__missing">{answer.error ?? 'This contestant could not answer.'}</p>}
        {answer.state === 'done' && answer.text !== null && <Markdown source={answer.text} relativeLinks={false} />}
        {answer.state === 'done' && answer.media && <AnswerAudio url={answer.media} />}
      </div>
      <footer className="tt-answer__foot">
        {!voted && answer.state === 'done' && (
          <Button variant="primary" size="sm" icon={<Check size={14} />} disabled={busy || !canVote(round)} onClick={onPick} data-testid={`taste-pick-${answer.label}`}>
            Pick {answer.label}
          </Button>
        )}
        {voted && (
          <span className="tt-answer__stats mp-num">
            {answer.rating !== null && <span>rating {Math.round(answer.rating)}</span>}
            {answer.tokens_per_s !== null && <span>{Math.round(answer.tokens_per_s)} tok/s</span>}
            {answer.seconds !== null && <span>{answer.seconds.toFixed(1)} s</span>}
          </span>
        )}
        {voted && answer.media && answer.state === 'done' && (
          answer.kept_job_id
            ? <Link className="mp-btn mp-btn--ghost mp-btn--sm" to="/library"><Library size={14} aria-hidden /> In your Library</Link>
            : <Button size="sm" variant="ghost" icon={<Library size={14} />} disabled={busy} onClick={onKeep}>Keep in Library</Button>
        )}
      </footer>
    </article>
  );
}

function Board({ board }: { board: TasteBoard }) {
  const top = Math.max(...board.rows.map((row) => row.rating), 1);
  const low = Math.min(...board.rows.map((row) => row.rating), top - 1);
  return (
    <ol className="tt-board" data-testid={`taste-board-${board.task}`}>
      {board.rows.map((row, index) => (
        <li key={row.contestant} className={clsx('tt-board__row', row.confidence === 'too few votes' && 'is-unsure')}>
          <span className="tt-board__rank mp-num">{index + 1}</span>
          <span className="tt-board__name">
            <b>{row.label}</b>
            <small>{rowNote(row)}</small>
          </span>
          <span className="tt-board__bar" aria-hidden><span style={{ width: `${Math.round(12 + (88 * (row.rating - low)) / Math.max(1, top - low))}%` }} /></span>
          <span className="tt-board__rating mp-num">
            <b>{row.rating}</b>
            <Tooltip content={`Plus or minus about ${row.margin} points after ${row.rounds} ${row.rounds === 1 ? 'round' : 'rounds'}: ${row.confidence}.`}><small>± {row.margin}</small></Tooltip>
          </span>
        </li>
      ))}
    </ol>
  );
}

export default function TasteTestPage() {
  const { has } = useAuth();
  const toast = useToast();
  const [search, setSearch] = useSearchParams();
  const link = useMemo(() => readLink(search), [search]);
  const kinds = useMemo(() => kindsFor(has), [has]);
  const [kind, setKind] = useState<TasteKind>(link.kind && kinds.includes(link.kind) ? link.kind : (kinds[0] ?? 'chat'));
  const [prompt, setPrompt] = useState(link.prompt);
  const [picked, setPicked] = useState<string[]>(link.contestants);
  const [roundId, setRoundId] = useState<string | null>(link.round);
  const [busy, setBusy] = useState(false);
  const [boardTask, setBoardTask] = useState<string | null>(null);
  const [replayFor, setReplayFor] = useState('');

  const roster = useQuery(['taste-contestants', kind], (signal) => taste.contestants(kind, { signal }), { enabled: kinds.length > 0 });
  const board = useQuery(['taste-board'], (signal) => taste.leaderboard({ signal }), { enabled: kinds.length > 0 });
  const waiting = useQuery(['taste-waiting'], (signal) => taste.rounds({ state: 'waiting', limit: 20 }, { signal }), { enabled: kinds.length > 0, refreshMs: 15_000 });
  const live = useQuery(['taste-round', roundId], (signal) => taste.round(roundId as string, { signal }), { enabled: roundId !== null, refreshMs: 900 });
  const round = roundId && live.data?.id === roundId ? live.data : null;
  const contestants = roster.data?.contestants ?? [];
  const max = roster.data?.max_contestants ?? 3;
  const words = KIND_WORDS[kind];
  const blocked = roster.data ? startBlocked(prompt, picked, contestants, max) : 'Loading the contestants…';
  const pairs = useMemo(() => (kind === 'chat' ? loraPairs(contestants) : []), [kind, contestants]);

  // A link's contestants that are not on this server are dropped once the list is known.
  useEffect(() => {
    if (roster.data) setPicked((cur) => cur.filter((id) => contestants.some((c) => c.id === id && !c.night_only)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [roster.data]);
  // The round shown lives in the address, so a reload or a shared link (to yourself) comes back to it.
  useEffect(() => {
    if ((search.get('round') ?? null) === roundId) return;
    setSearch((prev) => {
      const next = new URLSearchParams(prev);
      if (roundId) next.set('round', roundId);
      else next.delete('round');
      next.delete('prompt');
      next.delete('contestants');
      return next;
    }, { replace: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [roundId]);
  // The board follows the round on screen.
  useEffect(() => {
    if (round) setBoardTask(round.task);
  }, [round?.id, round?.task]); // eslint-disable-line react-hooks/exhaustive-deps

  const refreshBoards = (): void => {
    invalidateQueries('taste-board');
    invalidateQueries('taste-waiting');
  };
  const run = async <T,>(work: () => Promise<T>, failed: string): Promise<T | null> => {
    setBusy(true);
    try {
      return await work();
    } catch (e) {
      toast.error(failed, errorText(e));
      return null;
    } finally {
      setBusy(false);
    }
  };
  const start = async (): Promise<void> => {
    const made = await run(() => taste.start({ prompt: prompt.trim(), kind, ...(picked.length >= 2 ? { contestants: picked } : {}) }), 'The tasting could not start');
    if (made) {
      setRoundId(made.id);
      invalidateQueries('taste-waiting');
    }
  };
  const vote = async (pick: string): Promise<void> => {
    if (!round) return;
    const voted = await run(() => taste.vote(round.id, { pick }), 'The vote was not counted');
    if (voted) {
      invalidateQueries('taste-round');
      refreshBoards();
    }
  };
  const keep = async (label: string): Promise<void> => {
    if (!round) return;
    if (await run(() => taste.keep(round.id, label), 'It could not be kept')) {
      invalidateQueries('taste-round');
      toast.ok('Kept in your Library');
    }
  };
  const retask = async (task: string): Promise<void> => {
    // The task is corrected with the vote; before it, remember the choice by starting the vote with it.
    if (!round || round.state === 'voted') return;
    setPendingTask(task);
  };
  const [pendingTask, setPendingTask] = useState<string | null>(null);
  useEffect(() => setPendingTask(null), [roundId]);
  const voteWithTask = (pick: string): Promise<void> => (round && pendingTask && pendingTask !== round.task
    ? run(() => taste.vote(round.id, { pick, task: pendingTask }), 'The vote was not counted').then((voted) => {
      if (voted) {
        invalidateQueries('taste-round');
        refreshBoards();
      }
    })
    : vote(pick));
  const discard = async (id: string): Promise<void> => {
    if (await run(() => taste.remove(id), 'The round could not be deleted')) {
      if (roundId === id) setRoundId(null);
      refreshBoards();
    }
  };
  const replay = async (): Promise<void> => {
    const made = await run(() => taste.retaste(replayFor), 'The replay could not start');
    if (made) {
      invalidateQueries('taste-waiting');
      if (made.rounds.length) toast.ok(`${made.rounds.length} ${made.rounds.length === 1 ? 'round is' : 'rounds are'} being answered`, 'They wait here for your vote, names hidden.');
      else toast.toast({ title: 'Nothing new to replay', description: 'Those prompts are already waiting for your vote with this model.' });
    }
  };
  const toggle = (c: TasteContestant): void => setPicked((cur) => (cur.includes(c.id) ? cur.filter((id) => id !== c.id) : cur.length >= max ? cur : [...cur, c.id]));

  if (kinds.length === 0) {
    return (
      <Page title="Taste Test" icon={<FlaskConical size={20} />}>
        <EmptyState icon={FlaskConical} title="Your account cannot run tastings" description="A tasting needs the chat, voice or sound permission. Ask the owner of this server." />
      </Page>
    );
  }

  const boards = board.data?.boards ?? [];
  const shown = boards.find((b) => b.task === boardTask) ?? boards[0] ?? null;
  const others = (waiting.data?.rounds ?? []).filter((r) => r.id !== roundId);
  const tasks = round ? tasteTasksOf(round.kind) : [];

  return (
    <Page
      title="Taste Test" icon={<FlaskConical size={20} />} width="wide"
      description="Blind tastings between your models. The names stay hidden until you vote; the leaderboard is built from your votes alone."
    >
      <div className="tt-layout">
        <div className="tt-main">
          <section className="tt-ask" aria-label="New tasting">
            {kinds.length > 1 && (
              <Segmented
                aria-label="What to taste" value={kind} size="sm"
                onChange={(next) => { setKind(next); setPicked([]); }}
                options={kinds.map((k) => ({ value: k, label: KIND_WORDS[k].label }))}
              />
            )}
            <label className="tt-ask__label" htmlFor="taste-prompt">{words.ask}</label>
            <Textarea
              id="taste-prompt" data-testid="taste-prompt" rows={3} value={prompt} placeholder={words.placeholder} onChange={(e) => setPrompt(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !blocked && !busy) void start(); }}
            />
            {!prompt.trim() && (
              <div className="tt-ask__examples">
                <span className="mp-dim">Try</span>
                {words.examples.map((example) => <button key={example} type="button" className="tt-chip" onClick={() => setPrompt(example)}>{example}</button>)}
              </div>
            )}
            <div className="tt-ask__who">
              <span className="tt-ask__label">Contestants <small className="mp-dim">{picked.length >= 2 ? `${picked.length} chosen` : `none chosen: Moon-Pie picks ${Math.min(max, contestants.filter((c) => !c.night_only).length)}, loaded ones first`}</small></span>
              <div className="tt-ask__chips" role="group" aria-label="Contestants">
                {roster.loading && !roster.data && <Skeleton width={260} height={30} radius={99} />}
                {contestants.map((c) => {
                  const chip = (
                    <button
                      key={c.id} type="button" className={clsx('tt-chip', picked.includes(c.id) && 'is-on', c.night_only && 'is-night')} aria-pressed={picked.includes(c.id)}
                      aria-disabled={c.night_only || (!picked.includes(c.id) && picked.length >= max)} onClick={() => { if (!c.night_only) toggle(c); }}
                    >
                      {c.night_only ? <Moon size={13} aria-hidden /> : <span className={clsx('tt-chip__dot', c.loaded && 'is-loaded')} aria-hidden />}
                      {c.label}
                    </button>
                  );
                  const tip = c.note ?? (c.loaded ? 'In memory now: it answers at once.' : 'Not in memory: it loads first, which takes a while.');
                  return <Tooltip key={c.id} content={tip}>{chip}</Tooltip>;
                })}
              </div>
              {pairs.length > 0 && (
                <div className="tt-ask__examples">
                  <span className="mp-dim">A LoRA against its base</span>
                  {pairs.map(({ lora, base }) => <button key={lora.id} type="button" className="tt-chip" onClick={() => setPicked([lora.id, base.id])}>{lora.label} vs {base.label}</button>)}
                </div>
              )}
            </div>
            <div className="tt-ask__go">
              <Button variant="primary" icon={<FlaskConical size={16} />} loading={busy && !round} disabled={!!blocked || busy} onClick={() => void start()} data-testid="taste-start">Start the tasting</Button>
              {blocked && prompt.trim() && <span className="mp-dim">{blocked}</span>}
            </div>
          </section>

          {roundId && !round && live.error && (
            <Callout tone="warn" title="This round is gone" action={<Button size="sm" onClick={() => setRoundId(null)}>Close</Button>}>It may have been deleted. {errorText(live.error)}</Callout>
          )}
          {roundId && !round && !live.error && <Skeleton height={220} radius={18} />}
          {round && (
            <section className="tt-round" aria-label="The tasting" data-testid="taste-round">
              <header className="tt-round__head">
                <div>
                  <span className="mp-eyebrow">{round.origin === 'retaste' ? 'Replayed for a new model' : 'Blind tasting'} · {KIND_WORDS[round.kind].label}</span>
                  <h2>“{round.prompt}”</h2>
                </div>
                <div className="tt-round__meta">
                  {round.state === 'voted'
                    ? <Badge tone="gold" icon={<Trophy size={12} />}>{taskLabel(round)}</Badge>
                    : tasks.length > 1
                      ? <Select size="sm" aria-label="Which board this round counts for" value={pendingTask ?? round.task} onChange={(task) => void retask(task)} options={tasks.map((t) => ({ value: t.id, label: `Counts for: ${t.label}` }))} />
                      : <Badge>{taskLabel(round)}</Badge>}
                  <Badge tone={round.state === 'voted' ? 'ok' : 'accent'} icon={round.state === 'voted' ? <Check size={12} /> : <EyeOff size={12} />}>{round.state === 'voted' ? 'revealed' : 'blind'}</Badge>
                </div>
              </header>
              <div className={clsx('tt-answers', `tt-answers--${round.answers.length}`)}>
                {round.answers.map((answer) => (
                  <AnswerCard key={answer.label} round={round} answer={answer} busy={busy} onPick={() => void voteWithTask(answer.label)} onKeep={() => void keep(answer.label)} />
                ))}
              </div>
              <footer className="tt-round__foot">
                <p aria-live="polite">{roundLine(round)}</p>
                <div className="tt-round__acts">
                  {round.state !== 'voted' && canVote(round) && <Button size="sm" icon={<Equal size={14} />} disabled={busy} onClick={() => void voteWithTask('tie')} data-testid="taste-tie">They are as good as each other</Button>}
                  {round.state === 'voted' && <Button size="sm" variant="primary" icon={<Sparkles size={14} />} onClick={() => setRoundId(null)}>Next tasting</Button>}
                  {round.state === 'voted' && <Button size="sm" icon={<RefreshCw size={14} />} onClick={() => { setPrompt(round.prompt); setKind(round.kind); setRoundId(null); }}>Ask this again</Button>}
                  <Button size="sm" variant="ghost" icon={<Trash2 size={14} />} disabled={busy} onClick={() => void discard(round.id)}>{round.state === 'voted' ? 'Delete round' : 'Discard'}</Button>
                </div>
              </footer>
            </section>
          )}
        </div>

        <aside className="tt-side" aria-label="Your leaderboard">
          <section className="tt-panel">
            <header className="tt-panel__head">
              <h2><Trophy size={16} aria-hidden /> Your leaderboard</h2>
              {boards.length > 1 && shown && <Select size="sm" aria-label="Task" value={shown.task} onChange={setBoardTask} options={boards.map((b) => ({ value: b.task, label: `${b.label} · ${b.votes}` }))} />}
            </header>
            {board.loading && !board.data && <Skeleton height={160} radius={12} />}
            {board.data && !shown && <EmptyState compact icon={Trophy} title="No votes yet" description="Your first vote starts a board for that kind of task." />}
            {shown && (
              <>
                <p className="tt-panel__sub"><b>{shown.label}</b> · {shown.votes} {shown.votes === 1 ? 'vote' : 'votes'}</p>
                <Board board={shown} />
                <p className="tt-panel__note">This is your taste, not a benchmark. Few votes mean a wide margin of error, shown beside each rating.</p>
              </>
            )}
          </section>

          <section className="tt-panel">
            <header className="tt-panel__head"><h2><History size={16} aria-hidden /> Waiting for your vote</h2>{others.length > 0 && <Badge tone="accent">{others.length}</Badge>}</header>
            {others.length === 0 && <p className="tt-panel__note">Rounds you have not voted on yet wait here, with their names still hidden.</p>}
            <ul className="tt-waiting">
              {others.map((r) => (
                <li key={r.id}>
                  <button type="button" onClick={() => setRoundId(r.id)}>
                    <b>{r.prompt}</b>
                    <small>{taskLabel(r)} · {r.origin === 'retaste' ? 'replayed' : 'asked'} {formatRelativeTime(r.created_at * 1000)} · {r.state === 'running' ? 'answering…' : `${r.answers.filter((a) => a.state === 'done').length} answers`}</small>
                  </button>
                </li>
              ))}
            </ul>
          </section>

          {has('llm') && (
            <section className="tt-panel">
              <header className="tt-panel__head"><h2><RefreshCw size={16} aria-hidden /> Re-taste a model</h2></header>
              <p className="tt-panel__note">Added a model, a new quantisation or a LoRA? Replay the prompts you already voted on against your current favourites. The rounds run in the background and wait here for your vote.</p>
              <ReplayPicker value={replayFor} onChange={setReplayFor} busy={busy} onReplay={() => void replay()} />
            </section>
          )}
        </aside>
      </div>
    </Page>
  );
}

function ReplayPicker({ value, onChange, busy, onReplay }: { value: string; onChange(id: string): void; busy: boolean; onReplay(): void }) {
  const chat = useQuery(['taste-contestants', 'chat'], (signal) => taste.contestants('chat', { signal }));
  const models = chat.data?.contestants ?? [];
  return (
    <div className="tt-replay">
      <Select size="sm" aria-label="Model to replay for" value={value} onChange={onChange} options={[{ value: '', label: 'Choose a model…' }, ...models.map((c) => ({ value: c.id, label: c.night_only ? `${c.label} (night only)` : c.label }))]} />
      <Button size="sm" disabled={!value || busy} onClick={onReplay} data-testid="taste-replay">Replay my prompts</Button>
    </div>
  );
}

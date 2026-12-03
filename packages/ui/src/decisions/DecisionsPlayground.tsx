import { useCallback, useEffect, useId, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react';
import { AnimatePresence, motion, useReducedMotion } from 'motion/react';
import clsx from 'clsx';
import {
  Braces, Check, ChevronDown, CircleHelp, Clapperboard, Copy, Gamepad2, Gauge, GripVertical, House, LayoutTemplate, ListChecks, PawPrint, Play, Plus, RefreshCw,
  Route, ShieldAlert, Sparkles, Swords, Terminal, Ticket, ToggleRight, TrendingUp, Wand2, X, Zap,
} from 'lucide-react';
import { Badge, Button, Callout, Field, IconButton, Input, Segmented, Textarea } from '../components/core';
import { KindBadge, kindMeta } from '../icons/KindBadge';
import { CodeBlock, CopyButton } from '../markdown/CodeBlock';
import {
  CLASSIC_EXAMPLES, DEFAULT_LIMITS, DEMO_EXAMPLES, EXAMPLES, TYPE_HINT, TYPE_LABEL, certaintyOf, certaintyWord, curlSnippet, fromRequest, levelsOf, newQuestion, noulCertainty, pct, problems, pythonSnippet,
  toRequest, uid, type DecisionExample, type DecisionLimits, type DecisionRequestBody, type DecisionResult, type DecisionType, type DecisionWireAnswer, type Draft,
  type OptionDraft, type QuestionDraft,
} from './model';
import { DemoStage } from './demos';
import './decisions.css';

/* ------------------------------------------------------------------ props */

export interface DecisionRun {
  response: DecisionResult;
  /** Round trip as the page saw it. */
  ms: number;
  /** OpenJev's own time, from the server's `x-moonpie-decisions-ms`, when known. */
  serverMs?: number | null;
}

export interface DecisionStatusView {
  state: 'ok' | 'degraded' | 'down' | 'unknown';
  model?: string | null;
  detail?: string | null;
}

export interface DecisionsPlaygroundProps {
  /** Send one request. Throw an Error whose message a person can read. */
  run(req: DecisionRequestBody, signal: AbortSignal): Promise<DecisionRun>;
  /** OpenJev's state, for the intro panel. */
  status?: DecisionStatusView | null;
  onRefreshStatus?: () => void;
  /** The server's base URL for the snippets (no trailing slash). */
  baseUrl: string;
  /** A base URL picker to show above the snippets (web: the Keys page's). */
  baseUrlSlot?: ReactNode;
  /** A copy button in the host's style; defaults to the code block's own. */
  renderCopy?: (text: () => string, label: string, icon: ReactNode) => ReactNode;
  canRun: boolean;
  denyReason?: string;
  /** The environment variable the snippets read the key from. Default MOONPIE_API_KEY. */
  keyEnv?: string;
  limits?: Partial<DecisionLimits>;
  /** localStorage key for the draft and the intro's open state; omit to keep nothing. */
  storageKey?: string;
  className?: string;
}

const EXAMPLE_ICON: Record<DecisionExample['icon'], ReactNode> = {
  ticket: <Ticket size={18} />,
  shield: <ShieldAlert size={18} />,
  terminal: <Terminal size={18} />,
  chart: <TrendingUp size={18} />,
  route: <Route size={18} />,
  sword: <Swords size={18} />,
  gamepad: <Gamepad2 size={18} />,
  layout: <LayoutTemplate size={18} />,
  form: <ListChecks size={18} />,
  home: <House size={18} />,
  paw: <PawPrint size={18} />,
  film: <Clapperboard size={18} />,
};
const TYPE_ICON: Record<DecisionType, ReactNode> = { noul: <ToggleRight size={14} />, choice: <ListChecks size={14} />, score: <Gauge size={14} /> };

function readStore<T>(key: string | undefined): T | null {
  if (!key) return null;
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}
function writeStore(key: string | undefined, value: unknown): void {
  if (!key) return;
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* storage is off */
  }
}

/* ------------------------------------------------------------------ the playground */

/**
 * The Decisions playground: what OpenJev is, six live demos and six classic examples, a question builder, the answers drawn as bars and gauges,
 * the raw JSON and ready-to-paste curl / typesafe-sdk snippets. The host supplies `run` (web: `/api/v1/decisions` with
 * the session; desktop: its main process with the key), the status and the base URL.
 */
export function DecisionsPlayground(props: DecisionsPlaygroundProps) {
  const { run, status, onRefreshStatus, baseUrl, baseUrlSlot, renderCopy, canRun, denyReason, keyEnv = 'MOONPIE_API_KEY', storageKey, className } = props;
  const limits: DecisionLimits = { ...DEFAULT_LIMITS, ...props.limits };
  const saved = useMemo(() => readStore<{ draft: Draft; example: string | null }>(storageKey && `${storageKey}.draft`), [storageKey]);
  const first = EXAMPLES[0] as DecisionExample;
  const [draft, setDraft] = useState<Draft>(() => saved?.draft ?? fromRequest(first.request));
  const [exampleId, setExampleId] = useState<string | null>(() => (saved ? saved.example : first.id));
  const [result, setResult] = useState<(DecisionRun & { request: DecisionRequestBody; at: number }) | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [view, setView] = useState<'visual' | 'request' | 'response'>('visual');
  const [snippet, setSnippet] = useState<'curl' | 'python'>('curl');
  const [touched, setTouched] = useState(false);
  const abort = useRef<AbortController | null>(null);
  const runSeq = useRef(0);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const resultsRef = useRef<HTMLElement | null>(null);
  const kind = kindMeta.decisions;

  useEffect(() => writeStore(storageKey && `${storageKey}.draft`, { draft, example: exampleId }), [draft, exampleId, storageKey]);
  useEffect(() => () => abort.current?.abort(), []);

  const issues = useMemo(() => problems(draft, limits), [draft, limits]);
  const blocked = Object.keys(issues).length > 0;
  const request = useMemo(() => toRequest(draft), [draft]);
  const example = EXAMPLES.find((e) => e.id === exampleId) ?? null;

  /**
   * Run `state` with the builder's questions (the text box follows), or with other questions (the demos' own, e.g.
   * the dungeon's Autopilot). The answers also go to the cards; null when the run failed or was replaced.
   */
  const ask = useCallback(async (state: string, questions?: Record<string, unknown>): Promise<DecisionResult['answers'] | null> => {
    abort.current?.abort();
    const ctl = new AbortController();
    abort.current = ctl;
    setBusy(true);
    setError(null);
    const req: DecisionRequestBody = questions ? { state, questions: questions as DecisionRequestBody['questions'] } : toRequest({ ...draftRef.current, state });
    if (!questions && state !== draftRef.current.state) setDraft((d) => ({ ...d, state }));
    try {
      const out = await run(req, ctl.signal);
      if (ctl.signal.aborted) return null;
      runSeq.current += 1;
      setResult({ ...out, request: req, at: runSeq.current });
      setView((v) => (v === 'request' ? 'visual' : v));
      return out.response.answers;
    } catch (e) {
      if (!ctl.signal.aborted) setError(e instanceof Error ? e.message : String(e));
      return null;
    } finally {
      if (abort.current === ctl) setBusy(false);
    }
  }, [run]);

  const go = useCallback(async () => {
    setTouched(true);
    if (blocked || !canRun || busy) return;
    const answers = await ask(draft.state);
    // On a phone the answers are below the builder: bring them into view (not for demos, whose scene is on top).
    if (answers && !example?.demo && typeof window !== 'undefined' && window.matchMedia?.('(max-width: 1020px)').matches) resultsRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, [blocked, canRun, busy, draft.state, ask, example?.demo]);

  const loadExample = (ex: DecisionExample) => {
    setDraft(fromRequest(ex.request));
    setExampleId(ex.id);
    setResult(null);
    setError(null);
    setTouched(false);
  };

  const patchQ = (id: string, patch: Partial<QuestionDraft>) => setDraft((d) => ({ ...d, questions: d.questions.map((q) => (q.id === id ? { ...q, ...patch } : q)) }));
  const removeQ = (id: string) => setDraft((d) => ({ ...d, questions: d.questions.filter((q) => q.id !== id) }));
  const addQ = (type: DecisionType) => setDraft((d) => ({ ...d, questions: [...d.questions, newQuestion(type, d.questions.map((q) => q.name))] }));

  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      void go();
    }
  };

  const copy = (text: () => string, label: string, icon: ReactNode) => (renderCopy ? renderCopy(text, label, icon) : <CopyButton text={text} label={label} />);
  const code = snippet === 'curl' ? curlSnippet(baseUrl, request, keyEnv) : pythonSnippet(baseUrl, request, keyEnv);
  const stateTokens = Math.ceil(draft.state.length / 4);

  return (
    <div className={clsx('dp', className)} style={{ ['--dp-kind' as string]: kind.color, ['--dp-from' as string]: kind.from, ['--dp-to' as string]: kind.to } as CSSProperties} onKeyDown={onKey} data-testid="decisions-playground">
      <Intro status={status} onRefresh={onRefreshStatus} storageKey={storageKey} />

      <section className="dp-examples" aria-label="Examples">
        <header className="dp-sechead">
          <h3><Wand2 size={15} aria-hidden /> Live demos</h3>
          <span className="dp-muted">The answers build or steer something you can watch: a game, a page, a form, a room, a pet, a comic.</span>
        </header>
        <ExampleGrid list={DEMO_EXAMPLES} on={exampleId} onPick={loadExample} />
        <header className="dp-sechead dp-sechead--second">
          <h3><Sparkles size={15} aria-hidden /> Classic uses</h3>
          <span className="dp-muted">One click loads it into the playground below.</span>
        </header>
        <ExampleGrid list={CLASSIC_EXAMPLES} on={exampleId} onPick={loadExample} offset={DEMO_EXAMPLES.length} />
      </section>

      {example?.demo && (
        <DemoStage
          key={example.id}
          example={example}
          answers={result ? result.response.answers : null}
          stamp={result?.at ?? 0}
          state={result?.request.state ?? draft.state}
          busy={busy}
          ask={ask}
        />
      )}

      <div className="dp-layout">
        <section className="dp-card dp-builder" aria-label="Question builder">
          <header className="dp-card__head">
            <KindBadge kind="decisions" size={26} title="" />
            <h3>Ask</h3>
            {example && <Badge size="sm" tone="neutral" className="dp-head-badge">{example.title}</Badge>}
          </header>
          <div className="dp-card__body">
            <Field label="Text to judge" hint={<>{draft.state.length.toLocaleString('en-US')} characters, about {stateTokens.toLocaleString('en-US')} tokens{stateTokens > 1024 ? '. The encoder reads only the first ~1,024 tokens.' : ''}</>} error={touched ? issues[''] : undefined}>
              <Textarea className="dp-state" rows={6} value={draft.state} placeholder="A support email, a chat message, a shell command, a product review..." onChange={(e) => { setDraft({ ...draft, state: e.target.value }); }} data-testid="decisions-state" />
            </Field>

            <div className="dp-qhead">
              <h4>Questions <span className="dp-count">{draft.questions.length}</span></h4>
              <div className="dp-add">
                {(['noul', 'choice', 'score'] as const).map((t) => (
                  <Button key={t} size="sm" variant="ghost" icon={<Plus size={14} />} onClick={() => addQ(t)} disabled={draft.questions.length >= limits.max_questions} data-testid={`decisions-add-${t}`}>
                    {TYPE_LABEL[t]}
                  </Button>
                ))}
              </div>
            </div>

            <motion.ul className="dp-questions" layout>
              <AnimatePresence initial={false}>
                {draft.questions.map((q) => (
                  <QuestionCard key={q.id} q={q} error={touched ? issues[q.id] : undefined} limits={limits} onChange={(p) => patchQ(q.id, p)} onRemove={() => removeQ(q.id)} />
                ))}
              </AnimatePresence>
            </motion.ul>
            {draft.questions.length === 0 && <p className="dp-empty-q">No questions yet. Add a yes/no, pick-one or score question above.</p>}
          </div>
          <footer className="dp-runbar">
            <Button variant="gold" size="lg" icon={<Play size={16} />} loading={busy} disabled={!canRun} onClick={() => void go()} data-testid="decisions-run" title={canRun ? undefined : denyReason}>
              {busy ? 'Deciding…' : 'Run'}
            </Button>
            <span className="dp-muted dp-runbar__hint">
              {!canRun ? denyReason : touched && blocked ? Object.values(issues)[0] : <><kbd>Ctrl</kbd> + <kbd>Enter</kbd> runs it</>}
            </span>
          </footer>
        </section>

        <section className="dp-card dp-results" aria-label="Answers" ref={resultsRef} aria-busy={busy}>
          <header className="dp-card__head">
            <Zap size={18} className="dp-zap" aria-hidden />
            <h3>Answers</h3>
            <Segmented
              size="sm"
              aria-label="Show"
              value={view}
              onChange={setView}
              options={[{ value: 'visual', label: 'Visual' }, { value: 'request', label: 'Request', icon: <Braces size={13} /> }, { value: 'response', label: 'Response', icon: <Braces size={13} /> }]}
            />
          </header>
          <div className="dp-card__body">
            {example && (
              <motion.div key={example.id} className="dp-why" initial={{ opacity: 0, y: -4 }} animate={{ opacity: 1, y: 0 }}>
                <b>Why this is useful</b>
                <p>{example.why}</p>
                {example.tryNext && <p className="dp-why__next"><span>Try next:</span> {example.tryNext}</p>}
              </motion.div>
            )}
            {error && <Callout tone="danger" title="The decision failed">{error}</Callout>}
            {result && <Timing result={result} />}
            {view === 'request' && <CodeBlock code={JSON.stringify(request, null, 2)} language="json" filename="request.json" maxHeight={520} wrap />}
            {view === 'response' && (result ? <CodeBlock code={JSON.stringify(result.response, null, 2)} language="json" filename="response.json" maxHeight={520} wrap /> : <p className="dp-muted">Run it to see the response.</p>)}
            {view === 'visual' && (result ? (
              <div className={clsx('dp-answers', busy && 'is-stale')}>
                {Object.entries(result.response.answers).map(([name, a], i) => (
                  <AnswerCard key={`${result.at}-${name}`} name={name} answer={a} question={result.request.questions[name]?.instructions} index={i} />
                ))}
              </div>
            ) : !error && (
              <div className="dp-placeholder">
                <KindBadge kind="decisions" size={44} title="" />
                <p>Answers appear here, each with how sure the model is.</p>
                <span className="dp-muted">{busy ? 'Asking OpenJev…' : 'Press Run.'}</span>
              </div>
            ))}
          </div>
        </section>
      </div>

      <section className="dp-card dp-snippets" aria-label="Use it from code">
        <header className="dp-card__head">
          <Terminal size={18} aria-hidden />
          <h3>Use it from code</h3>
          <Segmented size="sm" aria-label="Snippet" value={snippet} onChange={setSnippet} options={[{ value: 'curl', label: 'curl' }, { value: 'python', label: 'Python (typesafe-sdk)' }]} />
        </header>
        <div className="dp-card__body">
          {baseUrlSlot}
          <p className="dp-muted dp-snippets__note">
            The same request this playground sends, to <code>{baseUrl.replace(/\/+$/, '')}/v1/decisions</code>, with a key that has the <code>decisions</code> scope in <code>${keyEnv}</code>. TypeSafe's <code>typesafe-sdk</code> works unchanged with <code>base_url</code> set to <code>…/v1/decisions</code>.
          </p>
          <div className="dp-snippets__copy">
            {copy(() => curlSnippet(baseUrl, toRequest(draft), keyEnv), 'Copy as curl', <Terminal size={15} />)}
            {copy(() => pythonSnippet(baseUrl, toRequest(draft), keyEnv), 'Copy as Python (typesafe-sdk)', <Copy size={15} />)}
          </div>
          <CodeBlock code={code} language={snippet === 'curl' ? 'bash' : 'python'} filename={snippet === 'curl' ? 'decide.sh' : 'decide.py'} maxHeight={360} />
        </div>
      </section>
    </div>
  );
}

function ExampleGrid({ list, on, onPick, offset = 0 }: { list: readonly DecisionExample[]; on: string | null; onPick: (ex: DecisionExample) => void; offset?: number }) {
  return (
    <div className="dp-examples__grid">
      {list.map((ex, i) => (
        <motion.button
          key={ex.id}
          type="button"
          className={clsx('dp-example', ex.id === on && 'is-on', ex.demo && 'is-demo')}
          onClick={() => onPick(ex)}
          aria-pressed={ex.id === on}
          data-testid={`decisions-example-${ex.id}`}
          initial={{ opacity: 0, y: 8 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: 0.03 * (i + offset), duration: 0.25 }}
        >
          <span className="dp-example__icon" aria-hidden>{EXAMPLE_ICON[ex.icon]}</span>
          <span className="dp-example__text">
            <b>{ex.title}</b>
            <small>{ex.blurb}</small>
          </span>
          {ex.demo && <span className="dp-example__live" aria-hidden>live</span>}
        </motion.button>
      ))}
    </div>
  );
}

/* ------------------------------------------------------------------ intro */

function Intro({ status, onRefresh, storageKey }: { status?: DecisionStatusView | null | undefined; onRefresh?: (() => void) | undefined; storageKey?: string | undefined }) {
  // Open the first time on a wide screen; on a phone it would push the playground two screens down.
  const [open, setOpen] = useState<boolean>(() => readStore<boolean>(storageKey && `${storageKey}.intro`) ?? !(typeof window !== 'undefined' && window.matchMedia?.('(max-width: 640px)').matches));
  const id = useId();
  const toggle = () => {
    setOpen((o) => {
      writeStore(storageKey && `${storageKey}.intro`, !o);
      return !o;
    });
  };
  const tone = !status || status.state === 'unknown' ? 'neutral' : status.state === 'ok' ? 'ok' : status.state === 'degraded' ? 'warn' : 'danger';
  const label = !status || status.state === 'unknown' ? 'Checking OpenJev…' : status.state === 'ok' ? `${status.model ?? 'OpenJev'} is ready` : status.state === 'degraded' ? `${status.model ?? 'OpenJev'} is degraded` : 'OpenJev is not reachable';
  return (
    <section className={clsx('dp-intro', open && 'is-open')} aria-label="About OpenJev">
      <div className="dp-intro__bar">
        <button type="button" className="dp-intro__toggle" aria-expanded={open} aria-controls={id} onClick={toggle}>
          <CircleHelp size={16} aria-hidden />
          <span>What is OpenJev?</span>
          <ChevronDown size={16} className="dp-intro__chev" aria-hidden />
        </button>
        <span className="dp-status" title={status?.detail ?? undefined} data-testid="decisions-status" data-state={status?.state ?? 'unknown'}>
          <Badge tone={tone} dot pulse={status?.state === 'ok'} size="sm">{label}</Badge>
          {status?.detail && status.state !== 'ok' && <span className="dp-muted dp-status__detail">{status.detail}</span>}
          {onRefresh && <IconButton label="Check again" size="sm" variant="ghost" onClick={onRefresh}><RefreshCw size={14} /></IconButton>}
        </span>
      </div>
      <AnimatePresence initial={false}>
        {open && (
          <motion.div id={id} className="dp-intro__body" initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.22 }}>
            <div className="dp-intro__grid">
              <div className="dp-intro__lead">
                <p className="dp-intro__big">A small encoder model that answers <em>structured questions about text</em> in milliseconds.</p>
                <p>
                  You send a piece of text (the <b>state</b>) and named questions: <b>yes/no</b>, <b>pick one</b> of a few options, or a <b>score</b> on a scale.
                  OpenJev reads it once and returns a probability for every answer. It speaks TypeSafe's Jev <code>systemone</code> contract, runs on this server
                  (Laya, a 421M ModernBERT), and costs no LLM time.
                </p>
                <div className="dp-chips" aria-label="Good for">
                  {['Routing', 'Triage', 'Moderation', 'Guardrails', 'Tagging', 'Scoring'].map((c) => <span key={c} className="dp-chip">{c}</span>)}
                </div>
              </div>
              <dl className="dp-compare">
                <div><dt>Speed</dt><dd><b>~0.1 s</b><span>an LLM: seconds</span></dd></div>
                <div><dt>Cost</dt><dd><b>no tokens generated</b><span>one forward pass</span></dd></div>
                <div><dt>Same input</dt><dd><b>same answer</b><span>deterministic, auditable</span></dd></div>
                <div><dt>Output</dt><dd><b>probabilities</b><span>not prose to parse</span></dd></div>
              </dl>
              <div className="dp-limits">
                <b>Know its limits</b>
                <ul>
                  <li>Reads about the first 1,024 tokens; the rest is cut off silently.</li>
                  <li>Judges what the text says. Weak at reasoning, arithmetic and facts it is not shown.</li>
                  <li>Confidences are estimates: check them on your own labelled examples before you put a threshold on one.</li>
                  <li>Keep choices short (2 to ~20 options) and score scales to 10 levels. Word the options plainly.</li>
                </ul>
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </section>
  );
}

/* ------------------------------------------------------------------ builder */

function QuestionCard({ q, error, limits, onChange, onRemove }: { q: QuestionDraft; error?: string | undefined; limits: DecisionLimits; onChange: (p: Partial<QuestionDraft>) => void; onRemove: () => void }) {
  const reduce = useReducedMotion();
  return (
    <motion.li
      layout
      className={clsx('dp-q', error && 'is-bad')}
      initial={reduce ? false : { opacity: 0, y: -6, scale: 0.98 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      exit={reduce ? { opacity: 0 } : { opacity: 0, x: 24, transition: { duration: 0.18 } }}
      data-testid="decisions-question"
      data-type={q.type}
    >
      <div className="dp-q__top">
        <span className="dp-q__type" aria-hidden>{TYPE_ICON[q.type]}</span>
        <Input className="dp-q__name" size="sm" value={q.name} aria-label="Question name" spellCheck={false} onChange={(e) => onChange({ name: e.target.value.replace(/\s+/g, '_') })} />
        <Segmented<DecisionType> size="sm" aria-label="Question type" value={q.type} onChange={(type) => onChange({ type })} options={(['noul', 'choice', 'score'] as const).map((t) => ({ value: t, label: TYPE_LABEL[t], title: TYPE_HINT[t] }))} />
        <IconButton label={`Remove ${q.name || 'question'}`} size="sm" variant="ghost" onClick={onRemove}><X size={15} /></IconButton>
      </div>
      <Input value={q.instructions} placeholder={q.type === 'noul' ? 'Is this about a payment?' : q.type === 'choice' ? 'Which team should handle it?' : 'How upset is the writer?'} aria-label="Question" onChange={(e) => onChange({ instructions: e.target.value })} />
      {q.type === 'choice' && (
        <OptionList
          items={q.options}
          named
          max={limits.max_choices}
          addLabel="Add option"
          namePlaceholder="option"
          descPlaceholder="what it means (optional)"
          onChange={(options) => onChange({ options })}
        />
      )}
      {q.type === 'score' && (
        <OptionList items={q.levels} max={limits.max_score_levels} addLabel="Add level" descPlaceholder="describe this level" ordinal onChange={(levels) => onChange({ levels })} />
      )}
      {q.type === 'noul' && (
        <details className="dp-q__more" open={!!(q.yes || q.no)}>
          <summary>What yes and no mean <span className="dp-muted">(optional)</span></summary>
          <div className="dp-q__yesno">
            <Input size="sm" value={q.yes} prefix={<span className="dp-yn dp-yn--yes">yes</span>} placeholder="the text asks for a refund" onChange={(e) => onChange({ yes: e.target.value })} aria-label="Yes means" />
            <Input size="sm" value={q.no} prefix={<span className="dp-yn dp-yn--no">no</span>} placeholder="anything else" onChange={(e) => onChange({ no: e.target.value })} aria-label="No means" />
          </div>
        </details>
      )}
      {error && <p className="dp-q__error" role="alert">{error}</p>}
    </motion.li>
  );
}

function OptionList({ items, named, ordinal, max, addLabel, namePlaceholder, descPlaceholder, onChange }: { items: OptionDraft[]; named?: boolean; ordinal?: boolean; max: number; addLabel: string; namePlaceholder?: string; descPlaceholder: string; onChange: (items: OptionDraft[]) => void }) {
  const set = (id: string, patch: Partial<OptionDraft>) => onChange(items.map((o) => (o.id === id ? { ...o, ...patch } : o)));
  return (
    <div className="dp-opts">
      <ol className={clsx('dp-opts__list', ordinal && 'is-ordinal')}>
        <AnimatePresence initial={false}>
          {items.map((o, i) => (
            <motion.li key={o.id} layout initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: 'auto' }} exit={{ opacity: 0, height: 0 }} transition={{ duration: 0.16 }}>
              {ordinal ? <span className="dp-opts__n" aria-hidden>{i}</span> : <GripVertical size={13} className="dp-opts__grip" aria-hidden />}
              {named && <Input size="sm" className="dp-opts__name" value={o.name} placeholder={namePlaceholder} spellCheck={false} aria-label={`Option ${i + 1} name`} onChange={(e) => set(o.id, { name: e.target.value })} />}
              <Input size="sm" className="dp-opts__desc" value={o.description} placeholder={ordinal ? `${descPlaceholder}${i === 0 ? ' (lowest)' : i === items.length - 1 ? ' (highest)' : ''}` : descPlaceholder} aria-label={ordinal ? `Level ${i}` : `Option ${i + 1} meaning`} onChange={(e) => set(o.id, { description: e.target.value })} />
              <IconButton label="Remove" size="sm" variant="ghost" onClick={() => onChange(items.filter((x) => x.id !== o.id))} disabled={items.length <= 1}><X size={13} /></IconButton>
            </motion.li>
          ))}
        </AnimatePresence>
      </ol>
      <Button size="sm" variant="ghost" icon={<Plus size={13} />} disabled={items.length >= max} onClick={() => onChange([...items, { id: uid('o'), name: named ? `option_${items.length + 1}` : '', description: '' }])}>
        {addLabel}
      </Button>
    </div>
  );
}

/* ------------------------------------------------------------------ answers */

function Timing({ result }: { result: DecisionRun & { request: DecisionRequestBody } }) {
  const r = result.response;
  const weakest = Math.min(...Object.values(r.answers).map(certaintyOf));
  return (
    <div className="dp-timing" data-testid="decisions-timing">
      <span className="dp-timing__big"><Zap size={14} aria-hidden /> {Math.round(result.ms)} ms</span>
      {result.serverMs != null && <span title="Time OpenJev spent, measured by the server">model {Math.round(result.serverMs)} ms</span>}
      <span>{r.model}</span>
      {r.usage && <span>{r.usage.input_tokens.toLocaleString('en-US')} tokens read</span>}
      {Number.isFinite(weakest) && <span title="The least certain answer of this run">weakest answer {certaintyWord(weakest)}</span>}
    </div>
  );
}

const spring = { type: 'spring', stiffness: 160, damping: 22 } as const;

function Certainty({ value }: { value: number }) {
  const word = certaintyWord(value);
  return (
    <span className={clsx('dp-cert', `is-${word.replace(' ', '-')}`)} title={`Certainty ${pct(value)}: 1 is certain, 0 is a coin toss`}>
      <span className="dp-cert__track"><motion.span className="dp-cert__fill" initial={{ width: 0 }} animate={{ width: `${Math.max(3, value * 100)}%` }} transition={spring} /></span>
      {word}
    </span>
  );
}

function AnswerCard({ name, answer, question, index }: { name: string; answer: DecisionWireAnswer; question?: string | undefined; index: number }) {
  return (
    <motion.article className={clsx('dp-a', `dp-a--${answer.type}`)} initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: index * 0.05, duration: 0.25 }} data-testid={`decisions-answer-${name}`}>
      <header className="dp-a__head">
        <span className="dp-a__type" aria-hidden>{TYPE_ICON[answer.type]}</span>
        <code className="dp-a__name">{name}</code>
        <Certainty value={certaintyOf(answer)} />
      </header>
      {question && <p className="dp-a__q">{question}</p>}
      {answer.type === 'noul' && <NoulView p={answer.noul} />}
      {answer.type === 'choice' && <ChoiceView a={answer} />}
      {answer.type === 'score' && <ScoreView a={answer} />}
    </motion.article>
  );
}

function NoulView({ p }: { p: number }) {
  const yes = p >= 0.5;
  return (
    <div className="dp-noul">
      <motion.span className={clsx('dp-verdict', yes ? 'is-yes' : 'is-no')} initial={{ scale: 0.6, opacity: 0 }} animate={{ scale: 1, opacity: 1 }} transition={{ type: 'spring', stiffness: 380, damping: 18 }}>
        {yes ? <Check size={16} strokeWidth={3} aria-hidden /> : <X size={16} strokeWidth={3} aria-hidden />}
        {yes ? 'Yes' : 'No'}
      </motion.span>
      <div className="dp-noul__bar" role="img" aria-label={`Probability of yes: ${pct(p)}`}>
        <motion.span className="dp-noul__yes" initial={{ width: '50%' }} animate={{ width: `${p * 100}%` }} transition={spring} />
        <span className="dp-noul__mid" aria-hidden />
        <span className="dp-noul__lbl dp-noul__lbl--yes">yes {pct(p)}</span>
        <span className="dp-noul__lbl dp-noul__lbl--no">no {pct(1 - p)}</span>
      </div>
      <span className="dp-muted dp-noul__cert">certainty {pct(noulCertainty(p))}</span>
    </div>
  );
}

function ChoiceView({ a }: { a: Extract<DecisionWireAnswer, { type: 'choice' }> }) {
  const rows = Object.entries(a.probabilities).sort((x, y) => y[1] - x[1]);
  return (
    <ul className="dp-bars">
      {rows.map(([option, p]) => {
        const chosen = option === a.choice;
        return (
          <li key={option} className={clsx('dp-bar', chosen && 'is-chosen')}>
            <span className="dp-bar__label">{chosen && <Check size={13} strokeWidth={3} aria-hidden />}{option}</span>
            <span className="dp-bar__track"><motion.span className="dp-bar__fill" initial={{ width: 0 }} animate={{ width: `${Math.max(1.5, p * 100)}%` }} transition={spring} /></span>
            <span className="dp-bar__pct">{pct(p)}</span>
          </li>
        );
      })}
    </ul>
  );
}

function ScoreView({ a }: { a: Extract<DecisionWireAnswer, { type: 'score' }> }) {
  const levels = levelsOf(a);
  const n = Math.max(1, levels.length - 1);
  const frac = Math.max(0, Math.min(1, a.score / n));
  const probs = levels.map((_l, i) => a.probabilities[String(i)] ?? 0);
  const top = probs.indexOf(Math.max(...probs));
  // A half-dial from 180° (lowest level) to 0° (highest).
  const angle = Math.PI * (1 - frac);
  const r = 46;
  const cx = 60;
  const cy = 56;
  const arc = (from: number, to: number) => {
    const a0 = Math.PI * (1 - from);
    const a1 = Math.PI * (1 - to);
    return `M${cx + r * Math.cos(a0)} ${cy - r * Math.sin(a0)} A${r} ${r} 0 0 1 ${cx + r * Math.cos(a1)} ${cy - r * Math.sin(a1)}`;
  };
  return (
    <div className="dp-score">
      <svg viewBox="0 0 120 66" className="dp-gauge" role="img" aria-label={`Score ${a.score.toFixed(2)} of ${n}: ${levels[Math.round(a.score)] ?? ''}`}>
        <path d={arc(0, 1)} className="dp-gauge__track" />
        {levels.slice(1, -1).map((_l, i) => {
          const t = (i + 1) / n;
          const ang = Math.PI * (1 - t);
          return <line key={i} x1={cx + (r - 7) * Math.cos(ang)} y1={cy - (r - 7) * Math.sin(ang)} x2={cx + (r + 5) * Math.cos(ang)} y2={cy - (r + 5) * Math.sin(ang)} className="dp-gauge__tick" />;
        })}
        <motion.path d={arc(0, Math.max(0.001, frac))} className="dp-gauge__fill" initial={{ pathLength: 0 }} animate={{ pathLength: 1 }} transition={{ duration: 0.7, ease: 'easeOut' }} />
        <motion.line
          x1={cx}
          y1={cy}
          className="dp-gauge__needle"
          initial={{ x2: cx - (r - 10), y2: cy }}
          animate={{ x2: cx + (r - 10) * Math.cos(angle), y2: cy - (r - 10) * Math.sin(angle) }}
          transition={spring}
        />
        <circle cx={cx} cy={cy} r={4.5} className="dp-gauge__hub" />
      </svg>
      <div className="dp-score__side">
        <div className="dp-score__value"><b>{a.score.toFixed(2)}</b><span> / {n}</span></div>
        <div className="dp-score__label">most likely <b>{levels[top] ?? '?'}</b></div>
        <ol className="dp-levels">
          {levels.map((l, i) => (
            <li key={i} className={clsx(i === top && 'is-top')}>
              <span className="dp-levels__n">{i}</span>
              <span className="dp-levels__label" title={l}>{l}</span>
              <span className="dp-levels__track"><motion.span initial={{ width: 0 }} animate={{ width: `${Math.max(2, (probs[i] ?? 0) * 100)}%` }} transition={spring} /></span>
              <span className="dp-levels__pct">{pct(probs[i] ?? 0)}</span>
            </li>
          ))}
        </ol>
      </div>
    </div>
  );
}

import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ChatApprovals } from '../../app/FrontierApprovals';
import clsx from 'clsx';
import { AnimatePresence, motion, useReducedMotionConfig } from 'motion/react';
import { ArrowDown, Check, ChevronsDownUp, ChevronDown, ChevronLeft, ChevronRight, Copy, FileText, GitBranch, Globe, ImageOff, MessageSquareDashed, Pencil, RefreshCw, Search, Trash2, TriangleAlert, Wrench } from 'lucide-react';
import { AnimatedNumber, Button, ErrorBoundary, IconButton, IconThinking, IconTile, IconTokens, IconTool, JobStateTag, Logo, Tooltip, formatBytes, useCopy, type AccentTone } from '@moonpie/ui';
import { Sparkline } from '@moonpie/ui/charts';
import { Markdown as MarkdownView } from '@moonpie/ui/markdown';
import { TranscriptFind, argsText, type FindEntry } from '@moonpie/ui/transcript-find';
import { FollowToggle, useFollow, useFollowBox } from '@moonpie/ui/follow';
import type { LiveRun } from './lib/engine';

/**
 * An answer's Markdown; when it fails to render, the raw text instead of a crashed chat. Links without a scheme are
 * not followed: a model-written `[x](x.html)` would be a same-origin navigation of this app.
 */
function Markdown({ source, ...rest }: { source: string; streaming?: boolean; className?: string }) {
  return (
    <ErrorBoundary resetKey={source} fallback={() => <pre className={clsx(rest.className, 'selectable')} style={{ whiteSpace: 'pre-wrap' }}>{source}</pre>}>
      <MarkdownView source={source} {...rest} relativeLinks={false} />
    </ErrorBoundary>
  );
}
import { branchInfo, statsLine, type BranchInfo, type ChatAttachment, type ChatFork, type ChatMsg, type ChatSummary, type ChatToolCallRecord } from './lib/model';
import { TOOL_LABEL } from './lib/tools';
import { MEDIA_TOOL_LABEL, MediaToolIcon, hasMediaToolIcon } from '@moonpie/ui/media';
import { ChatToolMedia } from './ChatMedia';
import { ReadAloudAction } from './ChatVoice';

// ---------------------------------------------------------------- small pieces

function CopyAction({ text, label = 'Copy' }: { text: string; label?: string }) {
  const { copied: done, failed, copy } = useCopy(1400);
  return (
    <Tooltip content={done ? 'Copied' : failed ? 'Could not copy: select the text and press Ctrl+C' : label}>
      <IconButton label={label} size="sm" variant="ghost" onClick={() => void copy(text)}>
        <AnimatePresence mode="wait" initial={false}>
          <motion.span key={done ? 'y' : 'n'} className="chat-ico" initial={{ scale: 0.5, opacity: 0 }} animate={{ scale: 1, opacity: 1 }} exit={{ scale: 0.5, opacity: 0 }} transition={{ duration: 0.12 }}>
            {done ? <Check size={15} /> : <Copy size={15} />}
          </motion.span>
        </AnimatePresence>
      </IconButton>
    </Tooltip>
  );
}

export function AttachmentChip({ a, onRemove, onOpen }: { a: ChatAttachment; onRemove?: () => void; onOpen?: () => void }) {
  const isImage = a.kind === 'image';
  const body = isImage && a.dataUrl ? (
    <img className="chat-att__img" src={a.dataUrl} alt={a.name} loading="lazy" />
  ) : (
    <span className="chat-att__file">
      <span className="chat-att__glyph">{isImage ? <ImageOff size={16} /> : <FileText size={16} />}</span>
      <span className="chat-att__meta">
        <span className="chat-att__name">{a.name}</span>
        <span className="chat-att__size">{a.dropped ? (isImage ? 'Image not kept' : 'Content not kept') : formatBytes(a.size)}</span>
      </span>
    </span>
  );
  return (
    <span className={clsx('chat-att', isImage && a.dataUrl && 'chat-att--image', a.dropped && 'chat-att--dropped')} title={a.dropped ? `${a.name}: too large to keep in this browser, so only its name was saved.` : a.name}>
      {onOpen && isImage && a.dataUrl ? (
        <button type="button" className="chat-att__open" onClick={onOpen} aria-label={`View ${a.name}`}>
          {body}
        </button>
      ) : body}
      {onRemove && (
        <button type="button" className="chat-att__x" onClick={onRemove} aria-label={`Remove ${a.name}`}>
          ×
        </button>
      )}
    </span>
  );
}

function ThinkingBlock({ text, live, ms, autoOpen }: { text: string; live: boolean; ms: number | null; autoOpen: boolean }) {
  // Follows the stream (open while thinking when "show thinking" is on, closed after) until the person toggles it.
  const [manual, setManual] = useState<boolean | null>(null);
  const open = manual ?? (live && autoOpen);
  const body = useRef<HTMLDivElement>(null);
  const [tick, setTick] = useState(0);
  const started = useRef(Date.now());
  useEffect(() => {
    if (!live) return;
    const t = window.setInterval(() => setTick((n) => n + 1), 1000);
    return () => window.clearInterval(t);
  }, [live]);
  // Keeps the newest thinking in view as it streams, unless the "Auto-scroll" box is unticked.
  const [follow] = useFollow('thinking');
  const { onScroll } = useFollowBox(body, `${text.length}:${open}`, live && open, follow);
  const secs = live ? Math.max(0, Math.round((Date.now() - started.current) / 1000)) : ms !== null ? Math.max(1, Math.round(ms / 1000)) : null;
  void tick;
  return (
    <div className={clsx('chat-think', live && 'chat-think--live', open && 'chat-think--open')} data-testid="chat-thinking" data-live={live || undefined}>
      <button type="button" className="chat-think__head" aria-expanded={open} onClick={() => setManual(!open)}>
        <span className="chat-think__icon"><IconThinking size={18} /></span>
        <span className={clsx('chat-think__label', live && 'chat-shimmer')}>
          {live ? 'Thinking…' : secs !== null ? `Thought for ${secs} s` : 'Thought'}
        </span>
        {live && secs !== null && secs > 0 && <span className="chat-think__secs mp-num">{secs} s</span>}
        <ChevronDown size={15} className="chat-think__chev" />
      </button>
      <AnimatePresence initial={false}>
        {open && (
          <motion.div key="b" className="chat-think__wrap" initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.24, ease: [0.22, 1, 0.36, 1] }}>
            {live && <div className="chat-think__tools"><FollowToggle kind="thinking" /></div>}
            <div className="chat-think__body" ref={body} onScroll={onScroll} tabIndex={0} role="region" aria-label="Thinking">
              {text}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

function prettyArgs(raw: string): string {
  try {
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    return raw;
  }
}

/** The `{"error": …}` text the model was given, when it says more than the short line on the card. */
function errorForModel(result: string | undefined): string | null {
  if (!result) return null;
  try {
    const v = JSON.parse(result) as { error?: unknown };
    return typeof v.error === 'string' ? v.error : null;
  } catch {
    return null;
  }
}

type ToolState = 'writing' | 'running' | 'done' | 'failed' | 'skipped';

const TOOL_STATE: Record<ToolState, string> = { writing: 'Preparing…', running: 'Running…', done: 'Done', failed: 'Failed', skipped: 'Not run' };
/** The kit's job state behind each card state: one icon and colour, the same as everywhere else. */
const TOOL_JOB_STATE: Record<ToolState, string> = { writing: 'pending', running: 'running', done: 'done', failed: 'failed', skipped: 'cancelled' };

/** The picture of a chat tool: its own icon, in a tile tinted by what it does (web: ice, media: rose, other: gold). */
function toolVisual(name: string): { icon: ReactNode; tone: AccentTone } {
  if (name === 'web_search') return { icon: <Search size={18} />, tone: 'ice' };
  if (name === 'web_fetch') return { icon: <Globe size={18} />, tone: 'ice' };
  if (hasMediaToolIcon(name)) return { icon: <MediaToolIcon name={name} size={18} />, tone: 'rose' };
  return { icon: <IconTool size={18} />, tone: 'gold' };
}

/** The badge on a call the browser had to repair before running it (`tool-repair.ts`). */
const TOOL_FIX: Record<NonNullable<ChatToolCallRecord['fix']>, { label: string; hint: string }> = {
  repaired: { label: 'Fixed', hint: 'The model sent slightly broken arguments. They were repaired automatically before the tool ran.' },
  renamed: { label: 'Fixed name', hint: 'The model used a near-miss tool name. It was matched to the right tool.' },
  text: { label: 'From text', hint: 'The model wrote this tool call as text instead of a proper call. It was picked up and run anyway.' },
};

/** One tool call: what was asked, and (collapsed) what came back. */
function ToolCard({ call, state }: { call: ChatToolCallRecord; state: ToolState }) {
  const [open, setOpen] = useState(false);
  let summary = '';
  try {
    const v = JSON.parse(call.arguments) as Record<string, unknown>;
    const firstKey = Object.keys(v)[0];
    if (firstKey !== undefined) summary = String(typeof v[firstKey] === 'string' ? v[firstKey] : JSON.stringify(v[firstKey]));
  } catch {
    /* arguments still streaming */
  }
  const busy = state === 'writing' || state === 'running';
  const label = TOOL_LABEL[call.name] ?? MEDIA_TOOL_LABEL[call.name];
  const look = toolVisual(call.name);
  return (
    <div className={clsx('chat-tool', busy && 'chat-tool--running', state === 'failed' && 'chat-tool--failed')} data-testid="chat-tool" data-tool={call.name} data-state={state}>
      <button type="button" className="chat-tool__head" aria-expanded={open} onClick={() => setOpen(!open)}>
        <IconTile className="chat-tool__icon" icon={look.icon} tone={state === 'failed' ? 'danger' : look.tone} size="md" />
        <span className="chat-tool__text">
          <span className="chat-tool__name">
            {label ?? <span className="mp-mono">{call.name || 'tool'}</span>}
            {call.fix && (
              <span className="chat-tool__fix" title={TOOL_FIX[call.fix].hint} data-testid="chat-tool-fix" data-fix={call.fix}><Wrench size={11} aria-hidden />{TOOL_FIX[call.fix].label}</span>
            )}
          </span>
          {summary && <span className="chat-tool__sum">{summary}</span>}
        </span>
        <span className="chat-tool__status">
          <JobStateTag state={TOOL_JOB_STATE[state]} size="sm" className={clsx('chat-tool__state', `chat-tool__state--${state}`)}>
            <span className={clsx(busy && 'chat-shimmer')}>{TOOL_STATE[state]}</span>
          </JobStateTag>
          {call.ms !== undefined && !busy && <span className="chat-tool__ms mp-num">{call.ms < 1000 ? `${Math.round(call.ms)} ms` : `${(call.ms / 1000).toFixed(1)} s`}</span>}
        </span>
        <ChevronDown size={15} className={clsx('chat-tool__chev', open && 'chat-tool__chev--open')} aria-hidden />
      </button>
      {state === 'failed' && call.error && !open && <p className="chat-tool__error" data-testid="chat-tool-error">{call.error}</p>}
      <ChatToolMedia call={call} running={state === 'running'} />
      <AnimatePresence initial={false}>
        {open && (
          <motion.div key="a" className="chat-tool__wrap" initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.2 }}>
            <div className="chat-tool__label">Asked <span className="mp-mono">{call.name}</span></div>
            <pre className="chat-tool__args mp-mono">{prettyArgs(call.arguments) || '{}'}</pre>
            {(call.result !== undefined || call.error) && (
              <>
                <div className="chat-tool__label">{call.error ? 'Error given to the model' : 'Result given to the model'}</div>
                <pre className="chat-tool__args chat-tool__result mp-mono" tabIndex={0} data-testid="chat-tool-result">{call.error ? (errorForModel(call.result) ?? call.error) : call.result}</pre>
              </>
            )}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

/** `‹ 2 / 3 ›` under the first message of a branch: step between the versions of this point in the conversation. */
function BranchNav({ info, disabled, onSwitch }: { info: BranchInfo; disabled: boolean; onSwitch: (key: string, index: number) => void }) {
  return (
    <span className="chat-branch" role="group" aria-label={`Version ${info.index + 1} of ${info.count}`} data-testid="chat-branch">
      <IconButton label="Previous version" size="sm" variant="ghost" disabled={disabled || info.index === 0} onClick={() => onSwitch(info.key, info.index - 1)}><ChevronLeft size={15} /></IconButton>
      <span className="chat-branch__n mp-num" aria-hidden>{info.index + 1} / {info.count}</span>
      <IconButton label="Next version" size="sm" variant="ghost" disabled={disabled || info.index >= info.count - 1} onClick={() => onSwitch(info.key, info.index + 1)}><ChevronRight size={15} /></IconButton>
    </span>
  );
}

/** Waiting for a slot: a lane of requests rolling toward the oven, yours in gold. */
function QueueIndicator({ position, from, connecting }: { position: number | null; from: number; connecting: boolean }) {
  const slots = Math.min(6, Math.max(from, position ?? 0, 1));
  const pos = position === null ? 0 : Math.min(position, slots);
  return (
    <div className="chat-queue" role="status" aria-live="polite" aria-atomic="true" aria-label={connecting || position === null ? 'Sending to the model' : `Waiting for a free slot, position ${position}`} data-testid="chat-queue" data-position={position ?? undefined}>
      <div className="chat-queue__lane" aria-hidden>
        <span className="chat-queue__oven"><Logo size={30} variant="bare" state="loading" title="" /></span>
        <span className="chat-queue__track">
          {Array.from({ length: slots }, (_, i) => {
            const n = i + 1;
            const state = connecting ? 'ahead' : n < pos ? 'ahead' : n === pos ? 'you' : 'gone';
            return <span key={n} className={clsx('chat-queue__dot', `chat-queue__dot--${state}`)} style={{ animationDelay: `${i * 0.14}s` }} />;
          })}
        </span>
      </div>
      <div className="chat-queue__text">
        {connecting || position === null ? (
          <span className="chat-shimmer">Sending to the model…</span>
        ) : (
          <>
            <strong>Waiting for a free slot · position <AnimatedNumber value={position} duration={300} /></strong>
            <span className="mp-muted">{position === 1 ? 'You are next. The answer starts as soon as a slot frees up.' : 'Every slot of this model is busy. Requests ahead of you finish first.'}</span>
          </>
        )}
      </div>
    </div>
  );
}

function LiveStats({ run }: { run: LiveRun }) {
  const [, setTick] = useState(0);
  useEffect(() => {
    const t = window.setInterval(() => setTick((n) => n + 1), 1000);
    return () => window.clearInterval(t);
  }, []);
  if (run.firstTokenAt === null) return null;
  const secs = Math.max(0, Math.round((Date.now() - run.firstTokenAt) / 1000));
  return (
    <div className="chat-live">
      <span className="chat-live__stats" aria-hidden>
        <span className="chat-live__icon"><IconTokens size={16} /></span>
        <span className="chat-live__rate mp-num">
          <AnimatedNumber value={run.rate ?? 0} duration={380} format={(v) => (v >= 100 ? Math.round(v).toString() : v.toFixed(1))} />
          <span className="chat-live__unit">tok/s</span>
        </span>
        <span className="chat-live__spark">
          <Sparkline data={run.rateHistory} version={run.rateVersion} height={20} width={72} color="var(--mp-violet)" area dot pulse min={0} />
        </span>
        <span className="chat-live__sep" />
        <span className="mp-num">{run.tokens.toLocaleString('en-US')} tokens</span>
        <span className="chat-live__sep" />
        <span className="mp-num">{secs} s</span>
      </span>
      <FollowToggle kind="answer" className="chat-live__follow" />
    </div>
  );
}

// ---------------------------------------------------------------- rows

interface RowCommon {
  disabled: boolean;
  onDelete: (id: string) => void;
  branch: BranchInfo | null;
  onSwitchBranch: (key: string, index: number) => void;
}

const UserRow = memo(function UserRow({ m, disabled, onDelete, onEdit, onPreview, branch, onSwitchBranch }: RowCommon & { m: ChatMsg; onEdit: (id: string, text: string) => void; onPreview: (a: ChatAttachment) => void }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(m.content);
  const ta = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const el = ta.current;
    if (!editing || !el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 320)}px`;
  }, [editing, draft]);
  useEffect(() => {
    if (editing) {
      const el = ta.current;
      el?.focus();
      el?.setSelectionRange(el.value.length, el.value.length);
    }
  }, [editing]);
  const save = () => {
    const text = draft.trim();
    if (!text && !(m.attachments?.length)) return;
    setEditing(false);
    onEdit(m.id, text);
  };
  return (
    <div className="chat-msg chat-msg--user" data-testid="chat-user">
      {m.attachments && m.attachments.length > 0 && (
        <div className="chat-msg__atts">
          {m.attachments.map((a) => <AttachmentChip key={a.id} a={a} onOpen={() => onPreview(a)} />)}
        </div>
      )}
      {editing ? (
        <div className="chat-edit">
          <textarea
            ref={ta} className="chat-edit__ta" value={draft} aria-label="Edit message" rows={1}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') { setEditing(false); setDraft(m.content); }
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); save(); }
            }}
          />
          <div className="chat-edit__foot">
            <span className="chat-edit__hint">The conversation continues from the new text. The earlier version stays as a branch.</span>
            <Button size="sm" variant="ghost" onClick={() => { setEditing(false); setDraft(m.content); }}>Cancel</Button>
            <Button size="sm" variant="primary" onClick={save} disabled={disabled}>Send again</Button>
          </div>
        </div>
      ) : (
        m.content && <div className="chat-bubble">{m.content}</div>
      )}
      {!editing && (
        <div className="chat-msg__actions">
          {branch && <BranchNav info={branch} disabled={disabled} onSwitch={onSwitchBranch} />}
          <CopyAction text={m.content} />
          <Tooltip content="Edit and send again">
            <IconButton label="Edit message" size="sm" variant="ghost" disabled={disabled} onClick={() => { setDraft(m.content); setEditing(true); }}><Pencil size={15} /></IconButton>
          </Tooltip>
          <Tooltip content="Delete">
            <IconButton label="Delete message" size="sm" variant="ghost" disabled={disabled} onClick={() => onDelete(m.id)}><Trash2 size={15} /></IconButton>
          </Tooltip>
        </div>
      )}
    </div>
  );
});

interface AssistantView {
  id: string;
  content: string;
  reasoning: string;
  toolCalls: readonly ChatToolCallRecord[];
  thinkingMs: number | null;
  error?: string;
  retryAt?: number;
}

/** Seconds left until `at` (epoch ms), ticking down; 0 once it has passed. */
function useCountdown(at: number | undefined): number {
  const left = (): number => (at === undefined ? 0 : Math.max(0, Math.ceil((at - Date.now()) / 1000)));
  const [secs, setSecs] = useState(left);
  useEffect(() => {
    setSecs(left());
    if (at === undefined || at <= Date.now()) return;
    const t = window.setInterval(() => {
      const n = left();
      setSecs(n);
      if (n === 0) window.clearInterval(t);
    }, 500);
    return () => window.clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [at]);
  return secs;
}

/** The failed-answer line. After a 429 the retry button waits out `Retry-After` and says how long is left. */
const kTokens = (n: number): string => (n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));

/** Where the chat was compacted: the model sees the summary instead of the messages above. Opens to show it. */
function SummaryDivider({ summary }: { summary: ChatSummary }) {
  const [open, setOpen] = useState(false);
  const what = `${summary.replaced} earlier ${summary.replaced === 1 ? 'message' : 'messages'}${summary.fromTokens ? ` (${kTokens(summary.fromTokens)} tokens of context)` : ''}`;
  return (
    <div className="chat-summary" data-testid="chat-summary">
      <button type="button" className="chat-summary__head" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        <ChevronsDownUp size={14} aria-hidden />
        <span>Compacted: {what} summarised{summary.tokens ? ` in ${kTokens(summary.tokens)} tokens` : ''}. The model sees the summary from here on.</span>
        <ChevronDown size={14} aria-hidden className={clsx('chat-summary__chev', open && 'chat-summary__chev--open')} />
      </button>
      {open && <div className="chat-summary__body selectable"><Markdown source={summary.text} /></div>}
    </div>
  );
}

function ErrorLine({ text, retryAt, disabled, onRetry }: { text: string; retryAt: number | undefined; disabled: boolean; onRetry: () => void }) {
  const wait = useCountdown(retryAt);
  return (
    <div className="chat-error" role="alert" data-testid="chat-error">
      <IconTile icon={TriangleAlert} tone="danger" size="sm" />
      <span>{text}{wait > 0 && <> <span className="chat-error__retry">Try again in {wait} s.</span></>}</span>
      <Button size="sm" variant="outline" icon={<RefreshCw size={14} />} disabled={disabled || wait > 0} onClick={onRetry}>{wait > 0 ? `Wait ${wait} s` : 'Try again'}</Button>
    </div>
  );
}

const AssistantRow = memo(function AssistantRow({
  m, run, modelLabel, showThinking, disabled, isLast, onDelete, onRegenerate, onBranch, branch, onSwitchBranch,
}: RowCommon & { m: ChatMsg | null; run: LiveRun | null; modelLabel: string; showThinking: boolean; isLast: boolean; onRegenerate: (id: string) => void; onBranch: (id: string) => void }) {
  const live = run !== null;
  const v: AssistantView = run
    ? { id: run.id, content: run.content, reasoning: run.reasoning, toolCalls: run.toolCalls, thinkingMs: run.thinkingMs }
    : { id: m?.id ?? '', content: m?.content ?? '', reasoning: m?.reasoning ?? '', toolCalls: m?.toolCalls ?? NO_TOOLS, thinkingMs: m?.stats?.thinkingMs ?? null, ...(m?.error ? { error: m.error } : {}), ...(m?.retryAt !== undefined ? { retryAt: m.retryAt } : {}) };
  const waiting = live && (run.phase === 'connecting' || run.phase === 'queued');
  const thinking = live && run.phase === 'thinking';
  const footer = m?.stats ? statsLine(m.stats, m.toolCalls?.length ?? 0) : [];
  return (
    <div className={clsx('chat-msg chat-msg--assistant', live && 'chat-msg--live')} data-testid="chat-answer" data-live={live || undefined} data-stopped={m?.stats?.stopped || undefined}>
      <div className={clsx('chat-avatar', live && 'chat-avatar--live')} aria-hidden>
        <Logo size={30} variant="bare" state={live ? 'loading' : isLast ? 'idle' : 'still'} title="" />
      </div>
      <div className="chat-msg__main">
        <div className="chat-msg__who">
          <span className="chat-msg__name">Moon-Pie</span>
          {modelLabel && <span className="chat-msg__model">{modelLabel}</span>}
        </div>
        {live && run.phase === 'compacting' && (
          <div className="chat-queue" role="status" aria-live="polite" data-testid="chat-compacting">
            <div className="chat-queue__text">
              <span className="chat-shimmer">Summarising older messages to make room…</span>
              <span className="mp-muted">{run.manualCompact ? 'Keeping the latest exchange and the full transcript.' : 'This chat reached 80% of its context. The answer starts right after.'}</span>
            </div>
          </div>
        )}
        {waiting && run && (run.content === '' && run.toolCalls.length === 0 || run.phase === 'queued') && <QueueIndicator position={run.queuePosition} from={run.queueFrom} connecting={run.phase === 'connecting'} />}
        {v.reasoning && <ThinkingBlock text={v.reasoning} live={thinking} ms={v.thinkingMs} autoOpen={showThinking} />}
        {/* Not a live region: a screen reader would read every token. The transcript announces the finished answer once. */}
        <div aria-busy={live || undefined} className="chat-msg__body" data-testid="chat-answer-text">
          {splitAroundTools(v, live, run?.runningCall ?? null)}
        </div>
        {live && <ChatApprovals />}
        {v.error && <ErrorLine text={v.error} retryAt={v.retryAt} disabled={disabled} onRetry={() => onRegenerate(v.id)} />}
        {live && run && !waiting && <LiveStats run={run} />}
        {!live && m && (
          <div className="chat-msg__foot">
            {footer.length > 0 && (
              <span className="chat-stats mp-num" data-testid="chat-stats">
                {footer.map((p, i) => <span key={i} className={clsx('chat-stats__part', (p === 'stopped' || p === 'hit the token limit') && 'chat-stats__part--warn')}>{p}</span>)}
              </span>
            )}
            <span className="chat-msg__actions">
              {branch && <BranchNav info={branch} disabled={disabled} onSwitch={onSwitchBranch} />}
              {m.content && <CopyAction text={m.content} label="Copy answer" />}
              {m.content && <ReadAloudAction text={m.content} />}
              <Tooltip content="Answer again. This answer stays as a version you can go back to.">
                <IconButton label="Regenerate answer" size="sm" variant="ghost" disabled={disabled} onClick={() => onRegenerate(m.id)}><RefreshCw size={15} /></IconButton>
              </Tooltip>
              <Tooltip content="Continue from here in a new chat">
                <IconButton label="Branch into a new chat" size="sm" variant="ghost" onClick={() => onBranch(m.id)}><GitBranch size={15} /></IconButton>
              </Tooltip>
              <Tooltip content="Delete">
                <IconButton label="Delete answer" size="sm" variant="ghost" disabled={disabled} onClick={() => onDelete(m.id)}><Trash2 size={15} /></IconButton>
              </Tooltip>
            </span>
          </div>
        )}
      </div>
    </div>
  );
});

function toolState(t: ChatToolCallRecord, live: boolean, runningCall: string | null, newest: boolean): ToolState {
  if (t.error) return t.result !== undefined && t.ms === undefined ? 'skipped' : 'failed';
  if (t.result !== undefined) return 'done';
  if (live && runningCall === t.id) return 'running';
  // Still being written by the model (its arguments stream in), or waiting its turn in this round.
  if (live && (newest || t.round !== undefined)) return 'writing';
  // A stored call without a result: the loop never ran it (tools were off, or the answer was stopped first).
  return 'skipped';
}

/** The answer with each tool card where the model made the call: lead-in text, card, then what it wrote with the result. */
function splitAroundTools(v: AssistantView, live: boolean, runningCall: string | null): ReactNode {
  if (v.toolCalls.length === 0) return v.content ? <Markdown source={v.content} streaming={live} className="chat-md" /> : null;
  const calls = v.toolCalls.map((t, i) => ({ t, i, at: Math.min(t.at ?? 0, v.content.length) })).sort((x, y) => x.at - y.at || x.i - y.i);
  const out: ReactNode[] = [];
  let pos = 0;
  calls.forEach((c, n) => {
    const before = v.content.slice(pos, c.at);
    if (before.trim()) out.push(<Markdown key={`t${n}`} source={before} className="chat-md" />);
    pos = c.at;
    out.push(<ToolCard key={c.t.id || `c${n}`} call={c.t} state={toolState(c.t, live, runningCall, n === calls.length - 1)} />);
  });
  const rest = v.content.slice(pos);
  if (rest.trim()) out.push(<Markdown key="rest" source={rest} streaming={live} className="chat-md" />);
  return out;
}

/** Plain words of an answer for a screen reader: no code fences, no markup. */
function spoken(text: string, limit = 500): string {
  const plain = text.replace(/```[\s\S]*?```/g, ' (code) ').replace(/[#*_`>|]/g, '').replace(/\s+/g, ' ').trim();
  return plain.length > limit ? `${plain.slice(0, limit)}… The full answer is in the conversation.` : plain;
}

/**
 * What a screen reader is told about the answer: once when it starts and once, with the text, when it is complete.
 * The streaming text itself is not a live region.
 */
function useAnnouncement(run: LiveRun | null, messages: readonly ChatMsg[]): string {
  const [text, setText] = useState('');
  const was = useRef<string | null>(null);
  const runId = run?.id ?? null;
  useEffect(() => {
    if (runId) {
      was.current = runId;
      setText('Moon-Pie is answering.');
      return;
    }
    if (was.current === null) return;
    const done = messages.find((m) => m.id === was.current);
    was.current = null;
    if (!done) setText('The answer was stopped.');
    else if (done.error) setText(''); // the error line is an alert of its own
    else if (!done.content.trim()) setText(done.stats?.stopped ? 'Answer stopped.' : 'Moon-Pie finished without writing an answer.');
    else setText(`${done.stats?.stopped ? 'Answer stopped.' : 'Moon-Pie answered:'} ${spoken(done.content)}`);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runId]);
  return text;
}

// ---------------------------------------------------------------- transcript

export interface TranscriptProps {
  convId: string;
  messages: readonly ChatMsg[];
  /** Other versions of points in this conversation (see `forkAt`). */
  forks?: Record<string, ChatFork> | undefined;
  run: LiveRun | null;
  busy: boolean;
  showThinking: boolean;
  modelLabel: (id: string | undefined) => string;
  onEdit: (id: string, text: string) => void;
  onRegenerate: (id: string) => void;
  onDelete: (id: string) => void;
  onRetry: () => void;
  onSwitchBranch: (key: string, index: number) => void;
  onBranch: (id: string) => void;
  bottomPad: number;
  /** The find bar (UI-F06). */
  find?: { open: boolean; focusKey: number; onClose: () => void };
}

/** What the find bar searches in each row: the text, the thinking, the attachments' names and the tool calls. */
export function chatFindEntries(messages: readonly ChatMsg[], run: LiveRun | null): FindEntry[] {
  const out: FindEntry[] = messages.map((m) => {
    const tools = (m.toolCalls ?? []).map((t) => t.name);
    const text = [m.content, m.reasoning ?? '', ...(m.attachments ?? []).map((a) => a.name), ...(m.toolCalls ?? []).map((t) => `${t.name} ${argsText(t.arguments)}`), m.error ?? ''].join('\n');
    return { id: m.id, role: m.role === 'user' ? 'user' : 'assistant', text, tools };
  });
  if (run && !messages.some((m) => m.id === run.id)) out.push({ id: run.id, role: 'assistant', text: `${run.content}\n${run.reasoning}`, tools: run.toolCalls.map((t) => t.name) });
  return out;
}

export function Transcript({ convId, messages, forks, run, busy, showThinking, modelLabel, onEdit, onRegenerate, onDelete, onRetry, onSwitchBranch, onBranch, bottomPad, find }: TranscriptProps) {
  const announcement = useAnnouncement(run, messages);
  const scroller = useRef<HTMLDivElement>(null);
  const stuck = useRef(true);
  const [away, setAway] = useState(false);
  const [preview, setPreview] = useState<ChatAttachment | null>(null);
  const reduce = useReducedMotionConfig();
  // "Auto-scroll" beside the live stats: off, the answer streams in without moving the view.
  const [followAnswer] = useFollow('answer');

  const toBottom = (smooth: boolean) => {
    const el = scroller.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: smooth && !reduce ? 'smooth' : 'auto' });
  };
  // New conversation: start at the end.
  useLayoutEffect(() => {
    stuck.current = true;
    setAway(false);
    toBottom(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [convId]);
  // Follow the stream while the reader is at the bottom (and has not turned auto-scroll off).
  useLayoutEffect(() => {
    if (stuck.current && followAnswer) toBottom(false);
  });
  const lastCount = useRef(messages.length);
  useEffect(() => {
    // The person just sent something: always go to it.
    if (messages.length > lastCount.current && messages[messages.length - 1]?.role === 'user') {
      stuck.current = true;
      setAway(false);
      toBottom(true);
    }
    lastCount.current = messages.length;
  });
  // Only the reader scrolling up lets go of the bottom. Scrolling we do ourselves (always downward) and content
  // growing under a smooth scroll must not, or the view would stop following the answer.
  const lastTop = useRef(0);
  const onScroll = () => {
    const el = scroller.current;
    if (!el) return;
    const gap = el.scrollHeight - el.scrollTop - el.clientHeight;
    const up = el.scrollTop < lastTop.current - 2;
    lastTop.current = el.scrollTop;
    if (gap < 56) stuck.current = true;
    else if (up) stuck.current = false;
    const isAway = !stuck.current;
    setAway((a) => (a === isAway ? a : isAway));
  };
  const last = messages[messages.length - 1];
  const needsRetry = !run && last?.role === 'user';
  // One keyed list: the live row keeps its key when it becomes a saved message, so it does not remount.
  const rows: { id: string; m: ChatMsg | null; run: LiveRun | null }[] = messages.map((m) => ({ id: m.id, m, run: null }));
  if (run && !messages.some((m) => m.id === run.id)) rows.push({ id: run.id, m: null, run });
  const enter = reduce ? { opacity: 0 } : { opacity: 0, y: 14, scale: 0.985 };
  // Stable per (messages, forks): memoised rows only re-render when their own branch position changes.
  const branches = useMemo(() => new Map(messages.map((m) => [m.id, branchInfo({ messages: messages as ChatMsg[], forks }, m.id)])), [messages, forks]);
  const branchOf = (id: string): BranchInfo | null => branches.get(id) ?? null;
  const findOpen = find?.open ?? false;
  const findEntries = useMemo(() => (findOpen ? chatFindEntries(messages, run) : []), [findOpen, messages, run]);

  return (
    <div className="chat-scrollwrap">
      <p className="mp-sr-only" role="status" aria-live="polite" aria-atomic="true" data-testid="chat-announce">{announcement}</p>
      {find && (
        <TranscriptFind
          className="chat-find" entries={findEntries} root={scroller} open={find.open} focusKey={find.focusKey} onClose={find.onClose} label="Find in this chat"
          onJump={() => { stuck.current = false; }}
        />
      )}
      <div className="chat-scroll" ref={scroller} onScroll={onScroll} style={{ paddingBottom: bottomPad }} tabIndex={0} role="region" aria-label="Conversation">
        <div className="chat-col" role="log" aria-live="off" aria-label="Messages">
          {rows.map((r, i) => (
            <motion.div key={r.id} data-find-id={r.id} className="chat-rowwrap" initial={enter} animate={{ opacity: 1, y: 0, scale: 1 }} transition={{ type: 'spring', stiffness: 360, damping: 32 }}>
              {r.m?.summary && <SummaryDivider summary={r.m.summary} />}
              {r.m?.role === 'user' ? (
                <UserRow m={r.m} disabled={busy} onDelete={onDelete} onEdit={onEdit} onPreview={setPreview} branch={branchOf(r.id)} onSwitchBranch={onSwitchBranch} />
              ) : (
                <AssistantRow
                  m={r.m} run={r.run} modelLabel={modelLabel(r.run?.model ?? r.m?.model)} showThinking={showThinking} disabled={busy || r.run !== null}
                  isLast={i === rows.length - 1} onDelete={onDelete} onRegenerate={onRegenerate} onBranch={onBranch}
                  branch={r.m ? branchOf(r.id) : null} onSwitchBranch={onSwitchBranch}
                />
              )}
            </motion.div>
          ))}
          {needsRetry && (
            <motion.div className="chat-retry" initial={{ opacity: 0 }} animate={{ opacity: 1 }}>
              <IconTile icon={MessageSquareDashed} tone="gold" size="sm" />
              <span>No answer to this message yet.</span>
              <Button size="sm" variant="outline" icon={<RefreshCw size={14} />} disabled={busy} onClick={onRetry}>Get an answer</Button>
            </motion.div>
          )}
        </div>
      </div>
      <AnimatePresence>
        {away && (
          <motion.button
            type="button" className="chat-jump" style={{ bottom: bottomPad + 4 }} onClick={() => { stuck.current = true; setAway(false); toBottom(true); }}
            initial={{ opacity: 0, y: 10, scale: 0.9 }} animate={{ opacity: 1, y: 0, scale: 1 }} exit={{ opacity: 0, y: 10, scale: 0.9 }} transition={{ type: 'spring', stiffness: 420, damping: 30 }}
          >
            <ArrowDown size={14} /> {run ? 'Jump to the answer' : 'Jump to latest'}
            {run && <span className="chat-jump__dot" />}
          </motion.button>
        )}
      </AnimatePresence>
      <AnimatePresence>
        {preview?.dataUrl && (
          <motion.div className="chat-lightbox" role="dialog" aria-modal="true" aria-label={preview.name} initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} onClick={() => setPreview(null)}
            tabIndex={-1} ref={(el) => el?.focus()} onKeyDown={(e) => { if (e.key === 'Escape') setPreview(null); }}>
            <motion.img src={preview.dataUrl} alt={preview.name} initial={{ scale: 0.94 }} animate={{ scale: 1 }} exit={{ scale: 0.96 }} />
            <span className="chat-lightbox__cap">{preview.name} · click anywhere to close</span>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

const NO_TOOLS: readonly ChatToolCallRecord[] = [];

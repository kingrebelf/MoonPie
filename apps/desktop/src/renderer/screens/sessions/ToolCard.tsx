import { memo, useEffect, useRef, useState, type ReactNode } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import {
  AlertTriangle,
  Bot,
  Brain,
  CalendarClock,
  Check,
  ChevronDown,
  ChevronRight,
  CircleDashed,
  CircleDot,
  CircleSlash,
  ClipboardList,
  FileDiff,
  FilePen,
  FileText,
  FolderSearch,
  Globe,
  HelpCircle,
  Keyboard,
  ListChecks,
  Loader2,
  MessageCircleQuestion,
  MonitorSmartphone,
  MousePointerClick,
  Plug,
  Search,
  Send,
  ShieldAlert,
  ShieldCheck,
  ShieldX,
  Sparkles,
  TerminalSquare,
  Wrench,
  X,
} from 'lucide-react';
import { Badge, Button, Dialog, Input, Textarea } from '@moonpie/ui';
import { CodeBlock, DiffView, Markdown, diffStats, parseDiff } from '@moonpie/ui/markdown';
import { formatDuration, formatTokens } from '@moonpie/ui/format';
import { MediaToolIcon, hasMediaToolIcon } from '@moonpie/ui/media';
import type { PermissionAnswer } from '../../../shared/api';
import type { ImageData, TodoItem } from '../../../shared/types';
import type { PermissionView, QuestionView, SubagentView, ToolItem, Transcript } from '../../../shared/transcript';
import { NotifyCard, ScheduleCard, notifyScheduleTitle } from './NotifyScheduleCards';
import { activityLine } from '../../../shared/transcript';
import { Popover } from '../../components/common';
import { MediaToolCard, isMediaToolCard } from './MediaCards';
import { pathOfToolItem } from '../../../shared/file-links';
import { useFileMenu } from './FileLinks';
import { BrowserBody, browserIcon } from './BrowserCard';
import { browserCallLabel } from '../../../shared/browser';
import { PlanCard } from './PlanCard';
import './plan.css';
import { checkpointOfTool } from '../../../shared/checkpoints';
import { RevertTurnButton } from './RevertTurn';
import { ProfileBadge } from '../../components/ProfileIcon';

export interface TranscriptActions {
  onPermission(requestId: string, answer: PermissionAnswer): void;
  onAnswer(requestId: string, answer: string | string[], cancelled?: boolean): void;
  /** Images a tool returned (screenshots, image files). */
  loadImages?(toolCallId: string): Promise<ImageData[]>;
  /** Render a nested transcript (sub-agents). Supplied by the transcript view to avoid a circular import. */
  renderTranscript(t: Transcript): ReactNode;
  /** The workspace is shown relative in paths. */
  cwd?: string;
  /** Session and workspace scopes are offered in "Always" only where they make sense. */
  offerWorkspaceRule?: boolean;
  readOnly?: boolean;
  /** The session's agent is working (no revert meanwhile). */
  busy?: boolean;
}

const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007]*(\u0007|\u001b\\)|\r(?!\n)/g;
export const stripAnsi = (s: string) => s.replace(ANSI, '');

function str(v: unknown): string {
  return typeof v === 'string' ? v : v === undefined || v === null ? '' : typeof v === 'number' || typeof v === 'boolean' ? String(v) : JSON.stringify(v);
}

function relPath(p: string, cwd?: string): string {
  if (!p) return '';
  if (cwd && (p === cwd || p.startsWith(`${cwd}/`) || p.startsWith(`${cwd}\\`))) return p.slice(cwd.length + 1) || '.';
  return p;
}

function langOf(path: string): string {
  const m = /\.([A-Za-z0-9]+)$/.exec(path);
  return m ? m[1]!.toLowerCase() : '';
}

/** `read` returns numbered lines (`  12<TAB>text`); strip the numbers and remember the first one. */
function unnumber(output: string): { code: string; start: number; note: string } {
  const lines = output.split('\n');
  let note = '';
  if (/^\[Showing lines /.test(lines[lines.length - 1] ?? '')) note = lines.pop()!;
  let start = 1;
  const code = lines
    .map((l, i) => {
      const m = /^\s*(\d+)\t(.*)$/.exec(l);
      if (!m) return l;
      if (i === 0) start = Number(m[1]);
      return m[2]!;
    })
    .join('\n');
  return { code, start, note };
}

const STATE_META: Record<ToolItem['state'], { label: string; tone: 'neutral' | 'ok' | 'warn' | 'danger' | 'accent' }> = {
  pending: { label: 'Waiting', tone: 'warn' },
  running: { label: 'Running', tone: 'accent' },
  ok: { label: 'Done', tone: 'ok' },
  error: { label: 'Failed', tone: 'danger' },
  denied: { label: 'Denied', tone: 'danger' },
  invalid_args: { label: 'Bad arguments', tone: 'warn' },
  unknown_tool: { label: 'Unknown tool', tone: 'warn' },
  aborted: { label: 'Stopped', tone: 'warn' },
  interrupted: { label: 'Interrupted', tone: 'warn' },
};

function toolIcon(name: string): ReactNode {
  const size = 15;
  if (name === 'bash' || name === 'bash_output' || name === 'kill_bash') return <TerminalSquare size={size} />;
  if (name === 'read') return <FileText size={size} />;
  if (name === 'write') return <FilePen size={size} />;
  if (name === 'edit' || name === 'multi_edit') return <FileDiff size={size} />;
  if (name === 'glob' || name === 'ls') return <FolderSearch size={size} />;
  if (name === 'grep') return <Search size={size} />;
  if (name === 'web_fetch') return <Globe size={size} />;
  if (name === 'web_search') return <Search size={size} />;
  if (name === 'todo_write') return <ListChecks size={size} />;
  if (name === 'memory') return <Brain size={size} />;
  if (name === 'skill') return <Sparkles size={size} />;
  if (name === 'agent' || name === 'batch') return <Bot size={size} />;
  if (name === 'ask_user') return <MessageCircleQuestion size={size} />;
  if (name === 'notify_me') return <Send size={size} />;
  if (name === 'schedule_task') return <CalendarClock size={size} />;
  if (name === 'exit_plan') return <ClipboardList size={size} />;
  if (name === 'computer') return <MousePointerClick size={size} />;
  if (name === 'browser') return <Globe size={size} />;
  if (name.startsWith('mcp__')) return <Plug size={size} />;
  if (hasMediaToolIcon(name)) return <MediaToolIcon name={name} size={size} />;
  return <Wrench size={size} />;
}

function title(tool: ToolItem, cwd?: string): { verb: string; target: string } {
  const a = tool.args;
  const path = relPath(str(a.path ?? a.file_path), cwd);
  switch (tool.name) {
    case 'bash':
      return { verb: a.run_in_background ? 'Start in background' : 'Run', target: str(a.command) };
    case 'bash_output':
      return { verb: 'Read output of', target: str(a.id ?? a.bash_id) };
    case 'kill_bash':
      return { verb: 'Stop process', target: str(a.id ?? a.bash_id) };
    case 'read':
      return { verb: 'Read', target: path + (a.offset ? `:${str(a.offset)}` : '') };
    case 'write':
      return { verb: tool.meta?.created === false ? 'Overwrite' : 'Write', target: path };
    case 'edit':
    case 'multi_edit':
      return { verb: 'Edit', target: path };
    case 'glob':
      return { verb: 'Find files', target: str(a.pattern) };
    case 'grep':
      return { verb: 'Search for', target: `/${str(a.pattern)}/${a.glob ? ` in ${str(a.glob)}` : path ? ` in ${path}` : ''}` };
    case 'ls':
      return { verb: 'List', target: path || '.' };
    case 'web_fetch':
      return { verb: 'Fetch', target: str(a.url) };
    case 'web_search':
      return { verb: 'Search the web', target: str(a.query) };
    case 'todo_write':
      return { verb: 'Update tasks', target: '' };
    case 'memory':
      return { verb: `Memory: ${str(a.action)}`, target: str(a.name) };
    case 'skill':
      return { verb: 'Load skill', target: str(a.name) };
    case 'agent':
      return { verb: 'Sub-agent', target: str(a.description ?? a.prompt).slice(0, 120) };
    case 'batch':
      return { verb: 'Sub-agents', target: Array.isArray(a.tasks) ? `${a.tasks.length} in parallel` : '' };
    case 'ask_user':
      return { verb: 'Question', target: str(a.question) };
    case 'exit_plan':
      return { verb: 'Plan', target: str(a.plan).split('\n').find((l) => l.trim())?.replace(/^\s*#+\s*/, '') ?? '' };
    case 'computer':
      return { verb: 'Computer', target: computerLabel(a) };
    case 'notify_me':
    case 'schedule_task':
      return notifyScheduleTitle(tool.name, a) ?? { verb: tool.name, target: '' };
    case 'browser':
      return { verb: a.action === 'open' ? 'Browse' : 'Browser', target: browserCallLabel(a) };
    default:
      if (tool.name.startsWith('mcp__')) {
        const [, server, ...rest] = tool.name.split('__');
        return { verb: server ?? 'MCP', target: rest.join('__') };
      }
      return { verb: tool.name, target: tool.summary.replace(new RegExp(`^${tool.name}:?\\s*`), '') };
  }
}

function computerLabel(a: Record<string, unknown>): string {
  const at = Array.isArray(a.coordinate) ? ` at ${a.coordinate.join(', ')}` : '';
  switch (a.action) {
    case 'screenshot':
      return 'Take a screenshot';
    case 'click':
      return `Click${at}`;
    case 'double_click':
      return `Double-click${at}`;
    case 'right_click':
      return `Right-click${at}`;
    case 'move':
      return `Move the pointer${at}`;
    case 'drag':
      return `Drag${at}${Array.isArray(a.end_coordinate) ? ` to ${a.end_coordinate.join(', ')}` : ''}`;
    case 'scroll':
      return `Scroll ${str(a.direction)}${a.amount ? ` ×${str(a.amount)}` : ''}${at}`;
    case 'type':
      return `Type "${str(a.text).slice(0, 60)}${str(a.text).length > 60 ? '…' : ''}"`;
    case 'key':
      return `Press ${str(a.key)}`;
    case 'wait':
      return `Wait ${str(a.duration_ms ?? '')} ms`;
    case 'cursor_position':
      return 'Read the pointer position';
    default:
      return str(a.action);
  }
}

/* ------------------------------------------------------------- permission */

function PermissionPrompt({ view, actions }: { view: PermissionView; actions: TranscriptActions }) {
  const r = view.request;
  const [menu, setMenu] = useState(false);
  const [denying, setDenying] = useState(false);
  const [feedback, setFeedback] = useState('');
  const [rule, setRule] = useState(r.suggestedRule ?? '');
  const first = useRef<HTMLButtonElement>(null);
  const send = (answer: PermissionAnswer) => actions.onPermission(r.requestId, answer);
  const canAlways = !!r.suggestedRule && !r.dangerous;

  if (view.decision !== null) {
    const allowed = view.decision !== 'deny';
    return (
      <div className="perm perm--done" data-decision={view.decision} data-testid="permission-resolved">
        {allowed ? <ShieldCheck size={14} /> : <ShieldX size={14} />}
        <span>
          {view.decision === 'allow_once' ? 'Approved once' : view.decision === 'allow_always' ? `Always allowed${view.rule ? `: ${view.rule}` : ''}${view.scope === 'persistent' ? ' (everywhere)' : ''}` : 'Denied'}
          {view.feedback ? ` · "${view.feedback}"` : ''}
        </span>
      </div>
    );
  }
  if (actions.readOnly) return null;

  return (
    <motion.div className={`perm${r.dangerous ? ' perm--danger' : ''}`} initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} data-testid="permission-prompt" data-tool={r.tool}>
      <div className="perm__head">
        {r.dangerous ? <ShieldAlert size={17} /> : <ShieldCheck size={17} />}
        <div className="grow">
          <div className="perm__title">{r.dangerous ? 'This looks dangerous. Allow it?' : 'Allow this?'}</div>
          <div className="perm__reason">{r.reason}</div>
        </div>
        <Badge tone={r.dangerous ? 'danger' : 'neutral'} size="sm">
          {r.risk}
        </Badge>
      </div>
      {denying ? (
        <div className="stack stack--tight">
          <Textarea rows={2} autoFocus value={feedback} onChange={(e) => setFeedback(e.target.value)} placeholder="Tell the agent what to do instead (optional)" data-testid="permission-feedback" onKeyDown={(e) => e.key === 'Enter' && (e.ctrlKey || e.metaKey) && send({ decision: 'deny', ...(feedback.trim() ? { feedback: feedback.trim() } : {}) })} />
          <div className="row row--end">
            <Button size="sm" onClick={() => setDenying(false)}>
              Back
            </Button>
            <Button size="sm" variant="danger" onClick={() => send({ decision: 'deny', ...(feedback.trim() ? { feedback: feedback.trim() } : {}) })} data-testid="permission-deny-send">
              Deny{feedback.trim() ? ' with this note' : ''}
            </Button>
          </div>
        </div>
      ) : (
        <div className="perm__actions">
          <Button ref={first} size="sm" variant="primary" icon={<Check size={15} />} onClick={() => send({ decision: 'allow_once' })} data-testid="permission-approve">
            Approve once
          </Button>
          {canAlways && (
            <span style={{ position: 'relative' }}>
              <Button size="sm" iconRight={<ChevronDown size={14} />} onClick={() => setMenu((v) => !v)} data-testid="permission-always">
                Always allow
              </Button>
              <Popover open={menu} onClose={() => setMenu(false)} side="top" style={{ width: 380 }} label="Always allow this pattern">
                <div className="popover__head">Always allow this pattern</div>
                <div style={{ padding: '2px 8px 8px' }}>
                  <Input className="mono" size="sm" value={rule} onChange={(e) => setRule(e.target.value)} spellCheck={false} aria-label="Rule" data-testid="permission-rule" />
                </div>
                <button type="button" className="popover__item" onClick={() => send({ decision: 'allow_always', scope: 'session', rule: rule.trim() || undefined })} data-testid="permission-always-session">
                  <span className="grow">
                    For this session
                    <small>Forgotten when the session ends.</small>
                  </span>
                </button>
                {actions.offerWorkspaceRule !== false && (
                  <button type="button" className="popover__item" onClick={() => send({ decision: 'allow_always', scope: 'workspace', rule: rule.trim() || undefined })} data-testid="permission-always-workspace">
                    <span className="grow">
                      In this workspace
                      <small>Saved for this folder, host or project.</small>
                    </span>
                  </button>
                )}
                <button type="button" className="popover__item" onClick={() => send({ decision: 'allow_always', scope: 'persistent', rule: rule.trim() || undefined })} data-testid="permission-always-global">
                  <span className="grow">
                    Everywhere
                    <small>Saved as a global rule.</small>
                  </span>
                </button>
              </Popover>
            </span>
          )}
          <Button size="sm" variant="ghost" icon={<X size={15} />} onClick={() => setDenying(true)} data-testid="permission-deny">
            Deny…
          </Button>
        </div>
      )}
    </motion.div>
  );
}

/* --------------------------------------------------------------- question */

function QuestionCard({ view, actions }: { view: QuestionView; actions: TranscriptActions }) {
  const [picked, setPicked] = useState<string[]>([]);
  const [text, setText] = useState('');
  if (view.answered) {
    return (
      <div className="ask ask--done">
        <div className="ask__q">
          <Markdown source={view.question} relativeLinks={false} />
        </div>
        <div className="ask__a">{view.cancelled ? <span className="muted">Dismissed without an answer.</span> : <strong>{Array.isArray(view.answer) ? view.answer.join(', ') : view.answer}</strong>}</div>
      </div>
    );
  }
  const submit = () => {
    const free = text.trim();
    const answer = view.allowMultiple ? [...picked, ...(free ? [free] : [])] : free || picked[0] || '';
    if (Array.isArray(answer) ? answer.length === 0 : !answer) return;
    actions.onAnswer(view.requestId, answer);
  };
  return (
    <motion.div className="ask" initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} data-testid="ask-user">
      <div className="ask__q">
        <Markdown source={view.question} relativeLinks={false} />
      </div>
      {view.options.length > 0 && (
        <div className="ask__options">
          {view.options.map((o) => {
            const on = picked.includes(o);
            return (
              <button
                key={o}
                type="button"
                className="ask__option"
                data-on={on}
                disabled={actions.readOnly}
                onClick={() => {
                  if (view.allowMultiple) setPicked((p) => (on ? p.filter((x) => x !== o) : [...p, o]));
                  else actions.onAnswer(view.requestId, o);
                }}
              >
                {view.allowMultiple && <span className="ask__box">{on && <Check size={12} strokeWidth={3} />}</span>}
                {o}
              </button>
            );
          })}
        </div>
      )}
      {!actions.readOnly && (
        <div className="row">
          <Input className="grow" value={text} onChange={(e) => setText(e.target.value)} placeholder={view.options.length ? 'Or write your own answer' : 'Your answer'} onKeyDown={(e) => e.key === 'Enter' && submit()} data-testid="ask-user-input" />
          <Button variant="primary" onClick={submit} data-testid="ask-user-send">
            Answer
          </Button>
          <Button variant="ghost" onClick={() => actions.onAnswer(view.requestId, '', true)}>
            Skip
          </Button>
        </div>
      )}
    </motion.div>
  );
}

/* ----------------------------------------------------------------- bodies */

function Collapsible({ children, max = 260 }: { children: ReactNode; max?: number }) {
  const ref = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [tall, setTall] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (el) setTall(el.scrollHeight > max + 24);
  });
  return (
    <div className="collapsible" data-open={open} data-tall={tall}>
      <div ref={ref} className="collapsible__body" style={!open && tall ? { maxHeight: max } : undefined}>
        {children}
      </div>
      {tall && (
        <button type="button" className="collapsible__more" onClick={() => setOpen((v) => !v)}>
          {open ? 'Show less' : 'Show all'}
        </button>
      )}
    </div>
  );
}

function Terminal({ tool }: { tool: ToolItem }) {
  const running = tool.state === 'running';
  const text = stripAnsi(running || !tool.output ? tool.live || tool.output : tool.output);
  const ref = useRef<HTMLPreElement>(null);
  useEffect(() => {
    if (running && ref.current) ref.current.scrollTop = ref.current.scrollHeight;
  }, [text, running]);
  const exit = tool.meta?.exitCode;
  return (
    <div className="term" data-testid="bash-card">
      <div className="term__cmd">
        <span className="term__prompt">$</span>
        <span className="selectable">{str(tool.args.command)}</span>
      </div>
      {(text || running) && (
        <pre ref={ref} className="term__out selectable" data-testid="bash-output">
          {text}
          {running && <span className="term__caret" />}
        </pre>
      )}
      {!running && tool.state !== 'pending' && (
        <div className="term__foot">
          {typeof exit === 'number' ? (
            <span className="term__exit" data-ok={exit === 0} data-testid="bash-exit">
              exit {exit}
            </span>
          ) : tool.meta?.backgroundId ? (
            <span className="term__exit" data-ok>
              background {str(tool.meta.backgroundId)}
            </span>
          ) : tool.meta?.timedOut ? (
            <span className="term__exit" data-ok={false}>
              timed out
            </span>
          ) : null}
          {tool.durationMs !== null && <span>{formatDuration(tool.durationMs)}</span>}
        </div>
      )}
    </div>
  );
}

/** Drop the file header of a unified diff (Index, ===, ---, +++): the card already names the file. */
export function diffBody(diff: string): string {
  return diff
    .split('\n')
    .filter((l) => !/^(Index: |={10,}|--- |\+\+\+ |\\ No newline)/.test(l))
    .join('\n');
}

function DiffBody({ tool, cwd }: { tool: ToolItem; cwd?: string }) {
  const diff = typeof tool.meta?.diff === 'string' ? diffBody(tool.meta.diff) : '';
  const path = relPath(str(tool.meta?.path ?? tool.args.path), cwd);
  if (diff) return <DiffView diff={diff} filename={path} maxHeight={420} />;
  // Not applied yet (waiting for approval) or failed: show what was asked for.
  if (tool.name === 'write') return <CodeBlock code={str(tool.args.content)} language={langOf(path)} filename={path} maxHeight={320} />;
  if (tool.name === 'edit') {
    const before = str(tool.args.old_string);
    const after = str(tool.args.new_string);
    const fake = `@@ -1 +1 @@\n${before.split('\n').map((l) => `-${l}`).join('\n')}\n${after.split('\n').map((l) => `+${l}`).join('\n')}`;
    return <DiffView diff={fake} filename={path} maxHeight={320} />;
  }
  return tool.output ? <pre className="codebox">{tool.output}</pre> : null;
}

function TodoList({ todos }: { todos: TodoItem[] }) {
  return (
    <ul className="todos">
      {todos.map((t) => (
        <li key={t.id} data-status={t.status}>
          {t.status === 'completed' ? <Check size={14} strokeWidth={3} /> : t.status === 'in_progress' ? <CircleDot size={14} /> : <CircleDashed size={14} />}
          <span>{t.content}</span>
        </li>
      ))}
    </ul>
  );
}
export { TodoList };

function Screenshots({ tool, actions }: { tool: ToolItem; actions: TranscriptActions }) {
  const [images, setImages] = useState<ImageData[] | null>(null);
  const [zoom, setZoom] = useState<ImageData | null>(null);
  const wanted = tool.imageCount > 0 && !!actions.loadImages;
  useEffect(() => {
    if (!wanted) return;
    let live = true;
    actions.loadImages!(tool.id).then(
      (list) => live && setImages(list),
      () => live && setImages([]),
    );
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tool.id, wanted]);
  if (!wanted) return null;
  return (
    <>
      <div className="shots">
        {images === null ? (
          <div className="shots__ph" />
        ) : (
          images.map((img, i) => (
            <button key={i} type="button" className="shots__img" onClick={() => setZoom(img)} title="Enlarge">
              <img src={`data:${img.mimeType};base64,${img.data}`} alt="Screenshot returned by the tool" data-testid="tool-image" />
            </button>
          ))
        )}
      </div>
      <Dialog open={zoom !== null} onClose={() => setZoom(null)} title="Screenshot" width={1100}>
        {zoom && <img src={`data:${zoom.mimeType};base64,${zoom.data}`} alt="Screenshot" style={{ width: '100%', borderRadius: 8 }} />}
      </Dialog>
    </>
  );
}

function SubagentCard({ sub, actions }: { sub: SubagentView; actions: TranscriptActions }) {
  const [open, setOpen] = useState(false);
  const t = sub.transcript;
  const line = sub.done ? (sub.ok ? 'Finished' : `Stopped${sub.status ? ` (${sub.status})` : ''}`) : activityLine(t) || 'Working';
  return (
    <div className="subagent" data-open={open} data-state={sub.done ? (sub.ok ? 'ok' : 'error') : 'running'} data-testid="subagent-card">
      <button type="button" className="subagent__head" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
        {open ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
        <span className="subagent__avatar">{sub.done ? sub.ok ? <Check size={13} strokeWidth={3} /> : <CircleSlash size={13} /> : <Loader2 size={13} className="spin" />}</span>
        <span className="grow truncate">
          <strong>{sub.description || 'Sub-agent'}</strong>
          {sub.profile && <ProfileBadge name={sub.profile} model={sub.model} />}
          <span className="muted"> · {line}</span>
        </span>
        <span className="muted tiny mp-num">
          {t.turn > 0 ? `${t.turn} turn${t.turn === 1 ? '' : 's'}` : ''}
          {sub.usage ? ` · ${formatTokens(sub.usage.totalTokens)} tok` : ''}
          {sub.durationMs ? ` · ${formatDuration(sub.durationMs)}` : ''}
        </span>
      </button>
      <AnimatePresence initial={false}>
        {open && (
          <motion.div className="subagent__body" initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.2 }}>
            <div className="subagent__prompt selectable">{sub.prompt}</div>
            {actions.renderTranscript(t)}
            {sub.report && (
              <div className="subagent__report">
                <div className="mp-eyebrow">Report</div>
                <Markdown source={sub.report} relativeLinks={false} />
              </div>
            )}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

function Body({ tool, actions }: { tool: ToolItem; actions: TranscriptActions }) {
  const cwd = actions.cwd;
  switch (tool.name) {
    case 'bash':
      return <Terminal tool={tool} />;
    case 'bash_output':
    case 'kill_bash':
      return tool.output ? <pre className="term__out selectable">{stripAnsi(tool.output)}</pre> : null;
    case 'edit':
    case 'multi_edit':
    case 'write': {
      // Undo for the agent's file edits (docs/AGENT-UNDO.md): the whole turn this change belongs to.
      const checkpoint = actions.readOnly ? null : checkpointOfTool(tool);
      return (
        <>
          <DiffBody tool={tool} cwd={cwd} />
          {checkpoint && <RevertTurnButton turnId={checkpoint} busy={!!actions.busy} variant="card" />}
        </>
      );
    }
    case 'read': {
      if (tool.imageCount > 0) return <Screenshots tool={tool} actions={actions} />;
      if (!tool.output) return null;
      if (tool.state !== 'ok') return <pre className="codebox">{tool.output}</pre>;
      const { code, note } = unnumber(tool.output);
      const path = relPath(str(tool.meta?.path ?? tool.args.path), cwd);
      return (
        <>
          <CodeBlock code={code} language={langOf(path)} filename={path} maxHeight={280} />
          {note && <div className="muted tiny">{note.replace(/^\[|\]$/g, '')}</div>}
        </>
      );
    }
    case 'glob':
    case 'grep':
    case 'ls':
      return tool.output ? (
        <Collapsible max={200}>
          <pre className="codebox codebox--flat" data-testid="search-results">
            {tool.output}
          </pre>
        </Collapsible>
      ) : null;
    case 'web_search': {
      const results = Array.isArray(tool.meta?.results) ? (tool.meta!.results as { title?: string; url?: string; snippet?: string }[]) : [];
      if (results.length === 0) return tool.output ? <pre className="codebox">{tool.output}</pre> : null;
      return (
        <ol className="results">
          {results.slice(0, 8).map((r, i) => (
            <li key={i}>
              <a href={r.url} target="_blank" rel="noreferrer">
                {r.title || r.url}
              </a>
              <span className="results__url">{r.url}</span>
              {r.snippet && <p>{r.snippet}</p>}
            </li>
          ))}
        </ol>
      );
    }
    case 'web_fetch': {
      const m = tool.meta ?? {};
      return (
        <div className="stack stack--tight">
          {typeof m.status === 'number' && (
            <div className="row tiny muted">
              <Badge tone={m.status < 400 ? 'ok' : 'danger'} size="sm">
                HTTP {m.status}
              </Badge>
              <span>{str(m.contentType)}</span>
              {typeof m.bytes === 'number' && <span>{Math.round(m.bytes / 1024)} KB</span>}
              {m.truncated ? <span>shortened</span> : null}
            </div>
          )}
          {tool.output && (
            <Collapsible max={180}>
              <div className="fetch__text selectable">{tool.output}</div>
            </Collapsible>
          )}
        </div>
      );
    }
    case 'todo_write': {
      const todos = Array.isArray(tool.meta?.todos) ? (tool.meta!.todos as TodoItem[]) : Array.isArray(tool.args.todos) ? (tool.args.todos as TodoItem[]).map((t, i) => ({ ...t, id: t.id ?? String(i) })) : [];
      return todos.length ? <TodoList todos={todos} /> : null;
    }
    case 'agent':
    case 'batch':
      return (
        <div className="stack stack--tight">
          {tool.subagents.map((s) => (
            <SubagentCard key={s.id} sub={s} actions={actions} />
          ))}
          {tool.subagents.length === 0 && tool.output && (
            <Collapsible>
              <Markdown source={tool.output} relativeLinks={false} />
            </Collapsible>
          )}
        </div>
      );
    case 'ask_user':
      return null;
    case 'notify_me':
      return <NotifyCard args={tool.args} output={tool.output} />;
    case 'schedule_task':
      return <ScheduleCard args={tool.args} output={tool.output} />;
    case 'computer':
      return (
        <div className="stack stack--tight">
          <Screenshots tool={tool} actions={actions} />
          {tool.output && tool.state !== 'ok' && <pre className="codebox">{tool.output}</pre>}
        </div>
      );
    case 'browser':
      return (
        <BrowserBody
          tool={tool}
          screenshots={<Screenshots tool={tool} actions={actions} />}
          output={
            tool.output ? (
              <Collapsible max={160}>
                <pre className="codebox codebox--flat">{tool.output}</pre>
              </Collapsible>
            ) : null
          }
        />
      );
    case 'skill':
    case 'memory':
      return tool.output ? (
        <Collapsible max={140}>
          <div className="fetch__text selectable">{tool.output}</div>
        </Collapsible>
      ) : null;
    default:
      return (
        <div className="stack stack--tight">
          {Object.keys(tool.args).length > 0 && <CodeBlock code={JSON.stringify(tool.args, null, 2)} language="json" maxHeight={160} />}
          {tool.output && (
            <Collapsible max={200}>
              <pre className="codebox codebox--flat">{tool.output}</pre>
            </Collapsible>
          )}
          <Screenshots tool={tool} actions={actions} />
        </div>
      );
  }
}

/** Tools whose body is worth showing without a click. */
function opensByDefault(tool: ToolItem): boolean {
  if (tool.state === 'running' || tool.state === 'pending') return true;
  if (tool.state !== 'ok') return true;
  return ['bash', 'edit', 'multi_edit', 'write', 'todo_write', 'agent', 'batch', 'computer', 'web_search', 'notify_me', 'schedule_task', 'browser'].includes(tool.name);
}

export const ToolCard = memo(function ToolCard({ tool, actions }: { tool: ToolItem; actions: TranscriptActions }) {
  const [open, setOpen] = useState<boolean | null>(null);
  // Right-click on a Read / Write / Edit card: the file's menu (Open, Show in folder, Copy path...).
  const fileMenu = useFileMenu(pathOfToolItem(tool));
  // Media tools (generate_image, image_to_3d, ...): progress while the server works, then the result viewers.
  if (isMediaToolCard(tool)) return <MediaToolCard tool={tool} actions={actions} />;
  const isOpen = open ?? opensByDefault(tool);
  const meta = STATE_META[tool.state];
  const { verb, target } = title(tool, actions.cwd);
  const waitingPermission = tool.permission !== null && tool.permission.decision === null;
  const stats = typeof tool.meta?.diff === 'string' ? diffStats(parseDiff(tool.meta.diff)) : null;
  const count = typeof tool.meta?.count === 'number' ? tool.meta.count : null;

  if (tool.name === 'exit_plan' && tool.question) {
    const question = tool.question;
    return (
      <div className="toolcard toolcard--ask" data-tool="exit_plan">
        <div className="toolcard__head toolcard__head--static">
          <span className="toolcard__icon" data-tone="accent">
            <ClipboardList size={15} />
          </span>
          <span className="toolcard__verb">{question.answered ? 'Plan' : 'Plan for your approval'}</span>
        </div>
        <div className="toolcard__body">
          <PlanCard view={question} {...(actions.readOnly ? { readOnly: true } : {})} onAnswer={(answer, cancelled) => actions.onAnswer(question.requestId, answer, cancelled)} />
        </div>
      </div>
    );
  }

  if (tool.name === 'ask_user' && tool.question) {
    return (
      <div className="toolcard toolcard--ask" data-tool="ask_user">
        <div className="toolcard__head toolcard__head--static">
          <span className="toolcard__icon" data-tone="gold">
            <HelpCircle size={15} />
          </span>
          <span className="toolcard__verb">The agent has a question</span>
        </div>
        <div className="toolcard__body">
          <QuestionCard view={tool.question} actions={actions} />
        </div>
      </div>
    );
  }

  return (
    <div className="toolcard" data-tool={tool.name} data-state={tool.state} data-waiting={waitingPermission || undefined} data-testid="tool-card" onContextMenu={fileMenu}>
      <button type="button" className="toolcard__head" onClick={() => setOpen(!isOpen)} aria-expanded={isOpen}>
        <span className="toolcard__icon" data-tone={meta.tone}>
          {tool.name === 'computer' && tool.args.action === 'type' ? <Keyboard size={15} /> : tool.name === 'computer' && tool.args.action === 'screenshot' ? <MonitorSmartphone size={15} /> : tool.name === 'browser' ? browserIcon(tool.args.action) : toolIcon(tool.name)}
        </span>
        <span className="toolcard__verb">{verb}</span>
        {target && <span className="toolcard__target mono truncate">{target}</span>}
        <span className="toolcard__meta">
          {stats && (
            <span className="mp-num">
              <span style={{ color: 'var(--mp-ok)' }}>+{stats.added}</span> <span style={{ color: 'var(--mp-danger)' }}>−{stats.removed}</span>
            </span>
          )}
          {count !== null && <span className="mp-num">{count} {count === 1 ? 'result' : 'results'}</span>}
          {tool.state === 'running' ? (
            <Loader2 size={14} className="spin" />
          ) : waitingPermission ? (
            <Badge tone="gold" size="sm" dot pulse>
              Needs approval
            </Badge>
          ) : tool.state !== 'ok' ? (
            <Badge tone={meta.tone} size="sm">
              {tool.state === 'error' && tool.name === 'bash' && typeof tool.meta?.exitCode === 'number' ? `exit ${tool.meta.exitCode}` : meta.label}
            </Badge>
          ) : tool.durationMs !== null && tool.durationMs >= 1000 ? (
            <span className="mp-num">{formatDuration(tool.durationMs)}</span>
          ) : (
            <Check size={14} style={{ color: 'var(--mp-ok)' }} />
          )}
          {isOpen ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
        </span>
      </button>
      {(isOpen || waitingPermission) && (
        <div className="toolcard__body">
          {isOpen && <Body tool={tool} actions={actions} />}
          {isOpen && tool.reviewed?.decision === 'allow' && !tool.permission && (
            <div className="perm perm--done" data-decision="reviewer_allow" data-testid="permission-reviewed">
              <ShieldCheck size={14} />
              <span>Auto mode reviewer let this run: {tool.reviewed.reason}</span>
            </div>
          )}
          {tool.permission && <PermissionPrompt view={tool.permission} actions={actions} />}
          {tool.state === 'denied' && tool.output && !tool.permission && (
            <div className="perm perm--done" data-decision="deny">
              <AlertTriangle size={14} />
              <span>{tool.output}</span>
            </div>
          )}
        </div>
      )}
    </div>
  );
});

/** Transcript building blocks: tool-call cards (one look per tool), thinking blocks, permission prompts, questions. */
import { memo, useRef, useState, type ReactNode } from 'react';
import { FollowToggle, useFollow, useFollowBox } from '@moonpie/ui/follow';
import clsx from 'clsx';
import { AnimatePresence, motion } from 'motion/react';
import {
  Ban, Bot, Check, ChevronDown, CircleHelp, ClipboardList, Clock3, FilePen, FilePlus2, FileSearch, FileText, FolderTree, Globe, ListChecks, MessageCircleQuestion, OctagonX,
  Search, ShieldAlert, Sparkles, ShieldCheck, ShieldQuestion, SquareTerminal, TriangleAlert, Wrench, X,
} from 'lucide-react';
import { Badge, Button, Checkbox, IconShield, IconThinking, Input, Spinner, Textarea, formatDuration, useDraft } from '@moonpie/ui';
import { CodeBlock, DiffView, Markdown } from '@moonpie/ui/markdown';
import type { AgentPermissionRequest, AgentQuestion, PermissionAnswer, QuestionAnswer } from '../../api';
import { projectPath, shownStatus, type ToolItem, type ToolStatus } from './lib/reduce';
import { extOf } from './shared';
import { ToolMedia } from './MediaParts';
import { MEDIA_TOOL_LABEL, MediaToolIcon } from '@moonpie/ui/media';
import { NOTIFY_SCHEDULE_TOOLS, NotifyPreview, ScheduleDraftPreview } from './NotifyScheduleParts';
import { PlanToolBody } from './PlanCard';
import { RevertTurnButton } from './RevertTurn';
import { checkpointOfTool } from './lib/checkpoints';
import { permissionRisk, riskOf, type RiskLevel } from './lib/waiting';

const TOOLS: Record<string, { label: string; icon: ReactNode; kind: string }> = {
  read: { label: 'Read', icon: <FileText size={15} />, kind: 'read' },
  ls: { label: 'List', icon: <FolderTree size={15} />, kind: 'read' },
  glob: { label: 'Find files', icon: <FileSearch size={15} />, kind: 'read' },
  grep: { label: 'Search', icon: <Search size={15} />, kind: 'read' },
  edit: { label: 'Edit', icon: <FilePen size={15} />, kind: 'edit' },
  multi_edit: { label: 'Edit', icon: <FilePen size={15} />, kind: 'edit' },
  write: { label: 'Write', icon: <FilePlus2 size={15} />, kind: 'edit' },
  bash: { label: 'Bash', icon: <SquareTerminal size={15} />, kind: 'bash' },
  bash_output: { label: 'Bash output', icon: <SquareTerminal size={15} />, kind: 'bash' },
  kill_bash: { label: 'Stop command', icon: <OctagonX size={15} />, kind: 'bash' },
  todo_write: { label: 'Plan', icon: <ListChecks size={15} />, kind: 'plan' },
  ask_user: { label: 'Question', icon: <MessageCircleQuestion size={15} />, kind: 'ask' },
  exit_plan: { label: 'Plan for approval', icon: <ClipboardList size={15} />, kind: 'ask' },
  agent: { label: 'Sub-agent', icon: <Bot size={15} />, kind: 'agent' },
  batch: { label: 'Sub-agents', icon: <Bot size={15} />, kind: 'agent' },
  web_search: { label: 'Web search', icon: <Globe size={15} />, kind: 'web' },
  web_fetch: { label: 'Fetch', icon: <Globe size={15} />, kind: 'web' },
  ...NOTIFY_SCHEDULE_TOOLS,
};
export function toolMeta(name: string): { label: string; icon: ReactNode; kind: string } {
  const media = MEDIA_TOOL_LABEL[name];
  if (!TOOLS[name] && media) return { label: media, icon: <MediaToolIcon name={name} size={15} />, kind: 'media' };
  return TOOLS[name] ?? { label: name.replace(/^mcp__/, '').replace(/_/g, ' '), icon: <Wrench size={15} />, kind: 'other' };
}

const str = (v: unknown): string => (typeof v === 'string' ? v : v == null ? '' : JSON.stringify(v));

/** The harness writes diffs with an `Index:` header and absolute sandbox paths; show them relative to the project. */
function cleanDiff(diff: string): string {
  return diff
    .split('\n')
    .filter((line) => !line.startsWith('Index: ') && !/^={20,}$/.test(line) && !line.startsWith('--- ') && !line.startsWith('+++ '))
    .join('\n');
}

function diffStat(diff: string | null): { add: number; del: number } | null {
  if (!diff) return null;
  let add = 0;
  let del = 0;
  for (const line of diff.split('\n')) {
    if (line.startsWith('+++') || line.startsWith('---')) continue;
    if (line.startsWith('+')) add++;
    else if (line.startsWith('-')) del++;
  }
  return { add, del };
}

/** A before/after view for an edit whose diff the server did not send (calls read back from the transcript). */
function editAsDiff(path: string, args: Record<string, unknown>): string | null {
  const pairs: { before: string; after: string }[] = [];
  if (typeof args['old_string'] === 'string' || typeof args['new_string'] === 'string') pairs.push({ before: str(args['old_string']), after: str(args['new_string']) });
  for (const e of Array.isArray(args['edits']) ? args['edits'] : []) {
    if (e && typeof e === 'object') pairs.push({ before: str((e as Record<string, unknown>)['old_string']), after: str((e as Record<string, unknown>)['new_string']) });
  }
  if (pairs.length === 0) return null;
  const body = pairs.map(({ before, after }) => {
    const minus = before === '' ? [] : before.split('\n').map((l) => `-${l}`);
    const plus = after === '' ? [] : after.split('\n').map((l) => `+${l}`);
    return [`@@ -1,${minus.length} +1,${plus.length} @@`, ...minus, ...plus].join('\n');
  });
  return body.join('\n');
}

function Terminal({ command, output, running, exitCode }: { command: string; output: string | null; running: boolean; exitCode: number | null }) {
  return (
    <div className="ag-term" role="group" aria-label="Terminal">
      <div className="ag-term__bar" aria-hidden><i /><i /><i /><span>bash</span>{exitCode !== null && exitCode !== 0 && <b className="ag-term__exit">exit {exitCode}</b>}</div>
      <pre className="ag-term__body">
        <span className="ag-term__prompt">$ </span>
        <span className="ag-term__cmd">{command}</span>
        {'\n'}
        {output ? <span className="ag-term__out">{output}</span> : null}
        {running ? <span className="ag-term__cursor" /> : output === '' ? <span className="ag-term__out ag-term__none">(no output)</span> : null}
      </pre>
    </div>
  );
}

function ToolBody({ tool, status }: { tool: ToolItem; status: ToolStatus }) {
  const { name, args, output } = tool;
  const path = projectPath(str(args['path']));
  const running = status === 'running';
  if (status === 'denied') {
    return (
      <div className="mp-col ag-tool__generic">
        <p className="ag-tool__plain">You denied this call{tool.decision?.feedback ? <>: <em>{tool.decision.feedback}</em></> : '.'} The agent was told and carries on without it.</p>
        {name === 'bash' && <Terminal command={str(args['command'])} output={null} running={false} exitCode={null} />}
      </div>
    );
  }
  if (name === 'bash') return <Terminal command={str(args['command'])} output={output ?? (tool.live || null)} running={running} exitCode={tool.exitCode} />;
  if (name === 'edit' || name === 'multi_edit' || name === 'write') {
    const diff = tool.diff ? cleanDiff(tool.diff) : name === 'write' ? null : editAsDiff(path, args);
    return (
      <div className="mp-col ag-tool__generic">
        {diff ? <DiffView diff={diff} filename={path} maxHeight={380} /> : typeof args['content'] === 'string' ? <CodeBlock code={args['content']} language={extOf(path) || 'text'} filename={path} showLineNumbers maxHeight={320} /> : null}
        {status === 'error' && output && <pre className="ag-tool__output ag-tool__output--error">{output}</pre>}
        {checkpointOfTool(tool) && <RevertTurnButton turnId={checkpointOfTool(tool)!} variant="card" />}
      </div>
    );
  }
  if (name === 'read' && output != null && status !== 'error') return <CodeBlock code={output} language={extOf(path) || 'text'} filename={path} maxHeight={320} />;
  if (name === 'todo_write' && Array.isArray(args['todos'])) {
    return (
      <ul className="ag-filelist">
        {args['todos'].map((t, i) => {
          const todo = (t ?? {}) as Record<string, unknown>;
          return <li key={i}>{todo['status'] === 'completed' ? <Check size={13} aria-hidden /> : <Clock3 size={13} aria-hidden />} <span>{str(todo['content'])}</span></li>;
        })}
      </ul>
    );
  }
  if (name === 'exit_plan') {
    const q = tool.question;
    return <PlanToolBody plan={q?.question || str(args['plan'])} answer={q?.answer ?? null} cancelled={q?.cancelled ?? false} output={output ?? null} />;
  }
  if (name === 'ask_user') {
    const q = tool.question;
    const answer = q?.answer;
    return (
      <div className="mp-col ag-tool__generic">
        <p className="ag-tool__plain"><strong>{q?.question || str(args['question'])}</strong></p>
        {q?.cancelled ? <p className="ag-tool__plain">Skipped without an answer.</p> : answer != null ? <p className="ag-tool__plain">Answer: {Array.isArray(answer) ? answer.join(', ') : answer}</p> : output ? <p className="ag-tool__plain">{output}</p> : <p className="ag-tool__plain">Waiting for an answer.</p>}
      </div>
    );
  }
  if (name === 'notify_me') return <NotifyPreview args={args} output={output} />;
  if (name === 'schedule_task') return <ScheduleDraftPreview args={args} output={output} />;
  if (tool.subagent) {
    const sub = tool.subagent;
    return (
      <div className="mp-col ag-tool__generic">
        <p className="ag-tool__plain">
          <strong>{sub.description || 'Sub-agent'}</strong>
          {subagentProfileArg(args) && (
            <> <Badge size="sm" tone="accent" icon={<Bot size={11} />} title="Sub-agent profile (docs/AGENT-PROFILES.md)">{subagentProfileArg(args)}</Badge></>
          )}
          {sub.status === 'running' ? <> · {sub.activity || 'working'}</> : <> · {sub.status === 'ok' ? 'finished' : 'failed'}{sub.durationMs !== null ? ` in ${formatDuration(sub.durationMs)}` : ''}</>}
          {sub.toolCalls > 0 ? ` · ${sub.toolCalls} tool ${sub.toolCalls === 1 ? 'call' : 'calls'}` : ''}
        </p>
        {typeof args['prompt'] === 'string' && <pre className="ag-tool__output">{args['prompt']}</pre>}
        {(sub.report ?? output) && <div className="ag-text"><Markdown source={sub.report ?? output ?? ''} relativeLinks={false} /></div>}
      </div>
    );
  }
  const hasArgs = Object.keys(args).length > 0;
  return (
    <div className="mp-col ag-tool__generic">
      {hasArgs && <CodeBlock code={JSON.stringify(args, null, 2)} language="json" filename="arguments" maxHeight={220} />}
      {output != null && output !== '' && <pre className={clsx('ag-tool__output', status === 'error' && 'ag-tool__output--error')}>{output}</pre>}
      {output == null && tool.live !== '' && <pre className="ag-tool__output">{tool.live}</pre>}
      {output == null && tool.live === '' && <p className="ag-tool__plain">{status === 'aborted' ? 'Stopped before it produced a result.' : 'No output yet.'}</p>}
      {output === '' && <p className="ag-tool__plain">Finished with no output.</p>}
    </div>
  );
}

const OUTCOME_LABEL: Record<string, string> = { invalid_args: 'Bad arguments', unknown_tool: 'Unknown tool', error: 'Failed' };

export const ToolCard = memo(function ToolCard({ tool, busy, defaultOpen }: { tool: ToolItem; busy: boolean; defaultOpen?: boolean }) {
  const [open, setOpen] = useState<boolean | null>(null);
  const status = shownStatus(tool, busy);
  // Commands show their output while they run; everything else stays folded until asked.
  const shown = open ?? (defaultOpen || (tool.name === 'bash' && status === 'running' && tool.live !== ''));
  const meta = toolMeta(tool.name);
  const stat = diffStat(tool.diff);
  // The label already says "Write" or "Bash": do not repeat it in the summary line.
  const plain = projectPath(tool.summary.replace(/^(Run|Ask): /, ''));
  const summary = plain.toLowerCase().startsWith(`${meta.label.toLowerCase()} `) ? plain.slice(meta.label.length + 1) : plain;
  return (
    <div className={clsx('ag-tool', `ag-tool--${meta.kind}`, `is-${status === 'awaiting' ? 'pending' : status === 'aborted' ? 'denied' : status}`, shown && 'is-open')} data-testid="agents-tool" data-tool={tool.name} data-status={status}>
      <button type="button" className="ag-tool__head" aria-expanded={shown} onClick={() => setOpen(!shown)}>
        <span className="ag-tool__icon" aria-hidden>{meta.icon}</span>
        <span className="ag-tool__name">{meta.label}</span>
        <span className="ag-tool__summary mp-mono mp-truncate" title={tool.summary}>{summary}</span>
        {stat && (
          <span className="ag-tool__stat mp-num" role="img" aria-label={`${stat.add} lines added, ${stat.del} removed`}>
            <b className="ag-add">+{stat.add}</b> <b className="ag-del">−{stat.del}</b>
          </span>
        )}
        {tool.decision?.decision === 'allow_always' && tool.decision.rule && (
          <span className="ag-tool__rule mp-mono" title={`You allowed ${tool.decision.rule} ${tool.decision.scope === 'persistent' ? 'for good' : 'for this session'}`}><ShieldCheck size={11} aria-hidden /> {tool.decision.rule}</span>
        )}
        <span className="ag-tool__status mp-num" aria-live="polite">
          {status === 'running' && <><Spinner size={13} /> <span className="ag-tool__statetext">{tool.subagent?.status === 'running' && tool.subagent.activity ? tool.subagent.activity : 'Running'}</span></>}
          {status === 'pending' && <><Clock3 size={13} aria-hidden /> <span className="ag-tool__statetext">Up next</span></>}
          {status === 'awaiting' && <><Clock3 size={13} aria-hidden /> <span className="ag-tool__statetext">{tool.name === 'ask_user' ? 'Waiting for your answer' : tool.name === 'exit_plan' ? 'Waiting for your approval' : 'Needs approval'}</span></>}
          {status === 'ok' && (
            <>
              <motion.span className="ag-tool__tick" initial={{ scale: 0.3, opacity: 0 }} animate={{ scale: 1, opacity: 1 }} transition={{ type: 'spring', stiffness: 520, damping: 20 }}><Check size={12} strokeWidth={3} aria-hidden /></motion.span>
              <span>{tool.durationMs != null ? formatDuration(tool.durationMs) : 'Done'}</span>
            </>
          )}
          {status === 'error' && <><X size={13} aria-hidden /> <span>{OUTCOME_LABEL[tool.outcome ?? 'error'] ?? 'Failed'}{tool.exitCode ? ` · exit ${tool.exitCode}` : ''}</span></>}
          {status === 'denied' && <><Ban size={13} aria-hidden /> <span>Denied</span></>}
          {status === 'aborted' && <><Ban size={13} aria-hidden /> <span>Stopped</span></>}
        </span>
        <ChevronDown size={15} className="ag-tool__chev" aria-hidden />
      </button>
      {status === 'running' && <span className="ag-tool__progress" aria-hidden />}
      <ToolMedia tool={tool} status={status} />
      <AnimatePresence initial={false}>
        {shown && (
          <motion.div className="ag-tool__bodywrap" initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.24, ease: [0.22, 1, 0.36, 1] }}>
            <div className="ag-tool__body"><ToolBody tool={tool} status={status} /></div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
});

export const ThinkingBlock = memo(function ThinkingBlock({ text, durationMs, live }: { text: string; durationMs: number | null; live: boolean }) {
  const [open, setOpen] = useState<boolean | null>(null);
  const shown = open ?? live;
  // A box of its own that keeps the newest thinking in view as it streams, unless "Auto-scroll" is unticked.
  const body = useRef<HTMLDivElement>(null);
  const [follow] = useFollow('thinking');
  const { onScroll } = useFollowBox(body, `${text.length}:${shown}`, live && shown, follow);
  return (
    <div className={clsx('ag-think', live && 'is-live', shown && 'is-open')}>
      <button type="button" className="ag-think__head" aria-expanded={shown} onClick={() => setOpen(!shown)}>
        <IconThinking size={16} className="ag-think__icon" />
        <span className={clsx('ag-think__label', live && 'ag-shimmer-text')}>{live ? 'Thinking' : durationMs != null && durationMs >= 1000 ? `Thought for ${formatDuration(durationMs)}` : 'Thought'}</span>
        {!shown && <span className="ag-think__peek mp-truncate">{text}</span>}
        <ChevronDown size={14} className="ag-think__chev" aria-hidden />
      </button>
      <AnimatePresence initial={false}>
        {shown && (
          <motion.div className="ag-think__bodywrap" initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.22 }}>
            {live && <div className="ag-think__tools"><FollowToggle kind="thinking" /></div>}
            <div className="ag-think__body" ref={body} onScroll={onScroll} tabIndex={0} role="region" aria-label="Thinking"><Markdown source={text} streaming={live} /></div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
});

// ---------------------------------------------------------------- permission prompt

const RISK_ICON: Record<RiskLevel, ReactNode> = { low: <ShieldCheck size={14} />, medium: <ShieldQuestion size={14} />, high: <ShieldAlert size={14} /> };
export { riskOf };

export type PermissionChoice = 'allow_once' | 'allow_always' | 'deny';

function RequestPreview({ request }: { request: AgentPermissionRequest }) {
  const args = request.args;
  const path = projectPath(str(args['path']));
  if (request.tool === 'write' && typeof args['content'] === 'string') return <CodeBlock code={args['content']} language={extOf(path) || 'text'} filename={path} showLineNumbers maxHeight={220} />;
  if (request.tool === 'edit' || request.tool === 'multi_edit') {
    const diff = editAsDiff(path, args);
    if (diff) return <DiffView diff={diff} filename={path} maxHeight={220} />;
  }
  if (request.tool === 'notify_me') return <NotifyPreview args={args} />;
  if (request.tool === 'schedule_task') return <ScheduleDraftPreview args={args} />;
  return null;
}

export function PermissionCard({ request, busy, onAnswer, canAnswer, readOnlyReason, cardRef }: {
  request: AgentPermissionRequest;
  busy: PermissionChoice | null;
  onAnswer: (answer: PermissionAnswer) => void;
  canAnswer: boolean;
  readOnlyReason?: string;
  cardRef?: (el: HTMLDivElement | null) => void;
}) {
  const meta = toolMeta(request.tool);
  // A schedule is not a command: say what it really does (it runs later, by itself).
  const risk = permissionRisk(request);
  const [denying, setDenying] = useState(false);
  const [feedback, setFeedback] = useState('');
  const [persistent, setPersistent] = useState(false);
  const rule = request.suggested_rule;
  const isBash = request.tool === 'bash';
  return (
    <motion.div
      ref={cardRef}
      className={clsx('ag-perm', `ag-perm--${risk.level}`)}
      role="group"
      aria-label={`The agent asks for permission: ${request.summary}`}
      data-testid="agents-permission"
      data-tool={request.tool}
      data-request={request.id}
      layout
      initial={{ opacity: 0, y: 18, scale: 0.97 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      exit={{ opacity: 0, scale: 0.96, transition: { duration: 0.16 } }}
      transition={{ type: 'spring', stiffness: 380, damping: 26 }}
    >
      <span className="ag-perm__glow" aria-hidden />
      <div className="ag-perm__head">
        <span className="ag-perm__shield" aria-hidden><IconShield size={24} /></span>
        <div className="mp-grow">
          <div className="ag-perm__title">The agent is waiting for you</div>
          <div className="ag-perm__sub">It wants to {isBash ? 'run a command' : `use ${meta.label.toLowerCase()}`} and will not continue until you answer.</div>
        </div>
        <span className={clsx('ag-risk', `ag-risk--${risk.level}`)}>{request.dangerous ? <TriangleAlert size={14} /> : RISK_ICON[risk.level]} {risk.label}</span>
      </div>
      <div className="ag-perm__what">
        <span className="ag-perm__tool" aria-hidden>{meta.icon}</span>
        <code className="ag-perm__cmd">{isBash && <span className="ag-term__prompt">$ </span>}{isBash ? str(request.args['command']) || request.summary : projectPath(request.summary)}</code>
      </div>
      <RequestPreview request={request} />
      <p className="ag-perm__risk">
        <strong>Why it asks:</strong> {projectPath(request.reason) || 'This action needs your approval in the current permission mode.'}
        {request.dangerous && <> <strong>This matched the danger list. Read it carefully.</strong></>}
      </p>
      {canAnswer ? (
        denying ? (
          <form
            className="ag-perm__deny"
            onSubmit={(e) => {
              e.preventDefault();
              onAnswer({ decision: 'deny', ...(feedback.trim() ? { feedback: feedback.trim() } : {}) });
            }}
          >
            <Input autoFocus value={feedback} onChange={(e) => setFeedback(e.target.value)} placeholder="Tell the agent what to do instead (optional)" aria-label="Feedback for the agent" maxLength={4000} />
            <Button type="submit" variant="danger" icon={<Ban size={15} />} loading={busy === 'deny'} disabled={busy != null}>Deny</Button>
            <Button type="button" variant="ghost" disabled={busy != null} onClick={() => setDenying(false)}>Back</Button>
          </form>
        ) : (
          <>
            <div className="ag-perm__actions">
              <Button variant="primary" icon={<Check size={15} />} loading={busy === 'allow_once'} disabled={busy != null} onClick={() => onAnswer({ decision: 'allow_once' })}>Allow once</Button>
              {rule && (
                <Button
                  variant="outline"
                  icon={<ShieldCheck size={15} />}
                  loading={busy === 'allow_always'}
                  disabled={busy != null}
                  onClick={() => onAnswer({ decision: 'allow_always', scope: persistent ? 'persistent' : 'session', rule })}
                >
                  Always allow
                </Button>
              )}
              <span className="mp-grow" />
              <Button variant="danger" icon={<Ban size={15} />} disabled={busy != null} onClick={() => setDenying(true)}>Deny…</Button>
            </div>
            {rule ? (
              <div className="ag-perm__rule">
                <span>"Always allow" adds the rule <code className="mp-mono">{rule}</code>: matching calls stop asking</span>
                <Checkbox checked={persistent} onChange={setPersistent} label="in every session of mine, not only this one" />
              </div>
            ) : (
              <p className="ag-perm__rule">There is no safe rule for this call, so it can only be allowed once.</p>
            )}
          </>
        )
      ) : (
        <p className="ag-perm__readonly"><CircleHelp size={14} aria-hidden /> <span>{readOnlyReason ?? 'Only the person who started this session can answer.'}</span></p>
      )}
    </motion.div>
  );
}

// ---------------------------------------------------------------- question from the agent (ask_user)

export function QuestionCard({ question, busy, onAnswer, canAnswer, readOnlyReason, cardRef }: {
  question: AgentQuestion;
  busy: boolean;
  onAnswer: (answer: QuestionAnswer) => void;
  canAnswer: boolean;
  readOnlyReason?: string;
  cardRef?: (el: HTMLDivElement | null) => void;
}) {
  // Kept per question (sessionStorage): a half-typed answer survives a look at a worker tab or a reload.
  const [answerDraft, setAnswerDraft] = useDraft<{ picked: string[]; text: string }>(`agent-question:${question.id}`, { picked: [], text: '' });
  const { picked, text } = answerDraft;
  const setPicked = (fn: (cur: string[]) => string[]): void => setAnswerDraft((d) => ({ ...d, picked: fn(d.picked) }));
  const setText = (value: string): void => setAnswerDraft((d) => ({ ...d, text: value }));
  const toggle = (option: string): void => {
    if (question.allow_multiple) setPicked((cur) => (cur.includes(option) ? cur.filter((o) => o !== option) : [...cur, option]));
    else setPicked((cur) => (cur[0] === option ? [] : [option]));
  };
  const extra = text.trim();
  const ready = picked.length > 0 || extra !== '';
  const send = (): void => {
    if (!ready) return;
    const all = extra ? [...picked, extra] : picked;
    onAnswer({ answer: question.allow_multiple ? all : all.join('\n') });
  };
  return (
    <motion.div
      ref={cardRef}
      className="ag-perm ag-perm--low ag-ask"
      role="group"
      aria-label={`The agent asks: ${question.question}`}
      data-testid="agents-question"
      data-question={question.id}
      layout
      initial={{ opacity: 0, y: 18, scale: 0.97 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      exit={{ opacity: 0, scale: 0.96, transition: { duration: 0.16 } }}
    >
      <span className="ag-perm__glow" aria-hidden />
      <div className="ag-perm__head">
        <span className="ag-perm__shield" aria-hidden><MessageCircleQuestion size={22} /></span>
        <div className="mp-grow">
          <div className="ag-perm__title">The agent has a question</div>
          <div className="ag-perm__sub">It waits until you answer or skip.</div>
        </div>
        {question.allow_multiple && <Badge size="sm">Pick any number</Badge>}
      </div>
      <div className="ag-ask__question"><Markdown source={question.question} /></div>
      {canAnswer ? (
        <form
          className="mp-col ag-ask__form"
          onSubmit={(e) => {
            e.preventDefault();
            send();
          }}
        >
          {question.options.length > 0 && (
            <div className="ag-ask__options" role={question.allow_multiple ? 'group' : 'radiogroup'} aria-label="Suggested answers">
              {question.options.map((option) => {
                const on = picked.includes(option);
                return (
                  <button key={option} type="button" role={question.allow_multiple ? 'checkbox' : 'radio'} aria-checked={on} className={clsx('ag-ask__option', on && 'is-on')} onClick={() => toggle(option)}>
                    <span className="ag-ask__mark" aria-hidden>{on && <Check size={12} strokeWidth={3} />}</span>
                    {option}
                  </button>
                );
              })}
            </div>
          )}
          <Textarea rows={2} value={text} onChange={(e) => setText(e.target.value)} placeholder={question.options.length > 0 ? 'Or write your own answer' : 'Your answer'} aria-label="Your answer" maxLength={2000} />
          <div className="ag-perm__actions">
            <Button type="submit" variant="primary" icon={<Check size={15} />} loading={busy} disabled={!ready || busy}>Send answer</Button>
            <span className="mp-grow" />
            <Button type="button" variant="ghost" disabled={busy} title="The agent is told you gave no answer and decides for itself" onClick={() => onAnswer({ answer: '', cancelled: true })}>Skip</Button>
          </div>
        </form>
      ) : (
        <>
          {question.options.length > 0 && <ul className="ag-filelist">{question.options.map((o) => <li key={o}>{o}</li>)}</ul>}
          <p className="ag-perm__readonly"><CircleHelp size={14} aria-hidden /> <span>{readOnlyReason ?? 'Only the person who started this session can answer.'}</span></p>
        </>
      )}
    </motion.div>
  );
}

/** Profile named in an `agent` call; the model may use one of the tool's aliases (subagent_type, agent_type, role, type). */
function subagentProfileArg(args: Record<string, unknown>): string | null {
  for (const key of ['profile', 'subagent_type', 'agent_type', 'role', 'type']) {
    const v = args[key];
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return null;
}

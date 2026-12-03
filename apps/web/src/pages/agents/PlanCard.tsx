/** Plan mode (docs/PLAN-MODE.md): the approval card for a plan the agent presented with `exit_plan`. */
import { motion } from 'motion/react';
import { CircleHelp, ClipboardList, Hand, MessageSquareText, Pencil, Play, RotateCcw, ShieldCheck, X } from 'lucide-react';
import { Badge, Button, Textarea, useDraft } from '@moonpie/ui';
import { Markdown } from '@moonpie/ui/markdown';
import { MAX_PLAN_CHARS, PERMISSION_MODE_RANK, formatPlanAnswer, parsePlanAnswer, type AgentPermissionMode, type AgentQuestion, type PlanExecutionMode, type QuestionAnswer } from '../../api';
import './plan.css';

/** Modes the approval offers, limited by the highest mode this credential may use. */
export function planModes(max: AgentPermissionMode | undefined): PlanExecutionMode[] {
  const cap = PERMISSION_MODE_RANK[max ?? 'bypass'];
  return (['auto', 'ask'] as const).filter((m) => PERMISSION_MODE_RANK[m] <= cap);
}

/** True for a pending question that is really a plan waiting for approval. */
export const isPlanQuestion = (q: Pick<AgentQuestion, 'kind'>): boolean => q.kind === 'plan';

export function PlanApprovalCard({ question, busy, onAnswer, canAnswer, readOnlyReason, maxMode, cardRef }: {
  question: AgentQuestion;
  busy: boolean;
  onAnswer: (answer: QuestionAnswer) => void;
  canAnswer: boolean;
  readOnlyReason?: string;
  /** `policy.max_mode`: approving never offers a higher mode. */
  maxMode?: AgentPermissionMode;
  cardRef?: (el: HTMLDivElement | null) => void;
}) {
  // Kept per plan (sessionStorage): edits and feedback survive a look at a worker tab or a reload.
  const [work, setWork] = useDraft(`agent-plan:${question.id}`, { editing: false, draft: question.question, revising: false, feedback: '' });
  const { editing, draft, revising, feedback } = work;
  const setEditing = (editing: boolean): void => setWork((w) => ({ ...w, editing }));
  const setDraft = (draft: string): void => setWork((w) => ({ ...w, draft }));
  const setRevising = (revising: boolean): void => setWork((w) => ({ ...w, revising }));
  const setFeedback = (feedback: string): void => setWork((w) => ({ ...w, feedback }));
  const modes = planModes(maxMode);
  const edited = editing && draft.trim() !== question.question.trim() ? draft : null;
  const approve = (mode: PlanExecutionMode): void => onAnswer({ answer: formatPlanAnswer({ decision: 'approve', mode, editedPlan: edited }) });
  const steps = question.question.split('\n').filter((l) => /^\s*(\d+[.)]|[-*])\s+/.test(l)).length;

  return (
    <motion.div
      ref={cardRef}
      className="ag-perm ag-plan"
      role="group"
      aria-label="The agent presents a plan for your approval"
      data-testid="agents-plan"
      data-question={question.id}
      layout
      initial={{ opacity: 0, y: 18, scale: 0.97 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      exit={{ opacity: 0, scale: 0.96, transition: { duration: 0.16 } }}
    >
      <span className="ag-perm__glow" aria-hidden />
      <div className="ag-perm__head">
        <span className="ag-perm__shield" aria-hidden><ClipboardList size={22} /></span>
        <div className="mp-grow">
          <div className="ag-perm__title">The plan is ready</div>
          <div className="ag-perm__sub">Nothing has been changed yet. Approve it to let the agent carry it out, or ask for changes.</div>
        </div>
        {steps > 0 && <Badge size="sm">{steps} {steps === 1 ? 'step' : 'steps'}</Badge>}
      </div>

      {editing ? (
        <Textarea rows={12} value={draft} onChange={(e) => setDraft(e.target.value)} aria-label="Edit the plan" maxLength={MAX_PLAN_CHARS} className="ag-plan__editor" />
      ) : (
        <div className="ag-plan__body"><Markdown source={question.question} /></div>
      )}

      {canAnswer ? (
        <div className="mp-col ag-plan__controls">
          {revising ? (
            <form
              className="mp-col ag-plan__revise"
              onSubmit={(e) => {
                e.preventDefault();
                onAnswer({ answer: formatPlanAnswer({ decision: 'revise', feedback }) });
              }}
            >
              <Textarea rows={3} value={feedback} onChange={(e) => setFeedback(e.target.value)} placeholder="What should change? For example: also update the tests, keep the old API" aria-label="What should change" maxLength={4000} autoFocus />
              <div className="ag-perm__actions">
                <Button type="submit" variant="primary" icon={<MessageSquareText size={15} />} loading={busy} disabled={busy || !feedback.trim()}>Send feedback</Button>
                <Button type="button" variant="ghost" icon={<X size={15} />} disabled={busy} onClick={() => setRevising(false)}>Back</Button>
              </div>
            </form>
          ) : (
            <>
              <div className="ag-plan__modes" role="group" aria-label="Approve and run">
                {modes.includes('auto') && (
                  <Button variant="primary" icon={<Play size={15} />} loading={busy} disabled={busy} onClick={() => approve('auto')} title="Edits inside the project and safe commands run without asking">
                    {edited ? 'Run my version (auto)' : 'Approve and run'}
                  </Button>
                )}
                {modes.includes('ask') && (
                  <Button variant={modes.includes('auto') ? 'outline' : 'primary'} icon={<Hand size={15} />} disabled={busy} onClick={() => approve('ask')} title="Every edit and command waits for your approval">
                    {edited ? 'Run my version, ask first' : 'Approve, ask before changes'}
                  </Button>
                )}
              </div>
              <div className="ag-perm__actions">
                <Button variant="ghost" icon={editing ? <RotateCcw size={15} /> : <Pencil size={15} />} disabled={busy} onClick={() => { if (editing) setDraft(question.question); setEditing(!editing); }}>
                  {editing ? 'Undo edits' : 'Edit plan'}
                </Button>
                <Button variant="ghost" icon={<MessageSquareText size={15} />} disabled={busy} onClick={() => setRevising(true)}>Ask for changes</Button>
                <span className="mp-grow" />
                <Button variant="ghost" icon={<X size={15} />} disabled={busy} title="The agent stays in plan mode and waits for your next message" onClick={() => onAnswer({ answer: '', cancelled: true })}>Not now</Button>
              </div>
              {modes.length === 0 && <p className="ag-perm__readonly"><CircleHelp size={14} aria-hidden /> <span>Your account may only plan: the owner caps it at plan mode.</span></p>}
              <p className="ag-plan__hint"><ShieldCheck size={13} aria-hidden /> Approving leaves plan mode; you can switch the mode again from the session menu.</p>
            </>
          )}
        </div>
      ) : (
        <p className="ag-perm__readonly"><CircleHelp size={14} aria-hidden /> <span>{readOnlyReason ?? 'Only the person who started this session can approve the plan.'}</span></p>
      )}
    </motion.div>
  );
}

/** The `exit_plan` tool card body, once the plan was answered (or while it waits). */
export function PlanToolBody({ plan, answer, cancelled, output }: { plan: string; answer: string | string[] | null; cancelled: boolean; output: string | null }) {
  const decision = answer != null || cancelled ? parsePlanAnswer(answer ?? '', cancelled) : null;
  return (
    <div className="mp-col ag-tool__generic">
      <div className="ag-plan__body ag-plan__body--done"><Markdown source={plan} /></div>
      {decision?.decision === 'approve' && <p className="ag-tool__plain ag-plan__verdict is-ok"><Play size={13} aria-hidden /> Approved to run in {decision.mode === 'auto' ? 'Auto' : 'Ask first'} mode{decision.editedPlan ? ', with your edits' : ''}.</p>}
      {decision?.decision === 'revise' && <p className="ag-tool__plain ag-plan__verdict"><MessageSquareText size={13} aria-hidden /> You asked for changes{decision.feedback ? `: ${decision.feedback}` : '.'}</p>}
      {decision?.decision === 'dismissed' && <p className="ag-tool__plain ag-plan__verdict"><X size={13} aria-hidden /> Closed without approving.</p>}
      {!decision && output && <p className="ag-tool__plain">{output}</p>}
      {!decision && !output && <p className="ag-tool__plain">Waiting for your approval.</p>}
    </div>
  );
}

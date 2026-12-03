import { useState } from 'react';
import { motion } from 'motion/react';
import { ClipboardList, Hand, MessageSquareText, Pencil, Play, RotateCcw, ShieldCheck, X } from 'lucide-react';
import { Badge, Button, Decor, IconTile, Textarea } from '@moonpie/ui';
import { Markdown } from '@moonpie/ui/markdown';
import { MAX_PLAN_CHARS, formatPlanAnswer, parsePlanAnswer, type PlanExecutionMode } from '@moonpie/shared';
import type { QuestionView } from '../../../shared/transcript';

/**
 * Plan mode (docs/PLAN-MODE.md): the approval card for a plan the agent presented with `exit_plan`. Approve it to run
 * in Auto or Ask (optionally after editing it), ask for changes, or close it. The answer goes through the ordinary
 * question channel (`sessions.answer`) in the format of `formatPlanAnswer`.
 */
export function PlanCard({ view, readOnly, onAnswer }: { view: QuestionView; readOnly?: boolean; onAnswer: (answer: string, cancelled?: boolean) => void }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(view.question);
  const [revising, setRevising] = useState(false);
  const [feedback, setFeedback] = useState('');
  const steps = view.question.split('\n').filter((l) => /^\s*(\d+[.)]|[-*])\s+/.test(l)).length;

  if (view.answered) {
    const d = parsePlanAnswer(view.answer ?? '', view.cancelled);
    return (
      <div className="plancard plancard--done" data-testid="plan-card-done">
        <div className="plancard__plan"><Markdown source={d.decision === 'approve' && d.editedPlan ? d.editedPlan : view.question} relativeLinks={false} /></div>
        <div className="plancard__verdict" data-tone={d.decision === 'approve' ? 'ok' : 'neutral'}>
          {d.decision === 'approve' && <><IconTile icon={Play} tone="ok" size="xs" round /> Approved to run in {d.mode === 'auto' ? 'Auto' : 'Ask'} mode{d.editedPlan ? ', with your edits' : ''}.</>}
          {d.decision === 'revise' && <><IconTile icon={MessageSquareText} tone="gold" size="xs" round /> You asked for changes{d.feedback ? `: ${d.feedback}` : '.'}</>}
          {d.decision === 'dismissed' && <><IconTile icon={X} tone="neutral" size="xs" round /> Closed without approving. The session stays in plan mode.</>}
        </div>
      </div>
    );
  }

  const edited = editing && draft.trim() !== view.question.trim() ? draft : null;
  const approve = (mode: PlanExecutionMode) => onAnswer(formatPlanAnswer({ decision: 'approve', mode, editedPlan: edited }));
  return (
    <motion.div className="plancard mp-decor-host" initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} data-testid="plan-card">
      <div className="plancard__head">
        <IconTile icon={ClipboardList} tone="violet" size="lg" variant="solid" />
        <div className="grow">
          <strong>The plan is ready</strong>
          <div className="muted small">Nothing has been changed yet. Approve to let the agent carry it out.</div>
        </div>
        {steps > 0 && <Badge tone="accent">{steps} {steps === 1 ? 'step' : 'steps'}</Badge>}
      </div>
      <Decor variant="orbit" placement="top-right" size={150} opacity={0.35} />
      {editing ? (
        <Textarea rows={12} value={draft} onChange={(e) => setDraft(e.target.value)} maxLength={MAX_PLAN_CHARS} aria-label="Edit the plan" className="plancard__editor" data-testid="plan-edit" />
      ) : (
        <div className="plancard__plan"><Markdown source={view.question} relativeLinks={false} /></div>
      )}
      {!readOnly && (revising ? (
        <div className="stack">
          <Textarea rows={3} value={feedback} onChange={(e) => setFeedback(e.target.value)} placeholder="What should change? For example: also update the tests" aria-label="What should change" autoFocus />
          <div className="row">
            <Button variant="primary" icon={<MessageSquareText size={15} />} disabled={!feedback.trim()} onClick={() => onAnswer(formatPlanAnswer({ decision: 'revise', feedback }))} data-testid="plan-revise-send">Send feedback</Button>
            <Button variant="ghost" onClick={() => setRevising(false)}>Back</Button>
          </div>
        </div>
      ) : (
        <>
          <div className="row plancard__actions">
            <Button variant="primary" icon={<Play size={15} />} onClick={() => approve('auto')} title="Edits inside the workspace and safe commands run without asking" data-testid="plan-approve-auto">
              {edited ? 'Run my version (Auto)' : 'Approve and run'}
            </Button>
            <Button icon={<Hand size={15} />} onClick={() => approve('ask')} title="Every edit and command waits for your approval" data-testid="plan-approve-ask">
              {edited ? 'Run my version, ask first' : 'Approve, ask before changes'}
            </Button>
          </div>
          <div className="row plancard__actions">
            <Button variant="ghost" icon={editing ? <RotateCcw size={15} /> : <Pencil size={15} />} onClick={() => { if (editing) setDraft(view.question); setEditing(!editing); }}>
              {editing ? 'Undo edits' : 'Edit plan'}
            </Button>
            <Button variant="ghost" icon={<MessageSquareText size={15} />} onClick={() => setRevising(true)}>Ask for changes</Button>
            <span className="grow" />
            <Button variant="ghost" icon={<X size={15} />} title="The agent stays in plan mode and waits for your next message" onClick={() => onAnswer('', true)}>Not now</Button>
          </div>
          <div className="muted small row"><ShieldCheck size={13} /> Approving leaves plan mode; change the mode again from the mode menu at any time.</div>
        </>
      ))}
    </motion.div>
  );
}

/** A form that builds itself: the customer's message decides which fields appear and how they are filled in. */
import type { ReactNode } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import clsx from 'clsx';
import { AlertTriangle, Calendar, Camera, CircleHelp, Hash, MessageSquare, PackageOpen, Siren, Wrench } from 'lucide-react';
import { choiceOf, missing, MissingNote, pc, scoreOf, Why, yesOf, type DemoProps } from './common';

const NEEDS = ['kind', 'order', 'damage', 'refund', 'urgency'] as const;
const KIND: Record<string, { title: string; icon: ReactNode; button: string }> = {
  return: { title: 'Return a product', icon: <PackageOpen size={18} />, button: 'Start the return' },
  repair: { title: 'Repair request', icon: <Wrench size={18} />, button: 'Book the repair' },
  question: { title: 'Ask about a product', icon: <CircleHelp size={18} />, button: 'Send the question' },
  complaint: { title: 'Tell us what went wrong', icon: <AlertTriangle size={18} />, button: 'Send the complaint' },
};
const URGENCY = ['No rush', 'This week', 'Today'];

function Field({ show, label, icon, why, children }: { show: boolean; label: string; icon: ReactNode; why: ReactNode; children: ReactNode }) {
  return (
    <AnimatePresence initial={false}>
      {show && (
        <motion.label layout className="fw-field" initial={{ opacity: 0, height: 0, x: -10 }} animate={{ opacity: 1, height: 'auto', x: 0 }} exit={{ opacity: 0, height: 0 }} transition={{ duration: 0.25 }}>
          <span className="fw-label">{icon}{label}{why}</span>
          {children}
        </motion.label>
      )}
    </AnimatePresence>
  );
}

export function FormWizardDemo({ answers, state }: DemoProps) {
  if (!answers) return <p className="dd-wait">Run it: the form is built from the answers.</p>;
  const kind = choiceOf(answers, 'kind');
  const order = yesOf(answers, 'order') ?? 0;
  const damage = yesOf(answers, 'damage') ?? 0;
  const refund = yesOf(answers, 'refund') ?? 0;
  const urgency = scoreOf(answers, 'urgency');
  const k = KIND[kind?.value ?? 'question'] ?? KIND.question!;
  const level = urgency ? Math.round(urgency.score) : 0;
  const wantsRemedy = kind?.value === 'return' || kind?.value === 'repair' || refund >= 0.5;
  const remedy = refund >= 0.5 ? 'refund' : kind?.value === 'repair' ? 'repair' : 'replacement';
  const fields: [string, boolean][] = [
    ['Order number', order >= 0.5],
    ['Photos of the damage', damage >= 0.5],
    ['Refund, replacement or repair', wantsRemedy],
    ['Which product', kind?.value === 'question'],
    ['When it happened', kind?.value === 'complaint'],
  ];
  const skipped = fields.filter(([, on]) => !on).map(([n]) => n);
  return (
    <div className="fw" data-testid="demo-form">
      <motion.header key={k.title} className="fw-head" initial={{ opacity: 0, y: -4 }} animate={{ opacity: 1, y: 0 }}>
        <span className="fw-head__icon">{k.icon}</span>
        <div>
          <h4>{k.title}</h4>
          <Why name="kind" value={kind?.value} p={kind?.p} />
        </div>
        {level >= 2 && <span className="fw-priority"><Siren size={13} /> Priority</span>}
      </motion.header>
      <div className="fw-body">
        <Field show label="Your message" icon={<MessageSquare size={14} />} why={null}>
          <span className="fw-input fw-input--area">{state}</span>
        </Field>
        <Field show={order >= 0.5} label="Order number" icon={<Hash size={14} />} why={<Why name="order" value="yes" p={order} />}>
          <span className="fw-input is-empty">e.g. MP-20481</span>
        </Field>
        <Field show={damage >= 0.5} label="Photos of the damage" icon={<Camera size={14} />} why={<Why name="damage" value="yes" p={damage} />}>
          <span className="fw-drop"><Camera size={18} /> Drop photos here</span>
        </Field>
        <Field show={wantsRemedy} label="What would you like?" icon={<PackageOpen size={14} />} why={<Why name="refund" value={refund >= 0.5 ? 'yes' : 'no'} p={refund} />}>
          <span className="fw-radios">
            {['refund', 'replacement', 'repair'].map((r) => <span key={r} className={clsx('fw-radio', r === remedy && 'is-on')}>{r[0]!.toUpperCase() + r.slice(1)}</span>)}
          </span>
        </Field>
        <Field show={kind?.value === 'question'} label="Which product?" icon={<CircleHelp size={14} />} why={<Why name="kind" value="question" />}>
          <span className="fw-input is-empty">Search products…</span>
        </Field>
        <Field show={kind?.value === 'complaint'} label="When did it happen?" icon={<Calendar size={14} />} why={<Why name="kind" value="complaint" />}>
          <span className="fw-input is-empty">Pick a date</span>
        </Field>
        <Field show label="How soon do you need us?" icon={<Siren size={14} />} why={urgency ? <Why name="urgency" value={URGENCY[level]} /> : null}>
          <span className="fw-radios">{URGENCY.map((u, i) => <span key={u} className={clsx('fw-radio', i === level && 'is-on')}>{u}</span>)}</span>
        </Field>
        <motion.span layout className="fw-submit">{k.button}</motion.span>
      </div>
      {skipped.length > 0 && (
        <p className="fw-skipped">
          Left out: {skipped.join(', ')}. <span>{fields.length - skipped.length} of {fields.length} optional fields shown{kind ? `, ${pc(kind.p)} sure it is a ${kind.value}` : ''}.</span>
        </p>
      )}
      <MissingNote names={missing(answers, NEEDS)} />
    </div>
  );
}

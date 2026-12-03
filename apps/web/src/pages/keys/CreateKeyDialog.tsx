import { useEffect, useMemo, useState, type ReactNode } from 'react';
import clsx from 'clsx';
import { AnimatePresence, motion, useReducedMotionConfig } from 'motion/react';
import { ArrowLeft, ArrowRight, Check, Eye, EyeOff, Gauge, KeyRound, Layers, ListChecks, Network, ShieldAlert } from 'lucide-react';
import { Button, Callout, Checkbox, Dialog, SuccessSlice, useToast } from '@moonpie/ui';
import { ApiError, ROLE_SCOPES, api, invalidateQueries, useMutation, type ApiKeyWithSecret, type LlmModelInfo, type Scope } from '../../api';
import { useAuth } from '../../app/auth';
import { ConnectInline, CopyAction } from './ConnectClient';
import { FormIdentity, FormLimits, FormModels, FormNetwork, FormScopes, KeySummary, ScopeChips, type ModelOption } from './KeyForm';
import { EMPTY_DRAFT, draftToBody, validateDraft, type KeyDraft } from './keyMeta';

type Step = 'scopes' | 'models' | 'limits' | 'network';
const STEPS: { id: Step; label: string; icon: ReactNode }[] = [
  { id: 'scopes', label: 'Name and scopes', icon: <ListChecks size={15} /> },
  { id: 'models', label: 'Models', icon: <Layers size={15} /> },
  { id: 'limits', label: 'Limits', icon: <Gauge size={15} /> },
  { id: 'network', label: 'Network and expiry', icon: <Network size={15} /> },
];

/* ---------------- show-once reveal ---------------- */

const CONFETTI = Array.from({ length: 18 }, (_, i) => ({
  x: Math.cos((i / 18) * Math.PI * 2) * (90 + (i % 3) * 34),
  y: Math.sin((i / 18) * Math.PI * 2) * (60 + (i % 4) * 22) - 30,
  r: (i * 47) % 360,
  c: ['var(--mp-gold)', 'var(--mp-violet)', 'var(--mp-series-3)', 'var(--mp-series-4)', 'var(--mp-info)'][i % 5] as string,
  d: (i % 5) * 0.03,
}));

/** Models and the default model, as the Connect blocks need them. */
export interface ConnectModels {
  llms: readonly LlmModelInfo[];
  defaultModel: string | null;
}

export function KeyReveal({ result, verb, connect, onDone }: { result: ApiKeyWithSecret; verb: 'created' | 'rotated'; connect: ConnectModels; onDone: () => void }) {
  const reduce = useReducedMotionConfig();
  const [hidden, setHidden] = useState(false);
  const [saved, setSaved] = useState(false);
  const k = result.api_key;
  const shown = hidden ? `${result.key.slice(0, 12)}${'•'.repeat(28)}${result.key.slice(-4)}` : result.key;

  return (
    <div className="keys-reveal" data-testid="key-reveal">
      <div className="keys-reveal__hero">
        <div className="keys-reveal__art">
          <SuccessSlice width={190} />
          {!reduce && (
            <div className="keys-reveal__confetti" aria-hidden>
              {CONFETTI.map((p, i) => (
                <motion.i key={i} style={{ background: p.c }} initial={{ x: 0, y: 0, opacity: 0, scale: 0.2, rotate: 0 }} animate={{ x: p.x, y: p.y, opacity: [0, 1, 1, 0], scale: 1, rotate: p.r }} transition={{ duration: 1.3, delay: 0.15 + p.d, ease: [0.16, 1, 0.3, 1] }} />
              ))}
            </div>
          )}
        </div>
        <div className="keys-reveal__titles">
          <div className="mp-eyebrow">{verb === 'created' ? 'Fresh out of the oven' : 'Rotated'}</div>
          <h3 className="keys-reveal__title">{k.name}</h3>
          <p className="mp-muted">
            {verb === 'created' ? 'Your key is ready.' : 'The old secret stopped working just now.'} Copy it somewhere safe, such as a password manager.
          </p>
          <ScopeChips scopes={k.scopes} max={9} />
        </div>
      </div>

      <div className="keys-secret" data-hidden={hidden || undefined}>
        <div className="keys-secret__label"><KeyRound size={14} aria-hidden /> API key</div>
        <motion.code data-testid="key-secret" data-secret={result.key} className="keys-secret__value mp-mono" initial={reduce ? false : { opacity: 0, filter: 'blur(8px)' }} animate={{ opacity: 1, filter: 'blur(0px)' }} transition={{ duration: 0.5, delay: 0.2 }} aria-label="Your new API key">
          {shown}
        </motion.code>
        <div className="keys-secret__actions">
          <Button variant="ghost" size="sm" icon={hidden ? <Eye size={15} /> : <EyeOff size={15} />} onClick={() => setHidden((h) => !h)}>{hidden ? 'Show' : 'Hide'}</Button>
          <CopyAction text={result.key} label="Copy key" variant="gold" />
        </div>
        <span className="keys-secret__sheen" aria-hidden />
      </div>

      <Callout tone="warn" icon={<ShieldAlert size={17} aria-hidden />} title="You will not see this key again">
        Moon-Pie stores only a hash of it. If you lose it, rotate the key to get a new secret.
      </Callout>

      <ConnectInline apiKey={k} secret={result.key} models={connect.llms} defaultModel={connect.defaultModel} />

      <div className="keys-reveal__foot">
        <Checkbox checked={saved} onChange={setSaved} label="I have saved the key" />
        <Button variant="primary" data-testid="key-done" disabled={!saved} onClick={onDone} icon={<Check size={16} />}>Done</Button>
      </div>
    </div>
  );
}

/** A server refusal of a key change, in words (`scope_denied` when granting a scope the role does not hold). */
export function keyErrorText(e: unknown): string | undefined {
  if (e instanceof ApiError && e.code === 'scope_denied') return 'Your role cannot grant one of the chosen scopes. Only an owner can create admin keys.';
  if (e instanceof ApiError && e.status === 404) return 'That key is not yours to change, or it was deleted.';
  return e instanceof Error ? e.message : undefined;
}

/* ---------------- create dialog ---------------- */

export function CreateKeyDialog({ open, onClose, models, connect }: { open: boolean; onClose: () => void; models: readonly ModelOption[]; connect: ConnectModels }) {
  const toast = useToast();
  const { role } = useAuth();
  const [draft, setDraft] = useState<KeyDraft>(EMPTY_DRAFT);
  const [step, setStep] = useState<Step>('scopes');
  const [touched, setTouched] = useState(false);
  const [result, setResult] = useState<ApiKeyWithSecret | null>(null);
  const create = useMutation((d: KeyDraft) => api.keys.create(draftToBody(d)));

  useEffect(() => {
    if (!open) return;
    setDraft(EMPTY_DRAFT);
    setStep('scopes');
    setTouched(false);
    setResult(null);
    create.reset();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const set = (patch: Partial<KeyDraft>) => setDraft((d) => ({ ...d, ...patch }));
  const problems = useMemo(() => validateDraft(draft), [draft]);
  const i = STEPS.findIndex((s) => s.id === step);
  const last = i === STEPS.length - 1;
  // Nobody can hand out a scope they do not hold: an operator holds everything but `admin`.
  const grantable: readonly Scope[] | undefined = role === 'owner' || role === null ? undefined : ROLE_SCOPES[role];

  const stepProblem = (s: Step): boolean => (s === 'scopes' ? !!(problems.name || problems.scopes) : s === 'network' ? !!problems.expiry : false);

  const go = (to: Step) => {
    if (STEPS.findIndex((s) => s.id === to) > i && stepProblem(step)) {
      setTouched(true);
      return;
    }
    setStep(to);
  };

  const submit = async () => {
    setTouched(true);
    const bad = STEPS.find((s) => stepProblem(s.id));
    if (bad) {
      setStep(bad.id);
      return;
    }
    try {
      const r = await create.mutate(draft);
      setResult(r);
      invalidateQueries('keys');
    } catch (e) {
      toast.error('The key was not created', keyErrorText(e));
    }
  };

  const close = () => {
    if (result) invalidateQueries('keys');
    onClose();
  };

  if (result) {
    return (
      <Dialog open={open} onClose={close} dismissable={false} width={760} className="keys-dialog keys-dialog--reveal">
        <KeyReveal result={result} verb="created" connect={connect} onDone={close} />
      </Dialog>
    );
  }

  return (
    <Dialog
      open={open}
      onClose={close}
      width={1040}
      className="keys-dialog"
      title="Create an API key"
      description="One key works on every route its scopes allow. The secret is shown once, right after you create it."
      footer={
        <div className="keys-dialog__foot">
          <span className="keys-dialog__count mp-muted">Step {i + 1} of {STEPS.length}</span>
          <Button variant="ghost" onClick={close}>Cancel</Button>
          {i > 0 && <Button icon={<ArrowLeft size={15} />} onClick={() => setStep(STEPS[i - 1]?.id ?? 'scopes')}>Back</Button>}
          {!last && <Button variant="outline" data-testid="key-create-now" onClick={submit} loading={create.loading}>Create now</Button>}
          {last ? (
            <Button variant="primary" icon={<KeyRound size={15} />} loading={create.loading} onClick={submit}>Create key</Button>
          ) : (
            <Button variant="primary" data-testid="key-next" iconRight={<ArrowRight size={15} />} onClick={() => go(STEPS[i + 1]?.id ?? 'network')}>Next</Button>
          )}
        </div>
      }
    >
      <ol className="keys-stepper" aria-label="Sections">
        {STEPS.map((s, n) => {
          const state = n === i ? 'current' : n < i ? 'done' : 'todo';
          return (
            <li key={s.id} className={clsx('keys-stepper__item', `keys-stepper__item--${state}`)}>
              <button type="button" onClick={() => go(s.id)} aria-current={n === i ? 'step' : undefined}>
                <span className="keys-stepper__dot">
                  {n === i && <motion.span layoutId="keys-stepper-pill" className="keys-stepper__pill" transition={{ type: 'spring', stiffness: 500, damping: 38 }} />}
                  <span className="keys-stepper__glyph">{state === 'done' ? <Check size={14} strokeWidth={3} /> : s.icon}</span>
                </span>
                <span className="keys-stepper__label">{s.label}</span>
                {touched && stepProblem(s.id) && <span className="keys-stepper__bad" role="img" aria-label="Needs attention" />}
              </button>
            </li>
          );
        })}
      </ol>

      <div className="keys-create">
        <div className="keys-create__form">
          <AnimatePresence mode="wait" initial={false}>
            <motion.div key={step} className="keys-create__pane" initial={{ opacity: 0, x: 14 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: -10 }} transition={{ duration: 0.18 }}>
              {step === 'scopes' && (
                <>
                  <FormIdentity draft={draft} set={set} problems={problems} touched={touched} />
                  <FormScopes draft={draft} set={set} problems={problems} touched={touched} {...(grantable ? { grantable } : {})} />
                </>
              )}
              {step === 'models' && <FormModels draft={draft} set={set} models={models} />}
              {step === 'limits' && <FormLimits draft={draft} set={set} />}
              {step === 'network' && <FormNetwork draft={draft} set={set} problems={problems} touched={touched} />}
            </motion.div>
          </AnimatePresence>
        </div>
        <KeySummary draft={draft} models={models} />
      </div>
    </Dialog>
  );
}

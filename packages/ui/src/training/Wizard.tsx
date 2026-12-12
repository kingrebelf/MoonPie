import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import clsx from 'clsx';
import {
  ArrowLeft, ArrowRight, Box, Check, Cpu, Database, Eye, FlaskConical, Gauge, GraduationCap, History, Layers, Lock, MessageSquare, Package, Plus, Rocket, Settings2, SlidersHorizontal, Sparkles, Sprout, Target, Timer,
  Trash2, TriangleAlert, X,
} from 'lucide-react';
import {
  ADAPTERS, ADAPTER_GGUF_TYPES, TEACH_SKILLS, DATASET_FORMAT_LABEL, GGUF_QUANTS, GRPO_REWARDS, LORA_TARGETS, METHOD_FORMATS, METHOD_INFO, OPTIMIZERS, PRETRAIN_PRESETS, SCHEDULERS, TRAINING_METHODS,
  estimateVramGb, type Adapter, type BaseModelInfo, type Dataset, type Hyper, type MethodOptions, type TrainingEstimate, type TrainingInfo, type TrainingMethod, type TrainingRun,
} from '@moonpie/shared';
import { Button, Callout, EmptyState, Input, Segmented, Select, Slider, Switch, Textarea } from '../components/core';
import { formatTokens } from '../lib/format';
import { IconTile } from '../visual/IconTile';
import { SectionHeader } from '../visual/SectionHeader';
import { toneStyle } from '../visual/tones';
import { HINTS } from './hints';
import {
  METHOD_GROUP_LABEL, METHOD_VISUAL, PRESETS, REWARD_INFO, SCHEDULER_LABEL, WIZARD_STEPS, WIZARD_STEP_LABEL, addReward, applyPreset, autoName, baseInfo, draftProblems, draftToEstimate, draftToRequest,
  courseSkills, draftToCourse, effectiveBatch, exportModelId, firstBlockedStep, isCourse, shapeForParams, stepLabel, teachOf, formatBillions, formatEta, formatLr, localEstimate, lrToSlider, pretrainParamsB, removeReward, sliderToLr, updateReward, warmupShare, withMethod,
  type MethodGroup, type PresetId, type TrainingDraft, type TrainingHost, type WizardStep,
  ORIGIN_LABEL,
  runOrigin,
} from './model';
import { ChoiceGrid, FormatBadge, HintIcon, Knob, MethodIcon, NumberInput, PRESET_ICON, SchedulerCurve, VramBar } from './parts';
import { CourseEstimatePanel, TeacherStep, TeacherStudentBanner, studentLabel } from './Teach';
import type { TeachingCourse } from '@moonpie/shared';

const STEP_ICON: Record<WizardStep, typeof Layers> = { method: FlaskConical, base: Box, data: Database, settings: SlidersHorizontal, review: Rocket };

export interface WizardProps {
  host: TrainingHost | null;
  info: TrainingInfo | null;
  datasets: Dataset[];
  runs: TrainingRun[];
  draft: TrainingDraft;
  setDraft(update: (d: TrainingDraft) => TrainingDraft): void;
  step: WizardStep;
  setStep(s: WizardStep): void;
  onCreated(run: TrainingRun): void;
  /** A teaching course was started (teacher → student with lessons written as it goes). */
  onCourseCreated?(course: TeachingCourse): void;
  onError(message: string): void;
  onGoDatasets(): void;
  /** For tests and first paint. */
  initialEstimate?: TrainingEstimate | null;
}

/** The new-run wizard: method, base model, data, settings, review; with a live estimate beside it. */
export function NewRunWizard(props: WizardProps) {
  const { host, info, datasets, runs, draft, setDraft, step, setStep, onCreated, onError } = props;
  const problems = useMemo(() => draftProblems(draft, datasets), [draft, datasets]);
  const [estimate, setEstimate] = useState<TrainingEstimate | null>(props.initialEstimate ?? null);
  const [estimating, setEstimating] = useState(false);
  const [starting, setStarting] = useState(false);
  const local = useMemo(() => localEstimate(draft, info, datasets, runs), [draft, info, datasets, runs]);
  const seq = useRef(0);

  // The server's estimate, a moment after the draft stops changing.
  useEffect(() => {
    if (!host) return;
    const n = ++seq.current;
    setEstimating(true);
    const t = setTimeout(() => {
      host.estimate(draftToEstimate(draft, info)).then(
        (e) => { if (n === seq.current) setEstimate(e); },
        () => { if (n === seq.current) setEstimate(null); },
      ).finally(() => { if (n === seq.current) setEstimating(false); });
    }, 600);
    return () => clearTimeout(t);
  }, [host, draft, info]);

  const idx = WIZARD_STEPS.indexOf(step);
  const go = (d: number) => setStep(WIZARD_STEPS[Math.max(0, Math.min(WIZARD_STEPS.length - 1, idx + d))]!);
  const blocked = firstBlockedStep(problems);

  const start = async () => {
    if (!host || blocked) return;
    setStarting(true);
    try {
      if (isCourse(draft)) {
        if (!host.courses) throw new Error('This server has no teaching courses: update it, or pick datasets by hand.');
        const course = await host.courses.create(draftToCourse(draft, info));
        props.onCourseCreated?.(course);
        return;
      }
      onCreated(await host.runs.create(draftToRequest(draft, info)));
    } catch (e) {
      onError(e instanceof Error ? e.message : String(e));
    } finally {
      setStarting(false);
    }
  };

  return (
    <div className="tr-wizard">
      <ol className="tr-stepper" aria-label="Steps">
        {WIZARD_STEPS.map((s, i) => {
          const Icon = STEP_ICON[s];
          const done = i < idx && problems[s].length === 0;
          return (
            <li key={s} className={clsx('tr-stepper__item', s === step && 'is-on', done && 'is-done', problems[s].length > 0 && i < idx && 'is-bad')}>
              <button type="button" onClick={() => setStep(s)} aria-current={s === step ? 'step' : undefined} data-testid={`tr-step-${s}`}>
                <span className="tr-stepper__dot">{done ? <Check size={14} aria-hidden /> : <Icon size={14} aria-hidden />}</span>
                <span className="tr-stepper__label">
                  <span className="tr-stepper__n">Step {i + 1}</span>
                  {stepLabel(s, draft.method)}
                </span>
              </button>
            </li>
          );
        })}
      </ol>

      <div className="tr-wizard__body">
        <div className="tr-wizard__main">
          {step === 'method' && <MethodStep draft={draft} setDraft={setDraft} datasets={datasets} info={info} />}
          {step === 'base' && <BaseStep draft={draft} setDraft={setDraft} info={info} runs={runs} />}
          {step === 'data' && draft.method !== 'distill' && <DataStep draft={draft} setDraft={setDraft} datasets={datasets} onGoDatasets={props.onGoDatasets} />}
          {step === 'data' && draft.method === 'distill' && (
            <TeacherStep
              draft={draft}
              setDraft={setDraft}
              info={info}
              datasets={datasets}
              coursesAvailable={!host || !!host.courses}
              onPickStudent={() => setStep('base')}
              datasetPicker={<DataStep draft={draft} setDraft={setDraft} datasets={datasets} onGoDatasets={props.onGoDatasets} />}
            />
          )}
          {step === 'settings' && <SettingsStep draft={draft} setDraft={setDraft} info={info} totalSteps={estimate?.steps ?? local.steps} />}
          {step === 'review' && <ReviewStep draft={draft} setDraft={setDraft} info={info} datasets={datasets} problems={problems} />}

          {problems[step].length > 0 && step !== 'review' && (
            <ul className="tr-problems" aria-live="polite">
              {problems[step].map((p) => (
                <li key={p}><TriangleAlert size={14} aria-hidden /> {p}</li>
              ))}
            </ul>
          )}

          <div className="tr-wizard__nav">
            <Button variant="ghost" icon={<ArrowLeft size={15} />} disabled={idx === 0} onClick={() => go(-1)}>Back</Button>
            {step !== 'review' ? (
              <Button variant="primary" iconRight={<ArrowRight size={15} />} onClick={() => go(1)} data-testid="tr-next">
                Next: {stepLabel(WIZARD_STEPS[idx + 1]!, draft.method)}
              </Button>
            ) : (
              <Button variant="gold" size="lg" icon={<Rocket size={17} />} disabled={!!blocked || !host || (info ? !info.available : false)} loading={starting} onClick={() => void start()} data-testid="tr-start">
                {isCourse(draft) ? 'Start the course' : 'Start training'}
              </Button>
            )}
          </div>
        </div>

        {isCourse(draft) ? <CourseEstimatePanel draft={draft} datasets={datasets} info={info} runs={runs} /> : <EstimatePanel draft={draft} local={local} server={estimate} busy={estimating} info={info} />}
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ estimate */

function EstimatePanel({ draft, local, server, busy, info }: { draft: TrainingDraft; local: ReturnType<typeof localEstimate>; server: TrainingEstimate | null; busy: boolean; info: TrainingInfo | null }) {
  const vram = server?.vram_gb ?? local.vram_gb;
  const steps = server?.steps ?? local.steps;
  const warnings = [...new Set([...(server?.warnings ?? []), ...local.warnings])];
  return (
    <aside className="tr-estimate" aria-label="Estimate" data-testid="tr-estimate">
      <div className="tr-estimate__head">
        <Gauge size={15} aria-hidden />
        <b>Estimate</b>
        {busy && <span className="tr-muted tr-estimate__busy">updating…</span>}
      </div>
      <VramBar need={vram} capacity={local.capacity_gb} label={info?.gpus.length ? `${info.gpus[0]!.name.replace(/^NVIDIA\s+/i, '')} memory` : 'GPU memory'} />
      <dl className="tr-estimate__grid">
        <div>
          <dt><Layers size={13} aria-hidden /> Steps</dt>
          <dd>{steps != null ? steps.toLocaleString('en-US') : '–'}</dd>
        </div>
        <div>
          <dt><Timer size={13} aria-hidden /> Rough time</dt>
          <dd>{server?.minutes != null ? formatEta(server.minutes * 60) : '–'}</dd>
        </div>
        <div>
          <dt><Package size={13} aria-hidden /> Per step</dt>
          <dd>{local.effective_batch} examples</dd>
        </div>
        <div>
          <dt><Database size={13} aria-hidden /> Data</dt>
          <dd>{local.rows ? `${local.rows.toLocaleString('en-US')} rows · ${formatTokens(local.tokens)} tok` : '–'}</dd>
        </div>
      </dl>
      <div className="tr-estimate__method">
        <MethodIcon method={draft.method} size="sm" />
        <span className="mp-truncate">{METHOD_INFO[draft.method].label}</span>
        <span className="tr-muted">{draft.adapter === 'full' ? 'full' : draft.adapter.toUpperCase()}</span>
      </div>
      {warnings.length > 0 && (
        <ul className="tr-estimate__warn">
          {warnings.map((w) => (
            <li key={w}><TriangleAlert size={13} aria-hidden /> {w}</li>
          ))}
        </ul>
      )}
      <p className="tr-estimate__foot">Memory and time are estimates; the run measures the real numbers.</p>
    </aside>
  );
}

/* ------------------------------------------------------------------ step 1: method */

function MethodStep({ draft, setDraft, datasets, info }: { draft: TrainingDraft; setDraft: WizardProps['setDraft']; datasets: Dataset[]; info: TrainingInfo | null }) {
  const methods = info?.methods?.length ? info.methods : TRAINING_METHODS;
  const groups: MethodGroup[] = ['teach', 'align', 'build'];
  return (
    <div className="tr-step">
      <SectionHeader icon={FlaskConical} tone="violet" title="What do you want to do?" subtitle="Each method needs a different kind of data. Not sure? Fine-tune (SFT) is where most people start." />
      {groups.map((g) => {
        const list = methods.filter((m) => METHOD_VISUAL[m].group === g);
        if (!list.length) return null;
        return (
          <div key={g} className="tr-step__group">
            <h4 className="tr-recipes__label">{METHOD_GROUP_LABEL[g]}</h4>
            <ChoiceGrid<TrainingMethod>
              label={METHOD_GROUP_LABEL[g]}
              value={draft.method}
              onChange={(m) => setDraft((d) => withMethod(d, m, datasets))}
              options={list.map((m) => ({
                value: m,
                testId: `tr-method-${m}`,
                icon: <MethodIcon method={m} size="lg" variant={m === draft.method ? 'solid' : 'soft'} />,
                title: METHOD_INFO[m].label,
                body: (
                  <>
                    {METHOD_INFO[m].blurb}
                    <span className="tr-choice__when">{METHOD_VISUAL[m].when}</span>
                  </>
                ),
                badges: METHOD_FORMATS[m].slice(0, 3).map((f) => <FormatBadge key={f} format={f} />),
              }))}
            />
          </div>
        );
      })}
    </div>
  );
}

/* ------------------------------------------------------------------ step 2: base model */

function BaseStep(props: { draft: TrainingDraft; setDraft: WizardProps['setDraft']; info: TrainingInfo | null; runs: TrainingRun[] }) {
  if (props.draft.method === 'distill') return <StudentStep {...props} />;
  return props.draft.method === 'pretrain' ? <ScratchBase draft={props.draft} setDraft={props.setDraft} /> : <HubBase {...props} />;
}

/** Teacher → student, step 2: the student is a model you have, or a brand-new one built from nothing. */
function StudentStep({ draft, setDraft, info, runs }: { draft: TrainingDraft; setDraft: WizardProps['setDraft']; info: TrainingInfo | null; runs: TrainingRun[] }) {
  const t = teachOf(draft);
  const setStudent = (student: 'existing' | 'new') => setDraft((d) => ({ ...d, teach: { ...teachOf(d), student, ...(student === 'new' ? { source: 'course' as const } : {}) }, ...(student === 'new' ? { adapter: 'full' as const } : d.adapter === 'full' ? { adapter: 'qlora' as const } : {}) }));
  return (
    <div className="tr-step">
      <SectionHeader icon={GraduationCap} tone="mint" title="Who is the student?" subtitle="The student is the model that learns. The teacher (next step) is the big model from your library that teaches it." />
      <TeacherStudentBanner draft={draft} info={info} />
      <Segmented
        aria-label="The student"
        value={t.student}
        onChange={setStudent}
        options={[
          { value: 'existing', label: 'A model I pick', icon: <Box size={14} /> },
          { value: 'new', label: 'A brand-new model', icon: <Sprout size={14} /> },
        ]}
      />
      {t.student === 'new' ? (
        <>
          <Callout tone="info" title="Built from nothing by the teacher">The teacher first writes reading material so the new model learns language (foundation rounds), then lessons in the skills you pick, exam by exam, until it works. Set its size below.</Callout>
          <ScratchBase draft={draft} setDraft={setDraft} embedded />
        </>
      ) : (
        <HubBase draft={draft} setDraft={setDraft} info={info} runs={runs} embedded />
      )}
    </div>
  );
}

function HubBase({ draft, setDraft, info, runs, embedded }: { draft: TrainingDraft; setDraft: WizardProps['setDraft']; info: TrainingInfo | null; runs: TrainingRun[]; embedded?: boolean }) {
  const bases = info?.base_models?.length ? info.base_models : [];
  const finished = runs.filter((r) => r.state === 'succeeded');
  const known = draft.base.kind === 'hub' && bases.some((b) => b.repo === (draft.base as { repo: string }).repo);
  const [source, setSource] = useState<'catalogue' | 'run' | 'repo'>(draft.base.kind === 'run' ? 'run' : known || draft.base.kind !== 'hub' ? 'catalogue' : 'repo');
  return (
    <div className={embedded ? 'tr-step__group' : 'tr-step'}>
      {!embedded && <SectionHeader icon={Box} tone="ice" title="Start from which model?" subtitle="Smaller models train in minutes and are great for one narrow job; bigger ones learn more but need more memory and time." />}
      <Segmented
        aria-label="Where the model comes from"
        value={source}
        onChange={(v) => {
          setSource(v);
          if (v === 'run' && finished[0]) setDraft((d) => ({ ...d, base: { kind: 'run', run: finished[0]!.id } }));
          if (v === 'catalogue' && bases[0] && draft.base.kind !== 'hub') setDraft((d) => ({ ...d, base: { kind: 'hub', repo: bases[2]?.repo ?? bases[0]!.repo } }));
        }}
        options={[
          { value: 'catalogue', label: 'Catalogue', icon: <Layers size={14} /> },
          { value: 'run', label: 'An earlier run', icon: <History size={14} /> },
          { value: 'repo', label: 'Any Hub repo', icon: <Box size={14} /> },
        ]}
      />
      {source === 'catalogue' && (
        <div className="tr-bases" role="radiogroup" aria-label="Base models">
          {bases.map((b) => (
            <BaseCard key={b.repo} b={b} draft={draft} on={draft.base.kind === 'hub' && draft.base.repo === b.repo} onPick={() => setDraft((d) => ({ ...d, base: { kind: 'hub', repo: b.repo }, adapter: b.moe ? 'qlora' : d.adapter }))} />
          ))}
        </div>
      )}
      {source === 'catalogue' && bases.length === 0 && <p className="tr-muted">The server sent no catalogue. Type a repo instead.</p>}
      {source === 'run' &&
        (finished.length ? (
          <ChoiceGrid
            label="Earlier runs"
            value={draft.base.kind === 'run' ? draft.base.run : null}
            onChange={(id) => setDraft((d) => ({ ...d, base: { kind: 'run', run: id } }))}
            options={finished.map((r) => ({ value: r.id, icon: <MethodIcon method={r.method} size="md" />, title: r.name, body: `${runOrigin(r) === 'train' ? METHOD_INFO[r.method].label : ORIGIN_LABEL[runOrigin(r)]} on ${r.base_label}${r.best_eval_loss != null ? ` · best eval loss ${r.best_eval_loss.toFixed(3)}` : ''}` }))}
          />
        ) : (
          <EmptyState compact icon={History} tone="ice" title="No finished runs yet" description="When a run finishes you can continue from it, e.g. fine-tune first, then align with DPO." />
        ))}
      {source === 'repo' && (
        <Knob label="Hugging Face repo" hintText="owner/name of any causal language model. unsloth/… repos load faster and use less memory.">
          <Input
            value={draft.base.kind === 'hub' ? draft.base.repo : ''}
            onChange={(e) => setDraft((d) => ({ ...d, base: { kind: 'hub', repo: e.target.value } }))}
            placeholder="unsloth/Qwen3-4B"
            spellCheck={false}
            aria-label="Hugging Face repo"
          />
        </Knob>
      )}
      <AdapterChoice draft={draft} setDraft={setDraft} />
    </div>
  );
}

function BaseCard({ b, draft, on, onPick }: { b: BaseModelInfo; draft: TrainingDraft; on: boolean; onPick: () => void }) {
  const vram = estimateVramGb({ params_b: b.params_b, adapter: b.moe ? 'qlora' : draft.adapter, method: draft.method, batch_size: draft.hyper.batch_size, max_seq_len: draft.hyper.max_seq_len, lora_r: draft.lora.r, num_generations: draft.options.num_generations });
  const tone = vram > 30.4 ? 'danger' : vram > 25.6 ? 'warn' : 'ok';
  return (
    <button type="button" role="radio" aria-checked={on} className={clsx('tr-base', on && 'is-on')} onClick={onPick} data-testid={`tr-base-${b.repo}`}>
      <span className="tr-base__top">
        <span className="tr-base__size" style={toneStyle(b.params_b >= 12 ? 'rose' : b.params_b >= 6 ? 'gold' : b.params_b >= 2 ? 'violet' : 'mint')}>
          {b.moe && b.active_b ? `${formatBillions(b.params_b)}` : formatBillions(b.params_b)}
        </span>
        <span className="tr-base__name">{b.label}</span>
        {on && <Check size={15} className="tr-base__check" aria-hidden />}
      </span>
      <span className="tr-base__badges">
        {b.moe && <span className="mp-vtag mp-vtag--sm" style={toneStyle('orchid')}><Layers size={11} aria-hidden />MoE · {formatBillions(b.active_b ?? 0)} active</span>}
        {b.vision && <span className="mp-vtag mp-vtag--sm" style={toneStyle('ice')}><Eye size={11} aria-hidden />Vision</span>}
        {b.gated && <span className="mp-vtag mp-vtag--sm" style={toneStyle('warn')}><Lock size={11} aria-hidden />Gated</span>}
      </span>
      <span className="tr-base__facts">
        <span className="tr-base__family">{b.family}</span>
        <span>{(b.context / 1024).toFixed(0)}k context</span>
        <span>{b.license}</span>
      </span>
      <span className={`tr-base__vram tr-base__vram--${tone}`}>
        <Cpu size={11} aria-hidden /> ~{vram.toFixed(0)} GB with these settings
      </span>
      {b.note && <span className="tr-base__note">{b.note}</span>}
    </button>
  );
}

function AdapterChoice({ draft, setDraft }: { draft: TrainingDraft; setDraft: WizardProps['setDraft'] }) {
  const ADAPTER_INFO: Record<Adapter, { title: string; body: string; tone: string }> = {
    qlora: { title: 'QLoRA', body: 'Small add-on over a 4-bit copy. Least memory: fits big models.', tone: 'mint' },
    lora: { title: 'LoRA', body: 'Small add-on over a 16-bit copy. A bit better, twice the memory.', tone: 'violet' },
    full: { title: 'Full', body: 'Changes every weight. Only for small models.', tone: 'rose' },
  };
  return (
    <Knob label="How to train it" hint="adapter" showHint={false}>
      <ChoiceGrid<Adapter>
        label="How to train it"
        value={draft.adapter}
        columns={3}
        onChange={(a) => setDraft((d) => ({ ...d, adapter: a, preset: d.preset }))}
        options={ADAPTERS.map((a) => ({ value: a, title: ADAPTER_INFO[a].title, body: ADAPTER_INFO[a].body, icon: <IconTile icon={a === 'full' ? Target : Sparkles} tone={ADAPTER_INFO[a].tone} size="sm" /> }))}
      />
    </Knob>
  );
}

function ScratchBase({ draft, setDraft, embedded }: { draft: TrainingDraft; setDraft: WizardProps['setDraft']; embedded?: boolean }) {
  const p = draft.pretrain;
  const setP = (patch: Partial<TrainingDraft['pretrain']>) => setDraft((d) => ({ ...d, pretrain: { ...d.pretrain, ...patch }, preset: d.preset }));
  const presets = Object.entries(PRETRAIN_PRESETS) as [keyof typeof PRETRAIN_PRESETS, (typeof PRETRAIN_PRESETS)[keyof typeof PRETRAIN_PRESETS]][];
  const arch = p.preset === 'custom' ? p : null;
  return (
    <div className={embedded ? 'tr-step__group' : 'tr-step'}>
      <SectionHeader icon={Sprout} tone="ok" size={embedded ? 'sm' : 'md'} title="How big is the new model?" subtitle={embedded ? 'Bigger models can learn more but need far more text and time. Pick a preset, or dial in a size.' : 'A brand-new model knows nothing: it learns language from your text alone. Small sizes train in hours on one card.'} />
      <Knob label="Size" wide value={`~${formatBillions(pretrainParamsB(p))}`} hintText="Dial in a size: the shape (width, depth, heads) is worked out for you. Fine-tune it below in Custom.">
        <Slider
          aria-label="Model size"
          min={Math.log10(5)}
          max={Math.log10(3000)}
          step={0.01}
          value={Math.log10(Math.max(5, Math.min(3000, pretrainParamsB(p) * 1000)))}
          format={(v) => formatBillions(10 ** v / 1000)}
          onChange={(v) => setP({ preset: 'custom', context: p.context ?? 2048, ...shapeForParams(10 ** v / 1000) })}
        />
      </Knob>
      <ChoiceGrid
        label="Model size"
        value={p.preset}
        columns={3}
        onChange={(v) => setP(v === 'custom' ? { preset: 'custom', ...PRETRAIN_PRESETS.micro } : { preset: v, hidden: undefined, layers: undefined, heads: undefined, kv_heads: undefined, intermediate: undefined, context: undefined })}
        options={[
          ...presets.map(([id, a]) => ({
            value: id as TrainingDraft['pretrain']['preset'],
            icon: <IconTile icon={Sprout} tone="ok" size={id === 'nano' ? 'xs' : id === 'micro' ? 'sm' : id === 'small' ? 'md' : 'lg'} />,
            title: a.label,
            body: `${a.layers} layers · ${a.hidden} wide · ${a.heads} heads · ${a.context.toLocaleString('en-US')} tokens of context`,
          })),
          { value: 'custom' as const, icon: <IconTile icon={Settings2} tone="neutral" size="sm" />, title: 'Custom', body: 'Set the architecture yourself.' },
        ]}
      />
      {arch && (
        <div className="tr-knobs">
          <Knob label="Hidden size" hint="arch_hidden"><NumberInput label="Hidden size" value={arch.hidden ?? 768} min={64} max={8192} step={64} onChange={(v) => setP({ hidden: Math.round(v) })} /></Knob>
          <Knob label="Layers" hint="arch_layers"><NumberInput label="Layers" value={arch.layers ?? 12} min={1} max={96} onChange={(v) => setP({ layers: Math.round(v) })} /></Knob>
          <Knob label="Attention heads" hint="arch_heads"><NumberInput label="Heads" value={arch.heads ?? 12} min={1} max={128} onChange={(v) => setP({ heads: Math.round(v) })} /></Knob>
          <Knob label="Key/value heads" hint="arch_kv_heads"><NumberInput label="KV heads" value={arch.kv_heads ?? 4} min={1} max={128} onChange={(v) => setP({ kv_heads: Math.round(v) })} /></Knob>
          <Knob label="Feed-forward size" hint="arch_intermediate"><NumberInput label="Intermediate" value={arch.intermediate ?? 2048} min={64} max={32768} step={64} onChange={(v) => setP({ intermediate: Math.round(v) })} /></Knob>
          <Knob label="Context" hint="arch_context"><NumberInput label="Context" value={arch.context ?? 2048} min={128} max={32768} step={128} suffix="tokens" onChange={(v) => setP({ context: Math.round(v) })} /></Knob>
        </div>
      )}
      <div className="tr-callout-row">
        <IconTile icon={Sprout} tone="ok" size="lg" />
        <div>
          <b>About {formatBillions(pretrainParamsB(p))} parameters.</b>
          <span className="tr-muted"> Rule of thumb: give it at least 20 tokens of text per parameter, i.e. {formatTokens(pretrainParamsB(p) * 1e9 * 20)} tokens.</span>
        </div>
      </div>
      <Knob label="Tokenizer from" hint="tokenizer_from">
        <Input value={p.tokenizer_from} onChange={(e) => setP({ tokenizer_from: e.target.value })} spellCheck={false} aria-label="Tokenizer from" />
      </Knob>
    </div>
  );
}

/* ------------------------------------------------------------------ step 3: data */

function DataStep({ draft, setDraft, datasets, onGoDatasets }: { draft: TrainingDraft; setDraft: WizardProps['setDraft']; datasets: Dataset[]; onGoDatasets: () => void }) {
  const ok = METHOD_FORMATS[draft.method];
  const usable = datasets.filter((d) => ok.includes(d.format));
  const other = datasets.filter((d) => !ok.includes(d.format));
  const toggle = (id: string) => setDraft((d) => ({ ...d, datasets: d.datasets.includes(id) ? d.datasets.filter((x) => x !== id) : [...d.datasets, id], eval_dataset: d.eval_dataset === id ? null : d.eval_dataset }));
  return (
    <div className="tr-step">
      <SectionHeader
        icon={Database}
        tone="ice"
        title="Which data?"
        subtitle={`${METHOD_INFO[draft.method].label} reads ${ok.map((f) => DATASET_FORMAT_LABEL[f].toLowerCase()).join(', ')}. Pick one or more; they are mixed and shuffled.`}
        actions={<Button size="sm" icon={<Plus size={14} />} onClick={onGoDatasets}>New dataset</Button>}
      />
      {usable.length === 0 ? (
        <EmptyState compact icon={Database} tone="ice" title="No dataset of the right kind yet" description="Upload one, import one from Hugging Face, or have a teacher model write one." action={<Button variant="gold" onClick={onGoDatasets}>Go to datasets</Button>} />
      ) : (
        <div className="tr-dspick">
          {usable.map((d) => {
            const on = draft.datasets.includes(d.id);
            return (
              <label key={d.id} className={clsx('tr-dspick__item', on && 'is-on', d.state !== 'ready' && 'is-wait')} data-testid={`tr-pick-${d.id}`}>
                <input type="checkbox" checked={on} onChange={() => toggle(d.id)} disabled={d.state === 'failed'} />
                <span className="tr-dspick__check" aria-hidden>{on && <Check size={13} />}</span>
                <span className="tr-dspick__main">
                  <b className="mp-truncate">{d.name}</b>
                  <span className="tr-dspick__meta">
                    <FormatBadge format={d.format} /> {d.rows.toLocaleString('en-US')} rows · {formatTokens(d.tokens_est)} tokens {d.state !== 'ready' && `· ${d.state}`}
                  </span>
                </span>
              </label>
            );
          })}
        </div>
      )}
      {other.length > 0 && (
        <details className="tr-other">
          <summary>{other.length} other dataset{other.length === 1 ? '' : 's'} of another format</summary>
          <ul>
            {other.map((d) => (
              <li key={d.id}><span className="mp-truncate">{d.name}</span> <FormatBadge format={d.format} /></li>
            ))}
          </ul>
        </details>
      )}
      <div className="tr-knobs">
        <Knob label="Test set" hint="eval_dataset">
          <Select value={draft.eval_dataset ?? ''} onChange={(v) => setDraft((d) => ({ ...d, eval_dataset: v || null }))} options={[{ value: '', label: `Hold back ${Math.round(draft.hyper.eval_split * 100)}% of the data` }, ...usable.filter((d) => !draft.datasets.includes(d.id)).map((d) => ({ value: d.id, label: d.name }))]} aria-label="Test set" />
        </Knob>
        {!draft.eval_dataset && (
          <Knob label="Held back for testing" hint="eval_split" value={`${Math.round(draft.hyper.eval_split * 100)}%`}>
            <Slider aria-label="Held back for testing" min={0} max={0.2} step={0.01} value={draft.hyper.eval_split} format={(v) => `${Math.round(v * 100)}%`} onChange={(v) => setDraft((d) => ({ ...d, hyper: { ...d.hyper, eval_split: v } }))} />
          </Knob>
        )}
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ step 4: settings */

type SetHyper = (p: Partial<Hyper>) => void;
type SetOpts = (p: Partial<MethodOptions>) => void;

function SettingsStep({ draft, setDraft, info, totalSteps }: { draft: TrainingDraft; setDraft: WizardProps['setDraft']; info: TrainingInfo | null; totalSteps: number | null }) {
  const setHyper: SetHyper = (p) => setDraft((d) => ({ ...d, hyper: { ...d.hyper, ...p }, preset: null }));
  const setOpts: SetOpts = (p) => setDraft((d) => ({ ...d, options: { ...d.options, ...p }, preset: null }));
  const setLora = (p: Partial<TrainingDraft['lora']>) => setDraft((d) => ({ ...d, lora: { ...d.lora, ...p }, preset: null }));
  const simple = draft.mode === 'simple';
  return (
    <div className="tr-step">
      <SectionHeader
        icon={SlidersHorizontal}
        tone="gold"
        title="Settings"
        subtitle={simple ? 'Pick how much effort to spend. Every value can be fine-tuned in Advanced.' : 'Every knob the trainer has. Hover the ? for what each one does.'}
        actions={
          <Segmented
            aria-label="Settings mode"
            size="sm"
            value={draft.mode}
            onChange={(m) => setDraft((d) => ({ ...d, mode: m }))}
            options={[{ value: 'simple', label: 'Simple' }, { value: 'advanced', label: 'Advanced', icon: <Settings2 size={13} /> }]}
          />
        }
      />
      <ChoiceGrid<PresetId>
        label="Preset"
        value={draft.preset}
        columns={3}
        onChange={(p) => setDraft((d) => applyPreset(d, p))}
        options={PRESETS.map((p) => ({ value: p.id, testId: `tr-preset-${p.id}`, icon: <IconTile icon={PRESET_ICON[p.icon]} tone={p.id === 'quick' ? 'mint' : p.id === 'balanced' ? 'violet' : 'gold'} size="md" variant={draft.preset === p.id ? 'solid' : 'soft'} />, title: p.label, body: p.blurb }))}
      />
      {draft.preset == null && <p className="tr-muted tr-custom">Custom values: pick a preset to start over from it.</p>}

      {simple ? (
        <Section icon={Gauge} tone="violet" title="The main dials">
          <LengthKnobs draft={draft} setHyper={setHyper} />
          <LrKnob value={draft.hyper.learning_rate} onChange={(v) => setHyper({ learning_rate: v })} />
          <Knob label="Longest example" hint="max_seq_len">
            <NumberInput label="Max sequence length" value={draft.hyper.max_seq_len} min={64} max={131072} step={256} suffix="tokens" onChange={(v) => setHyper({ max_seq_len: Math.round(v) })} />
          </Knob>
        </Section>
      ) : (
        <>
          {draft.adapter !== 'full' && (
            <Section icon={Sparkles} tone="mint" title="The add-on (LoRA)">
              <Knob label="Adapter" hint="adapter">
                <Select value={draft.adapter} onChange={(a) => setDraft((d) => ({ ...d, adapter: a as Adapter }))} options={ADAPTERS.map((a) => ({ value: a, label: a === 'qlora' ? 'QLoRA (4-bit base)' : a === 'lora' ? 'LoRA (16-bit base)' : 'Full fine-tune' }))} aria-label="Adapter" />
              </Knob>
              <Knob label="Rank (r)" hint="lora_r" value={draft.lora.r}>
                <Slider aria-label="LoRA rank" min={0} max={7} value={Math.round(Math.log2(draft.lora.r))} format={(v) => String(2 ** v)} onChange={(v) => setLora({ r: 2 ** v })} />
              </Knob>
              <Knob label="Alpha" hint="lora_alpha">
                <NumberInput label="LoRA alpha" value={draft.lora.alpha} min={1} max={1024} onChange={(v) => setLora({ alpha: Math.round(v) })} />
              </Knob>
              <Knob label="Dropout" hint="lora_dropout" value={draft.lora.dropout.toFixed(2)}>
                <Slider aria-label="LoRA dropout" min={0} max={0.5} step={0.01} value={draft.lora.dropout} onChange={(v) => setLora({ dropout: v })} />
              </Knob>
              <Knob label="Layers that get an add-on" hint="lora_targets" wide>
                <Chips values={LORA_TARGETS} on={draft.lora.target_modules} onToggle={(t) => setLora({ target_modules: draft.lora.target_modules.includes(t) ? draft.lora.target_modules.filter((x) => x !== t) : [...draft.lora.target_modules, t] })} />
              </Knob>
              <Toggle label="Rank-stabilised (rsLoRA)" hint="use_rslora" checked={draft.lora.use_rslora} onChange={(v) => setLora({ use_rslora: v })} />
              <Toggle label="DoRA" hint="use_dora" checked={draft.lora.use_dora} onChange={(v) => setLora({ use_dora: v })} />
              <Toggle label="LoftQ start" hint="loftq" checked={draft.lora.loftq} disabled={draft.adapter !== 'qlora'} onChange={(v) => setLora({ loftq: v })} />
            </Section>
          )}
          <Section icon={Timer} tone="violet" title="How long and how fast">
            <LengthKnobs draft={draft} setHyper={setHyper} />
            <LrKnob value={draft.hyper.learning_rate} onChange={(v) => setHyper({ learning_rate: v })} />
            <Knob label="Schedule" hint="scheduler" wide>
              <div className="tr-schedrow">
                <Select value={draft.hyper.scheduler} onChange={(v) => setHyper({ scheduler: v as Hyper['scheduler'] })} options={SCHEDULERS.map((s) => ({ value: s, label: SCHEDULER_LABEL[s] }))} aria-label="Scheduler" />
                <SchedulerCurve scheduler={draft.hyper.scheduler} warm={warmupShare(draft.hyper, totalSteps)} />
              </div>
            </Knob>
            <Knob label="Warmup" hint="warmup" value={`${Math.round(draft.hyper.warmup_ratio * 100)}%`}>
              <Slider aria-label="Warmup share" min={0} max={0.2} step={0.01} value={draft.hyper.warmup_ratio} onChange={(v) => setHyper({ warmup_ratio: v, warmup_steps: 0 })} />
            </Knob>
            <Knob label="…or warmup steps" hint="warmup_steps">
              <NumberInput label="Warmup steps" value={draft.hyper.warmup_steps} min={0} max={100000} onChange={(v) => setHyper({ warmup_steps: Math.round(v) })} />
            </Knob>
          </Section>
          <Section icon={Package} tone="gold" title="Batches and length">
            <Knob label="Batch size" hint="batch_size">
              <NumberInput label="Batch size" value={draft.hyper.batch_size} min={1} max={512} onChange={(v) => setHyper({ batch_size: Math.round(v) })} />
            </Knob>
            <Knob label="Gradient accumulation" hint="grad_accum">
              <NumberInput label="Gradient accumulation" value={draft.hyper.grad_accum} min={1} max={1024} onChange={(v) => setHyper({ grad_accum: Math.round(v) })} />
            </Knob>
            <div className="tr-effbatch" data-testid="tr-effective-batch">
              <span className="tr-effbatch__eq">
                {draft.hyper.batch_size} <X size={11} aria-hidden /> {draft.hyper.grad_accum}
                {draft.gpus !== 'auto' && draft.gpus.length > 1 && <> <X size={11} aria-hidden /> {draft.gpus.length} GPUs</>} =
              </span>
              <b>{effectiveBatch(draft.hyper, draft.gpus)}</b>
              <span>examples per step</span>
              <HintIcon id="effective_batch" />
            </div>
            <Knob label="Longest example" hint="max_seq_len">
              <NumberInput label="Max sequence length" value={draft.hyper.max_seq_len} min={64} max={131072} step={256} suffix="tokens" onChange={(v) => setHyper({ max_seq_len: Math.round(v) })} />
            </Knob>
            <Toggle label="Packing" hint="packing" checked={draft.hyper.packing} onChange={(v) => setHyper({ packing: v })} />
            <Toggle label="Learn from answers only" hint="completion_only" checked={draft.hyper.completion_only} onChange={(v) => setHyper({ completion_only: v })} />
          </Section>
          <Section icon={Settings2} tone="neutral" title="Optimiser">
            <Knob label="Weight decay" hint="weight_decay">
              <NumberInput label="Weight decay" value={draft.hyper.weight_decay} min={0} max={1} step={0.01} onChange={(v) => setHyper({ weight_decay: v })} />
            </Knob>
            <Knob label="Optimiser" hint="optimizer">
              <Select value={draft.hyper.optimizer} onChange={(v) => setHyper({ optimizer: v as Hyper['optimizer'] })} options={OPTIMIZERS.map((o) => ({ value: o, label: o.replace(/_/g, ' ') }))} aria-label="Optimiser" />
            </Knob>
            <Knob label="Gradient clipping" hint="max_grad_norm">
              <NumberInput label="Max gradient norm" value={draft.hyper.max_grad_norm} min={0} max={100} step={0.1} onChange={(v) => setHyper({ max_grad_norm: v })} />
            </Knob>
            <Knob label="NEFTune noise" hint="neftune_alpha" value={draft.hyper.neftune_alpha || 'off'}>
              <Slider aria-label="NEFTune alpha" min={0} max={15} step={1} value={draft.hyper.neftune_alpha} onChange={(v) => setHyper({ neftune_alpha: v })} />
            </Knob>
            <Knob label="Seed" hint="seed">
              <NumberInput label="Seed" value={draft.hyper.seed} min={0} max={2 ** 31 - 1} onChange={(v) => setHyper({ seed: Math.round(v) })} />
            </Knob>
            <Knob label="Gradient checkpointing" hint="gradient_checkpointing">
              <Select value={draft.hyper.gradient_checkpointing} onChange={(v) => setHyper({ gradient_checkpointing: v as Hyper['gradient_checkpointing'] })} options={[{ value: 'unsloth', label: 'Unsloth (least memory)' }, { value: 'true', label: 'On' }, { value: 'false', label: 'Off (fastest)' }]} aria-label="Gradient checkpointing" />
            </Knob>
            <Knob label="Log every" hint="logging_steps">
              <NumberInput label="Logging steps" value={draft.hyper.logging_steps} min={1} max={10000} suffix="steps" onChange={(v) => setHyper({ logging_steps: Math.round(v) })} />
            </Knob>
          </Section>
          <Section icon={Target} tone="mint" title="Testing and checkpoints">
            <Knob label="Held back for testing" hint="eval_split" value={`${Math.round(draft.hyper.eval_split * 100)}%`}>
              <Slider aria-label="Eval split" min={0} max={0.5} step={0.01} value={draft.hyper.eval_split} onChange={(v) => setHyper({ eval_split: v })} />
            </Knob>
            <Knob label="Test every" hint="eval_steps">
              <NumberInput label="Eval steps" value={draft.hyper.eval_steps} min={0} max={1000000} suffix="steps" onChange={(v) => setHyper({ eval_steps: Math.round(v) })} />
            </Knob>
            <Knob label="Save every" hint="save_steps">
              <NumberInput label="Save steps" value={draft.hyper.save_steps} min={0} max={1000000} suffix="steps" onChange={(v) => setHyper({ save_steps: Math.round(v) })} />
            </Knob>
            <Knob label="Keep checkpoints" hint="save_total_limit">
              <NumberInput label="Save total limit" value={draft.hyper.save_total_limit} min={1} max={100} onChange={(v) => setHyper({ save_total_limit: Math.round(v) })} />
            </Knob>
            <Knob label="Early stopping" hint="early_stopping" value={draft.hyper.early_stopping_patience || 'off'}>
              <Slider aria-label="Early stopping patience" min={0} max={10} value={draft.hyper.early_stopping_patience} onChange={(v) => setHyper({ early_stopping_patience: v })} />
            </Knob>
          </Section>
          <MethodOptionsSection draft={draft} setOpts={setOpts} />
        </>
      )}

      <Section icon={MessageSquare} tone="violet" title="Chat and sample prompts">
        <Knob label="Chat template" hint="chat_template">
          <Select value={draft.chat_template ?? ''} onChange={(v) => setDraft((d) => ({ ...d, chat_template: v || null }))} options={[{ value: '', label: "The model's own" }, ...(info?.chat_templates ?? []).map((t) => ({ value: t, label: t }))]} aria-label="Chat template" />
        </Knob>
        <Knob label="System prompt" hint="system_prompt" wide>
          <Textarea rows={2} value={draft.system_prompt} maxLength={8000} onChange={(e) => setDraft((d) => ({ ...d, system_prompt: e.target.value }))} placeholder="You are the friendly support assistant of a bike shop." aria-label="System prompt" />
        </Knob>
        <Knob label="Sample prompts" hint="sample_prompts" wide>
          <PromptList value={draft.sample_prompts} onChange={(v) => setDraft((d) => ({ ...d, sample_prompts: v }))} />
        </Knob>
      </Section>

      <Section icon={Cpu} tone="mint" title="Where to train">
        <Knob label="GPU" hint="gpus" wide>
          <div className="tr-gpupick" role="group" aria-label="GPU">
            <button type="button" className={clsx('tr-chip', draft.gpus === 'auto' && 'is-on')} aria-pressed={draft.gpus === 'auto'} onClick={() => setDraft((d) => ({ ...d, gpus: 'auto' }))}>
              Any free
            </button>
            {(info?.gpus ?? []).map((g) => {
              const on = draft.gpus !== 'auto' && draft.gpus.includes(g.index);
              return (
                <button
                  key={g.index}
                  type="button"
                  className={clsx('tr-chip', on && 'is-on', g.busy && 'is-busy')}
                  aria-pressed={on}
                  onClick={() => setDraft((d) => {
                    const cur = d.gpus === 'auto' ? [] : d.gpus;
                    const next = on ? cur.filter((x) => x !== g.index) : [...cur, g.index].slice(-2);
                    return { ...d, gpus: next.length ? next : 'auto' };
                  })}
                  title={`${g.name}: ${(g.free_mb / 1024).toFixed(0)} of ${(g.vram_mb / 1024).toFixed(0)} GB free${g.busy ? ' (busy now; the run waits for it)' : ''}`}
                >
                  <Cpu size={12} aria-hidden /> GPU {g.index}
                  <span className={`tr-dot tr-dot--${g.busy ? 'busy' : 'free'}`} aria-hidden />
                </button>
              );
            })}
          </div>
        </Knob>
      </Section>

      <ExportSection draft={draft} setDraft={setDraft} info={info} />
    </div>
  );
}

function Section({ icon, tone, title, children }: { icon: typeof Cpu; tone: string; title: string; children: ReactNode }) {
  return (
    <section className="tr-card tr-knobsec">
      <SectionHeader icon={icon} tone={tone} size="sm" as="h4" title={title} />
      <div className="tr-knobs">{children}</div>
    </section>
  );
}

function Toggle({ label, hint, checked, onChange, disabled }: { label: string; hint: keyof typeof HINTS; checked: boolean; onChange: (v: boolean) => void; disabled?: boolean }) {
  return (
    <Knob label={label} hint={hint}>
      <Switch checked={checked} onChange={onChange} disabled={disabled} aria-label={label} />
    </Knob>
  );
}

function Chips<T extends string>({ values, on, onToggle, max }: { values: readonly T[]; on: readonly T[]; onToggle: (v: T) => void; max?: number }) {
  return (
    <div className="tr-chips">
      {values.map((v) => {
        const isOn = on.includes(v);
        return (
          <button key={v} type="button" className={clsx('tr-chip', isOn && 'is-on')} aria-pressed={isOn} disabled={!isOn && max != null && on.length >= max} onClick={() => onToggle(v)}>
            {isOn && <Check size={11} aria-hidden />}
            {v}
          </button>
        );
      })}
    </div>
  );
}

function LengthKnobs({ draft, setHyper }: { draft: TrainingDraft; setHyper: SetHyper }) {
  const bySteps = draft.hyper.max_steps > 0;
  return (
    <>
      <Knob label="Train for" hint={bySteps ? 'max_steps' : 'epochs'}>
        <div className="tr-lenrow">
          <Segmented
            aria-label="Train for"
            size="sm"
            value={bySteps ? 'steps' : 'epochs'}
            onChange={(v) => setHyper(v === 'steps' ? { max_steps: draft.method === 'grpo' ? 250 : 200 } : { max_steps: 0 })}
            options={[{ value: 'epochs', label: 'Passes' }, { value: 'steps', label: 'Steps' }]}
          />
          {bySteps ? (
            <NumberInput label="Max steps" value={draft.hyper.max_steps} min={1} max={10_000_000} step={10} suffix="steps" onChange={(v) => setHyper({ max_steps: Math.round(v) })} />
          ) : (
            <NumberInput label="Epochs" value={draft.hyper.epochs} min={0.01} max={100} step={0.5} suffix="passes" onChange={(v) => setHyper({ epochs: v })} />
          )}
        </div>
      </Knob>
    </>
  );
}

function LrKnob({ value, onChange }: { value: number; onChange: (v: number) => void }) {
  return (
    <Knob label="Learning rate" hint="learning_rate" value={<span className="tr-mono" data-testid="tr-lr">{formatLr(value)}</span>}>
      <Slider aria-label="Learning rate (log scale)" min={0} max={1000} value={lrToSlider(value)} format={(p) => formatLr(sliderToLr(p))} onChange={(p) => onChange(sliderToLr(p))} />
      <div className="tr-lrscale" aria-hidden>
        <span>1e-7</span>
        <span>gentle</span>
        <span>1e-4</span>
        <span>bold</span>
        <span>1e-2</span>
      </div>
    </Knob>
  );
}

function PromptList({ value, onChange }: { value: string[]; onChange: (v: string[]) => void }) {
  const [text, setText] = useState('');
  const add = () => {
    const t = text.trim();
    if (!t || value.length >= 8) return;
    onChange([...value, t]);
    setText('');
  };
  return (
    <div className="tr-prompts">
      {value.map((p, i) => (
        <div key={i} className="tr-prompts__item">
          <MessageSquare size={13} aria-hidden />
          <span className="tr-grow">{p}</span>
          <button type="button" className="tr-x" aria-label={`Remove prompt ${i + 1}`} onClick={() => onChange(value.filter((_v, j) => j !== i))}>
            <X size={13} />
          </button>
        </div>
      ))}
      {value.length < 8 && (
        <div className="tr-row">
          <Input value={text} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); add(); } }} placeholder="A question you want to watch it learn to answer" aria-label="New sample prompt" maxLength={4000} />
          <Button size="sm" icon={<Plus size={14} />} onClick={add} disabled={!text.trim()}>Add</Button>
        </div>
      )}
    </div>
  );
}

function MethodOptionsSection({ draft, setOpts }: { draft: TrainingDraft; setOpts: SetOpts }) {
  const m = draft.method;
  const o = draft.options;
  if (m === 'sft' || m === 'pretrain') return null;
  return (
    <Section icon={FlaskConical} tone={METHOD_VISUAL[m].tone} title={`${METHOD_INFO[m].label} options`}>
      {(m === 'dpo' || m === 'orpo' || m === 'simpo' || m === 'kto') && (
        <Knob label="Beta" hint="beta" value={o.beta.toFixed(2)}>
          <Slider aria-label="Beta" min={0} max={2} step={0.01} value={o.beta} onChange={(v) => setOpts({ beta: v })} />
        </Knob>
      )}
      {m === 'dpo' && (
        <Knob label="Loss" hint="dpo_loss">
          <Select value={o.dpo_loss} onChange={(v) => setOpts({ dpo_loss: v as MethodOptions['dpo_loss'] })} options={['sigmoid', 'ipo', 'hinge', 'robust', 'bco_pair']} aria-label="DPO loss" />
        </Knob>
      )}
      {m === 'simpo' && (
        <Knob label="Gamma" hint="simpo_gamma" value={o.simpo_gamma.toFixed(2)}>
          <Slider aria-label="SimPO gamma" min={0} max={3} step={0.05} value={o.simpo_gamma} onChange={(v) => setOpts({ simpo_gamma: v })} />
        </Knob>
      )}
      {m === 'kto' && (
        <>
          <Knob label="Weight of thumbs up" hint="kto_desirable_weight">
            <NumberInput label="Desirable weight" value={o.kto_desirable_weight} min={0} max={10} step={0.1} onChange={(v) => setOpts({ kto_desirable_weight: v })} />
          </Knob>
          <Knob label="Weight of thumbs down" hint="kto_undesirable_weight">
            <NumberInput label="Undesirable weight" value={o.kto_undesirable_weight} min={0} max={10} step={0.1} onChange={(v) => setOpts({ kto_undesirable_weight: v })} />
          </Knob>
        </>
      )}
      {m === 'grpo' && (
        <>
          <Knob label="Tries per prompt" hint="num_generations">
            <NumberInput label="Generations" value={o.num_generations} min={2} max={64} onChange={(v) => setOpts({ num_generations: Math.round(v) })} />
          </Knob>
          <Knob label="Longest prompt" hint="max_prompt_len">
            <NumberInput label="Max prompt length" value={o.max_prompt_len} min={16} max={32768} step={64} suffix="tokens" onChange={(v) => setOpts({ max_prompt_len: Math.round(v) })} />
          </Knob>
          <Knob label="Longest answer" hint="max_completion_len">
            <NumberInput label="Max completion length" value={o.max_completion_len} min={16} max={32768} step={64} suffix="tokens" onChange={(v) => setOpts({ max_completion_len: Math.round(v) })} />
          </Knob>
          <Knob label="Temperature" hint="temperature" value={o.temperature.toFixed(1)}>
            <Slider aria-label="Temperature" min={0} max={2} step={0.1} value={o.temperature} onChange={(v) => setOpts({ temperature: v })} />
          </Knob>
          <Knob label="Rewards" hint="rewards" wide>
            <RewardBuilder rewards={o.rewards} onChange={(r) => setOpts({ rewards: r })} />
          </Knob>
        </>
      )}
      {m === 'cpt' && (
        <>
          <Knob label="Also train the word table" hint="train_embeddings">
            <Switch checked={o.train_embeddings} onChange={(v) => setOpts({ train_embeddings: v })} aria-label="Train embeddings" />
          </Knob>
          <Knob label="Word-table learning rate" hint="embedding_lr" value={formatLr(o.embedding_lr)}>
            <Slider aria-label="Embedding learning rate" min={0} max={1000} value={lrToSlider(o.embedding_lr)} format={(p) => formatLr(sliderToLr(p))} onChange={(p) => setOpts({ embedding_lr: sliderToLr(p) })} />
          </Knob>
        </>
      )}
      {m === 'distill' && (
        <>
          <Knob label="How the teacher teaches" hint="distill_mode" wide>
            <Segmented aria-label="Distillation mode" value={o.distill_mode} onChange={(v) => setOpts({ distill_mode: v })} options={[{ value: 'data', label: 'By its data' }, { value: 'logits', label: 'By its probabilities' }]} />
          </Knob>
          {o.distill_mode === 'logits' && (
            <>
              <Knob label="Teacher (Hugging Face)" hint="teacher_hf">
                <Input value={o.teacher_hf ?? ''} onChange={(e) => setOpts({ teacher_hf: e.target.value })} placeholder="unsloth/Qwen3-14B" spellCheck={false} aria-label="Teacher repo" />
              </Knob>
              <Knob label="Copy the teacher" hint="distill_alpha" value={o.distill_alpha.toFixed(2)}>
                <Slider aria-label="Distillation alpha" min={0} max={1} step={0.05} value={o.distill_alpha} onChange={(v) => setOpts({ distill_alpha: v })} />
              </Knob>
              <Knob label="Softness" hint="distill_temperature" value={o.distill_temperature.toFixed(1)}>
                <Slider aria-label="Distillation temperature" min={0.5} max={10} step={0.5} value={o.distill_temperature} onChange={(v) => setOpts({ distill_temperature: v })} />
              </Knob>
            </>
          )}
        </>
      )}
    </Section>
  );
}

/** Add, remove and tune GRPO's rewards: type, weight, and the pattern or length the type uses. */
export function RewardBuilder({ rewards, onChange }: { rewards: MethodOptions['rewards']; onChange: (r: MethodOptions['rewards']) => void }) {
  const [adding, setAdding] = useState<MethodOptions['rewards'][number]['type']>('numeric');
  const total = rewards.reduce((n, r) => n + Math.max(0, r.weight), 0) || 1;
  return (
    <div className="tr-rewards" data-testid="tr-rewards">
      {rewards.map((r, i) => {
        const info = REWARD_INFO[r.type];
        return (
          <div key={i} className="tr-reward">
            <span className="tr-reward__bar" style={{ width: `${(Math.max(0, r.weight) / total) * 100}%` }} aria-hidden />
            <Select value={r.type} onChange={(t) => onChange(updateReward(rewards, i, { type: t as typeof r.type }))} options={GRPO_REWARDS.map((t) => ({ value: t, label: REWARD_INFO[t].label }))} size="sm" aria-label={`Reward ${i + 1} type`} />
            <label className="tr-reward__weight">
              <span>weight</span>
              <NumberInput label={`Reward ${i + 1} weight`} value={r.weight} min={-10} max={10} step={0.1} onChange={(v) => onChange(updateReward(rewards, i, { weight: v }))} />
            </label>
            {info.field === 'pattern' && (
              <Input value={r.pattern ?? ''} placeholder={info.placeholder} onChange={(e) => onChange(updateReward(rewards, i, { pattern: e.target.value }))} aria-label={`Reward ${i + 1} ${r.type === 'regex' ? 'pattern' : 'tags'}`} className="tr-reward__field" spellCheck={false} />
            )}
            {info.field === 'target' && (
              <NumberInput label={`Reward ${i + 1} target length`} value={r.target ?? 800} min={1} max={100000} step={50} suffix="chars" onChange={(v) => onChange(updateReward(rewards, i, { target: Math.round(v) }))} />
            )}
            <span className="tr-reward__hint">{info.hint}</span>
            <button type="button" className="tr-x" aria-label={`Remove reward ${i + 1}`} onClick={() => onChange(removeReward(rewards, i))}>
              <Trash2 size={14} />
            </button>
          </div>
        );
      })}
      {rewards.length === 0 && <p className="tr-problem">Add at least one reward: it is how the model knows what "good" means.</p>}
      <div className="tr-row">
        <Select value={adding} onChange={(v) => setAdding(v as typeof adding)} options={GRPO_REWARDS.map((t) => ({ value: t, label: REWARD_INFO[t].label }))} size="sm" aria-label="Reward to add" />
        <Button size="sm" icon={<Plus size={14} />} onClick={() => onChange(addReward(rewards, adding))} disabled={rewards.length >= 16}>
          Add reward
        </Button>
      </div>
    </div>
  );
}

function ExportSection({ draft, setDraft, info }: { draft: TrainingDraft; setDraft: WizardProps['setDraft']; info: TrainingInfo | null }) {
  const e = draft.export;
  const setE = (p: Partial<TrainingDraft['export']>) => setDraft((d) => ({ ...d, export: { ...d.export, ...p } }));
  return (
    <section className="tr-card tr-knobsec">
      <SectionHeader
        icon={Package}
        tone="gold"
        size="sm"
        as="h4"
        title="When it finishes"
        subtitle="Make files you can run elsewhere, and put the model in chat. You can also export later from the run."
        actions={<Switch checked={draft.exportAtEnd} onChange={(v) => setDraft((d) => ({ ...d, exportAtEnd: v }))} label="Export at the end" aria-label="Export at the end" />}
      />
      {draft.exportAtEnd && <ExportFields value={e} onChange={setE} canRegister={info?.can_register ?? false} runName={draft.name || autoName(draft, info)} scratch={draft.method === 'pretrain'} lora={draft.method !== 'pretrain' && draft.adapter !== 'full'} adapterBases={info?.adapter_bases ?? []} />}
    </section>
  );
}

/** The export options (shared by the wizard and the run's export dialog). */
export function ExportFields({ value: e, onChange: setE, canRegister, runName, scratch, lora = !scratch, adapterBases = [] }: { value: TrainingDraft['export']; onChange: (p: Partial<TrainingDraft['export']>) => void; canRegister: boolean; runName: string; scratch?: boolean; lora?: boolean; adapterBases?: NonNullable<TrainingInfo['adapter_bases']> }) {
  const target = e.register_adapter;
  return (
    <div className="tr-knobs">
      <Knob label="Merged 16-bit model" hint="export_merged">
        <Switch checked={e.merged || e.gguf.length > 0} disabled={e.gguf.length > 0} onChange={(v) => setE({ merged: v })} aria-label="Merged model" />
      </Knob>
      {!scratch && (
        <Knob label="Keep the adapter" hint="export_adapter">
          <Switch checked={e.adapter} onChange={(v) => setE({ adapter: v })} aria-label="Keep the adapter" />
        </Knob>
      )}
      <Knob label="GGUF files" hint="export_gguf" wide>
        <Chips values={GGUF_QUANTS} on={e.gguf} max={4} onToggle={(q) => setE({ gguf: e.gguf.includes(q) ? e.gguf.filter((x) => x !== q) : [...e.gguf, q] })} />
      </Knob>
      {lora && (
        <>
          <Knob label="LoRA as a GGUF adapter" hintText="Only the adapter, converted for llama.cpp (a few MB). Chat loads it on top of a GGUF of the same base, so one base model serves many adapters.">
            <Switch checked={e.adapter_gguf ?? false} onChange={(v) => setE({ adapter_gguf: v, ...(v ? {} : { register_adapter: undefined }) })} aria-label="LoRA as a GGUF adapter" data-testid="tr-export-adapter-gguf" />
          </Knob>
          {e.adapter_gguf && (
            <Knob label="Adapter precision" hintText="f16 keeps it as trained; q8_0 halves the file with a tiny loss.">
              <Segmented<(typeof ADAPTER_GGUF_TYPES)[number]> aria-label="Adapter precision" size="sm" value={e.adapter_gguf_type ?? 'f16'} onChange={(t) => setE({ adapter_gguf_type: t })} options={ADAPTER_GGUF_TYPES.map((t) => ({ value: t, label: t }))} />
            </Knob>
          )}
          {e.adapter_gguf && canRegister && (
            <>
              <Knob label="Add to chat on" hintText="A model of your library with the same base: the adapter shows up in chat as its own model and runs on that model's replicas. They load it after a restart (Models → Restart to apply).">
                <Select
                  value={target?.base_model ?? ''}
                  onChange={(v) => setE({ register_adapter: v ? { scale: 1, ...target, base_model: v } : undefined })}
                  options={[{ value: '', label: 'Do not add' }, ...adapterBases.map((b) => ({ value: b.id, label: b.arch ? `${b.label} (${b.arch})` : b.label }))]}
                  aria-label="Add to chat on"
                  data-testid="tr-export-adapter-base"
                />
              </Knob>
              {target && (
                <>
                  <Knob label="Chat model id" hintText="How chat and the API name it. a-z, 0-9, dot, dash, underscore.">
                    <Input value={target.model_id ?? ''} placeholder={`${target.base_model}-${exportModelId(runName)}`.slice(0, 64)} onChange={(ev) => setE({ register_adapter: { ...target, model_id: ev.target.value.toLowerCase() || undefined } })} spellCheck={false} aria-label="Chat model id" />
                  </Knob>
                  <Knob label="Label" hintText="The name in the model picker, e.g. “Qwen3.8 27B + Pie persona”.">
                    <Input value={target.label ?? ''} placeholder={`${target.base_model} + ${runName}`} onChange={(ev) => setE({ register_adapter: { ...target, label: ev.target.value || undefined } })} maxLength={120} aria-label="Adapter label" />
                  </Knob>
                  <Knob label="Strength" hintText="1 = as trained, 0 = the base model. Can be changed later without a restart.">
                    <Slider value={target.scale ?? 1} min={0} max={2} step={0.05} onChange={(v) => setE({ register_adapter: { ...target, scale: Math.round(v * 100) / 100 } })} aria-label="Adapter strength" format={(v) => v.toFixed(2)} />
                  </Knob>
                </>
              )}
            </>
          )}
        </>
      )}
      {canRegister ? (
        <>
          <Knob label="Add to my models" hint="export_register">
            <Switch checked={e.register} disabled={e.gguf.length === 0} onChange={(v) => setE({ register: v })} aria-label="Add to my models" />
          </Knob>
          {e.register && (
            <>
              <Knob label="Model id" hintText="How chat and the API name it. a-z, 0-9, dot, dash, underscore.">
                <Input value={e.model_id ?? ''} placeholder={exportModelId(runName)} onChange={(ev) => setE({ model_id: ev.target.value.toLowerCase() })} spellCheck={false} aria-label="Model id" />
              </Knob>
              <Knob label="Label" hintText="The friendly name in the model picker.">
                <Input value={e.label ?? ''} placeholder={runName} onChange={(ev) => setE({ label: ev.target.value })} maxLength={120} aria-label="Label" />
              </Knob>
            </>
          )}
        </>
      ) : (
        <p className="tr-muted tr-knob--wide">Adding models to the chat library needs an admin; you can still download the files.</p>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ step 5: review */

function ReviewStep({ draft, setDraft, info, datasets, problems }: { draft: TrainingDraft; setDraft: WizardProps['setDraft']; info: TrainingInfo | null; datasets: Dataset[]; problems: ReturnType<typeof draftProblems> }) {
  const base = draft.method === 'pretrain' ? `New ${PRETRAIN_PRESETS[draft.pretrain.preset as keyof typeof PRETRAIN_PRESETS]?.label ?? 'custom'} model` : draft.base.kind === 'hub' ? (baseInfo(draft.base.repo, info)?.label ?? draft.base.repo) : draft.base.kind === 'run' ? `Run ${draft.base.run}` : '–';
  const picked = datasets.filter((d) => draft.datasets.includes(d.id));
  const h = draft.hyper;
  const all = (Object.entries(problems) as [WizardStep, string[]][]).filter(([, p]) => p.length);
  return (
    <div className="tr-step">
      <SectionHeader icon={Rocket} tone="gold" title="Ready to train?" subtitle="Check the plan. The run starts as soon as a GPU is free; you can cancel it at any time and resume later." />
      <Knob label="Name" hintText="Shown in the runs list and as the model's label." showHint={false}>
        <Input value={draft.name} placeholder={autoName(draft, info)} onChange={(e) => setDraft((d) => ({ ...d, name: e.target.value }))} maxLength={120} aria-label="Run name" data-testid="tr-name" />
      </Knob>
      {isCourse(draft) ? <CourseReview draft={draft} info={info} /> : (
      <div className="tr-review">
        <ReviewCard icon={<MethodIcon method={draft.method} size="md" />} title="Method" value={METHOD_INFO[draft.method].label} />
        <ReviewCard icon={<IconTile icon={Box} tone="ice" size="md" />} title="Base" value={base} sub={draft.method === 'pretrain' ? `~${formatBillions(pretrainParamsB(draft.pretrain))} parameters` : draft.adapter.toUpperCase()} />
        <ReviewCard icon={<IconTile icon={Database} tone="ice" size="md" />} title="Data" value={picked.length ? picked.map((d) => d.name).join(', ') : 'none yet'} sub={`${picked.reduce((n, d) => n + d.rows, 0).toLocaleString('en-US')} rows${draft.eval_dataset ? ' + a test set' : ` · ${Math.round(h.eval_split * 100)}% held back`}`} />
        <ReviewCard
          icon={<IconTile icon={SlidersHorizontal} tone="gold" size="md" />}
          title="Settings"
          value={`${h.max_steps > 0 ? `${h.max_steps} steps` : `${h.epochs} pass${h.epochs === 1 ? '' : 'es'}`} · lr ${formatLr(h.learning_rate)} · ${SCHEDULER_LABEL[h.scheduler].toLowerCase()}`}
          sub={`batch ${effectiveBatch(h, draft.gpus)} · ${h.max_seq_len} tokens${draft.adapter !== 'full' ? ` · LoRA r${draft.lora.r}` : ''}${draft.preset ? ` · ${PRESETS.find((p) => p.id === draft.preset)?.label}` : ' · custom'}`}
        />
        <ReviewCard icon={<IconTile icon={Cpu} tone="mint" size="md" />} title="GPU" value={draft.gpus === 'auto' ? 'The first free one' : draft.gpus.map((g) => `GPU ${g}`).join(' + ')} />
        <ReviewCard icon={<IconTile icon={Package} tone="gold" size="md" />} title="At the end" value={draft.exportAtEnd ? [draft.export.merged && 'merged', ...draft.export.gguf.map((q) => q.toUpperCase()), draft.export.register && 'add to chat'].filter(Boolean).join(', ') : 'Keep the checkpoints'} sub={draft.sample_prompts.length ? `${draft.sample_prompts.length} sample prompt${draft.sample_prompts.length === 1 ? '' : 's'} at each checkpoint` : 'No sample prompts'} />
      </div>
      )}
      {all.length > 0 ? (
        <Callout tone="warn" title="Fix these first">
          <ul className="tr-plain">
            {all.flatMap(([s, list]) => list.map((p) => <li key={s + p}><b>{stepLabel(s, draft.method)}:</b> {p}</li>))}
          </ul>
        </Callout>
      ) : info && !info.available ? (
        <Callout tone="warn" title="Training is not available on this server">{info.detail ?? ''}</Callout>
      ) : (
        <Callout tone="ok" title="All set">Watch the loss on the run page: it should fall quickly, then level off. Try the model at each checkpoint.</Callout>
      )}
    </div>
  );
}

/** The review of a teaching course: who teaches whom, what, and how the rounds go. */
function CourseReview({ draft, info }: { draft: TrainingDraft; info: TrainingInfo | null }) {
  const t = teachOf(draft);
  const skills = courseSkills(t);
  const teacher = info?.teachers.find((x) => x.id === t.teacher)?.label ?? (t.teacher || 'not picked');
  const boosted = skills.filter((x) => x.focus === 'boost');
  const labelOf = (id: string, label?: string) => label ?? TEACH_SKILLS.find((x) => x.id === id)?.label ?? id;
  return (
    <div className="tr-review">
      <ReviewCard icon={<IconTile icon={GraduationCap} tone="orchid" size="md" />} title="Teacher → student" value={`${teacher} → ${studentLabel(draft, info)}`} sub={t.student === 'new' ? `${draft.pretrain.preset === 'custom' ? 'custom size' : draft.pretrain.preset} · all weights` : draft.adapter.toUpperCase()} />
      <ReviewCard icon={<IconTile icon={Target} tone="gold" size="md" />} title="Skills" value={skills.map((x) => labelOf(x.id, x.label)).join(', ') || 'none yet'} sub={boosted.length ? `Boosted: ${boosted.map((x) => labelOf(x.id, x.label)).join(', ')}` : 'None boosted'} />
      <ReviewCard
        icon={<IconTile icon={Layers} tone="violet" size="md" />}
        title="Rounds"
        value={`${t.student === 'new' ? `${Math.max(1, t.foundation_rounds)} foundation + ` : ''}${t.rounds} lesson round${t.rounds === 1 ? '' : 's'} × ${t.lessons_per_round.toLocaleString('en-US')} lessons`}
        sub={`${t.exam_per_skill} exam questions per skill · stop at ${t.target_score}/10${t.adapt ? ' · focuses on weak skills' : ''}${t.min_quality ? ` · quality bar ${t.min_quality}` : ''}`}
      />
      <ReviewCard icon={<IconTile icon={Package} tone="gold" size="md" />} title="At the end" value={draft.exportAtEnd ? [draft.export.merged && 'merged', ...draft.export.gguf.map((q) => q.toUpperCase()), draft.export.register && 'add to chat'].filter(Boolean).join(', ') : 'Keep the final run'} sub="The export runs on the last round's model" />
    </div>
  );
}

function ReviewCard({ icon, title, value, sub }: { icon: ReactNode; title: string; value: ReactNode; sub?: ReactNode }) {
  return (
    <div className="tr-reviewcard">
      {icon}
      <div className="tr-grow">
        <div className="tr-reviewcard__title">{title}</div>
        <div className="tr-reviewcard__value">{value}</div>
        {sub && <div className="tr-reviewcard__sub">{sub}</div>}
      </div>
    </div>
  );
}

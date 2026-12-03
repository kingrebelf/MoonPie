/** The recipe editor: name, the blank(s), and the steps lined up in order. Deliberately a list, not a node graph. */
import { useMemo, useState } from 'react';
import { ArrowDown, ArrowUp, Plus, Trash2 } from 'lucide-react';
import { RECIPE_KIND_LABEL, RECIPE_LIMITS, RECIPE_SOURCE_SETTING, llmFields, recipeIssues } from '@moonpie/shared';
import type { RecipeDoc, RecipeStep, RecipeStepKind } from '@moonpie/shared';
import { Button, Callout, Dialog, Field, Input, Select, Switch, Textarea } from '@moonpie/ui';
import { KIND_HINT, MAIN_TEXT, STEP_KINDS, newStep, renameStep, sourceOf, withSetting } from './model';

const ID = /^[a-z][a-z0-9_]{0,23}$/;

function StepRow({ step, index, doc, onChange, onMove, onRemove }: { step: RecipeStep; index: number; doc: RecipeDoc; onChange: (next: RecipeStep) => void; onMove: (by: number) => void; onRemove: () => void }) {
  const [raw, setRaw] = useState<string | null>(null);
  const main = MAIN_TEXT[step.kind];
  const sourceKey = RECIPE_SOURCE_SETTING[step.kind];
  const pictures = doc.steps.slice(0, index).filter((s) => s.kind === 'image' || s.kind === 'cutout');
  const fields = step.kind === 'llm' ? Object.entries(llmFields(step)) : [];
  const variations = typeof step.settings.variations === 'number' ? step.settings.variations : 1;
  const canVary = step.kind === 'image' || step.kind === '3d' || step.kind === 'sound' || step.kind === 'music' || step.kind === 'video';
  const setFields = (next: [string, string][]): void => onChange(withSetting(step, 'fields', Object.fromEntries(next)));
  return (
    <li className="rcp-step" data-testid={`recipe-step-${step.id}`}>
      <header className="rcp-step__head">
        <span className="rcp-step__n">{index + 1}</span>
        <Input aria-label="Step title" value={step.title ?? ''} maxLength={40} placeholder={RECIPE_KIND_LABEL[step.kind]} onChange={(e) => onChange({ ...step, title: e.target.value })} />
        <span className="rcp-step__kind" title={KIND_HINT[step.kind]}>{RECIPE_KIND_LABEL[step.kind]} · <code>{step.id}</code></span>
        <span className="rcp-step__tools">
          <Button size="sm" variant="ghost" aria-label="Move up" icon={<ArrowUp size={14} />} disabled={index === 0} onClick={() => onMove(-1)} />
          <Button size="sm" variant="ghost" aria-label="Move down" icon={<ArrowDown size={14} />} disabled={index === doc.steps.length - 1} onClick={() => onMove(1)} />
          <Button size="sm" variant="ghost" aria-label={`Remove the step ${step.title || step.id}`} icon={<Trash2 size={14} />} onClick={onRemove} />
        </span>
      </header>
      <p className="rcp-step__hint">{KIND_HINT[step.kind]}</p>
      {sourceKey && (
        <Field label="Picture from">
          <Select
            value={sourceOf(step)}
            onChange={(v) => onChange(withSetting(step, sourceKey, v ? `{{steps.${v}.result}}` : undefined))}
            options={[...(step.kind === 'video' ? [{ value: '', label: 'No first frame (prompt only)' }] : pictures.length ? [] : [{ value: '', label: 'Add a Paint step before this one' }]), ...pictures.map((s) => ({ value: s.id, label: `${s.title || RECIPE_KIND_LABEL[s.kind]} (${s.id})` }))]}
          />
        </Field>
      )}
      {main && (
        <Field label={main.label} hint={step.kind === 'assemble' ? 'Empty: the recipe\'s name.' : 'Use {{input}} for the blank, {{steps.write.prompt}} for a written field.'}>
          <Textarea rows={step.kind === 'llm' ? 3 : 2} value={typeof step.settings[main.key] === 'string' ? (step.settings[main.key] as string) : ''} onChange={(e) => onChange(withSetting(step, main.key, e.target.value))} />
        </Field>
      )}
      {step.kind === 'llm' && (
        <div className="rcp-fields">
          <span className="rcp-fields__label">Fields it writes</span>
          {fields.map(([name, what], i) => (
            <div className="rcp-fields__row" key={i}>
              <Input aria-label="Field name" value={name} maxLength={24} invalid={!ID.test(name)} onChange={(e) => setFields(fields.map((f, j) => (j === i ? [e.target.value.toLowerCase().replace(/[^a-z0-9_]/g, '_'), f[1]] : f)))} />
              <Input aria-label="What to write in it" value={what} maxLength={200} placeholder="What to write in it" onChange={(e) => setFields(fields.map((f, j) => (j === i ? [f[0], e.target.value] : f)))} />
              <Button size="sm" variant="ghost" aria-label={`Remove the field ${name}`} icon={<Trash2 size={13} />} disabled={fields.length <= 1} onClick={() => setFields(fields.filter((_f, j) => j !== i))} />
            </div>
          ))}
          <Button size="sm" variant="ghost" icon={<Plus size={13} />} disabled={fields.length >= RECIPE_LIMITS.maxFields} onClick={() => setFields([...fields, [`field_${fields.length + 1}`, '']])}>Add a field</Button>
        </div>
      )}
      {canVary && (
        <div className="rcp-step__vary">
          <Field label="Variations">
            <Select value={String(variations)} onChange={(v) => onChange({ ...withSetting(step, 'variations', v === '1' ? undefined : Number(v)), ...(v === '1' ? { pick: false } : {}) })} options={['1', '2', '3', '4']} />
          </Field>
          <Switch checked={step.pick === true} disabled={variations < 2} onChange={(on) => onChange({ ...step, pick: on })} label="Stop and let me pick one" description="Runs nobody watches (schedule, webhook, tonight) take the first." />
        </div>
      )}
      <details className="rcp-step__raw" onToggle={(e) => setRaw((e.target as HTMLDetailsElement).open ? JSON.stringify(step.settings, null, 2) : null)}>
        <summary>All settings (JSON)</summary>
        {raw !== null && (
          <Textarea
            rows={6}
            aria-label="Step settings as JSON"
            className="rcp-mono"
            value={raw}
            onChange={(e) => {
              setRaw(e.target.value);
              try {
                const parsed: unknown = JSON.parse(e.target.value);
                if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) onChange({ ...step, settings: parsed as Record<string, unknown> });
              } catch {
                /* keep typing */
              }
            }}
          />
        )}
        <p className="rcp-step__hint">The same fields the studio's own request takes (size, seed, engine, voice, seconds...).</p>
      </details>
    </li>
  );
}

export function RecipeEditor({ open, initial, title, notes, busy, error, onSave, onClose }: { open: boolean; initial: RecipeDoc; title: string; notes?: readonly string[]; busy: boolean; error: string | null; onSave: (doc: RecipeDoc) => void; onClose: () => void }) {
  const [doc, setDoc] = useState<RecipeDoc>(initial);
  const [add, setAdd] = useState<RecipeStepKind>('image');
  const issues = useMemo(() => [...(doc.name.trim() ? [] : ['give the recipe a name']), ...recipeIssues(doc)], [doc]);
  const setStep = (index: number, next: RecipeStep): void => setDoc((d) => ({ ...d, steps: d.steps.map((s, i) => (i === index ? next : s)) }));
  const move = (index: number, by: number): void => setDoc((d) => {
    const steps = [...d.steps];
    const [step] = steps.splice(index, 1);
    steps.splice(index + by, 0, step as RecipeStep);
    return { ...d, steps };
  });
  const blank = doc.blanks[0];
  const second = doc.blanks[1];
  return (
    <Dialog
      open={open}
      onClose={onClose}
      width={860}
      title={title}
      description="Line up whole steps. Each one is an ordinary job: you can open it, redo it or swap its result when the recipe runs."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button variant="primary" loading={busy} disabled={issues.length > 0} onClick={() => onSave({ ...doc, name: doc.name.trim() })} data-testid="recipe-save">Save recipe</Button>
        </>
      }
    >
      <div className="rcp-editor">
        {notes && notes.length > 0 && <Callout tone="info" title="Not carried over">{notes.map((n) => <p key={n}>{n}</p>)}</Callout>}
        <div className="rcp-editor__top">
          <Field label="Name"><Input value={doc.name} maxLength={80} placeholder="Desk toy from one line" onChange={(e) => setDoc({ ...doc, name: e.target.value })} data-testid="recipe-name" /></Field>
          <Field label="What it makes" optional><Input value={doc.description} maxLength={500} onChange={(e) => setDoc({ ...doc, description: e.target.value })} /></Field>
        </div>
        <div className="rcp-editor__top">
          <Field label="The blank" hint="What you fill in each time: {{input}} in the steps.">
            <Input value={blank?.label ?? ''} maxLength={60} placeholder="The toy" onChange={(e) => setDoc({ ...doc, blanks: [{ name: 'input', example: '', ...blank, label: e.target.value }, ...doc.blanks.slice(1)] })} />
          </Field>
          <Field label="Example" optional>
            <Input value={blank?.example ?? ''} maxLength={300} placeholder="a tin robot gardener with a tiny watering can" onChange={(e) => setDoc({ ...doc, blanks: [{ name: 'input', label: 'The blank', ...blank, example: e.target.value }, ...doc.blanks.slice(1)] })} />
          </Field>
        </div>
        {second ? (
          <div className="rcp-editor__top">
            <Field label="Second blank" hint={`{{inputs.${second.name}}} in the steps.`}>
              <Input value={second.label} maxLength={60} onChange={(e) => setDoc({ ...doc, blanks: [doc.blanks[0] ?? { name: 'input', label: 'The blank', example: '' }, { ...second, label: e.target.value }] })} />
            </Field>
            <Field label="Example" optional action={<Button size="sm" variant="ghost" onClick={() => setDoc({ ...doc, blanks: doc.blanks.slice(0, 1) })}>Remove</Button>}>
              <Input value={second.example} maxLength={300} onChange={(e) => setDoc({ ...doc, blanks: [doc.blanks[0] ?? { name: 'input', label: 'The blank', example: '' }, { ...second, example: e.target.value }] })} />
            </Field>
          </div>
        ) : (
          doc.blanks.length === 1 && <Button size="sm" variant="ghost" icon={<Plus size={13} />} onClick={() => setDoc({ ...doc, blanks: [...doc.blanks, { name: 'second', label: 'Second blank', example: '' }] })}>Add a second blank</Button>
        )}
        <ol className="rcp-steps">
          {doc.steps.map((step, index) => (
            <StepRow key={`${step.id}-${index}`} step={step} index={index} doc={doc} onChange={(next) => setStep(index, next)} onMove={(by) => move(index, by)} onRemove={() => setDoc((d) => ({ ...d, steps: d.steps.filter((_s, i) => i !== index) }))} />
          ))}
        </ol>
        <div className="rcp-add">
          <Select<RecipeStepKind> aria-label="Kind of step to add" value={add} onChange={(v) => setAdd(v)} options={STEP_KINDS.map((kind) => ({ value: kind, label: RECIPE_KIND_LABEL[kind] }))} />
          <Button icon={<Plus size={14} />} disabled={doc.steps.length >= RECIPE_LIMITS.maxSteps} onClick={() => setDoc((d) => ({ ...d, steps: [...d.steps, newStep(add, d.steps)] }))} data-testid="recipe-add-step">Add step</Button>
          <span className="rcp-step__hint">{KIND_HINT[add]}</span>
        </div>
        {issues.length > 0 && <Callout tone="warn" title="Before it can be saved">{issues.slice(0, 5).map((issue) => <p key={issue}>{issue}</p>)}</Callout>}
        {error && <Callout tone="danger" title="The server did not take that">{error}</Callout>}
      </div>
    </Dialog>
  );
}

export { renameStep };

/**
 * Recipes (`/workflows/recipes`, docs/RECIPES.md): saved chains of studio steps with one or two blanks. Pick one, fill
 * the blank, press Bake, and one card shows the chain filling in from left to right.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { Ban, CalendarClock, ChefHat, Check, Copy, Download, FileUp, MessageSquare, Moon, Pencil, Plus, RotateCcw, Share2, Trash2, Webhook, Wrench } from 'lucide-react';
import { ROUTES, aboutGpuTime } from '@moonpie/shared';
import type { Recipe, RecipeDoc, RecipeRun, RecipeRunStep } from '@moonpie/shared';
import { Badge, Button, Callout, Dialog, EmptyState, Field, Input, Skeleton, useConfirm, useToast } from '@moonpie/ui';
import { api, useQuery } from '../../../api';
import { post } from '../../../api/endpoints/core';
import { useAuth } from '../../../app/auth';
import { roleHas } from '../../../app/nav';
import { Page } from '../../../components/Page';
import { errorText, saveBlob } from '../../studio/util';
import { moonlightApi } from '../moonlight-shift/api';
import { recipeSlug, recipesApi } from './api';
import { JobTile } from './JobTile';
import { RUN_TONE, RUN_WORD, TRIGGER_WORD, emptyRecipe, stepLine } from './model';
import { RecipeEditor } from './RecipeEditor';
import './recipes.css';

const when = (seconds: number): string => new Date(seconds * 1000).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });

function StepTile({ step, run, onChange, last }: { step: RecipeRunStep; run: RecipeRun; onChange: (run: RecipeRun) => void; last: boolean }) {
  const toast = useToast();
  const act = (make: () => Promise<RecipeRun>): void => void make().then(onChange, (e: unknown) => toast.toast({ tone: 'danger', title: 'That did not work', description: errorText(e) }));
  const settled = run.state !== 'running';
  return (
    <li className={`rcp-tile rcp-tile--${step.state}`} data-testid={`run-step-${step.id}`} data-state={step.state}>
      <header>
        <strong>{step.title}</strong>
        <span className="rcp-tile__state">{step.state === 'done' && <Check size={12} aria-hidden />}{stepLine(step)}</span>
      </header>
      <div className="rcp-tile__body">
        {step.fields ? (
          <dl className="rcp-tile__fields">{Object.entries(step.fields).map(([name, text]) => <div key={name}><dt>{name}</dt><dd>{text}</dd></div>)}</dl>
        ) : step.state === 'awaiting_pick' || (step.state === 'done' && step.job_ids.length > 1) ? (
          <div className="rcp-tile__picks">
            {step.job_ids.map((id, i) => (
              <button type="button" key={id} className={`rcp-pick${step.result === id ? ' is-picked' : ''}`} onClick={() => act(() => recipesApi.pick(run.id, step.id, id))} aria-label={`Use variation ${i + 1}`} aria-pressed={step.result === id} data-testid={`pick-${step.id}-${i + 1}`}>
                <JobTile id={id} />
                <span>#{i + 1}</span>
              </button>
            ))}
          </div>
        ) : step.job_ids[0] ? (
          <JobTile id={step.result ?? step.job_ids[0]} />
        ) : step.kind === 'assemble' && step.collection_id ? (
          <Link className="rcp-tile__link" to={`/library?collection=${step.collection_id}`}>Open the collection</Link>
        ) : (
          <div className="rcp-tile__blank" aria-hidden />
        )}
      </div>
      {step.state === 'failed' && step.error && <p className="rcp-tile__error">{step.error}</p>}
      <footer>
        {step.result && <Link className="rcp-tile__link" to={`/studio?job=${step.result}`}>Open job</Link>}
        {settled && step.kind !== 'assemble' && (step.state === 'done' || step.state === 'failed') && (
          <button type="button" className="rcp-tile__link" onClick={() => act(() => recipesApi.redo(run.id, step.id))} data-testid={`redo-${step.id}`}>Redo this step</button>
        )}
      </footer>
      {!last && <span className="rcp-tile__arrow" aria-hidden>→</span>}
    </li>
  );
}

/** One run: the whole chain filling in from left to right. */
export function RunCard({ run, onChange }: { run: RecipeRun; onChange: (run: RecipeRun) => void }) {
  const toast = useToast();
  const act = (make: () => Promise<RecipeRun>): void => void make().then(onChange, (e: unknown) => toast.toast({ tone: 'danger', title: 'That did not work', description: errorText(e) }));
  const blank = Object.values(run.inputs)[0];
  const results = run.steps.flatMap((step) => (step.result ? [step.result] : []));
  const zip = (): void => void api.media.bulkDownload(results).then((zipped) => saveBlob(zipped.blob, recipeSlug(run.recipe_name) || 'recipe', 'zip'), (e: unknown) => toast.toast({ tone: 'danger', title: 'Download failed', description: errorText(e) }));
  return (
    <section className="rcp-run" data-testid="recipe-run" data-state={run.state} aria-label={`Run of ${run.recipe_name}`}>
      <header className="rcp-run__head">
        <Badge tone={RUN_TONE[run.state]} dot pulse={run.state === 'running'}>{RUN_WORD[run.state]}</Badge>
        <span className="rcp-run__blank">{blank ?? run.recipe_name}</span>
        <span className="rcp-run__meta">{when(run.created_at)} · {TRIGGER_WORD[run.trigger] ?? run.trigger}{run.priority === 'batch' ? ' · batch' : ''}</span>
        <span className="rcp-run__actions">
          {(run.state === 'running' || run.state === 'awaiting_pick') && <Button size="sm" variant="ghost" icon={<Ban size={13} />} onClick={() => act(() => recipesApi.cancel(run.id))}>Cancel</Button>}
          {(run.state === 'failed' || run.state === 'cancelled') && <Button size="sm" variant="outline" icon={<RotateCcw size={13} />} onClick={() => act(() => recipesApi.resume(run.id))} data-testid="run-resume">Pick up where it stopped</Button>}
          {run.state === 'succeeded' && results.length > 0 && <Button size="sm" variant="outline" icon={<Download size={13} />} onClick={zip}>Download zip</Button>}
        </span>
      </header>
      {run.state === 'failed' && run.error && <Callout tone="danger" title="A step failed">{run.error}. The steps before it are kept: fix what it names and pick the run up again, or redo that step.</Callout>}
      <ol className="rcp-chain" style={{ ['--rcp-n' as string]: run.steps.length }}>
        {run.steps.map((step, i) => <StepTile key={step.id} step={step} run={run} onChange={onChange} last={i === run.steps.length - 1} />)}
      </ol>
    </section>
  );
}

function AlsoRunsFrom({ recipe, inputs, canAgents }: { recipe: Recipe; inputs: Record<string, string>; canAgents: boolean }) {
  const toast = useToast();
  const [time, setTime] = useState('07:00');
  const [open, setOpen] = useState<'schedule' | 'webhook' | null>(null);
  const [made, setMade] = useState<{ path: string; secret: string | null } | null>(null);
  const [busy, setBusy] = useState(false);
  const slug = recipeSlug(recipe.recipe.name);
  const blank = recipe.recipe.blanks[0];
  const fail = (e: unknown): void => { toast.toast({ tone: 'danger', title: 'That did not work', description: errorText(e) }); };
  const schedule = (): void => {
    setBusy(true);
    api.schedules
      .create({ name: `Bake: ${recipe.recipe.name}`.slice(0, 120), trigger: { type: 'daily', times: [time] }, task: { prompt: `Bake the recipe "${recipe.recipe.name}"`, project: { mode: 'fresh' }, recipe: { id: recipe.id, inputs } } })
      .then(() => {
        setOpen(null);
        toast.toast({ tone: 'ok', title: 'Scheduled', description: `Every day at ${time}, in the batch class. Change it on the Schedules page.` });
      }, fail)
      .finally(() => setBusy(false));
  };
  const webhook = (): void => {
    setBusy(true);
    post<{ path: string; signing_secret?: string | null }>(ROUTES.webhooks, { name: `Bake: ${recipe.recipe.name}`.slice(0, 80), enabled: true, action: { type: 'recipe', recipe_id: recipe.id, inputs: blank ? { [blank.name]: '{{body.input}}' } : {} } })
      .then((answer) => setMade({ path: answer.path, secret: answer.signing_secret ?? null }), fail)
      .finally(() => setBusy(false));
  };
  return (
    <div className="rcp-also" aria-label="Also runs from">
      <span className="rcp-also__label">Also runs from</span>
      {canAgents && <Button size="sm" variant="outline" icon={<CalendarClock size={13} />} onClick={() => setOpen('schedule')} data-testid="recipe-schedule">Schedule</Button>}
      {canAgents && <Button size="sm" variant="outline" icon={<Webhook size={13} />} onClick={() => { setMade(null); setOpen('webhook'); }} data-testid="recipe-webhook">Webhook</Button>}
      <span className="rcp-also__chip" title="In a linked Telegram, Discord, Slack or Matrix chat"><MessageSquare size={13} aria-hidden /> <code>/bake {slug} …</code></span>
      <span className="rcp-also__chip" title="Agents can run it with the run_recipe tool"><Wrench size={13} aria-hidden /> Agent tool <code>run_recipe</code></span>
      <Dialog open={open === 'schedule'} onClose={() => setOpen(null)} title="Bake on a schedule" description="Runs with the blank as it is filled in now, in the batch class, so it never pushes a person out of the queue." width={460}
        footer={<><Button variant="ghost" onClick={() => setOpen(null)}>Cancel</Button><Button variant="primary" loading={busy} onClick={schedule}>Schedule it</Button></>}>
        <Field label="Every day at"><Input type="time" value={time} onChange={(e) => setTime(e.target.value)} /></Field>
        {blank && <p className="rcp-dim">{blank.label}: {inputs[blank.name] || <em>empty: fill the blank first</em>}</p>}
      </Dialog>
      <Dialog open={open === 'webhook'} onClose={() => setOpen(null)} title="Bake from a webhook" description="An outside system POSTs JSON to a secret URL; its `input` field fills the blank." width={560}
        footer={made ? <Button variant="primary" onClick={() => setOpen(null)}>Done</Button> : <><Button variant="ghost" onClick={() => setOpen(null)}>Cancel</Button><Button variant="primary" loading={busy} onClick={webhook}>Create the webhook</Button></>}>
        {made ? (
          <>
            <Callout tone="warn" title="Shown once">Copy these now. Incoming webhooks must also be turned on in the server settings (`webhooks.enabled`) before the URL answers.</Callout>
            <Field label="URL path"><Input readOnly value={made.path} onFocus={(e) => e.target.select()} /></Field>
            {made.secret && <Field label="Signing secret"><Input readOnly value={made.secret} onFocus={(e) => e.target.select()} /></Field>}
          </>
        ) : (
          <p className="rcp-dim">The body <code>{'{ "input": "a tin robot gardener" }'}</code> starts one run. Calls are signed (the secret is shown after creating) and run in the batch class.</p>
        )}
      </Dialog>
    </div>
  );
}

function RecipeDetail({ recipe, isAdmin, canAgents, onEdit, onCopy, onChanged }: { recipe: Recipe; isAdmin: boolean; canAgents: boolean; onEdit: () => void; onCopy: () => void; onChanged: () => void }) {
  const toast = useToast();
  const confirm = useConfirm();
  const [inputs, setInputs] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const runs = useQuery(['recipe-runs', recipe.id], (signal) => recipesApi.runs(recipe.id, { signal }), { refreshMs: 2000 });
  const [fresh, setFresh] = useState<RecipeRun | null>(null);
  useEffect(() => { setInputs({}); setFresh(null); }, [recipe.id]);
  const list = useMemo(() => {
    const all = runs.data?.runs ?? [];
    return fresh && !all.some((r) => r.id === fresh.id) ? [fresh, ...all] : all.map((r) => (fresh && r.id === fresh.id && r.state === 'running' && fresh.state !== 'running' ? fresh : r));
  }, [runs.data, fresh]);
  const fail = (e: unknown): void => { toast.toast({ tone: 'danger', title: 'That did not work', description: errorText(e) }); };
  const missing = recipe.recipe.blanks.find((b) => !(inputs[b.name] ?? '').trim() && !b.default);
  const bake = (): void => {
    setBusy(true);
    recipesApi.bake(recipe.id, inputs).then((run) => { setFresh(run); void runs.refetch(); }, fail).finally(() => setBusy(false));
  };
  const later = (): void => {
    const blank = Object.values(inputs)[0];
    moonlightApi.addWish({ text: `${recipe.recipe.name}${blank ? `: ${blank}` : ''}`.slice(0, 500), request: { type: 'recipe', recipe_id: recipe.id, inputs } })
      .then((wish) => toast.toast({ tone: 'ok', title: 'On tonight\'s wish list', description: `${aboutGpuTime(wish.estimate.gpu_s).replace(/^./, (c) => c.toUpperCase())} of GPU time. See Moonlight Shift.` }), fail);
  };
  const exportFile = (): void => void recipesApi.exportDoc(recipe.id).then((doc) => saveBlob(new Blob([JSON.stringify(doc, null, 2)], { type: 'application/json' }), `${recipeSlug(recipe.recipe.name) || 'recipe'}.recipe`, 'json'), fail);
  const remove = async (): Promise<void> => {
    if (!(await confirm({ title: `Delete "${recipe.recipe.name}"?`, description: 'Its runs and their results stay in the library.', confirmLabel: 'Delete', danger: true }))) return;
    recipesApi.remove(recipe.id).then(onChanged, fail);
  };
  const editable = !recipe.builtin && (recipe.mine || isAdmin);
  return (
    <div className="rcp-detail" data-testid="recipe-detail">
      <header className="rcp-detail__head">
        <div>
          <h2>{recipe.recipe.name}</h2>
          {recipe.recipe.description && <p>{recipe.recipe.description}</p>}
        </div>
        <div className="rcp-detail__actions">
          {recipe.runs > 0 && <Badge tone="neutral">Run {recipe.runs}</Badge>}
          {editable ? <Button size="sm" variant="outline" icon={<Pencil size={13} />} onClick={onEdit} data-testid="recipe-edit">Edit</Button> : <Button size="sm" variant="outline" icon={<Copy size={13} />} onClick={onCopy} data-testid="recipe-copy">Save a copy to edit</Button>}
          <Button size="sm" variant="outline" icon={<Download size={13} />} onClick={exportFile} data-testid="recipe-export">Export</Button>
          {isAdmin && !recipe.builtin && <Button size="sm" variant="ghost" icon={<Share2 size={13} />} onClick={() => recipesApi.update(recipe.id, { shared: !recipe.shared }).then(onChanged, fail)}>{recipe.shared ? 'Stop sharing' : 'Share with everyone'}</Button>}
          {editable && <Button size="sm" variant="ghost" className="st-danger" icon={<Trash2 size={13} />} onClick={() => void remove()} aria-label="Delete this recipe" />}
        </div>
      </header>
      <form className="rcp-bake" onSubmit={(e) => { e.preventDefault(); if (!missing) bake(); }}>
        {recipe.recipe.blanks.map((blank) => (
          <Field key={blank.name} label={blank.label}>
            <Input value={inputs[blank.name] ?? ''} maxLength={2000} placeholder={blank.example || blank.default || ''} onChange={(e) => setInputs({ ...inputs, [blank.name]: e.target.value })} data-testid={`blank-${blank.name}`} />
          </Field>
        ))}
        <div className="rcp-bake__go">
          <Button type="submit" variant="gold" size="lg" icon={<ChefHat size={17} />} loading={busy} disabled={!!missing} title={missing ? `Fill in "${missing.label}"` : undefined} data-testid="recipe-bake">Bake</Button>
          <Button type="button" variant="outline" size="lg" icon={<Moon size={16} />} disabled={!!missing} onClick={later} title="Add it to tonight's wish list instead of running it now" aria-label="Do it tonight" data-testid="recipe-tonight" />
        </div>
      </form>
      <ol className="rcp-outline" aria-label="Steps">
        {recipe.recipe.steps.map((step, i) => <li key={step.id}><span>{i + 1}</span>{step.title || step.kind}{step.pick ? ' · you pick' : ''}</li>)}
      </ol>
      <AlsoRunsFrom recipe={recipe} inputs={inputs} canAgents={canAgents} />
      {runs.loading ? <Skeleton height={180} radius={14} /> : list.length === 0 ? (
        <p className="rcp-dim">No runs yet. Fill the blank and press Bake: the chain appears here and fills in from left to right.</p>
      ) : (
        list.map((run) => <RunCard key={run.id} run={run} onChange={(next) => { setFresh(next); void runs.refetch(); }} />)
      )}
    </div>
  );
}

export default function RecipesPage() {
  const { role, scopes } = useAuth();
  const toast = useToast();
  const [search, setSearch] = useSearchParams();
  const list = useQuery('recipes', (signal) => recipesApi.list({ signal }), { refreshMs: 15_000 });
  const recipes = list.data?.recipes ?? [];
  const [selected, setSelected] = useState<string | null>(null);
  const [editor, setEditor] = useState<{ id: string | null; doc: RecipeDoc; title: string; notes?: readonly string[] } | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const file = useRef<HTMLInputElement>(null);
  const isAdmin = roleHas(role, 'admin', scopes);
  const canAgents = roleHas(role, 'agents', scopes);
  const current = recipes.find((r) => r.id === selected) ?? recipes.find((r) => r.id === search.get('recipe')) ?? recipes[0] ?? null;

  // "How this was made" → Save as recipe arrives here as ?from=<job id>.
  const from = search.get('from');
  useEffect(() => {
    if (!from) return;
    recipesApi.fromJob(from).then(
      (how) => setEditor({ id: null, doc: how.draft, title: 'Save as recipe', notes: how.notes }),
      (e: unknown) => toast.toast({ tone: 'danger', title: 'Could not read how that was made', description: errorText(e) }),
    );
    const next = new URLSearchParams(search);
    next.delete('from');
    setSearch(next, { replace: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [from]);

  const save = (doc: RecipeDoc): void => {
    if (!editor) return;
    setSaving(true);
    setSaveError(null);
    (editor.id ? recipesApi.update(editor.id, { recipe: doc }) : recipesApi.create(doc))
      .then((saved) => {
        setEditor(null);
        setSelected(saved.id);
        void list.refetch();
        toast.toast({ tone: 'ok', title: 'Recipe saved', description: saved.recipe.name });
      }, (e: unknown) => setSaveError(errorText(e)))
      .finally(() => setSaving(false));
  };
  const importFile = async (picked: File | undefined): Promise<void> => {
    if (!picked) return;
    try {
      const doc: unknown = JSON.parse(await picked.text());
      const saved = await recipesApi.importFile(doc);
      setSelected(saved.id);
      void list.refetch();
      toast.toast({ tone: 'ok', title: 'Recipe imported', description: saved.recipe.name });
    } catch (e) {
      toast.toast({ tone: 'danger', title: 'That file could not be imported', description: e instanceof SyntaxError ? 'It is not a recipe file (not JSON).' : errorText(e) });
    }
    if (file.current) file.current.value = '';
  };

  return (
    <Page
      title="Recipes"
      icon={<ChefHat size={20} />}
      description="Chain the studios into one click: write, paint, cut out, 3D, speak, film, mix. Fill the blank and press Bake."
      width="wide"
      actions={
        <>
          <input ref={file} type="file" accept=".json,application/json" hidden onChange={(e) => void importFile(e.target.files?.[0])} data-testid="recipe-import-file" />
          <Button variant="outline" icon={<FileUp size={15} />} onClick={() => file.current?.click()}>Import</Button>
          <Button variant="primary" icon={<Plus size={15} />} onClick={() => { setSaveError(null); setEditor({ id: null, doc: emptyRecipe(), title: 'New recipe' }); }} data-testid="recipe-new">New recipe</Button>
        </>
      }
    >
      {list.loading ? <Skeleton height={320} radius={18} /> : list.error && recipes.length === 0 ? (
        <Callout tone="danger" title="Recipes could not be loaded">{errorText(list.error)}</Callout>
      ) : recipes.length === 0 ? (
        <EmptyState title="No recipes yet" description="Make one here, or open any finished result and choose How this was made." />
      ) : (
        <div className="rcp-layout">
          <nav className="rcp-list" aria-label="Recipes">
            {recipes.map((recipe) => (
              <button type="button" key={recipe.id} className={`rcp-card${current?.id === recipe.id ? ' is-current' : ''}`} onClick={() => setSelected(recipe.id)} aria-current={current?.id === recipe.id} data-testid={`recipe-${recipe.id}`}>
                <strong>{recipe.recipe.name}</strong>
                <span className="rcp-card__steps">{recipe.recipe.steps.map((step) => step.title || step.kind).join(' → ')}</span>
                <span className="rcp-card__meta">
                  {recipe.builtin ? <Badge size="sm" tone="accent">Example</Badge> : recipe.shared ? <Badge size="sm" tone="info">{recipe.mine ? 'Shared' : `By ${recipe.owner_name ?? 'someone'}`}</Badge> : null}
                  {recipe.runs > 0 && <span>{recipe.runs} run{recipe.runs === 1 ? '' : 's'}</span>}
                </span>
              </button>
            ))}
          </nav>
          {current && (
            <RecipeDetail
              key={current.id}
              recipe={current}
              isAdmin={isAdmin}
              canAgents={canAgents}
              onEdit={() => { setSaveError(null); setEditor({ id: current.id, doc: current.recipe, title: 'Edit recipe' }); }}
              onCopy={() => { setSaveError(null); setEditor({ id: null, doc: { ...current.recipe, name: `${current.recipe.name} (copy)`.slice(0, 80) }, title: 'Save a copy' }); }}
              onChanged={() => { setSelected(null); void list.refetch(); }}
            />
          )}
        </div>
      )}
      {editor && <RecipeEditor key={`${editor.id ?? 'new'}-${editor.title}`} open initial={editor.doc} title={editor.title} {...(editor.notes ? { notes: editor.notes } : {})} busy={saving} error={saveError} onSave={save} onClose={() => setEditor(null)} />}
    </Page>
  );
}

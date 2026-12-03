import { useCallback, useEffect, useMemo, useState } from 'react';
import clsx from 'clsx';
import { BadgeCheck, Boxes, CircleAlert, CircleCheck, CircleX, FlaskConical, Fingerprint, Gauge, HardDriveDownload, Layers, Link2, Pencil, Play, Plus, Puzzle, RotateCcw, SlidersHorizontal, Square, Star, Trash2, Wrench } from 'lucide-react';
import { Link } from 'react-router';
import {
  Badge, Button, Callout, Card, Checkbox, ConfirmDialog, DataTable, Dialog, EmptyScene, EmptyState, IconLlm, KindTag, Segmented, Select, Skeleton, StatusPill, Switch, formatBytes, formatMb, formatRelativeTime, formatSeconds,
  useToast, type Column,
} from '@moonpie/ui';
import { ApiError, api, invalidateQueries, useQuery, type InstalledModel, type LlmModel, type LlmModelInput, type ModelCheck, type ModelTest, type ReplicaSnapshot } from '../../../api';
import { FamilyAvatar, FitGauge, GeneratorAvatar, gbMb } from '../../models/parts';
import { useSettingsDraft } from '../draft';
import { LocalForm, SchemaField, SchemaFields } from '../SchemaForm';
import { schemaAt, type Problem, type SchemaNode } from '../schema';
import { ConfigGate, SetCard } from '../shared';
import { ChecksumDialog } from './ModelDownloads';
import { usePool } from './usePool';
import { PreloadBadge } from '../../../components/preload/PreloadBadge';
import { ModelLibraryTabs } from '../../models/ModelLibrary';
import { SettingTip } from '../../../components/SettingHelp';
import { mbps } from '../../incidents/logic';
import { SettingsLink } from '../../../components/SettingsLink';
import { POOL_WORDS } from '@moonpie/shared';

type Kind = LlmModel['type'];
const said = (e: unknown, fallback: string): string => (e instanceof ApiError && e.isNetwork ? 'The server did not answer.' : e instanceof Error && e.message ? e.message.replace(/^./, (c) => c.toUpperCase()) : fallback);

/**
 * The schema of one kind of model, out of the `models.llm` union of the settings schema. zod writes that
 * discriminated union as `oneOf` (a plain union would be `anyOf`), so both are read.
 */
export function modelVariantSchema(schema: SchemaNode | undefined, kind: Kind): SchemaNode | undefined {
  const items = schemaAt(schema, ['models', 'llm'])?.items;
  if (!items) return undefined;
  return (items.oneOf ?? items.anyOf)?.find((v) => v.properties?.['type']?.const === kind);
}

function useModelSchema(kind: Kind): SchemaNode | undefined {
  const { schema } = useSettingsDraft();
  return useMemo(() => modelVariantSchema(schema, kind), [schema, kind]);
}

const KIND_WORDS: Record<Kind, { label: string; text: string }> = {
  'llama-server': { label: 'Managed', text: 'A GGUF file on this machine. Moon-Pie starts and stops llama-server for it and places it on a GPU.' },
  external: { label: 'External', text: 'An OpenAI-compatible server that is already running somewhere. Moon-Pie only forwards requests to it.' },
  lora: { label: 'LoRA adapter', text: 'A LoRA adapter on a managed model: its own entry in chat, served by the base model\'s replicas with the adapter switched on.' },
};

/** Add a LoRA adapter GGUF on top of this managed model (`POST /api/models/llm/adapters`). */
function AddAdapterDialog({ base, onClose }: { base: LlmModel | null; onClose: () => void }) {
  const toast = useToast();
  const [gguf, setGguf] = useState('');
  const [label, setLabel] = useState('');
  const [scale, setScale] = useState('1');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { if (base) { setGguf(''); setLabel(''); setScale('1'); setError(null); } }, [base]);
  const save = async () => {
    if (!base || !gguf.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const r = await api.library.registerAdapter({ base: base.id, gguf: gguf.trim(), ...(label.trim() ? { label: label.trim() } : {}), scale: Number(scale) });
      invalidateQueries((key) => key === 'models-registry' || key === 'model-library' || key === 'llm-status');
      toast.ok('Adapter added', `${r.model.label || r.model.id}. ${r.notes.join(' ')}`);
      onClose();
    } catch (e) {
      setError(said(e, 'The adapter was not added.'));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open={base !== null} onClose={onClose} width={620} title={`Add a LoRA adapter to ${base?.label || base?.id || ''}`}
      description="A LoRA adapter GGUF (convert_lora_to_gguf.py, or a Training studio export) made for this exact model. It shows up in chat as its own model. The base loads it when it next starts: Restart to apply."
      footer={
        <>
          {error && <span className="set-bad mp-grow" data-testid="adapter-problem">{error}</span>}
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button variant="primary" icon={<Puzzle size={15} />} loading={busy} disabled={!gguf.trim()} onClick={() => void save()} data-testid="adapter-save">Add adapter</Button>
        </>
      }
    >
      <div className="mp-col" style={{ gap: 12 }}>
        <label className="mp-field"><span className="mp-field__label"><span>Adapter GGUF path</span></span>
          <input className="mp-input" value={gguf} onChange={(e) => setGguf(e.target.value)} placeholder="/srv/moonpie/outputs/train/tr_…/lora-f16.gguf" spellCheck={false} aria-label="Adapter GGUF path" />
        </label>
        <label className="mp-field"><span className="mp-field__label"><span>Label in chat</span></span>
          <input className="mp-input" value={label} onChange={(e) => setLabel(e.target.value)} placeholder={`${base?.label || base?.id || ''} + my persona`} maxLength={200} aria-label="Label" />
        </label>
        <div className="mp-field"><span className="mp-field__label"><span>Strength</span></span>
          <Select size="sm" aria-label="Adapter strength" value={scale} onChange={setScale} options={['0.25', '0.5', '0.75', '1', '1.25', '1.5', '2'].map((v) => ({ value: v, label: v === '1' ? '1 (as trained)' : v }))} />
        </div>
      </div>
    </Dialog>
  );
}

/* ---------------- add / edit ---------------- */

function ModelDialog({ open, onClose, editing, taken }: { open: boolean; onClose: () => void; editing: LlmModel | null; taken: readonly string[] }) {
  const toast = useToast();
  const { reload } = useSettingsDraft();
  const [kind, setKind] = useState<Kind>('llama-server');
  const [value, setValue] = useState<Record<string, unknown>>({});
  const [problems, setProblems] = useState<Problem[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [touched, setTouched] = useState(false);
  const schema = useModelSchema(kind);
  useEffect(() => {
    if (!open) return;
    setKind(editing?.type ?? 'llama-server');
    setValue(editing ? (JSON.parse(JSON.stringify(editing)) as Record<string, unknown>) : { type: 'llama-server' });
    setError(null);
    setTouched(false);
  }, [open, editing]);
  const onProblems = useCallback((p: Problem[]) => setProblems(p), []);
  const id = typeof value['id'] === 'string' ? value['id'] : '';
  const clash = !editing && taken.includes(id) ? 'A model with this id already exists.' : null;

  const switchKind = (k: Kind) => {
    setKind(k);
    // Keep what the two kinds share (id, label, aliases, ...).
    setValue((v) => {
      const shared = ['id', 'label', 'aliases', 'enabled', 'embeddings', 'ctx_per_slot', 'priority', 'vram_mb'];
      return { ...Object.fromEntries(Object.entries(v).filter(([key]) => shared.includes(key))), type: k };
    });
  };
  const save = async () => {
    setTouched(true);
    if (problems.length || clash || !id) return;
    setBusy(true);
    setError(null);
    try {
      await api.registry.upsert(value as LlmModelInput);
      invalidateQueries((key) => key === 'models-registry' || key === 'llm-status' || key === 'pool');
      reload();
      toast.ok(editing ? 'Model saved' : 'Model added', id);
      onClose();
    } catch (e) {
      setError(said(e, 'The model was not saved.'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open={open} onClose={onClose} width={760} title={editing ? `Edit ${editing.label || editing.id}` : 'Add a language model'}
      description={editing ? 'Saved at once. Changes to files, slots and context size take effect the next time a replica of this model loads.' : 'Register a model this server should offer on /v1.'}
      footer={
        <>
          {touched && (problems[0] || clash) && <span className="set-bad mp-grow" data-testid="model-problem">{clash ?? `${problems[0]?.path}: ${problems[0]?.message}`}</span>}
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button variant="primary" data-testid="model-save" icon={editing ? <CircleCheck size={15} /> : <Plus size={15} />} loading={busy} onClick={() => void save()}>{editing ? 'Save model' : 'Add model'}</Button>
        </>
      }
    >
      <div className="mp-col" style={{ gap: 16 }}>
        {!editing && (
          <div className="mp-field">
            <span className="mp-field__label"><span>Kind</span></span>
            <div className="set-roles set-roles--2" role="radiogroup" aria-label="Kind of model">
              {(['llama-server', 'external'] as const).map((k) => (
                <button key={k} type="button" role="radio" aria-checked={kind === k} data-testid={`model-kind-${k}`} className={clsx('set-role', kind === k && 'set-role--on')} onClick={() => switchKind(k)}>
                  <span className="set-role__icon" aria-hidden>{k === 'external' ? <Link2 size={16} /> : <IconLlm size={18} />}</span>
                  <strong>{KIND_WORDS[k].label}</strong>
                  <span>{KIND_WORDS[k].text}</span>
                </button>
              ))}
            </div>
          </div>
        )}
        {!editing && kind === 'llama-server' && (
          <Callout tone="info" title="The weights must already be on the server">
            Give the full path of a GGUF file on the server's disk. To fetch one from Hugging Face first, close this and use "Download a model" further down: it can add the model for you when the file is complete.
          </Callout>
        )}
        {schema ? (
          <LocalForm schema={schema} value={value} onChange={setValue} original={editing ? (editing as unknown as Record<string, unknown>) : undefined} onProblems={onProblems}>
            <SchemaField path={['id']} readOnly={editing ? 'The id of a saved model cannot change. Add a new model and delete this one instead.' : false} help="What clients send as `model`." />
            <SchemaFields path={[]} omit={['id', 'type']} help={{ label: 'A display name. Empty: the id is shown.', enabled: 'Off: the model leaves /v1/models and requests for it are refused.', gguf: 'Full path of the weights file on the server.', mmproj: 'Vision projector file. Empty: this model cannot read images.', url: 'Base address of the upstream, without /v1.', vram_mb: 'VRAM one replica needs. The scheduler uses it to find room.', host_ram_mb: 'Host RAM one replica needs.', split_gpus: 'One replica spread over every home GPU, for a model too big for one card. VRAM is then needed on each of them.', min_replicas: 'Replicas kept loaded.', max_replicas: 'Most replicas when the queue is deep.', extra_args: 'Extra command-line arguments for llama-server.', draft: 'Speculative decoding: a draft model and how llama-server uses it.' }} />
          </LocalForm>
        ) : <Skeleton height={240} radius={16} />}
        {error && <Callout tone="danger" title="The server refused this model"><span data-testid="model-error">{error}</span></Callout>}
      </div>
    </Dialog>
  );
}

/* ---------------- one model ---------------- */

/** What the speculative-decoding switch of a model shows and sends: its drafter, or one found beside it. */
export function draftToggle(m: LlmModel, found: InstalledModel['draft_found'] | undefined): { on: boolean; attached: boolean; file: string; spec: string; size: number | null; patch: (on: boolean) => { draft_enabled: boolean } | { draft: 'auto' } } | null {
  if (m.type !== 'llama-server') return null;
  if (m.draft?.model) return { on: m.draft.enabled !== false, attached: true, file: m.draft.model, spec: m.draft.spec_type, size: null, patch: (on) => ({ draft_enabled: on }) };
  if (found) return { on: false, attached: false, file: found.path, spec: found.spec_type, size: found.size, patch: () => ({ draft: 'auto' }) };
  return null;
}

/** "Speculative decoding" on a model: turns its drafter on or off (attaching a found one), which reloads the model. */
function DraftSwitch({ m, lib }: { m: LlmModel; lib: InstalledModel | undefined }) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const toggle = draftToggle(m, lib?.draft_found);
  if (!toggle) return null;
  const set = async (on: boolean) => {
    setBusy(true);
    try {
      const r = await api.library.patch(m.id, toggle.patch(on));
      invalidateQueries((key) => key === 'models-registry' || key === 'model-library' || key === 'llm-status' || key === 'settings' || key === 'pool');
      toast.ok(on ? 'Speculative decoding on' : 'Speculative decoding off', `${m.label || m.id}: ${r.notes.join(' ') || 'saved'}`);
    } catch (e) {
      toast.error('Speculative decoding did not change', said(e, 'Try again.'));
    } finally {
      setBusy(false);
    }
  };
  const name = toggle.file.split('/').pop();
  const size = toggle.size ? ` · ${formatBytes(toggle.size)}` : '';
  return (
    <div className="set-model__draft mp-row" data-testid={`model-draft-${m.id}`} data-on={toggle.on || undefined}>
      <Switch
        checked={toggle.on} disabled={busy || !m.enabled} onChange={(on) => void set(on)} aria-label={`Speculative decoding for ${m.id}`}
        label="Speculative decoding"
        description={`${toggle.attached ? '' : 'Found beside the model, not in use yet: '}${name} (${toggle.spec}${size}). Faster replies for some VRAM; changing it reloads the model.`}
      />
      <SettingTip path="models.llm.*.draft.enabled" label="Speculative decoding" chip={false} />
    </div>
  );
}

/** The last test load of a model, followed while it runs. */
function TestRow({ test }: { test: ModelTest }) {
  const running = test.state === 'queued' || test.state === 'loading' || test.state === 'testing';
  return (
    <div className="ml-test" data-testid={`model-test-result-${test.model}`} data-state={test.state}>
      <div className="ml-test__head">
        <StatusPill size="sm" status={running ? 'starting' : test.state === 'passed' ? 'ready' : 'failed'} label={running ? `Test: ${test.state}` : test.state === 'passed' ? 'Test passed' : test.state === 'refused' ? 'Test refused' : 'Test failed'} />
        {test.load_s !== null && <span className="mp-num mp-dim">loaded in {formatSeconds(test.load_s)}</span>}
        {test.tokens_per_s !== null && <span className="mp-num mp-dim">{test.tokens_per_s} tokens/s</span>}
        {test.tool_call && <Badge size="sm" tone={test.tool_call.ok ? 'ok' : 'warn'} title={test.tool_call.detail}>{test.tool_call.ok ? 'Tool calls work' : 'No tool calls'}</Badge>}
        {test.vram_measured_mb !== null && <span className="mp-num mp-dim">VRAM {gbMb(test.vram_measured_mb)} measured{test.vram_estimate_mb ? ` (est. ${gbMb(test.vram_estimate_mb)})` : ''}</span>}
      </div>
      {test.reply && <p className="ml-test__reply">“{test.reply}”</p>}
      {test.error && <p className="set-bad">{test.error}</p>}
      {running && test.steps.length > 0 && <p className="mp-dim">{test.steps[test.steps.length - 1]?.text}</p>}
    </div>
  );
}

function ModelCard({ m, lib, isDefault, replicas, queue, gpus, onEdit, onDelete, onChecksum, onAddAdapter }: {
  m: LlmModel; lib: InstalledModel | undefined; isDefault: boolean; replicas: ReplicaSnapshot[]; queue: { waiting: number; running: number } | undefined; gpus: number[]; onEdit: () => void; onDelete: () => void; onChecksum: () => void; onAddAdapter?: () => void;
}) {
  const toast = useToast();
  const [check, setCheck] = useState<ModelCheck | null>(null);
  const [busy, setBusy] = useState<'verify' | 'start' | 'test' | 'default' | 'template' | 'apply' | 'scale' | null>(null);
  const [confirmApply, setConfirmApply] = useState(false);
  const [gpu, setGpu] = useState('auto');
  const [test, setTest] = useState<ModelTest | null>(lib?.last_test ?? null);
  const managed = m.type === 'llama-server';
  useEffect(() => setTest(lib?.last_test ?? null), [lib?.last_test]);
  const testing = !!test && (test.state === 'queued' || test.state === 'loading' || test.state === 'testing');
  useEffect(() => {
    if (!testing) return;
    const timer = setInterval(() => {
      api.library.test.get(m.id).then((t) => {
        setTest(t);
        if (t.state === 'passed' || t.state === 'failed' || t.state === 'refused') invalidateQueries((key) => key === 'model-library' || key === 'models-registry' || key === 'llm-status');
      }, () => undefined);
    }, 1200);
    return () => clearInterval(timer);
  }, [testing, m.id]);
  const runTest = async () => {
    setBusy('test');
    try {
      setTest(await api.library.test.start(m.id));
      toast.ok('Test load started', `${m.label || m.id}: it loads on a free GPU, answers a prompt and a tool call, then unloads.`);
    } catch (e) {
      toast.error('The test did not start', said(e, 'Try again.'));
    } finally {
      setBusy(null);
    }
  };
  const makeDefault = async () => {
    setBusy('default');
    try {
      await api.library.setDefault(m.id);
      invalidateQueries((key) => key === 'models-registry' || key === 'model-library' || key === 'settings');
      toast.ok('Default model', `${m.label || m.id} answers requests that name no model.`);
    } catch (e) {
      toast.error('The default did not change', said(e, 'Try again.'));
    } finally {
      setBusy(null);
    }
  };
  const fixTemplate = async () => {
    setBusy('template');
    try {
      const r = await api.library.fixTemplate(m.id, { template: 'chatml-tools' });
      invalidateQueries((key) => key === 'models-registry' || key === 'model-library' || key === 'settings');
      toast.ok('Template set', `${r.from}. ${r.notes.join(' ')}`);
    } catch (e) {
      toast.error('The template was not set', said(e, 'Try again.'));
    } finally {
      setBusy(null);
    }
  };
  const live = replicas.filter((r) => r.state !== 'stopped');
  const applyAdapters = async () => {
    setBusy('apply');
    try {
      const r = await api.library.applyAdapters(m.id);
      invalidateQueries((key) => key === 'llm-status' || key === 'model-library' || key === 'pool');
      toast.ok('Restarting to apply the adapters', r.notes.join(' '));
    } catch (e) {
      toast.error('The adapters were not applied', said(e, 'Try again.'));
    } finally {
      setBusy(null);
    }
  };
  const setScale = async (value: string) => {
    setBusy('scale');
    try {
      await api.library.patch(m.id, { scale: Number(value) });
      invalidateQueries((key) => key === 'models-registry' || key === 'model-library');
    } catch (e) {
      toast.error('The strength did not change', said(e, 'Try again.'));
    } finally {
      setBusy(null);
    }
  };

  const verify = async () => {
    setBusy('verify');
    try {
      setCheck(await api.registry.verify(m.id));
    } catch (e) {
      toast.error('The check did not run', said(e, 'Try again.'));
    } finally {
      setBusy(null);
    }
  };
  const start = async () => {
    setBusy('start');
    try {
      await api.llm.start(m.id, gpu === 'auto' ? null : Number(gpu));
      invalidateQueries((key) => key === 'llm-status' || key === 'pool');
      toast.ok('Starting a replica', `${m.label || m.id}: it shows as starting until the weights are loaded.`);
    } catch (e) {
      toast.error('The replica was not started', said(e, 'Try again.'));
    } finally {
      setBusy(null);
    }
  };

  return (
    <article className={clsx('set-model', !m.enabled && 'set-model--off')} data-testid={`model-${m.id}`}>
      <header className="set-model__head">
        {lib?.family !== undefined && m.type !== 'external'
          ? <FamilyAvatar family={lib.family} name={m.label || m.id} maker={lib.maker} size={36} />
          : <span className="set-card__icon" aria-hidden>{managed ? <IconLlm size={20} /> : <Link2 size={18} />}</span>}
        <div className="set-model__titles">
          <h3>
            <span className="set-model__name mp-truncate" title={m.label || m.id}>{m.label || m.id}</span>
            {isDefault && <Badge size="sm" tone="gold" icon={<Star size={11} />}>Default</Badge>}
            {!m.enabled && <Badge size="sm">Disabled</Badge>}
            <Badge size="sm" tone={managed ? 'accent' : 'info'} icon={m.type === 'lora' ? <Puzzle size={11} /> : undefined}>{KIND_WORDS[m.type].label}</Badge>
            {m.embeddings && <Badge size="sm">Embeddings</Badge>}
            {managed && m.mmproj && <Badge size="sm" tone="info">Vision</Badge>}
            {managed && m.draft && <Badge size="sm" tone="info" outline={m.draft.enabled === false} title={m.draft.enabled === false ? 'Speculative decoding is off' : undefined}>{m.draft.spec_type}{m.draft.enabled === false ? ' (off)' : ''}</Badge>}
            <PreloadBadge id={m.id} />
          </h3>
          <div className="set-model__sub"><code>{m.id}</code>{m.aliases.length > 0 && <span className="mp-truncate">also: {m.aliases.join(', ')}</span>}</div>
        </div>
        {live.length === 0
          ? <StatusPill size="sm" status="unloaded" label={managed ? 'Not loaded' : m.type === 'lora' ? (lib?.adapters?.loaded ? `on ${m.base}` : 'Not loaded') : 'No replica'} />
          : <StatusPill size="sm" status={live.some((r) => r.state === 'starting') ? 'starting' : live.some((r) => r.busy > 0) ? 'busy' : 'ready'} label={`${live.length} ${live.length === 1 ? 'replica' : 'replicas'}`} />}
      </header>

      <dl className="set-model__facts">
        {managed ? (
          <>
            <div className="set-model__path"><dt>Weights</dt><dd className="mp-mono mp-truncate" title={m.gguf}>{m.gguf}</dd></div>
            <div><dt>Slots × context</dt><dd className="mp-num">{m.parallel} × {m.ctx_per_slot.toLocaleString()} tokens</dd></div>
            <div><dt>Home GPUs</dt><dd className="mp-num">{m.home.length ? m.home.map((g) => `GPU ${g}`).join(', ') : 'CPU only'}</dd></div>
            <div><dt>VRAM per replica</dt><dd className="mp-num">{m.vram_mb > 0 ? formatMb(m.vram_mb) : '—'}{lib?.estimate_mb ? <span className="mp-dim"> · est. {gbMb(lib.estimate_mb)}</span> : null}</dd></div>
            <div><dt>Replicas</dt><dd className="mp-num">{m.min_replicas} to {m.max_replicas}</dd></div>
            <div><dt>Idle unload</dt><dd className="mp-num">{m.idle_ttl_s === 0 ? 'never' : formatSeconds(m.idle_ttl_s)}</dd></div>
          </>
        ) : m.type === 'lora' ? (
          <>
            <div><dt>Runs on</dt><dd className="mp-mono">{m.base}</dd></div>
            {m.adapters.map((a) => <div key={a.gguf} className="set-model__path"><dt>Adapter</dt><dd className="mp-mono mp-truncate" title={a.gguf}>{a.gguf}</dd></div>)}
            <div><dt>Strength</dt><dd>
              <Select size="sm" aria-label={`Strength of ${m.id}`} value={String(m.adapters[0]?.scale ?? 1)} onChange={(v) => void setScale(v)} options={[...new Set(['0', '0.25', '0.5', '0.75', '1', '1.25', '1.5', '2', String(m.adapters[0]?.scale ?? 1)])].map((v) => ({ value: v, label: v === '1' ? '1 (as trained)' : v === '0' ? '0 (the base)' : v }))} />
            </dd></div>
            <div><dt>Loaded</dt><dd>{lib?.adapters?.loaded ? `yes, on a replica of ${m.base}` : 'not yet'}</dd></div>
          </>
        ) : (
          <>
            <div className="set-model__path"><dt>Upstream</dt><dd className="mp-mono mp-truncate" title={m.url}>{m.url}</dd></div>
            <div><dt>Slots</dt><dd className="mp-num">{m.slots}</dd></div>
            <div><dt>Context per slot</dt><dd className="mp-num">{m.ctx_per_slot.toLocaleString()} tokens</dd></div>
            <div><dt>Upstream model name</dt><dd className="mp-mono">{m.upstream_model ?? m.id}</dd></div>
            <div><dt>Upstream token</dt><dd>{m.api_key_secret ? <>secrets/<span className="mp-mono">{m.api_key_secret}</span></> : 'none'}</dd></div>
          </>
        )}
        <div><dt>Queue now</dt><dd className="mp-num">{queue ? `${queue.running} running, ${queue.waiting} waiting` : '—'}</dd></div>
      </dl>

      {managed && <DraftSwitch m={m} lib={lib} />}
      {managed && lib?.adapters?.pending_restart && (
        <Callout
          tone="warn" title="LoRA adapters changed: restart to apply" icon={<Puzzle size={16} />}
          action={<Button size="sm" icon={<RotateCcw size={14} />} loading={busy === 'apply'} onClick={() => setConfirmApply(true)} data-testid={`model-apply-adapters-${m.id}`}>Restart to apply</Button>}
        >
          {`The running ${live.length === 1 ? 'replica was' : 'replicas were'} started with another set of adapters (${lib.adapters.files.length} registered now). Until it restarts, chat models on new adapters answer 409.`}
        </Callout>
      )}
      {m.type === 'lora' && lib?.adapters?.pending_restart && (
        <Callout tone="warn" title={`Waiting for ${m.base} to restart`} icon={<Puzzle size={16} />}>
          {m.base} runs without this adapter. Use Restart to apply on {m.base}, or it loads with {m.base} next time.
        </Callout>
      )}
      <ConfirmDialog
        open={confirmApply}
        onClose={() => setConfirmApply(false)}
        title={`Restart ${m.label || m.id} to load its adapters?`}
        description={`Each running replica stops taking new requests, finishes the ${live.reduce((n, r) => n + r.busy, 0)} it is answering (none are cut off), stops, and loads again with every adapter registered now. New requests wait in the queue meanwhile.`}
        confirmLabel="Restart to apply"
        onConfirm={() => { setConfirmApply(false); void applyAdapters(); }}
      />
      {lib?.fit && <FitGauge fit={lib.fit} measuredMb={lib.last_test?.vram_measured_mb ?? null} compact />}
      {lib?.file && !lib.file.exists && <Callout tone="danger" title="The weights file is missing">{managed ? m.gguf : ''} does not exist or the server cannot read it.</Callout>}
      {lib?.template_warning && (
        <Callout tone="warn" title="No tool calling" icon={<Wrench size={16} />} action={<Button size="sm" loading={busy === 'template'} onClick={() => void fixTemplate()} data-testid={`model-fix-template-${m.id}`}>Use a template with tools</Button>}>
          {lib.template_warning}
        </Callout>
      )}
      {test && <TestRow test={test} />}

      {check && (
        <div className="set-checks" data-testid={`model-checks-${m.id}`} data-ok={check.ok || undefined}>
          {check.checks.map((c) => (
            <div key={c.name} className="set-checks__row" data-ok={c.ok || undefined}>
              {c.ok ? <CircleCheck size={15} aria-hidden /> : <CircleX size={15} aria-hidden />}
              <strong>{c.name}</strong>
              <span className="mp-mono">{c.detail}</span>
            </div>
          ))}
        </div>
      )}

      <footer className="set-model__foot">
        <Button size="sm" icon={<BadgeCheck size={14} />} data-testid={`model-verify-${m.id}`} loading={busy === 'verify'} onClick={() => void verify()}>{managed ? 'Check files' : 'Check upstream'}</Button>
        {managed && onAddAdapter && <Button size="sm" icon={<Puzzle size={14} />} data-testid={`model-add-adapter-${m.id}`} title="Add a LoRA adapter GGUF made for this model" onClick={onAddAdapter}>Add adapter</Button>}
        {managed && <Button size="sm" icon={<Fingerprint size={14} />} data-testid={`model-checksum-${m.id}`} title="Compute the sha256 of the weights file" onClick={onChecksum}>Checksum</Button>}
        <Button size="sm" icon={<Pencil size={14} />} data-testid={`model-edit-${m.id}`} onClick={onEdit}>Edit</Button>
        {!isDefault && (
          <Button size="sm" icon={<Star size={14} />} data-testid={`model-default-${m.id}`} disabled={!m.enabled} loading={busy === 'default'} title={!m.enabled ? 'Enable the model first.' : undefined} onClick={() => void makeDefault()}>
            Make default
          </Button>
        )}
        {managed && (
          <Button size="sm" icon={<FlaskConical size={14} />} data-testid={`model-test-${m.id}`} disabled={!m.enabled || testing} loading={busy === 'test'} title="Load it on a free GPU, run a prompt and a tool call, measure VRAM, unload" onClick={() => void runTest()}>
            Test load
          </Button>
        )}
        {managed && (
          <span className="set-model__start">
            <Select size="sm" aria-label={`GPU for a new replica of ${m.id}`} value={gpu} onChange={setGpu} options={[{ value: 'auto', label: 'Scheduler picks' }, ...gpus.map((g) => ({ value: String(g), label: `GPU ${g}` }))]} />
            <Button size="sm" icon={<Play size={14} />} data-testid={`model-start-${m.id}`} disabled={!m.enabled || live.length >= m.max_replicas} title={live.length >= m.max_replicas ? 'Already at its maximum number of replicas.' : undefined} loading={busy === 'start'} onClick={() => void start()}>Start a replica</Button>
          </span>
        )}
        <span className="mp-grow" />
        <Button size="sm" variant="ghost" icon={<Trash2 size={14} />} data-testid={`model-delete-${m.id}`} onClick={onDelete}>Remove</Button>
      </footer>
    </article>
  );
}

/* ---------------- section ---------------- */

/** Read-only: the image, 3D, sound, video, avatar and voice models of the pool, with where their weights are. */
function GeneratorsCard({ generators }: { generators: NonNullable<ReturnType<typeof useLibrary>['data']>['generators'] }) {
  if (generators.length === 0) return null;
  return (
    <SetCard icon={<Boxes size={18} />} title="Generators" description={<>Image, 3D, sound, video and voice models; each runs as a worker of the GPU pool. Read-only here: they are set up in <SettingsLink section="pool" prefix={false} /> and <SettingsLink section="generators" prefix={false} />.</>}>
      <ul className="ml-gens" data-testid="generator-models">
        {generators.map((g) => {
          const onDisk = g.weights.filter((w) => w.exists).reduce((sum, w) => sum + (w.size ?? 0), 0);
          return (
            <li key={g.id} className={clsx('ml-gen', g.loaded_on.length > 0 && 'is-loaded')}>
              <GeneratorAvatar kind={g.kind} id={g.id} makers={g.makers} name={g.title} size={34} className="ml-gen__icon" />
              <div className="ml-gen__body">
              <div className="ml-gen__head">
                <strong>{g.title}</strong> <code className="mp-dim">{g.id}</code>
                <KindTag kind={g.kind} size="sm" />
                <PreloadBadge id={g.id} />
                <span className="mp-num mp-dim">{formatMb(g.vram_mb)} VRAM</span>
                {g.loaded_on.length > 0 ? <StatusPill size="sm" status="ready" label={`On GPU ${g.loaded_on.join(', ')}`} /> : <StatusPill size="sm" status="unloaded" label="Not loaded" />}
              </div>
              <span className="mp-dim">{g.weights.length ? `${g.weights.filter((w) => w.exists).length} of ${g.weights.length} weight files present${onDisk ? `, ${formatBytes(onDisk)}` : ''}` : 'No weight list in its manifest'}{g.declared_bytes ? ` · downloads ${formatBytes(g.declared_bytes)}` : ''}</span>
              {g.weights.length > 0 && <ul className="ml-gen__files">{g.weights.slice(0, 4).map((w) => <li key={w.path} className={clsx('mp-mono mp-truncate', !w.exists && 'set-bad')} title={w.path}>{w.path}</li>)}</ul>}
              </div>
            </li>
          );
        })}
      </ul>
    </SetCard>
  );
}

export function useLibrary() {
  return useQuery('model-library', (signal) => api.library.list({ signal }), { refreshMs: 8000 });
}

/** The fields of `settings.models` drawn in the Download guard card instead of Download rules. */
const DOWNLOAD_GUARD_KEYS = ['download_max_mb_s', 'download_max_connections'] as const;

/**
 * The download guard: one speed cap and one connection limit for all of Moon-Pie's own downloads, so a big model
 * download cannot fill the internet line and cut off the tunnel. Shows what the downloads get right now.
 */
function DownloadGuardCard() {
  const bw = useQuery('watchdog-bandwidth', (signal) => api.watchdog.bandwidth({ signal }), { refreshMs: 5000 });
  const b = bw.data;
  return (
    <SetCard
      icon={<Gauge size={18} />} title="Download guard" id="download-guard"
      description={<>Moon-Pie's model library, Hugging Face downloads and worker model fetches share this cap. Keep it well under the line's speed (Settings, <Link className="set-link" to="/settings/notifications">Notifications</Link>, Thresholds), so the tunnel always has room.</>}
    >
      <SchemaFields path={['settings', 'models']} only={DOWNLOAD_GUARD_KEYS} />
      {b && (
        <p className="set-note" data-testid="download-guard-now">
          Now: {mbps(b.current_bps)} over {b.active} {b.active === 1 ? 'download' : 'downloads'}{b.limit_bps > 0 ? `, cap ${mbps(b.limit_bps)}` : ', no cap'}.
        </p>
      )}
    </SetCard>
  );
}

/** The Installed tab of the model library: registered LLMs with their state, estimates and tests; generators read-only. */
export function InstalledModels() {
  const toast = useToast();
  const d = useSettingsDraft();
  const reg = useQuery('models-registry', (signal) => api.registry.list({ signal }));
  const lib = useLibrary();
  const [deleteFile, setDeleteFile] = useState(false);
  const llm = useQuery('llm-status', (signal) => api.llm.status({ signal }), { refreshMs: 4000 });
  const pool = usePool(10_000);
  const [dialog, setDialog] = useState<{ editing: LlmModel | null } | null>(null);
  const [remove, setRemove] = useState<LlmModel | null>(null);
  const [adapterBase, setAdapterBase] = useState<LlmModel | null>(null);
  // The id only: the dialog reads the replica from the live list, so "N requests running" stays current while it is open.
  const [stopId, setStopId] = useState<string | null>(null);
  const [checksum, setChecksum] = useState<LlmModel | null>(null);

  if (reg.error && !reg.data) return <EmptyState illustration={<EmptyScene name="error" />} title="The model registry did not load" description={reg.error.message} action={<Button onClick={() => void reg.refetch()}>Try again</Button>} />;
  if (!reg.data) return <div className="set-stack"><Skeleton height={96} radius={20} /><Skeleton height={260} radius={20} /></div>;

  const models = reg.data.models;
  const replicas = llm.data?.replicas ?? [];
  const stop = stopId === null ? null : (replicas.find((r) => r.id === stopId) ?? null);
  const gpus = (pool.data?.gpus ?? []).map((g) => g.index);
  const ids = models.map((m) => m.id);
  const defaultSchema = { ...(schemaAt(d.schema, ['models', 'default_llm']) ?? {}), enum: ids } as SchemaNode;

  const columns: Column<ReplicaSnapshot>[] = [
    { id: 'id', header: 'Replica', cell: (r) => <span className="mp-mono">{r.id}</span>, sort: (r) => r.id },
    { id: 'where', header: 'Where', width: 120, cell: (r) => (r.type === 'external' ? 'Upstream' : r.gpu === null ? 'CPU' : `GPU ${r.gpu}`) },
    { id: 'state', header: 'State', width: 130, cell: (r) => <StatusPill size="sm" status={r.state === 'ready' && !r.healthy ? 'degraded' : r.state} /> },
    { id: 'slots', header: 'Slots busy', width: 110, cell: (r) => <span className="mp-num">{r.busy} of {r.capacity}</span> },
    { id: 'load', header: 'Load time', width: 110, hideBelow: 900, cell: (r) => <span className="mp-num">{r.type === 'external' ? '—' : r.load_s === null ? '—' : formatSeconds(r.load_s)}</span> },
    { id: 'used', header: 'Last used', width: 120, hideBelow: 900, cell: (r) => <span className="mp-num">{r.last_used_at ? formatRelativeTime(r.last_used_at * 1000) : '—'}</span> },
    { id: 'err', header: 'Last error', hideBelow: 1100, cell: (r) => (r.last_error ? <span className="set-bad mp-truncate" title={r.last_error}>{r.last_error}</span> : <span className="mp-dim">—</span>) },
    {
      id: 'act', header: '', width: 100,
      cell: (r) => r.type === 'external'
        ? <span className="mp-dim" title="An external model is never started or stopped by Moon-Pie.">—</span>
        : <Button size="sm" icon={<Square size={12} />} data-testid={`replica-stop-${r.id}`} disabled={r.state === 'stopping' || r.state === 'stopped'} onClick={() => setStopId(r.id)}>Stop</Button>,
    },
  ];

  return (
    <div className="set-stack">
      <div className="set-toolbar">
        <span className="set-note"><IconLlm size={15} /> {models.length} language {models.length === 1 ? 'model' : 'models'} · default: <b>{reg.data.default_llm ?? 'none'}</b></span>
        <Button variant="primary" data-testid="model-add" icon={<Plus size={15} />} onClick={() => setDialog({ editing: null })}>Add a model</Button>
      </div>

      {models.length === 0 ? (
        <EmptyState
          illustration={<EmptyScene name="chat" />} artWidth={260} title="No language model yet"
          description="Chat, agents and the /v1 API need one. Add a GGUF file for llama-server, or point at an OpenAI-compatible server that is already running."
          action={<Button variant="primary" icon={<Plus size={15} />} onClick={() => setDialog({ editing: null })}>Add a model</Button>}
        />
      ) : (
        <div className="set-models">
          {models.map((m) => (
            <ModelCard
              key={m.id} m={m} lib={lib.data?.llm.find((x) => x.model.id === m.id)} isDefault={reg.data?.default_llm === m.id} replicas={replicas.filter((r) => r.model === m.id)} gpus={gpus}
              queue={llm.data?.queues.find((x) => x.model === m.id)} onEdit={() => setDialog({ editing: m })} onDelete={() => setRemove(m)} onChecksum={() => setChecksum(m)}
              onAddAdapter={() => setAdapterBase(m)}
            />
          ))}
        </div>
      )}

      <AddAdapterDialog base={adapterBase} onClose={() => setAdapterBase(null)} />
      {lib.data && <GeneratorsCard generators={lib.data.generators} />}

      <SetCard icon={<Layers size={18} />} title="Running replicas" description="Each running copy of a language model: a llama-server process on a GPU, or the upstream of an external model.">
        {llm.error && !llm.data ? <p className="set-note">{llm.error.message}</p> : !llm.data ? <Skeleton height={80} radius={12} /> : replicas.length === 0 ? (
          <p className="set-note" data-testid="replicas-empty">Nothing is loaded. A managed model loads when its first request arrives, or at start-up when "Autostart" below is on.</p>
        ) : (
          <Card className="set-audit__table"><DataTable dense caption="LLM replicas" columns={columns} rows={replicas} rowKey={(r) => r.id} /></Card>
        )}
      </SetCard>

      <SetCard icon={<Star size={18} />} title="Default model" description="What a request gets when it names no model, or asks for `default`.">
        <div className="set-form">
          <SchemaField path={['models', 'default_llm']} schema={defaultSchema} label="Default language model" />
        </div>
      </SetCard>

      <SetCard icon={<SlidersHorizontal size={18} />} title="Serving" description="How managed models are started and what happens to requests for unknown models.">
        <SchemaFields path={['settings', 'llm']} />
      </SetCard>

      <SetCard icon={<HardDriveDownload size={18} />} title="Download rules" id="download-settings" description="Where model files may be fetched from, how many at once, and how much disk must stay free.">
        <SchemaFields path={['settings', 'models']} omit={DOWNLOAD_GUARD_KEYS} />
      </SetCard>

      <DownloadGuardCard />

      <p className="set-note"><CircleAlert size={13} aria-hidden /> Image, 3D, sound, video and voice models (generators) run as workers of the GPU pool: change them in <SettingsLink section="pool" prefix={false} />.</p>

      <ChecksumDialog model={checksum} onClose={() => setChecksum(null)} />
      <ModelDialog open={!!dialog} onClose={() => setDialog(null)} editing={dialog?.editing ?? null} taken={ids} />
      <ConfirmDialog
        open={!!remove} onClose={() => { setRemove(null); setDeleteFile(false); }} danger title={`Remove ${remove?.label || remove?.id || ''}?`} confirmLabel="Remove model"
        description={deleteFile ? 'It leaves the registry and /v1/models at once, and its weights file is deleted from the models directory.' : 'It leaves the registry and /v1/models at once; requests for it are refused. Files on disk are not touched.'}
        onConfirm={async () => {
          if (!remove) return;
          try {
            const r = await api.library.remove(remove.id, deleteFile);
            invalidateQueries((key) => key === 'models-registry' || key === 'llm-status' || key === 'pool' || key === 'model-library');
            d.reload();
            toast.ok('Model removed', `${remove.id}${r.file_deleted ? ': file deleted' : ''}`);
            setDeleteFile(false);
          } catch (e) {
            toast.error('The model was not removed', said(e, 'Try again.'));
            throw e;
          }
        }}
      >
        {remove?.type === 'llama-server' && lib.data?.llm.find((x) => x.model.id === remove.id)?.file?.inside_models_dir && (
          <Checkbox checked={deleteFile} onChange={setDeleteFile} label="Also delete its weights file from the models directory" />
        )}
      </ConfirmDialog>
      <ConfirmDialog
        open={stopId !== null} onClose={() => setStopId(null)} danger title={`${POOL_WORDS.unload} ${stopId ?? ''}?`} confirmLabel={POOL_WORDS.unload}
        description={stop && stop.busy > 0 ? `${stop.busy} request${stop.busy === 1 ? ' is' : 's are'} running on it and will fail.` : 'Nothing is running on it right now. The model loads again when a request needs it.'}
        onConfirm={async () => {
          if (stopId === null) return;
          try {
            await api.llm.stop(stopId);
            invalidateQueries((key) => key === 'llm-status' || key === 'pool');
            toast.ok(POOL_WORDS.unloaded, stopId);
          } catch (e) {
            toast.error('The replica was not stopped', said(e, 'Try again.'));
            throw e;
          }
        }}
      />
    </div>
  );
}

export default function ModelsSection() {
  return <ConfigGate><ModelLibraryTabs /></ConfigGate>;
}

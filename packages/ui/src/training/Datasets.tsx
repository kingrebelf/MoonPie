import { useEffect, useMemo, useRef, useState, type DragEvent, type ReactNode } from 'react';
import clsx from 'clsx';
import {
  ArrowLeft, ChevronLeft, ChevronRight, CloudDownload, Columns3, Database, FileUp, GraduationCap, MessagesSquare, Save, Shuffle, Sparkles, Table, Trash2, Upload,
} from 'lucide-react';
import { DATASET_FORMATS, DATASET_FORMAT_LABEL, SYNTH_KINDS, type Dataset, type DatasetFormat, type DatasetImport, type DatasetSynthesize, type TrainingInfo } from '@moonpie/shared';
import { Button, Callout, EmptyState, Field, IconButton, Input, Select, Slider, Spinner, Textarea } from '../components/core';
import { ConfirmDialog, Dialog } from '../components/overlays';
import { formatBytes, formatRelativeTime, formatTokens } from '../lib/format';
import { IconTile } from '../visual/IconTile';
import { SectionHeader } from '../visual/SectionHeader';
import { JobStateTag } from '../visual/kinds';
import { FORMAT_FIELDS, SOURCE_LABEL, guessMapping, mappingProblems, newImport, newSynthesize, previewTurns, type DatasetRowsPage, type TrainingHost } from './model';
import { ChatPreview, ChoiceGrid, FormatBadge, Knob, NumberInput, SOURCE_ICON } from './parts';

const SOURCE_TONE: Record<Dataset['source'], string> = { upload: 'ice', huggingface: 'gold', synthetic: 'orchid', mix: 'mint', manual: 'ice', split: 'mint', chat: 'orchid' };
const PAGE = 20;
const ACCEPT = '.jsonl,.json,.csv,.parquet,.txt,.md,.zip';

type Creator = 'upload' | 'hub' | 'teacher' | 'mix';

export interface DatasetsScreenProps {
  host: TrainingHost | null;
  info: TrainingInfo | null;
  datasets: Dataset[];
  selected: string | null;
  onSelect(id: string | null): void;
  /** A dataset was made, changed or removed: reload the list. */
  onChanged(ds?: Dataset): void;
  onError(message: string): void;
  /** For tests and first paint: the first page of the selected dataset's rows. */
  initialRows?: DatasetRowsPage | null;
  /** Open a creation dialog at once. */
  initialCreator?: Creator | null;
}

/** The dataset library: a list, one dataset's rows and column mapping, and the four ways to make one. */
export function DatasetsScreen(props: DatasetsScreenProps) {
  const { datasets, selected, onSelect, host, info, onChanged, onError } = props;
  const [creator, setCreator] = useState<Creator | null>(props.initialCreator ?? null);
  const current = datasets.find((d) => d.id === selected) ?? null;

  const create = (
    <div className="tr-create" role="group" aria-label="New dataset">
      <CreateCard icon={Upload} tone="ice" title="Upload" body="JSONL, CSV, Parquet, JSON, text or a zip of text" onClick={() => setCreator('upload')} testId="tr-ds-upload" />
      <CreateCard icon={CloudDownload} tone="gold" title="From Hugging Face" body="Any public dataset by its owner/name" onClick={() => setCreator('hub')} testId="tr-ds-hub" />
      <CreateCard icon={GraduationCap} tone="orchid" title="Have a teacher write it" body="A big model writes examples for a small one" onClick={() => setCreator('teacher')} testId="tr-ds-teacher" />
      <CreateCard icon={Shuffle} tone="mint" title="Mix" body="Join and shuffle datasets of one format" onClick={() => setCreator('mix')} testId="tr-ds-mix" disabled={datasets.length < 2} />
    </div>
  );

  return (
    <div className={clsx('tr-datasets', current && 'has-detail')}>
      <div className="tr-datasets__list">
        <SectionHeader icon={Database} tone="ice" size="sm" as="h3" title="Library" subtitle={`${datasets.length} dataset${datasets.length === 1 ? '' : 's'}`} />
        {create}
        {datasets.length === 0 ? (
          <EmptyState compact icon={Database} tone="ice" title="No datasets yet" description="Upload a file, import one from Hugging Face, or have a teacher model write one." />
        ) : (
          <ul className="tr-dslist">
            {datasets.map((d) => (
              <li key={d.id}>
                <DatasetRow ds={d} on={d.id === selected} onClick={() => onSelect(d.id === selected ? null : d.id)} />
              </li>
            ))}
          </ul>
        )}
      </div>
      <div className="tr-datasets__detail">
        {current ? (
          <DatasetDetail key={current.id} ds={current} host={host} onBack={() => onSelect(null)} onChanged={onChanged} onError={onError} initialRows={props.initialRows ?? null} />
        ) : (
          <EmptyState compact icon={Table} tone="ice" title="Pick a dataset" description="See its rows, check that the columns are read the right way, and preview one row as the trainer sees it." />
        )}
      </div>

      {host && (
        <>
          <UploadDialog open={creator === 'upload'} host={host} onClose={() => setCreator(null)} onDone={(d) => { setCreator(null); onChanged(d); onSelect(d.id); }} onError={onError} />
          <HubDialog open={creator === 'hub'} host={host} onClose={() => setCreator(null)} onDone={(d) => { setCreator(null); onChanged(d); onSelect(d.id); }} onError={onError} />
          <TeacherDialog open={creator === 'teacher'} host={host} info={info} datasets={datasets} onClose={() => setCreator(null)} onDone={(d) => { setCreator(null); onChanged(d); onSelect(d.id); }} onError={onError} />
          <MixDialog open={creator === 'mix'} host={host} datasets={datasets} onClose={() => setCreator(null)} onDone={(d) => { setCreator(null); onChanged(d); onSelect(d.id); }} onError={onError} />
        </>
      )}
    </div>
  );
}

function CreateCard({ icon, tone, title, body, onClick, testId, disabled }: { icon: typeof Upload; tone: string; title: string; body: string; onClick: () => void; testId: string; disabled?: boolean }) {
  return (
    <button type="button" className="tr-createcard" onClick={onClick} data-testid={testId} disabled={disabled}>
      <IconTile icon={icon} tone={tone} size="md" />
      <span>
        <b>{title}</b>
        <span>{body}</span>
      </span>
    </button>
  );
}

export function DatasetRow({ ds, on, onClick }: { ds: Dataset; on?: boolean; onClick?: () => void }) {
  const Icon = SOURCE_ICON[ds.source];
  return (
    <button type="button" className={clsx('tr-dsrow', on && 'is-on')} onClick={onClick} aria-pressed={on} data-testid={`tr-ds-${ds.id}`}>
      <IconTile icon={Icon} tone={SOURCE_TONE[ds.source]} size="md" label={SOURCE_LABEL[ds.source]} />
      <span className="tr-dsrow__main">
        <span className="tr-dsrow__name mp-truncate">{ds.name}</span>
        <span className="tr-dsrow__meta">
          <FormatBadge format={ds.format} />
          {ds.state === 'ready' ? (
            <span>
              {ds.rows.toLocaleString('en-US')} rows · {formatTokens(ds.tokens_est)} tokens
            </span>
          ) : (
            <JobStateTag state={ds.state === 'failed' ? 'failed' : 'running'} size="sm">
              {ds.state === 'importing' ? 'Importing' : ds.state === 'generating' ? 'Writing' : 'Failed'}
            </JobStateTag>
          )}
        </span>
        {ds.origin && <span className="tr-dsrow__origin mp-truncate">{ds.origin}</span>}
      </span>
    </button>
  );
}

/* ------------------------------------------------------------------ one dataset */

function DatasetDetail({ ds, host, onBack, onChanged, onError, initialRows }: { ds: Dataset; host: TrainingHost | null; onBack: () => void; onChanged: (d?: Dataset) => void; onError: (m: string) => void; initialRows: DatasetRowsPage | null }) {
  const [name, setName] = useState(ds.name);
  const [format, setFormat] = useState<DatasetFormat>(ds.format);
  const [mapping, setMapping] = useState<Record<string, string>>(() => guessMapping(ds.columns, ds.format, ds.mapping));
  const [previewIdx, setPreviewIdx] = useState(0);
  const [page, setPage] = useState<DatasetRowsPage | null>(initialRows);
  const [offset, setOffset] = useState(0);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const Icon = SOURCE_ICON[ds.source];

  useEffect(() => {
    if (!host || ds.state !== 'ready') return;
    let live = true;
    setLoading(true);
    host.datasets.rows(ds.id, offset, PAGE).then(
      (p) => live && setPage(p),
      (e: unknown) => live && onError(e instanceof Error ? e.message : String(e)),
    ).finally(() => live && setLoading(false));
    return () => { live = false; };
  }, [host, ds.id, ds.state, offset, ds.mapping, ds.format, onError]);

  const changedFormat = (f: DatasetFormat) => {
    setFormat(f);
    setMapping(guessMapping(ds.columns, f, mapping));
  };
  const problems = mappingProblems(format, mapping, ds.columns);
  const dirty = name.trim() !== ds.name || format !== ds.format || JSON.stringify(mapping) !== JSON.stringify(guessMapping(ds.columns, ds.format, ds.mapping));
  const turns = previewTurns(ds.preview[previewIdx], format, mapping);

  const save = async () => {
    if (!host) return;
    setSaving(true);
    try {
      onChanged(await host.datasets.patch(ds.id, { name: name.trim() || ds.name, format, mapping }));
      setOffset(0);
    } catch (e) {
      onError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  const cols = useMemo(() => {
    const keys = new Set<string>();
    for (const r of page?.rows ?? []) for (const k of Object.keys(r)) keys.add(k);
    return [...keys].slice(0, 6);
  }, [page]);

  return (
    <div className="tr-dsdetail" data-testid="tr-ds-detail">
      <div className="tr-dsdetail__head">
        <IconButton label="Back to the list" size="sm" className="tr-back" onClick={onBack}>
          <ArrowLeft size={16} />
        </IconButton>
        <IconTile icon={Icon} tone={SOURCE_TONE[ds.source]} size="lg" />
        <div className="tr-grow">
          <Input value={name} onChange={(e) => setName(e.target.value)} aria-label="Dataset name" className="tr-dsdetail__name" maxLength={120} />
          <div className="tr-dsdetail__sub">
            {SOURCE_LABEL[ds.source]}
            {ds.origin ? ` · ${ds.origin}` : ''} · {formatRelativeTime(ds.created_at * 1000)}
          </div>
        </div>
        <IconButton label="Delete this dataset" variant="ghost" onClick={() => setConfirm(true)} disabled={!host}>
          <Trash2 size={16} />
        </IconButton>
      </div>

      {ds.state !== 'ready' && (
        <Callout tone={ds.state === 'failed' ? 'danger' : 'info'} title={ds.state === 'failed' ? 'This dataset could not be made' : ds.state === 'importing' ? 'Importing from the Hub…' : 'The teacher is writing…'} icon={ds.state === 'failed' ? undefined : <Spinner size={16} />}>
          {ds.error ?? (ds.state === 'failed' ? 'No details.' : `${ds.rows.toLocaleString('en-US')} rows so far. This page updates by itself.`)}
        </Callout>
      )}

      <div className="tr-dsdetail__stats">
        <span><b>{ds.rows.toLocaleString('en-US')}</b> rows</span>
        <span><b>{formatTokens(ds.tokens_est)}</b> tokens</span>
        <span><b>{formatBytes(ds.bytes)}</b></span>
        <span><b>{ds.columns.length}</b> columns</span>
      </div>

      <section className="tr-card" aria-labelledby={`map-${ds.id}`}>
        <SectionHeader id={`map-${ds.id}`} icon={Columns3} tone="violet" size="sm" as="h4" title="How the trainer reads it" subtitle="Pick the format, then which column holds each part. The preview shows one row as the model will see it." />
        <div className="tr-mapping">
          <div className="tr-mapping__form">
            <Field label="Format">
              <Select<DatasetFormat> value={format} onChange={changedFormat} options={DATASET_FORMATS.map((f) => ({ value: f, label: DATASET_FORMAT_LABEL[f] }))} />
            </Field>
            {FORMAT_FIELDS[format].map((f) => (
              <Field key={f.field} label={f.label} optional={!f.required}>
                <Select
                  value={mapping[f.field] ?? ''}
                  onChange={(v) => setMapping((m) => { const n = { ...m }; if (v) n[f.field] = v; else delete n[f.field]; return n; })}
                  options={[{ value: '', label: f.required ? 'Pick a column…' : '(none)' }, ...ds.columns.map((c) => ({ value: c, label: c }))]}
                  aria-label={`Column for ${f.label}`}
                />
              </Field>
            ))}
            {problems.map((p) => (
              <p key={p} className="tr-problem">{p}</p>
            ))}
            <div className="tr-row">
              <Button variant="primary" size="sm" icon={<Save size={14} />} disabled={!dirty || problems.length > 0 || !host} loading={saving} onClick={() => void save()}>
                Save
              </Button>
              {dirty && <span className="tr-muted">Unsaved changes</span>}
            </div>
          </div>
          <div className="tr-mapping__preview">
            <div className="tr-mapping__previewhead">
              <MessagesSquare size={14} aria-hidden />
              <span>Row {ds.preview.length ? previewIdx + 1 : 0} of {ds.preview.length} as the trainer sees it</span>
              <IconButton label="Previous row" size="sm" disabled={previewIdx === 0} onClick={() => setPreviewIdx((i) => i - 1)}>
                <ChevronLeft size={14} />
              </IconButton>
              <IconButton label="Next row" size="sm" disabled={previewIdx >= ds.preview.length - 1} onClick={() => setPreviewIdx((i) => i + 1)}>
                <ChevronRight size={14} />
              </IconButton>
            </div>
            <ChatPreview turns={turns} />
          </div>
        </div>
      </section>

      <section className="tr-card" aria-labelledby={`rows-${ds.id}`}>
        <SectionHeader
          id={`rows-${ds.id}`}
          icon={Table}
          tone="ice"
          size="sm"
          as="h4"
          title="Rows"
          subtitle={page ? `${page.total ? page.offset + 1 : 0}–${Math.min(page.total, page.offset + page.rows.length)} of ${page.total.toLocaleString('en-US')}` : undefined}
          actions={
            <div className="tr-row">
              {loading && <Spinner size={14} />}
              <IconButton label="Previous page" size="sm" disabled={offset === 0} onClick={() => setOffset((o) => Math.max(0, o - PAGE))}>
                <ChevronLeft size={15} />
              </IconButton>
              <IconButton label="Next page" size="sm" disabled={!page || offset + PAGE >= page.total} onClick={() => setOffset((o) => o + PAGE)}>
                <ChevronRight size={15} />
              </IconButton>
            </div>
          }
        />
        {page && page.rows.length > 0 ? (
          <div className="tr-tablewrap">
            <table className="tr-table">
              <thead>
                <tr>
                  <th scope="col">#</th>
                  {cols.map((c) => (
                    <th key={c} scope="col">{c}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {page.rows.map((r, i) => (
                  <tr key={page.offset + i}>
                    <td className="tr-table__n">{page.offset + i + 1}</td>
                    {cols.map((c) => (
                      <td key={c}>
                        <span className="tr-cell">{cellText(r[c])}</span>
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="tr-muted">{ds.state === 'ready' ? (loading ? 'Loading rows…' : 'No rows.') : 'Rows appear when the dataset is ready.'}</p>
        )}
      </section>

      <ConfirmDialog
        open={confirm}
        onClose={() => setConfirm(false)}
        title={`Delete "${ds.name}"?`}
        description="The rows are deleted from the server. Runs that used it keep their results."
        confirmLabel="Delete"
        danger
        onConfirm={() => {
          setConfirm(false);
          if (!host) return;
          host.datasets.remove(ds.id).then(() => { onBack(); onChanged(); }, (e: unknown) => onError(e instanceof Error ? e.message : String(e)));
        }}
      />
    </div>
  );
}

function cellText(v: unknown): string {
  if (v == null) return '';
  if (typeof v === 'string') return v.length > 240 ? `${v.slice(0, 240)}…` : v;
  if (Array.isArray(v) && v.every((m) => m && typeof m === 'object' && 'content' in (m as object))) {
    return (v as { role?: string; content?: unknown }[]).map((m) => `${m.role ?? '?'}: ${String(m.content ?? '')}`).join('  ·  ').slice(0, 240);
  }
  const s = JSON.stringify(v);
  return s.length > 240 ? `${s.slice(0, 240)}…` : s;
}

/* ------------------------------------------------------------------ creation dialogs */

function useSubmit(onError: (m: string) => void) {
  const [busy, setBusy] = useState(false);
  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      onError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  return { busy, run };
}

const FORMAT_OPTIONS = [{ value: '', label: 'Guess from the columns' }, ...DATASET_FORMATS.map((f) => ({ value: f, label: DATASET_FORMAT_LABEL[f] }))];

export function UploadDialog({ open, host, onClose, onDone, onError }: { open: boolean; host: TrainingHost; onClose: () => void; onDone: (d: Dataset) => void; onError: (m: string) => void }) {
  const [file, setFile] = useState<File | null>(null);
  const [name, setName] = useState('');
  const [format, setFormat] = useState<DatasetFormat | ''>('');
  const [over, setOver] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const { busy, run } = useSubmit(onError);
  useEffect(() => { if (open) { setFile(null); setName(''); setFormat(''); } }, [open]);
  const drop = (e: DragEvent) => {
    e.preventDefault();
    setOver(false);
    const f = e.dataTransfer.files?.[0];
    if (f) pick(f);
  };
  const pick = (f: File) => {
    setFile(f);
    if (!name) setName(f.name.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' '));
  };
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="Upload a dataset"
      description="One example per line (JSONL) is best. The format is guessed from the column names; you can fix it after."
      width={560}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button variant="primary" icon={<Upload size={15} />} disabled={!file} loading={busy} onClick={() => void run(async () => onDone(await host.datasets.upload(file!, { ...(name.trim() ? { name: name.trim() } : {}), ...(format ? { format } : {}) })))}>
            Upload
          </Button>
        </>
      }
    >
      <div
        className={clsx('tr-drop', over && 'is-over', file && 'has-file')}
        onDragOver={(e) => { e.preventDefault(); setOver(true); }}
        onDragLeave={() => setOver(false)}
        onDrop={drop}
        onClick={() => input.current?.click()}
        onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); input.current?.click(); } }}
        role="button"
        tabIndex={0}
        aria-label="Choose a file or drop it here"
        data-testid="tr-drop"
      >
        <IconTile icon={FileUp} tone="ice" size="xl" />
        {file ? (
          <span>
            <b>{file.name}</b> · {formatBytes(file.size)}
          </span>
        ) : (
          <span>
            <b>Drop a file here</b> or click to choose
          </span>
        )}
        <span className="tr-muted">JSONL, JSON, CSV, Parquet, TXT, MD, or a ZIP of text files</span>
        <input ref={input} type="file" accept={ACCEPT} hidden onChange={(e) => { const f = e.target.files?.[0]; if (f) pick(f); }} />
      </div>
      <div className="tr-formgrid">
        <Field label="Name">
          <Input value={name} onChange={(e) => setName(e.target.value)} maxLength={120} placeholder="Support answers" />
        </Field>
        <Field label="Format">
          <Select value={format} onChange={(v) => setFormat(v as DatasetFormat | '')} options={FORMAT_OPTIONS} />
        </Field>
      </div>
    </Dialog>
  );
}

export function HubDialog({ open, host, onClose, onDone, onError }: { open: boolean; host: TrainingHost; onClose: () => void; onDone: (d: Dataset) => void; onError: (m: string) => void }) {
  const [req, setReq] = useState<DatasetImport>(newImport);
  const [format, setFormat] = useState<DatasetFormat | ''>('');
  const { busy, run } = useSubmit(onError);
  useEffect(() => { if (open) { setReq(newImport()); setFormat(''); } }, [open]);
  const valid = /^[A-Za-z0-9][\w.-]*\/[\w.-]+$/.test(req.repo.trim());
  const set = (p: Partial<DatasetImport>) => setReq((r) => ({ ...r, ...p }));
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="Import from Hugging Face"
      description="The train worker downloads it. Gated datasets need the server's Hugging Face token."
      width={560}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button
            variant="primary"
            icon={<CloudDownload size={15} />}
            disabled={!valid}
            loading={busy}
            onClick={() => void run(async () => {
              const body: DatasetImport = { repo: req.repo.trim(), split: req.split.trim() || 'train', max_rows: req.max_rows };
              if (req.subset?.trim()) body.subset = req.subset.trim();
              if (req.revision?.trim()) body.revision = req.revision.trim();
              if (req.name?.trim()) body.name = req.name.trim();
              if (format) body.format = format;
              onDone(await host.datasets.importHub(body));
            })}
          >
            Import
          </Button>
        </>
      }
    >
      <div className="tr-formgrid">
        <Field label="Repository" hint="owner/name, e.g. mlabonne/FineTome-100k" error={req.repo && !valid ? 'Use owner/name' : undefined}>
          <Input value={req.repo} onChange={(e) => set({ repo: e.target.value })} placeholder="mlabonne/FineTome-100k" autoFocus spellCheck={false} />
        </Field>
        <Field label="Subset" optional hint="Some datasets have configurations (e.g. 'main', 'en').">
          <Input value={req.subset ?? ''} onChange={(e) => set({ subset: e.target.value })} spellCheck={false} />
        </Field>
        <Field label="Split" hint="Usually train.">
          <Input value={req.split} onChange={(e) => set({ split: e.target.value })} spellCheck={false} />
        </Field>
        <Field label="At most this many rows" hint="Start smaller to try ideas fast.">
          <NumberInput label="Max rows" value={req.max_rows} min={1} max={5_000_000} step={1000} onChange={(v) => set({ max_rows: Math.round(v) })} />
        </Field>
        <Field label="Name" optional>
          <Input value={req.name ?? ''} onChange={(e) => set({ name: e.target.value })} maxLength={120} />
        </Field>
        <Field label="Format">
          <Select value={format} onChange={(v) => setFormat(v as DatasetFormat | '')} options={FORMAT_OPTIONS} />
        </Field>
      </div>
    </Dialog>
  );
}

const SYNTH_LABEL: Record<DatasetSynthesize['kind'], { title: string; body: string }> = {
  chat: { title: 'Conversations', body: 'User and assistant turns' },
  instruction: { title: 'Instructions', body: 'A task and its answer' },
  preference: { title: 'Better / worse', body: 'Two answers, one better (for DPO)' },
  reasoning: { title: 'Reasoning', body: 'Step-by-step thinking, then the answer' },
  prompt_answer: { title: 'Problems', body: 'Prompts with checkable answers (for GRPO)' },
  text: { title: 'Reading text', body: 'Textbook-style passages (to build or keep pre-training a model)' },
};

export function TeacherDialog({ open, host, info, datasets, onClose, onDone, onError }: { open: boolean; host: TrainingHost; info: TrainingInfo | null; datasets: Dataset[]; onClose: () => void; onDone: (d: Dataset) => void; onError: (m: string) => void }) {
  const teachers = info?.teachers ?? [];
  const [req, setReq] = useState<DatasetSynthesize>(() => newSynthesize(teachers[0]?.id));
  const [seeds, setSeeds] = useState('');
  const { busy, run } = useSubmit(onError);
  useEffect(() => { if (open) { setReq(newSynthesize(teachers[0]?.id)); setSeeds(''); } }, [open]); // eslint-disable-line react-hooks/exhaustive-deps
  const set = (p: Partial<DatasetSynthesize>) => setReq((r) => ({ ...r, ...p }));
  const valid = req.name.trim() && req.teacher && req.brief.trim();
  return (
    <TeacherForm
      open={open}
      onClose={onClose}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button
            variant="gold"
            icon={<Sparkles size={15} />}
            disabled={!valid}
            loading={busy}
            onClick={() => void run(async () => {
              const body: DatasetSynthesize = { ...req, name: req.name.trim(), brief: req.brief.trim(), seeds: seeds.split('\n').map((s) => s.trim()).filter(Boolean).slice(0, 2000) };
              if (!body.system_prompt?.trim()) delete body.system_prompt;
              if (!body.from_dataset) delete body.from_dataset;
              onDone(await host.datasets.synthesize(body));
            })}
          >
            Start writing
          </Button>
        </>
      }
    >
      {teachers.length === 0 && <Callout tone="warn">No language model in the library can be a teacher. Add one under Models first.</Callout>}
      <div className="tr-formgrid">
        <Field label="Name">
          <Input value={req.name} onChange={(e) => set({ name: e.target.value })} maxLength={120} placeholder="Polite refund answers" autoFocus />
        </Field>
        <Field label="Teacher" hint="A bigger model from this server's library writes the data.">
          <Select value={req.teacher} onChange={(v) => set({ teacher: v })} options={teachers.length ? teachers.map((t) => ({ value: t.id, label: t.label })) : [{ value: '', label: 'No teacher available' }]} />
        </Field>
      </div>
      <Knob label="What kind of data" showHint={false}>
        <ChoiceGrid label="What kind of data" value={req.kind} onChange={(k) => set({ kind: k })} columns={3} options={SYNTH_KINDS.map((k) => ({ value: k, title: SYNTH_LABEL[k].title, body: SYNTH_LABEL[k].body }))} />
      </Knob>
      <Field label="Brief" hint="What should the data teach? Who asks, what a good answer looks like, the tone, what to avoid.">
        <Textarea rows={4} value={req.brief} onChange={(e) => set({ brief: e.target.value })} placeholder="Customers of a bike shop ask about orders, returns and repairs. Answers are friendly, short, and always offer the next step." />
      </Field>
      <Field label="Seed topics or prompts" optional hint="One per line. The teacher varies around them.">
        <Textarea rows={3} value={seeds} onChange={(e) => setSeeds(e.target.value)} placeholder={'Where is my order?\nCan I return a used helmet?'} />
      </Field>
      <div className="tr-formgrid">
        <Field label="How many examples">
          <NumberInput label="Count" value={req.count} min={1} max={50_000} step={50} onChange={(v) => set({ count: Math.round(v) })} />
        </Field>
        <Field label="Answer prompts from a dataset" optional hint="Turn an existing dataset's prompts into the teacher's answers.">
          <Select value={req.from_dataset ?? ''} onChange={(v) => set({ from_dataset: v || undefined })} options={[{ value: '', label: '(write new prompts)' }, ...datasets.filter((d) => d.state === 'ready').map((d) => ({ value: d.id, label: d.name }))]} />
        </Field>
        {req.kind === 'chat' && (
          <Field label="Turns per conversation">
            <NumberInput label="Turns" value={req.turns} min={1} max={8} onChange={(v) => set({ turns: Math.round(v) })} />
          </Field>
        )}
        <Field label="Longest answer (tokens)">
          <NumberInput label="Max tokens" value={req.max_tokens} min={16} max={8192} step={64} onChange={(v) => set({ max_tokens: Math.round(v) })} />
        </Field>
      </div>
      <div className="tr-formgrid">
        <Knob label="Quality filter" hintText="The teacher grades each example from 1 to 10 and drops the ones below this. 0 keeps everything; 7 is a good bar." value={req.min_quality ? `≥ ${req.min_quality}` : 'off'}>
          <Slider aria-label="Quality filter" min={0} max={10} value={req.min_quality} onChange={(v) => set({ min_quality: v })} />
        </Knob>
        <Knob label="Temperature" hintText="How varied the examples are. 0.7-1.0 gives variety without nonsense." value={req.temperature.toFixed(1)}>
          <Slider aria-label="Temperature" min={0} max={2} step={0.1} value={req.temperature} onChange={(v) => set({ temperature: v })} />
        </Knob>
      </div>
      <Field label="System prompt for the teacher" optional>
        <Textarea rows={2} value={req.system_prompt ?? ''} onChange={(e) => set({ system_prompt: e.target.value })} />
      </Field>
    </TeacherForm>
  );
}

function TeacherForm({ open, onClose, footer, children }: { open: boolean; onClose: () => void; footer: ReactNode; children: ReactNode }) {
  return (
    <Dialog open={open} onClose={onClose} title="Have a teacher write it" description="A bigger model writes examples; a smaller one learns from them. This is distillation by data." width={680} footer={footer}>
      <div className="tr-dialogbody">{children}</div>
    </Dialog>
  );
}

export function MixDialog({ open, host, datasets, onClose, onDone, onError }: { open: boolean; host: TrainingHost; datasets: Dataset[]; onClose: () => void; onDone: (d: Dataset) => void; onError: (m: string) => void }) {
  const [picked, setPicked] = useState<string[]>([]);
  const [name, setName] = useState('');
  const { busy, run } = useSubmit(onError);
  useEffect(() => { if (open) { setPicked([]); setName(''); } }, [open]);
  const format = datasets.find((d) => d.id === picked[0])?.format ?? null;
  const ready = datasets.filter((d) => d.state === 'ready');
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="Mix datasets"
      description="Joins datasets of the same format and shuffles them into a new one."
      width={560}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button variant="primary" icon={<Shuffle size={15} />} disabled={picked.length < 2 || !name.trim()} loading={busy} onClick={() => void run(async () => onDone(await host.datasets.mix({ sources: picked, name: name.trim() })))}>
            Mix
          </Button>
        </>
      }
    >
      <Field label="Name">
        <Input value={name} onChange={(e) => setName(e.target.value)} maxLength={120} placeholder="Support + FAQ" />
      </Field>
      <ul className="tr-mixlist">
        {ready.map((d) => {
          const on = picked.includes(d.id);
          const blocked = format != null && d.format !== format && !on;
          return (
            <li key={d.id}>
              <label className={clsx('tr-mixitem', on && 'is-on', blocked && 'is-blocked')}>
                <input type="checkbox" checked={on} disabled={blocked} onChange={() => setPicked((p) => (on ? p.filter((x) => x !== d.id) : [...p, d.id]))} />
                <span className="mp-truncate">{d.name}</span>
                <FormatBadge format={d.format} />
                <span className="tr-muted">{d.rows.toLocaleString('en-US')} rows</span>
              </label>
            </li>
          );
        })}
      </ul>
      {format && <p className="tr-muted">Only {DATASET_FORMAT_LABEL[format].toLowerCase()} datasets can join this mix.</p>}
    </Dialog>
  );
}


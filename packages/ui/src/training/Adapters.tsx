import { useEffect, useMemo, useRef, useState, type DragEvent } from 'react';
import clsx from 'clsx';
import { Blend, CloudDownload, FileUp, Layers, Puzzle, ShieldCheck } from 'lucide-react';
import { ADAPTER_MIX_INFO, ADAPTER_MIX_METHODS, ADAPTER_UPLOAD_MAX_BYTES, sameBaseModel, type AdapterImport, type AdapterMixMethod, type TrainingRun } from '@moonpie/shared';
import { Button, Callout, Field, Input, Segmented, Slider } from '../components/core';
import { Dialog } from '../components/overlays';
import { formatBytes } from '../lib/format';
import { IconTile } from '../visual/IconTile';
import { SectionHeader } from '../visual/SectionHeader';
import { ORIGIN_LABEL, mixProblems, mixableRuns, runOrigin, uploadProblems, type TrainingHost } from './model';
import { Knob } from './parts';

const HUB_REPO = /^[A-Za-z0-9][\w.-]*\/[\w.-]+$/;
const ACCEPT = '.zip,.json,.safetensors,.model,.txt,.jinja,.md';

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

/* ------------------------------------------------------------------ import */

export interface ImportAdapterDialogProps {
  open: boolean;
  host: TrainingHost;
  onClose(): void;
  onDone(run: TrainingRun): void;
  onError(message: string): void;
}

/**
 * Bring in a LoRA someone else trained: a Hugging Face repo, or a zip / the adapter's files. The train worker checks it
 * (safetensors only, never pickles) and it then works like a finished run: train on it, try it, export it, mix it.
 */
export function ImportAdapterDialog({ open, host, onClose, onDone, onError }: ImportAdapterDialogProps) {
  const [source, setSource] = useState<'hub' | 'upload'>('hub');
  const [req, setReq] = useState<AdapterImport>({ repo: '' });
  const [files, setFiles] = useState<File[]>([]);
  const [name, setName] = useState('');
  const [base, setBase] = useState('');
  const [over, setOver] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const { busy, run } = useSubmit(onError);
  useEffect(() => {
    if (open) {
      setReq({ repo: '' });
      setFiles([]);
      setName('');
      setBase('');
    }
  }, [open]);
  const problems = source === 'upload' ? uploadProblems(files, ADAPTER_UPLOAD_MAX_BYTES) : [];
  const repoOk = HUB_REPO.test(req.repo.trim());
  const baseOk = !base.trim() || HUB_REPO.test(base.trim());
  const can = baseOk && (source === 'hub' ? repoOk : problems.length === 0);
  const add = (list: FileList | null | undefined) => {
    if (!list?.length) return;
    const picked = [...list];
    setFiles((have) => [...have.filter((f) => !picked.some((p) => p.name === f.name)), ...picked]);
    if (!name && picked[0]) setName(picked[0].name.replace(/\.zip$/i, '').replace(/[_-]+/g, ' '));
  };
  const drop = (e: DragEvent) => {
    e.preventDefault();
    setOver(false);
    add(e.dataTransfer.files);
  };
  const submit = () =>
    void run(async () => {
      const opts = { ...(name.trim() ? { name: name.trim() } : {}), ...(base.trim() ? { base: base.trim() } : {}) };
      if (source === 'hub') {
        const body: AdapterImport = { repo: req.repo.trim(), ...opts };
        if (req.revision?.trim()) body.revision = req.revision.trim();
        if (req.subfolder?.trim()) body.subfolder = req.subfolder.trim();
        onDone(await host.adapters!.importHub(body));
      } else onDone(await host.adapters!.upload(files, opts));
    });
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="Import a LoRA adapter"
      description="A PEFT LoRA adapter from Hugging Face or your computer. It becomes a finished run: train on it, try it, export it, mix it."
      width={600}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button variant="primary" icon={source === 'hub' ? <CloudDownload size={15} /> : <FileUp size={15} />} disabled={!can} loading={busy} onClick={submit} data-testid="tr-adapter-import-go">
            Import
          </Button>
        </>
      }
    >
      <div className="tr-dialogbody">
        <Segmented<'hub' | 'upload'>
          aria-label="Where the adapter comes from"
          size="sm"
          value={source}
          onChange={setSource}
          options={[
            { value: 'hub', label: 'Hugging Face', icon: <CloudDownload size={14} /> },
            { value: 'upload', label: 'Upload files', icon: <FileUp size={14} /> },
          ]}
        />
        {source === 'hub' ? (
          <div className="tr-formgrid">
            <Field label="Repository" hint="owner/name of a repo with adapter_config.json and adapter_model.safetensors" error={req.repo && !repoOk ? 'Use owner/name' : undefined}>
              <Input value={req.repo} onChange={(e) => setReq((r) => ({ ...r, repo: e.target.value }))} placeholder="someone/qwen3-0.6b-pirate-lora" autoFocus spellCheck={false} aria-label="Repository" />
            </Field>
            <Field label="Revision" optional hint="A branch, tag or commit.">
              <Input value={req.revision ?? ''} onChange={(e) => setReq((r) => ({ ...r, revision: e.target.value }))} placeholder="main" spellCheck={false} aria-label="Revision" />
            </Field>
            <Field label="Folder" optional hint="When the repo holds several adapters.">
              <Input value={req.subfolder ?? ''} onChange={(e) => setReq((r) => ({ ...r, subfolder: e.target.value }))} spellCheck={false} aria-label="Folder" />
            </Field>
          </div>
        ) : (
          <div
            className={clsx('tr-drop', over && 'is-over', files.length > 0 && 'has-file')}
            onDragOver={(e) => { e.preventDefault(); setOver(true); }}
            onDragLeave={() => setOver(false)}
            onDrop={drop}
            onClick={() => input.current?.click()}
            onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); input.current?.click(); } }}
            role="button"
            tabIndex={0}
            aria-label="Choose the adapter's files or drop them here"
            data-testid="tr-adapter-drop"
          >
            <IconTile icon={FileUp} tone="ice" size="xl" />
            {files.length ? (
              <span>
                {files.map((f) => <b key={f.name} className="tr-adapter-file">{f.name} · {formatBytes(f.size)}</b>)}
              </span>
            ) : (
              <span><b>Drop a zip</b>, or adapter_config.json and adapter_model.safetensors</span>
            )}
            <span className="tr-muted">Up to {Math.round(ADAPTER_UPLOAD_MAX_BYTES / 1024 / 1024)} MiB. Pickled weights (.bin, .pt) are refused.</span>
            <input ref={input} type="file" multiple accept={ACCEPT} hidden onChange={(e) => add(e.target.files)} />
          </div>
        )}
        <div className="tr-formgrid">
          <Field label="Name" optional>
            <Input value={name} onChange={(e) => setName(e.target.value)} maxLength={120} placeholder="Pirate voice" aria-label="Name" />
          </Field>
          <Field label="Base model" optional hint="Only when adapter_config.json names a local folder or the wrong repo." error={!baseOk ? 'Use owner/name' : undefined}>
            <Input value={base} onChange={(e) => setBase(e.target.value)} placeholder="unsloth/Qwen3-0.6B" spellCheck={false} aria-label="Base model" />
          </Field>
        </div>
        {files.length > 0 && problems.length > 0 && (
          <Callout tone="warn" title="Not yet">
            <ul className="tr-plain">{problems.map((p) => <li key={p}>{p}</li>)}</ul>
          </Callout>
        )}
        <p className="tr-muted"><ShieldCheck size={12} aria-hidden /> Checked on the server: a LoRA config that names its base, safetensors weights only, safe file names.</p>
      </div>
    </Dialog>
  );
}

/* ------------------------------------------------------------------ mix */

export interface MixAdaptersDialogProps {
  open: boolean;
  host: TrainingHost;
  runs: TrainingRun[];
  /** Pre-pick this run (the run page's "Mix with…"). */
  first?: string | null;
  onClose(): void;
  onDone(run: TrainingRun): void;
  onError(message: string): void;
}

/** Combine finished adapters of one base, each with a weight, into a new adapter (PEFT add_weighted_adapter). */
export function MixAdaptersDialog({ open, host, runs, first, onClose, onDone, onError }: MixAdaptersDialogProps) {
  const candidates = useMemo(() => mixableRuns(runs), [runs]);
  const [weights, setWeights] = useState<Record<string, number>>({});
  const [name, setName] = useState('');
  const [method, setMethod] = useState<AdapterMixMethod>('linear');
  const [density, setDensity] = useState(0.5);
  const { busy, run } = useSubmit(onError);
  useEffect(() => {
    if (open) {
      setWeights(first ? { [first]: 1 } : {});
      setName('');
      setMethod('linear');
      setDensity(0.5);
    }
  }, [open, first]);
  const picked = Object.keys(weights);
  const base = candidates.find((r) => r.id === picked[0])?.adapter_info?.base_model ?? null;
  const sources = picked.map((id) => ({ run: id, weight: weights[id] ?? 1 }));
  const problems = mixProblems(runs, { name, sources, combination: method });
  const info = ADAPTER_MIX_INFO[method];
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="Mix adapters"
      description="Blend adapters trained on the same base into one, e.g. a persona with a skill. The result is a new adapter you can try, export and add to chat."
      width={680}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button
            variant="primary"
            icon={<Blend size={15} />}
            disabled={problems.length > 0}
            loading={busy}
            data-testid="tr-mix-go"
            onClick={() => void run(async () => onDone(await host.adapters!.mix({ name: name.trim(), sources, combination: method, density, majority_sign_method: 'total' })))}
          >
            Mix
          </Button>
        </>
      }
    >
      <div className="tr-dialogbody">
        <Field label="Name">
          <Input value={name} onChange={(e) => setName(e.target.value)} maxLength={120} placeholder="Pie persona + SQL" aria-label="Name" />
        </Field>
        {candidates.length < 2 ? (
          <p className="tr-muted">Mixing needs two finished LoRA adapters of one base. Train or import another first.</p>
        ) : (
          <ul className="tr-mixlist" data-testid="tr-mix-list">
            {candidates.map((r) => {
              const on = r.id in weights;
              const blocked = !on && base != null && !sameBaseModel(r.adapter_info?.base_model ?? '', base);
              return (
                <li key={r.id}>
                  <div className={clsx('tr-mixitem', 'tr-mixitem--weighted', on && 'is-on', blocked && 'is-blocked')}>
                    <label className="tr-mixitem__pick">
                      <input
                        type="checkbox"
                        checked={on}
                        disabled={blocked}
                        onChange={() => setWeights((w) => {
                          const next = { ...w };
                          if (on) delete next[r.id];
                          else next[r.id] = 1;
                          return next;
                        })}
                        aria-label={`Mix ${r.name}`}
                      />
                      <span className="mp-truncate">{r.name}</span>
                    </label>
                    <span className="tr-muted mp-truncate">{r.adapter_info?.base_model} · r{r.adapter_info?.r ?? '?'}{runOrigin(r) !== 'train' ? ` · ${ORIGIN_LABEL[runOrigin(r)].toLowerCase()}` : ''}</span>
                    {on && (
                      <Slider value={weights[r.id] ?? 1} min={-1} max={2} step={0.05} onChange={(v) => setWeights((w) => ({ ...w, [r.id]: Math.round(v * 100) / 100 }))} aria-label={`Weight of ${r.name}`} format={(v) => `×${v.toFixed(2)}`} />
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
        <Knob label="How to combine" hintText="Linear and the TIES / DARE methods need adapters of the same rank; Concatenate and SVD take any." wide>
          <Segmented<AdapterMixMethod> aria-label="Combination" size="sm" value={method} onChange={setMethod} options={ADAPTER_MIX_METHODS.map((m) => ({ value: m, label: ADAPTER_MIX_INFO[m].label }))} />
        </Knob>
        <p className="tr-muted"><Layers size={12} aria-hidden /> {info.blurb}</p>
        {info.density && (
          <Knob label="Density" hintText="The share of each adapter's changes that is kept before summing.">
            <Slider value={density} min={0.05} max={1} step={0.05} onChange={setDensity} aria-label="Density" format={(v) => `${Math.round(v * 100)}%`} />
          </Knob>
        )}
        {picked.length > 0 && problems.length > 0 && (
          <Callout tone="warn" title="Not yet">
            <ul className="tr-plain">{problems.map((p) => <li key={p}>{p}</li>)}</ul>
          </Callout>
        )}
      </div>
    </Dialog>
  );
}

/* ------------------------------------------------------------------ adapter facts on a run page */

/** An imported or mixed adapter's page: where it came from, its base, rank and size (it has no loss curve). */
export function AdapterCard({ run }: { run: TrainingRun }) {
  const a = run.adapter_info;
  return (
    <section className="tr-card" aria-labelledby={`ad-${run.id}`} data-testid="tr-adapter-card">
      <SectionHeader id={`ad-${run.id}`} icon={Puzzle} tone="mint" size="sm" as="h3" title={ORIGIN_LABEL[runOrigin(run)]} subtitle={run.state === 'succeeded' ? 'A LoRA adapter: train on it, try it, export it or mix it.' : run.stage ?? undefined} />
      {a ? (
        <dl className="tr-facts">
          <div><dt>Base</dt><dd className="mp-truncate">{a.base_model}</dd></div>
          <div><dt>Rank</dt><dd>{a.r ?? '–'}{a.alpha != null ? ` (alpha ${a.alpha})` : ''}</dd></div>
          <div><dt>Changes</dt><dd className="mp-truncate">{a.target_modules.join(', ') || '–'}</dd></div>
          <div><dt>Size</dt><dd>{formatBytes(a.bytes)}</dd></div>
          <div className="tr-facts--wide"><dt>From</dt><dd className="mp-truncate" title={a.source}>{a.source}</dd></div>
        </dl>
      ) : (
        <p className="tr-muted">{run.state === 'failed' ? 'It was not imported.' : 'Its facts appear once it is checked.'}</p>
      )}
    </section>
  );
}

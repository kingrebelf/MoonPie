/** Shared pieces of the model library: family avatars, fit badges and gauges, the quant ladder, the register dialog. */
import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import clsx from 'clsx';
import { CircleAlert, CircleCheck, Cpu, Layers, Plus, Sparkles, Wrench } from 'lucide-react';
import { Badge, Button, Callout, Dialog, Field, Input, GeneratorLogo, ModelLogo, Segmented, Select, Skeleton, Switch, formatBytes, useToast, type ModelLogoLoader } from '@moonpie/ui';
import { ApiError, api, invalidateQueries, useQuery, type FitResult, type HardwareProfile, type RegisterModelRequest, type RegisterModelResponse } from '../../api';
import { generatorMaker } from '@moonpie/shared';

export const said = (e: unknown, fallback: string): string => (e instanceof ApiError && e.isNetwork ? 'The server did not answer.' : e instanceof Error && e.message ? e.message.replace(/^./, (c) => c.toUpperCase()) : fallback);

export const gb = (bytes: number | null | undefined): string => (bytes == null ? '—' : bytes >= 1e9 ? `${(bytes / 1e9).toFixed(bytes >= 1e11 ? 0 : 1)} GB` : formatBytes(bytes));
export const gbMb = (mb: number | null | undefined): string => (mb == null ? '—' : `${(mb / 1024).toFixed(1)} GB`);
export const ctxWords = (ctx: number): string => (ctx >= 1024 && ctx % 1024 === 0 ? `${ctx / 1024}k` : String(ctx));
export const compact = (n: number | null | undefined): string => (n == null ? '—' : n >= 1e6 ? `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(n >= 1e4 ? 0 : 1)}k` : String(n));
export const params = (n: number | null | undefined): string | null => (n ? (n >= 1e9 ? `${(n / 1e9).toFixed(n >= 1e10 ? 0 : 1)}B` : `${Math.round(n / 1e6)}M`) : null);

export function useHardware() {
  return useQuery('model-hardware', (signal) => api.library.hardware({ signal }), { refreshMs: 15_000 });
}

/* ---------------- maker logo ---------------- */

/** Logos come from this server (`/api/models/hub/avatars/{name}`), which fetches and caches them from Hugging Face. */
const loadLogo: ModelLogoLoader = (name) => api.library.hub.avatar(name);

/**
 * The logo of the model's original maker (Qwen on unsloth's Qwen GGUF), with the uploader small in the corner; the
 * family's initials on its series colour while there is none.
 */
export function FamilyAvatar({ family, name, maker, uploader, size = 40 }: { family: string; name?: string; maker?: string | null; uploader?: string | null; size?: number }) {
  return <ModelLogo family={family} name={name} maker={maker} uploader={uploader} size={size} load={loadLogo} />;
}

/**
 * A generator model (FLUX.2, TRELLIS.2, Kokoro ...): its maker's logo with the category icon small in the corner; the
 * category icon alone without one. `makers` from the server's generator list, else the hand-checked table by worker
 * or engine id.
 */
export function GeneratorAvatar({ kind, id, makers, name, size = 34, className, kindBadge }: { kind: string; id?: string; makers?: readonly string[]; name?: string; size?: number; className?: string; kindBadge?: boolean }) {
  const list = makers && makers.length ? makers : [generatorMaker(id)];
  return <GeneratorLogo kind={kind} makers={list} name={name} size={size} className={className} load={loadLogo} kindBadge={kindBadge} />;
}

/* ---------------- fit ---------------- */

const VERDICT: Record<FitResult['verdict'], { tone: 'ok' | 'info' | 'warn' | 'danger'; label: (f: FitResult) => string }> = {
  fits_one_gpu: { tone: 'ok', label: () => 'Fits one GPU' },
  fits_split: { tone: 'info', label: (f) => `Needs ${f.gpus_needed} GPUs` },
  needs_cpu_offload: { tone: 'warn', label: () => 'CPU offload' },
  too_big: { tone: 'danger', label: () => 'Too big' },
};

export function FitBadge({ fit, showNumbers = true, testId }: { fit: FitResult | null | undefined; showNumbers?: boolean; testId?: string }) {
  if (!fit) return <Badge size="sm" outline>Not judged</Badge>;
  const v = VERDICT[fit.verdict];
  return (
    <span className="ml-fit" title={fit.summary} data-testid={testId} data-verdict={fit.verdict}>
      <Badge size="sm" tone={v.tone} dot>{v.label(fit)}</Badge>
      {showNumbers && <span className="ml-fit__num mp-num">{gbMb(fit.estimate.total_mb)}</span>}
    </span>
  );
}

/**
 * Where the VRAM of one replica goes, against the card it would run on: weights, KV cache (with the recurrent state
 * of hybrid models), compute buffers and side files, and the card's usable size as a line. Past the line it turns red.
 */
export function FitGauge({ fit, measuredMb, compact: small }: { fit: FitResult; measuredMb?: number | null; compact?: boolean }) {
  const e = fit.estimate;
  const capacity = fit.usable_mb > 0 ? fit.usable_mb : e.total_mb;
  const scale = Math.max(capacity, e.total_mb, measuredMb ?? 0) * 1.04;
  const pct = (mb: number) => `${Math.max(0, (mb / scale) * 100)}%`;
  const parts = [
    { key: 'weights', label: 'Weights', mb: e.weights_mb },
    { key: 'kv', label: `KV cache (${e.kv_type})`, mb: e.kv_mb + e.recurrent_mb },
    { key: 'overhead', label: 'Compute + extras', mb: e.compute_mb + e.extra_mb },
  ];
  const over = e.total_mb > capacity;
  return (
    <div className={clsx('ml-gauge', small && 'ml-gauge--compact', over && 'ml-gauge--over')} role="img" aria-label={`${fit.summary}${measuredMb ? ` Measured ${gbMb(measuredMb)}.` : ''}`}>
      <div className="ml-gauge__bar">
        {parts.map((p) => <span key={p.key} className={`ml-gauge__seg ml-gauge__seg--${p.key}`} style={{ width: pct(p.mb) }} />)}
        <span className="ml-gauge__cap" style={{ left: pct(capacity) }} title={`Usable on one GPU: ${gbMb(capacity)}`} />
        {measuredMb ? <span className="ml-gauge__measured" style={{ left: pct(measuredMb) }} title={`Measured: ${gbMb(measuredMb)}`} /> : null}
      </div>
      {!small && (
        <div className="ml-gauge__legend">
          {parts.map((p) => (
            <span key={p.key}><i className={`ml-gauge__dot ml-gauge__dot--${p.key}`} />{p.label} <b className="mp-num">{gbMb(p.mb)}</b></span>
          ))}
          <span><i className="ml-gauge__dot ml-gauge__dot--cap" />One GPU <b className="mp-num">{gbMb(capacity)}</b></span>
          {measuredMb ? <span><i className="ml-gauge__dot ml-gauge__dot--measured" />Measured <b className="mp-num">{gbMb(measuredMb)}</b></span> : null}
        </div>
      )}
    </div>
  );
}

/* ---------------- quant ladder ---------------- */

export interface LadderStep {
  id: string;
  size: number | null;
  fit: FitResult | null;
  recommended?: boolean;
}

/** Every variant as a bar by size, coloured by its fit, with the usable VRAM of one GPU as a line. */
export function QuantLadder({ steps, selected, onSelect }: { steps: readonly LadderStep[]; selected?: string | null; onSelect?: (id: string) => void }) {
  const shown = steps.filter((s) => s.size !== null);
  if (shown.length === 0) return null;
  const capacity = shown.find((s) => s.fit)?.fit?.usable_mb ?? 0;
  const top = Math.max(...shown.map((s) => s.fit?.estimate.total_mb ?? (s.size ?? 0) / 1048576), capacity) * 1.06;
  return (
    <div className="ml-ladder" role="group" aria-label="Quantisations by size">
      <div className="ml-ladder__bars">
      {capacity > 0 && <span className="ml-ladder__cap" style={{ bottom: `${(capacity / top) * 100}%` }}><span>one GPU</span></span>}
      {[...shown].reverse().map((s) => {
        const total = s.fit?.estimate.total_mb ?? (s.size ?? 0) / 1048576;
        return (
          <button
            key={s.id} type="button" className={clsx('ml-ladder__step', `ml-ladder__step--${s.fit?.verdict ?? 'unknown'}`, selected === s.id && 'ml-ladder__step--on', s.recommended && 'ml-ladder__step--rec')}
            onClick={() => onSelect?.(s.id)} title={`${s.id}: ${gb(s.size)} file, ${gbMb(total)} est. in VRAM`} aria-pressed={selected === s.id}
          >
            <span className="ml-ladder__fill" style={{ height: `${Math.max(4, (total / top) * 100)}%` }} />
            <span className="ml-ladder__label">{s.id}</span>
          </button>
        );
      })}
      </div>
    </div>
  );
}

/* ---------------- register ---------------- */

export interface RegisterDefaults {
  label?: string;
  mmproj?: string | null;
  draft?: string | null;
  template_repo?: string;
  /** The file sits outside models/llm: offer to link it in. */
  outside?: boolean;
}

const CTX_OPTIONS = [4096, 8192, 16384, 32768, 65536, 131072, 262144];
const KV_OPTIONS = ['f16', 'q8_0', 'q4_0'] as const;

/**
 * Register a GGUF (from a download, an upload or a path on the server). Every change asks the server for a dry run,
 * so what the form shows (id, VRAM, fit, the projector and draft it found, the template fix) is what it will write.
 */
export function RegisterDialog({ open, onClose, source, defaults, onDone }: { open: boolean; onClose: () => void; source: RegisterModelRequest['source'] | null; defaults?: RegisterDefaults; onDone?: (r: RegisterModelResponse) => void }) {
  const toast = useToast();
  const hw = useHardware();
  const [id, setId] = useState('');
  const [label, setLabel] = useState('');
  const [ctx, setCtx] = useState<number | null>(null);
  const [parallel, setParallel] = useState<number | null>(null);
  const [kv, setKv] = useState<(typeof KV_OPTIONS)[number] | null>(null);
  const [template, setTemplate] = useState<'auto' | 'none' | 'base' | 'chatml-tools'>('auto');
  const [link, setLink] = useState<'none' | 'symlink' | 'hardlink'>('none');
  const [makeDefault, setMakeDefault] = useState(false);
  const [preview, setPreview] = useState<RegisterModelResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const seq = useRef(0);

  useEffect(() => {
    if (!open) return;
    setId(''); setLabel(defaults?.label ?? ''); setCtx(null); setParallel(null); setKv(null); setTemplate('auto'); setLink('none'); setMakeDefault(false); setPreview(null); setError(null);
  }, [open, defaults?.label]);

  const body = useMemo((): RegisterModelRequest | null => {
    if (!source) return null;
    return {
      source,
      ...(id.trim() ? { id: id.trim() } : {}),
      ...(label.trim() ? { label: label.trim() } : {}),
      ...(ctx ? { ctx_per_slot: ctx } : {}),
      ...(parallel ? { parallel } : {}),
      ...(kv ? { kv_type: kv } : {}),
      ...(defaults?.mmproj !== undefined ? { mmproj: defaults.mmproj } : {}),
      ...(defaults?.draft !== undefined ? { draft: defaults.draft } : {}),
      template,
      ...(defaults?.template_repo ? { template_repo: defaults.template_repo } : {}),
      ...(link !== 'none' ? { link } : {}),
      set_default: makeDefault,
    };
  }, [source, id, label, ctx, parallel, kv, template, link, makeDefault, defaults?.mmproj, defaults?.draft, defaults?.template_repo]);

  useEffect(() => {
    if (!open || !body) return;
    const mine = ++seq.current;
    const timer = setTimeout(() => {
      api.library.register({ ...body, dry_run: true }).then(
        (r) => {
          if (mine !== seq.current) return;
          setPreview(r);
          setError(null);
        },
        (e) => mine === seq.current && setError(said(e, 'The server could not read this file.')),
      );
    }, 250);
    return () => clearTimeout(timer);
  }, [open, body]);

  const save = async () => {
    if (!body) return;
    setBusy(true);
    setError(null);
    try {
      const done = await api.library.register(body);
      invalidateQueries((key) => key === 'models-registry' || key === 'model-library' || key === 'llm-status' || key === 'pool' || key.startsWith('model-uploads') || key.startsWith('["model-local'));
      toast.ok('Model added', `${done.model.id}: ${done.notes[done.notes.length - 1] ?? 'ready'}`);
      onDone?.(done);
      onClose();
    } catch (e) {
      setError(said(e, 'The model was not added.'));
    } finally {
      setBusy(false);
    }
  };

  const model = preview?.model.type === 'llama-server' ? preview.model : null;
  const missingTools = preview?.meta?.template_has_tools === false || preview?.meta?.template_has_tools === null;
  return (
    <Dialog
      open={open} onClose={onClose} width={720} title="Add as a language model" description="Settings come from the file's header and what fits this server. Change any of them; the preview follows."
      footer={
        <>
          {error && <span className="set-bad mp-grow" data-testid="register-error">{error}</span>}
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button variant="primary" data-testid="register-save" icon={<Plus size={15} />} loading={busy} disabled={!preview} onClick={() => void save()}>Add model</Button>
        </>
      }
    >
      <div className="ml-register" data-testid="register-dialog">
        {!preview && !error ? <Skeleton height={180} radius={14} /> : null}
        {preview && model && (
          <>
            <div className="ml-register__grid">
              <Field label="Model id" hint="What clients send as `model`.">
                <Input data-testid="register-id" value={id || model.id} onChange={(e) => setId(e.target.value)} />
              </Field>
              <Field label="Label">
                <Input data-testid="register-label" value={label || model.label} onChange={(e) => setLabel(e.target.value)} />
              </Field>
              <Field label="Context per slot" hint={preview.meta?.context_length ? `Trained for ${ctxWords(preview.meta.context_length)} tokens.` : undefined}>
                <Select
                  aria-label="Context per slot" value={String(ctx ?? model.ctx_per_slot)} onChange={(v) => setCtx(Number(v))}
                  options={CTX_OPTIONS.filter((c) => !preview.meta?.context_length || c <= preview.meta.context_length).map((c) => ({ value: String(c), label: `${ctxWords(c)} tokens` }))}
                />
              </Field>
              <Field label="Parallel slots" hint="Requests one replica serves at once.">
                <Select aria-label="Parallel slots" value={String(parallel ?? model.parallel)} onChange={(v) => setParallel(Number(v))} options={[1, 2, 3, 4, 6, 8, 12, 16].map((n) => ({ value: String(n), label: String(n) }))} />
              </Field>
            </div>
            <Field label="KV cache" hint="f16 is full speed. q8_0 halves the cache with no measurable loss in answers but is slower on older cards (about 45% on a V100); q4_0 quarters it.">
              <Segmented size="sm" value={kv ?? (KV_OPTIONS.includes(model.kv_cache_type as (typeof KV_OPTIONS)[number]) ? (model.kv_cache_type as (typeof KV_OPTIONS)[number]) : 'f16')} onChange={setKv} options={KV_OPTIONS.map((k) => ({ value: k, label: k }))} />
            </Field>
            {preview.fit && (
              <div className="ml-register__fit">
                <div className="mp-row mp-row--between"><strong>VRAM per replica</strong><FitBadge fit={preview.fit} /></div>
                <FitGauge fit={preview.fit} />
                <p className="ml-register__note">{preview.fit.summary} The registry gets <b className="mp-num">{model.vram_mb.toLocaleString()} MiB</b>; a test load measures the real figure.</p>
              </div>
            )}
            <div className="ml-register__chips">
              <Badge size="sm" tone={model.home.length ? 'accent' : 'warn'} icon={<Cpu size={11} />}>{model.home.length ? `Home GPU ${model.home.join(', ')}` : 'CPU only'}</Badge>
              {model.mmproj && <Badge size="sm" tone="info" icon={<Sparkles size={11} />}>Vision: {model.mmproj.split('/').pop()}</Badge>}
              {model.draft?.model && <Badge size="sm" tone="info" icon={<Layers size={11} />}>{model.draft.spec_type}: {model.draft.model.split('/').pop()}</Badge>}
              {preview.meta?.architecture && <Badge size="sm" outline>{preview.meta.architecture} · {preview.meta.block_count} layers</Badge>}
            </div>
            {missingTools && (
              <Callout tone="warn" title="This file's chat template has no tools" icon={<Wrench size={16} />}>
                <p>Agents and function calling need a template that renders tools. Choose what to use:</p>
                <div data-testid="register-template">
                  <Segmented
                    size="sm" aria-label="Chat template" value={template} onChange={setTemplate}
                    options={[{ value: 'auto', label: defaults?.template_repo ? 'Base model\'s' : 'Automatic' }, { value: 'chatml-tools', label: 'ChatML with tools' }, { value: 'none', label: 'Leave it' }]}
                  />
                </div>
              </Callout>
            )}
            {defaults?.outside && (
              <Field label="Where the file stays" hint="A link in models/llm keeps every model in one place; the file itself is not moved.">
                <Segmented size="sm" value={link} onChange={setLink} options={[{ value: 'none', label: 'Leave it there' }, { value: 'symlink', label: 'Symlink into models/llm' }, { value: 'hardlink', label: 'Hard link' }]} />
              </Field>
            )}
            <Switch checked={makeDefault} onChange={setMakeDefault} label="Make it the default model" description="Requests that name no model get this one." />
            {preview.notes.length > 0 && (
              <ul className="ml-notes" data-testid="register-notes">
                {preview.notes.map((n) => <li key={n}><CircleCheck size={13} aria-hidden /> {n}</li>)}
              </ul>
            )}
          </>
        )}
        {error && !preview && <Callout tone="danger" title="This file cannot be added" icon={<CircleAlert size={16} />}>{error}</Callout>}
      </div>
    </Dialog>
  );
}

/** A small "for your 4 × 32 GB server" line. */
export function HardwareLine({ hw, children }: { hw: HardwareProfile | undefined; children?: ReactNode }) {
  if (!hw) return <Skeleton width={260} height={16} />;
  return (
    <span className="ml-hwline" data-testid="hardware-line">
      <Cpu size={14} aria-hidden /> {hw.gpu_count ? `${hw.summary} GPU${hw.gpu_count === 1 ? '' : 's'}` : 'No GPU'} · {hw.host.ram_total_mb ? `${Math.round(hw.host.ram_total_mb / 1024)} GB RAM` : 'RAM unknown'} · {gb(hw.disk.free_bytes)} free for models
      {children}
    </span>
  );
}

/** Shared pieces of the Models screen: family avatars, fit badges and gauges, the quant ladder, the GPU strip, the bulk bar, the add dialog. */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import clsx from 'clsx';
import { CircleAlert, CircleCheck, Cpu, HardDrive, Layers, MemoryStick, Plus, Sparkles, Wrench, X } from 'lucide-react';
import { Badge, Button, Callout, Dialog, Field, FAMILY_SERIES, Input, GeneratorLogo, ModelLogo, Segmented, Select, Skeleton, Switch, type ModelLogoLoader } from '@moonpie/ui';
import { FIT_LABEL, ctxWords, gb, gbMb, type FitResult, type HardwareProfile, type RegisterModelResponse } from '../../../shared/models-api';
import { generatorMaker, type RegisterModelRequest } from '@moonpie/shared';
import { call, errorMessage } from '../../lib/ipc';
import { useApp } from '../../lib/store';

/* ---------------- maker logo ---------------- */

/** A family guessed from a model id or file name ("qwen3-27b" → qwen). */
export function familyOf(name: string): string {
  const n = name.toLowerCase();
  return Object.keys(FAMILY_SERIES).find((f) => n.includes(f)) ?? 'other';
}

/** One logo loader per server, for the window's life: main asks the server, which fetches and caches from Hugging Face. */
const loaders = new Map<string, ModelLogoLoader>();
function logoLoaderFor(serverId: string): ModelLogoLoader {
  let load = loaders.get(serverId);
  if (!load) {
    load = (name) => call('models.hub.avatar', { serverId, name });
    loaders.set(serverId, load);
  }
  return load;
}

/**
 * The logo of the model's original maker (Qwen on unsloth's Qwen GGUF), with the uploader small in the corner; the
 * family's initials on its series colour without a server, a maker or a logo.
 */
/**
 * A generator model (FLUX.2, TRELLIS.2, Kokoro ...): its maker's logo with the category icon small in the corner; the
 * category icon alone without one. `makers` from the server's generator list, else the hand-checked table by id.
 * The logos come from `serverId`, by default the active server (the Studio's).
 */
export function GeneratorAvatar({ kind, id, makers, name, serverId, size = 30, kindBadge, className }: { kind: string; id?: string; makers?: readonly string[]; name?: string; serverId?: string | null; size?: number; kindBadge?: boolean; className?: string }) {
  const active = useApp((s) => s.settings?.activeServerId ?? null);
  const server = serverId ?? active;
  const list = makers && makers.length ? makers : [generatorMaker(id)];
  return <GeneratorLogo kind={kind} makers={list} name={name} size={size} kindBadge={kindBadge} className={className} {...(server ? { load: logoLoaderFor(server) } : {})} />;
}

export function FamilyAvatar({ family, name, maker, uploader, serverId, size = 40 }: { family: string; name?: string; maker?: string | null; uploader?: string | null; serverId?: string | null; size?: number }) {
  return <ModelLogo family={family} name={name} maker={maker} uploader={uploader} size={size} {...(serverId ? { load: logoLoaderFor(serverId) } : {})} />;
}

/* ---------------- fit ---------------- */

export function FitBadge({ fit, showNumbers = true, testId }: { fit: FitResult | null | undefined; showNumbers?: boolean; testId?: string }) {
  if (!fit) return <Badge size="sm" outline>Not judged</Badge>;
  const v = FIT_LABEL[fit.verdict];
  return (
    <span className="mm-fit" title={fit.summary} data-testid={testId} data-verdict={fit.verdict}>
      <Badge size="sm" tone={v.tone} dot>
        {v.label(fit)}
      </Badge>
      {showNumbers && <span className="mm-fit__num mp-num">{gbMb(fit.estimate.total_mb)}</span>}
    </span>
  );
}

/** Where the VRAM of one replica goes (weights, KV cache, compute), against the card it would run on. */
export function FitGauge({ fit, measuredMb, compact: small }: { fit: FitResult; measuredMb?: number | null; compact?: boolean }) {
  const e = fit.estimate;
  const capacity = fit.usable_mb > 0 ? fit.usable_mb : e.total_mb;
  const scale = Math.max(capacity, e.total_mb, measuredMb ?? 0) * 1.04 || 1;
  const pct = (mb: number) => `${Math.max(0, (mb / scale) * 100)}%`;
  const parts = [
    { key: 'weights', label: 'Weights', mb: e.weights_mb },
    { key: 'kv', label: `KV cache (${e.kv_type})`, mb: e.kv_mb + e.recurrent_mb },
    { key: 'overhead', label: 'Compute + extras', mb: e.compute_mb + e.extra_mb },
  ];
  const over = e.total_mb > capacity;
  return (
    <div className={clsx('mm-gauge', small && 'mm-gauge--compact', over && 'mm-gauge--over')} role="img" aria-label={`${fit.summary}${measuredMb ? ` Measured ${gbMb(measuredMb)}.` : ''}`}>
      <div className="mm-gauge__bar">
        {parts.map((p) => (
          <span key={p.key} className={`mm-gauge__seg mm-gauge__seg--${p.key}`} style={{ width: pct(p.mb) }} />
        ))}
        <span className="mm-gauge__cap" style={{ left: pct(capacity) }} title={`Usable on one GPU: ${gbMb(capacity)}`} />
        {measuredMb ? <span className="mm-gauge__measured" style={{ left: pct(measuredMb) }} title={`Measured: ${gbMb(measuredMb)}`} /> : null}
      </div>
      {!small && (
        <div className="mm-gauge__legend">
          {parts.map((p) => (
            <span key={p.key}>
              <i className={`mm-gauge__dot mm-gauge__dot--${p.key}`} />
              {p.label} <b className="mp-num">{gbMb(p.mb)}</b>
            </span>
          ))}
          <span>
            <i className="mm-gauge__dot mm-gauge__dot--cap" />
            One GPU <b className="mp-num">{gbMb(capacity)}</b>
          </span>
          {measuredMb ? (
            <span>
              <i className="mm-gauge__dot mm-gauge__dot--measured" />
              Measured <b className="mp-num">{gbMb(measuredMb)}</b>
            </span>
          ) : null}
        </div>
      )}
    </div>
  );
}

/** Every variant as a bar by size, coloured by its fit, with the usable VRAM of one GPU as a line. */
export function QuantLadder({ steps, selected, onSelect }: { steps: readonly { id: string; size: number | null; fit: FitResult | null; recommended?: boolean }[]; selected?: string | null; onSelect?: (id: string) => void }) {
  const shown = steps.filter((s) => s.size !== null);
  if (shown.length === 0) return null;
  const capacity = shown.find((s) => s.fit)?.fit?.usable_mb ?? 0;
  const top = Math.max(...shown.map((s) => s.fit?.estimate.total_mb ?? (s.size ?? 0) / 1048576), capacity) * 1.06 || 1;
  return (
    <div className="mm-ladder" role="group" aria-label="Quantisations by size">
      <div className="mm-ladder__bars">
        {capacity > 0 && (
          <span className="mm-ladder__cap" style={{ bottom: `${(capacity / top) * 100}%` }}>
            <span>one GPU</span>
          </span>
        )}
        {[...shown].reverse().map((s) => {
          const total = s.fit?.estimate.total_mb ?? (s.size ?? 0) / 1048576;
          return (
            <button
              key={s.id}
              type="button"
              className={clsx('mm-ladder__step', `mm-ladder__step--${s.fit?.verdict ?? 'unknown'}`, selected === s.id && 'mm-ladder__step--on', s.recommended && 'mm-ladder__step--rec')}
              onClick={() => onSelect?.(s.id)}
              title={`${s.id}: ${gb(s.size)} file, ${gbMb(total)} est. in VRAM`}
              aria-pressed={selected === s.id}
            >
              <span className="mm-ladder__fill" style={{ height: `${Math.max(4, (total / top) * 100)}%` }} />
              <span className="mm-ladder__label">{s.id}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

/* ---------------- hardware ---------------- */

/** The server's GPUs as memory bars (who lives on each), host RAM and the disk free for models. */
export function HardwareStrip({ hw }: { hw: HardwareProfile | null }) {
  if (!hw) return <Skeleton height={86} radius={16} />;
  const disk = hw.disk.total_bytes && hw.disk.free_bytes !== null ? 1 - hw.disk.free_bytes / hw.disk.total_bytes : null;
  return (
    <div className="mm-hw" data-testid="models-hardware">
      {hw.gpus.length === 0 ? (
        <div className="mm-hw__gpu mm-hw__gpu--none">
          <Cpu size={18} aria-hidden />
          <span>No GPU known to the pool: models run on the CPU.</span>
        </div>
      ) : (
        hw.gpus.map((g) => {
          const used = Math.max(0, g.vram_total_mb - g.vram_free_mb);
          return (
            <div key={g.index} className={clsx('mm-hw__gpu', g.draining && 'mm-hw__gpu--draining')} title={g.residents.map((r) => `${r.model}: ${gbMb(r.vram_mb)}`).join('\n') || 'Nothing loaded'}>
              <div className="mm-hw__top">
                <span className="mm-hw__chip" aria-hidden>
                  <Cpu size={14} />
                </span>
                <strong>GPU {g.index}</strong>
                <span className="mp-dim mm-hw__name">{g.name}</span>
                {g.draining && <Badge size="sm" tone="warn">draining</Badge>}
              </div>
              <div className="mm-hw__bar" aria-label={`GPU ${g.index}: ${gbMb(used)} of ${gbMb(g.vram_total_mb)} in use`} role="img">
                {g.residents.map((r) => (
                  <span key={r.replica} className="mm-hw__res" style={{ width: `${(r.vram_mb / Math.max(1, g.vram_total_mb)) * 100}%`, background: `var(--mp-series-${(FAMILY_SERIES[familyOf(r.model)] ?? 8)})` }} />
                ))}
              </div>
              <span className="mp-dim mp-num mm-hw__foot">
                {gbMb(g.vram_free_mb)} free of {gbMb(g.vram_total_mb)}
                {g.residents.length ? ` · ${g.residents.map((r) => r.model).join(', ')}` : ''}
              </span>
            </div>
          );
        })
      )}
      <div className="mm-hw__gpu mm-hw__side">
        <div className="mm-hw__top">
          <span className="mm-hw__chip" aria-hidden>
            <MemoryStick size={14} />
          </span>
          <strong>Host RAM</strong>
          <span className="mp-dim mp-num">{hw.host.ram_total_mb ? `${Math.round(hw.host.ram_total_mb / 1024)} GB` : 'unknown'}</span>
        </div>
        <div className="mm-hw__top">
          <span className="mm-hw__chip" aria-hidden>
            <HardDrive size={14} />
          </span>
          <strong>Disk</strong>
          <span className="mp-dim mp-num">{gb(hw.disk.free_bytes)} free</span>
        </div>
        {disk !== null && (
          <div className="mm-hw__bar" role="img" aria-label={`Disk ${Math.round(disk * 100)} % full`}>
            <span className="mm-hw__res" style={{ width: `${disk * 100}%`, background: disk > 0.9 ? 'var(--mp-danger)' : 'var(--mp-accent)' }} />
          </div>
        )}
      </div>
    </div>
  );
}

/* ---------------- bulk bar ---------------- */

/** A bar that slides in while items are ticked: how many, and what to do with all of them. */
export function BulkBar({ count, noun, onClear, children }: { count: number; noun: string; onClear: () => void; children: ReactNode }) {
  if (count === 0) return null;
  return (
    <div className="mm-bulk" role="toolbar" aria-label={`Actions for ${count} selected ${noun}`} data-testid="models-bulk">
      <span className="mm-bulk__count mp-num">{count}</span>
      <span className="mm-bulk__noun">
        {noun}
        {count === 1 ? '' : 's'} selected
      </span>
      <span className="mm-bulk__actions">{children}</span>
      <Button size="sm" variant="ghost" icon={<X size={13} />} onClick={onClear}>
        Clear
      </Button>
    </div>
  );
}

/** Ticked ids, kept to what is still on screen. */
export function useSelection(visible: readonly string[]) {
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const key = visible.join('\n');
  useEffect(() => {
    setPicked((s) => {
      const keep = new Set([...s].filter((id) => visible.includes(id)));
      return keep.size === s.size ? s : keep;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return {
    picked,
    has: (id: string) => picked.has(id),
    toggle: (id: string, on?: boolean) =>
      setPicked((s) => {
        const next = new Set(s);
        if (on ?? !next.has(id)) next.add(id);
        else next.delete(id);
        return next;
      }),
    set: (ids: readonly string[]) => setPicked(new Set(ids)),
    clear: () => setPicked(new Set()),
    all: visible.length > 0 && visible.every((id) => picked.has(id)),
  };
}

/** Say how a mass action went. */
export function useBulkToast() {
  const toast = useApp((s) => s.toast);
  return (verb: string, noun: string, res: { done: string[]; failed: { id: string; error: string }[] }) => {
    if (res.failed.length === 0) toast('ok', `${verb} ${res.done.length} ${noun}${res.done.length === 1 ? '' : 's'}`);
    else toast(res.done.length ? 'warn' : 'danger', `${verb} ${res.done.length} of ${res.done.length + res.failed.length} ${noun}s`, res.failed.slice(0, 3).map((f) => `${f.id}: ${f.error}`).join('\n'));
  };
}

/* ---------------- add as a model ---------------- */

export interface RegisterDefaults {
  label?: string;
  mmproj?: string | null;
  draft?: string | null;
  /** The file sits outside models/llm: offer to link it in. */
  outside?: boolean;
}

const CTX_OPTIONS = [4096, 8192, 16384, 32768, 65536, 131072, 262144];
const KV_OPTIONS = ['f16', 'q8_0', 'q4_0'] as const;

/**
 * Register a GGUF (a download, an upload or a path on the server) as a language model. Every change asks the server
 * for a dry run, so what the form shows is what it will write.
 */
export function RegisterDialog({ serverId, open, onClose, source, defaults, onDone }: { serverId: string; open: boolean; onClose: () => void; source: RegisterModelRequest['source'] | null; defaults?: RegisterDefaults; onDone?: (r: RegisterModelResponse) => void }) {
  const toast = useApp((s) => s.toast);
  const [id, setId] = useState('');
  const [label, setLabel] = useState('');
  const [ctx, setCtx] = useState<number | null>(null);
  const [parallel, setParallel] = useState<number | null>(null);
  const [kv, setKv] = useState<(typeof KV_OPTIONS)[number] | null>(null);
  const [template, setTemplate] = useState<'auto' | 'none' | 'chatml-tools'>('auto');
  const [link, setLink] = useState<'none' | 'symlink' | 'hardlink'>('none');
  const [makeDefault, setMakeDefault] = useState(false);
  const [preview, setPreview] = useState<RegisterModelResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const seq = useRef(0);

  useEffect(() => {
    if (!open) return;
    setId('');
    setLabel(defaults?.label ?? '');
    setCtx(null);
    setParallel(null);
    setKv(null);
    setTemplate('auto');
    setLink('none');
    setMakeDefault(false);
    setPreview(null);
    setError(null);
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
      ...(link !== 'none' ? { link } : {}),
      set_default: makeDefault,
    };
  }, [source, id, label, ctx, parallel, kv, template, link, makeDefault, defaults?.mmproj, defaults?.draft]);

  useEffect(() => {
    if (!open || !body) return;
    const mine = ++seq.current;
    const timer = setTimeout(() => {
      call('models.register', { serverId, body: { ...body, dry_run: true } }).then(
        (r) => {
          if (mine !== seq.current) return;
          setPreview(r);
          setError(null);
        },
        (e) => mine === seq.current && setError(errorMessage(e)),
      );
    }, 250);
    return () => clearTimeout(timer);
  }, [open, body, serverId]);

  const save = async () => {
    if (!body) return;
    setBusy(true);
    setError(null);
    try {
      const done = await call('models.register', { serverId, body });
      toast('ok', 'Model added', `${done.model.id}: ${done.notes[done.notes.length - 1] ?? 'ready'}`);
      onDone?.(done);
      onClose();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const model = preview?.model.type === 'llama-server' ? preview.model : null;
  const missingTools = preview?.meta?.template_has_tools === false || preview?.meta?.template_has_tools === null;
  return (
    <Dialog
      open={open}
      onClose={onClose}
      width={700}
      title="Add as a language model"
      description="Settings come from the file's header and what fits this server. Change any of them; the preview follows."
      footer={
        <>
          {error && preview && <span className="mm-bad mp-grow" data-testid="models-register-error">{error}</span>}
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" data-testid="models-register-save" icon={<Plus size={15} />} loading={busy} disabled={!preview} onClick={() => void save()}>
            Add model
          </Button>
        </>
      }
    >
      <div className="mm-register" data-testid="models-register">
        {!preview && !error ? <Skeleton height={180} radius={14} /> : null}
        {preview && model && (
          <>
            <div className="mm-register__grid">
              <Field label="Model id" hint="What apps send as the model name.">
                <Input value={id || model.id} onChange={(e) => setId(e.target.value)} data-testid="models-register-id" />
              </Field>
              <Field label="Label">
                <Input value={label || model.label} onChange={(e) => setLabel(e.target.value)} />
              </Field>
              <Field label="Context per slot" hint={preview.meta?.context_length ? `Trained for ${ctxWords(preview.meta.context_length)} tokens.` : undefined}>
                <Select
                  aria-label="Context per slot"
                  value={String(ctx ?? model.ctx_per_slot)}
                  onChange={(v) => setCtx(Number(v))}
                  options={CTX_OPTIONS.filter((c) => !preview.meta?.context_length || c <= preview.meta.context_length).map((c) => ({ value: String(c), label: `${ctxWords(c)} tokens` }))}
                />
              </Field>
              <Field label="Parallel slots" hint="Requests one replica serves at once.">
                <Select aria-label="Parallel slots" value={String(parallel ?? model.parallel)} onChange={(v) => setParallel(Number(v))} options={[1, 2, 3, 4, 6, 8, 12, 16].map((n) => ({ value: String(n), label: String(n) }))} />
              </Field>
            </div>
            <Field label="KV cache" hint="f16 is full speed. q8_0 halves the cache memory; q4_0 quarters it.">
              <Segmented size="sm" value={kv ?? (KV_OPTIONS.includes(model.kv_cache_type as (typeof KV_OPTIONS)[number]) ? (model.kv_cache_type as (typeof KV_OPTIONS)[number]) : 'f16')} onChange={setKv} options={KV_OPTIONS.map((k) => ({ value: k, label: k }))} />
            </Field>
            {preview.fit && (
              <div className="mm-register__fit">
                <div className="row row--between">
                  <strong>VRAM per replica</strong>
                  <FitBadge fit={preview.fit} />
                </div>
                <FitGauge fit={preview.fit} />
                <p className="muted small">{preview.fit.summary}</p>
              </div>
            )}
            <div className="row row--wrap">
              <Badge size="sm" tone={model.home.length ? 'accent' : 'warn'} icon={<Cpu size={11} />}>
                {model.home.length ? `Home GPU ${model.home.join(', ')}` : 'CPU only'}
              </Badge>
              {model.mmproj && (
                <Badge size="sm" tone="info" icon={<Sparkles size={11} />}>
                  Vision: {model.mmproj.split('/').pop()}
                </Badge>
              )}
              {model.draft?.model && (
                <Badge size="sm" tone="info" icon={<Layers size={11} />}>
                  {model.draft.spec_type}: {model.draft.model.split('/').pop()}
                </Badge>
              )}
              {preview.meta?.architecture && (
                <Badge size="sm" outline>
                  {preview.meta.architecture} · {preview.meta.block_count} layers
                </Badge>
              )}
            </div>
            {missingTools && (
              <Callout tone="warn" title="This file's chat template has no tools" icon={<Wrench size={16} />}>
                <p>Agents need a template that renders tools. Choose what to use:</p>
                <Segmented size="sm" aria-label="Chat template" value={template} onChange={setTemplate} options={[{ value: 'auto', label: 'Automatic' }, { value: 'chatml-tools', label: 'ChatML with tools' }, { value: 'none', label: 'Leave it' }]} />
              </Callout>
            )}
            {defaults?.outside && (
              <Field label="Where the file stays" hint="A link in models/llm keeps every model in one place; the file itself is not moved.">
                <Segmented size="sm" value={link} onChange={setLink} options={[{ value: 'none', label: 'Leave it there' }, { value: 'symlink', label: 'Symlink' }, { value: 'hardlink', label: 'Hard link' }]} />
              </Field>
            )}
            <Switch checked={makeDefault} onChange={setMakeDefault} label="Make it the default model" description="Requests that name no model get this one." />
            {preview.notes.length > 0 && (
              <ul className="mm-notes">
                {preview.notes.map((n) => (
                  <li key={n}>
                    <CircleCheck size={13} aria-hidden /> {n}
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
        {error && !preview && (
          <Callout tone="danger" title="This file cannot be added" icon={<CircleAlert size={16} />}>
            {error}
          </Callout>
        )}
      </div>
    </Dialog>
  );
}

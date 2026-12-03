/** One Hugging Face repository: card summary, notices, the quantisation table with fit per variant, download. */
import { useMemo, useState } from 'react';
import { ArrowLeft, CloudDownload, Download, ExternalLink, Eye, Heart, Layers, Lock, ScrollText, Sparkles, Star, Wrench } from 'lucide-react';
import { Badge, Button, Callout, Card, Checkbox, DataTable, EmptyState, ErrorCrumbs, Select, Skeleton, useToast, type Column } from '@moonpie/ui';
import { draftSpecTypeOf, pickDraft, roleOf } from '@moonpie/shared';
import { api, fitModelOf, invalidateQueries, judgeFit, useQuery, type FitResult, type HubRepo, type HubVariant } from '../../api';
import { FamilyAvatar, FitBadge, FitGauge, QuantLadder, compact, ctxWords, gb, params, said, useHardware } from './parts';
import { savePlan } from './plans';

const TIER_TONE: Record<string, 'ok' | 'accent' | 'info' | 'warn' | 'danger' | 'neutral'> = {
  full: 'neutral', near_lossless: 'ok', very_good: 'ok', balanced: 'accent', lossy: 'warn', very_lossy: 'danger', experimental: 'danger',
};
const CTX = [4096, 8192, 16384, 32768, 65536, 131072];

/** The file name a download of `path` from `repo` gets in models/llm: projectors and drafts carry the repo name (they are named alike across repos). */
export function downloadName(repo: string, path: string, role: 'model' | 'mmproj' | 'draft'): string {
  const base = path.split('/').pop() ?? path;
  if (role === 'model') return base;
  const repoName = repo.split('/')[1] ?? 'model';
  // A drafter known only by its folder (`drafter/Small-Q8_0.gguf`) gets `draft-` in its name, so it is still found as one.
  const marked = role === 'draft' && roleOf(base) !== 'draft' ? `draft-${base}` : base;
  return `${repoName}-${marked}`.replace(/[^A-Za-z0-9._-]+/g, '-');
}

/**
 * The drafter a repository page offers by default: the preferred one (MTP first, see `pickDraft`), and whether its
 * download is ticked at first: always when the repository has one, so speculative decoding comes with the model.
 */
export function defaultDraft<T extends { path: string }>(drafts: readonly T[]): { draft: T | undefined; withDraft: boolean } {
  const draft = pickDraft(drafts);
  return { draft, withDraft: draft !== undefined };
}

export function RepoView({ id, onBack, onDownloaded }: { id: string; onBack: () => void; onDownloaded: () => void }) {
  const toast = useToast();
  const hw = useHardware();
  const repo = useQuery(['model-hub-repo', id], (signal) => api.library.hub.repo(id, { signal }));
  const [ctx, setCtx] = useState<number | null>(null);
  const [parallel, setParallel] = useState<number | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [mmproj, setMmproj] = useState<string>('');
  // null: the default (on when the repository has a drafter); the owner can untick it.
  const [withDraftChoice, setWithDraft] = useState<boolean | null>(null);
  const [draftPath, setDraftPath] = useState<string>('');
  const [busy, setBusy] = useState<string | null>(null);

  const data = repo.data;
  const defaults = hw.data?.defaults;
  const ctxNow = ctx ?? defaults?.ctx_per_slot ?? 32768;
  const parNow = parallel ?? defaults?.parallel ?? 4;
  // The server judged at the defaults; a change of context or slots is judged here with the same estimator.
  const fits = useMemo(() => {
    const out = new Map<string, FitResult | null>();
    if (!data) return out;
    for (const v of data.variants) {
      if ((ctx === null && parallel === null) || !hw.data || v.size === null) out.set(v.id, v.fit);
      else out.set(v.id, judgeFit(fitModelOf(v.size, data.meta, { quant: v.quant }), hw.data, { ctx_per_slot: ctxNow, parallel: parNow, label: v.id }));
    }
    return out;
  }, [data, hw.data, ctx, parallel, ctxNow, parNow]);
  const chosenMmproj = mmproj || (data?.mmproj.find((m) => /f16/i.test(m.path) && !/bf16/i.test(m.path))?.path ?? data?.mmproj[0]?.path ?? '');
  const drafts = data?.drafts ?? [];
  const preferred = defaultDraft(drafts);
  const draft = drafts.find((d) => d.path === draftPath) ?? preferred.draft;
  const withDraft = withDraftChoice ?? preferred.withDraft;

  if (repo.error && !data) {
    return <EmptyState illustration={<ErrorCrumbs />} title="This repository did not load" description={repo.error.message} action={<div className="mp-row"><Button onClick={onBack} icon={<ArrowLeft size={15} />}>Back</Button><Button onClick={() => void repo.refetch()}>Try again</Button></div>} />;
  }
  if (!data) return <div className="ml-repo"><Skeleton height={120} radius={20} /><Skeleton height={340} radius={20} /></div>;

  const variantFit = (v: HubVariant): FitResult | null => fits.get(v.id) ?? null;
  const focus = data.variants.find((v) => v.id === selected) ?? data.variants.find((v) => v.recommended) ?? data.variants[0];
  const focusFit = focus ? variantFit(focus) : null;

  const download = async (variant: HubVariant) => {
    setBusy(variant.id);
    try {
      const modelIds: string[] = [];
      for (const file of variant.files) modelIds.push((await api.modelDownloads.start({ url: file.url, filename: downloadName(data.id, file.path, 'model') })).id);
      let mmprojId: string | null = null;
      let draftId: string | null = null;
      const extra = data.mmproj.find((m) => m.path === chosenMmproj);
      if (extra) mmprojId = (await api.modelDownloads.start({ url: extra.url, filename: downloadName(data.id, extra.path, 'mmproj') }).catch((e) => {
        toast.error('The vision projector was not queued', said(e, 'Try again.'));
        return null;
      }))?.id ?? null;
      if (withDraft && draft) draftId = (await api.modelDownloads.start({ url: draft.url, filename: downloadName(data.id, draft.path, 'draft') }).catch((e) => {
        toast.error('The draft model was not queued', said(e, 'Try again.'));
        return null;
      }))?.id ?? null;
      savePlan({ repo: data.id, variant: variant.id, label: `${data.name.replace(/[-_]GGUF$/i, '')} ${variant.quant ?? variant.id}`, model: modelIds, mmproj: mmprojId, draft: draftId, template_repo: data.template.has_tools === false ? (data.template.fixes.some((f) => f.id === 'base') ? data.base_model ?? undefined : undefined) : undefined, created_at: Date.now() });
      invalidateQueries((key) => key === 'model-downloads');
      toast.ok('Download started', `${variant.id}${variant.files.length > 1 ? ` (${variant.files.length} parts)` : ''}${mmprojId ? ' with its vision projector' : ''}${draftId ? ' and a draft model' : ''}. Add it as a model when it is done.`);
      onDownloaded();
    } catch (e) {
      toast.error('The download did not start', said(e, 'Try again.'));
    } finally {
      setBusy(null);
    }
  };

  const columns: Column<HubVariant>[] = [
    {
      id: 'quant', header: 'Quantisation', width: 170, sort: (v) => v.size ?? 0,
      cell: (v) => (
        <span className="ml-quant">
          <span className="mp-mono">{v.id}</span>
          {v.recommended && <Badge size="sm" tone="gold" icon={<Star size={10} />}>Best fit</Badge>}
          {v.split && <Badge size="sm" outline>{v.files.length} parts</Badge>}
          {v.installed && <Badge size="sm" tone="ok">On disk</Badge>}
        </span>
      ),
    },
    { id: 'size', header: 'Size', width: 90, sort: (v) => v.size ?? 0, cell: (v) => <span className="mp-num">{gb(v.size)}</span> },
    { id: 'bits', header: 'Bits', width: 70, hideBelow: 700, sort: (v) => v.bits ?? 0, cell: (v) => <span className="mp-num" title={v.bits_measured ? 'From the file size and the parameter count' : 'Typical for this quantisation'}>{v.bits ?? '—'}</span> },
    { id: 'quality', header: 'Quality', hideBelow: 900, cell: (v) => <span className="ml-quality"><i className={`ml-tier ml-tier--${v.tier ?? 'unknown'}`} aria-hidden /><Badge size="sm" tone={TIER_TONE[v.tier ?? ''] ?? 'neutral'} outline>{(v.tier ?? 'unknown').replace('_', ' ')}</Badge><span className="mp-dim">{v.quality}</span></span> },
    { id: 'fit', header: `Fit (${parNow} × ${ctxWords(ctxNow)})`, width: 190, sort: (v) => variantFit(v)?.estimate.total_mb ?? 0, cell: (v) => <FitBadge fit={variantFit(v)} testId={`fit-${v.id}`} /> },
    {
      id: 'get', header: '', width: 128,
      cell: (v) => (
        <Button size="sm" variant={v.recommended ? 'primary' : 'default'} icon={<CloudDownload size={14} />} data-testid={`download-variant-${v.id}`} loading={busy === v.id} disabled={!!busy || v.installed || variantFit(v)?.verdict === 'too_big'} title={v.installed ? 'Already in models/llm' : undefined} onClick={(e) => { e.stopPropagation(); void download(v); }}>
          {v.installed ? 'On disk' : 'Download'}
        </Button>
      ),
    },
  ];

  return (
    <div className="ml-repo" data-testid="repo-view">
      <div className="ml-repo__nav">
        <Button variant="ghost" size="sm" icon={<ArrowLeft size={15} />} onClick={onBack} data-testid="repo-back">All models</Button>
        <a className="set-link" href={`https://huggingface.co/${data.id}`} target="_blank" rel="noreferrer noopener"><ExternalLink size={13} aria-hidden /> huggingface.co/{data.id}</a>
      </div>
      <Card className="ml-repo__card">
        <div className="ml-repo__head">
          <FamilyAvatar family={data.family} name={data.name} maker={data.maker} uploader={data.author} size={56} />
          <div className="ml-repo__titles">
            <h3>{data.name} {data.gated && <Lock size={15} aria-label="Gated" />}</h3>
            <span className="mp-dim">{data.author}{params(data.params) ? ` · ${params(data.params)} parameters` : ''}{data.meta?.architecture ? ` · ${data.meta.architecture}` : ''}{data.updated_at ? ` · updated ${data.updated_at.slice(0, 10)}` : ''}</span>
            <div className="ml-flags">
              {data.license && <Badge size="sm" outline icon={<ScrollText size={11} />}>{data.license}</Badge>}
              {data.pipeline_tag && <Badge size="sm" outline>{data.pipeline_tag}</Badge>}
              {data.flags.vision && <Badge size="sm" tone="info" icon={<Eye size={11} />}>Vision</Badge>}
              {data.flags.tools && <Badge size="sm" tone="ok" icon={<Wrench size={11} />}>Tools</Badge>}
              {data.flags.uncensored && <Badge size="sm" tone="warn">Uncensored</Badge>}
              {data.flags.coding && <Badge size="sm" tone="accent">Coding</Badge>}
              {data.flags.moe && <Badge size="sm" outline>MoE{data.meta?.expert_count ? ` ${data.meta.expert_used_count}/${data.meta.expert_count}` : ''}</Badge>}
              {data.base_model && <Badge size="sm" outline>base: {data.base_model}</Badge>}
            </div>
          </div>
          <div className="ml-repo__stats">
            <span className="mp-num"><Download size={13} aria-hidden /> {compact(data.downloads)}</span>
            <span className="mp-num"><Heart size={13} aria-hidden /> {compact(data.likes)}</span>
          </div>
        </div>
        {data.summary && <p className="ml-repo__summary">{data.summary}</p>}
        {data.meta && (
          <dl className="ml-facts">
            {data.meta.context_length && <div><dt>Trained context</dt><dd className="mp-num">{ctxWords(data.meta.context_length)}</dd></div>}
            {data.meta.block_count && <div><dt>Layers</dt><dd className="mp-num">{data.meta.block_count}{data.meta.kv_layers && data.meta.kv_layers !== data.meta.block_count ? ` (${data.meta.kv_layers} with KV)` : ''}</dd></div>}
            {data.meta.head_count_kv && <div><dt>KV heads</dt><dd className="mp-num">{data.meta.head_count_kv} × {data.meta.key_length ?? '?'}</dd></div>}
            {data.meta.sliding_window && <div><dt>Sliding window</dt><dd className="mp-num">{data.meta.sliding_window}</dd></div>}
            {data.template.chars !== null && <div><dt>Chat template</dt><dd className="mp-num">{data.template.chars.toLocaleString()} chars{data.template.has_tools ? ', tools' : ''}</dd></div>}
          </dl>
        )}
      </Card>

      {data.gated_note && <Callout tone="warn" title="Gated repository" icon={<Lock size={16} />}><span data-testid="gated-note">{data.gated_note}</span></Callout>}
      {data.template.warning && (
        <Callout tone="warn" title="No tool calling with this template" icon={<Wrench size={16} />}>
          <span data-testid="template-warning">{data.template.warning}</span>
          <ul className="ml-fixes">{data.template.fixes.map((f) => <li key={f.id}><b>{f.label}.</b> {f.detail}</li>)}</ul>
          <span className="mp-dim">Adding the model applies the first fix by itself; it can be changed there and later under Installed.</span>
        </Callout>
      )}

      <Card className="ml-variants">
        <div className="ml-variants__head">
          <div>
            <h3 className="ml-section-title"><Layers size={16} aria-hidden /> Quantisations</h3>
            <p className="set-note">Judged for {data.hardware} at</p>
          </div>
          <div className="ml-variants__controls">
            <Select size="sm" aria-label="Parallel slots" value={String(parNow)} onChange={(v) => setParallel(Number(v))} options={[1, 2, 4, 8].map((n) => ({ value: String(n), label: `${n} slot${n === 1 ? '' : 's'}` }))} />
            <Select size="sm" aria-label="Context per slot" value={String(ctxNow)} onChange={(v) => setCtx(Number(v))} options={CTX.filter((c) => !data.meta?.context_length || c <= data.meta.context_length).map((c) => ({ value: String(c), label: `× ${ctxWords(c)} context` }))} />
          </div>
        </div>
        {data.variants.length === 0 ? (
          <EmptyState compact title="No GGUF files here" description="This repository has no .gguf model files. Look for a repository of the same model whose name ends in GGUF." />
        ) : (
          <>
            <QuantLadder steps={data.variants.map((v) => ({ id: v.id, size: v.size, fit: variantFit(v), recommended: v.recommended }))} selected={focus?.id} onSelect={setSelected} />
            {focus && focusFit && (
              <div className="ml-focus" data-testid="variant-focus">
                <div className="mp-row mp-row--between"><span><span className="mp-mono">{focus.id}</span> · <span className="mp-dim">{focus.quality}</span></span><FitBadge fit={focusFit} /></div>
                <FitGauge fit={focusFit} />
                <p className="set-note">{focusFit.summary}</p>
              </div>
            )}
            {(data.mmproj.length > 0 || draft) && (
              <div className="ml-extras">
                {data.mmproj.length > 0 && (
                  <span className="ml-extras__item">
                    <Sparkles size={14} aria-hidden />
                    <Select size="sm" aria-label="Vision projector" value={mmproj || chosenMmproj} onChange={setMmproj} options={[...data.mmproj.map((m) => ({ value: m.path, label: `Vision projector ${m.quant ?? m.path} (${gb(m.size)})` })), { value: 'none', label: 'No vision projector' }]} />
                  </span>
                )}
                {draft && (
                  <span className="ml-extras__item" data-testid="repo-draft">
                    <Checkbox checked={withDraft} onChange={setWithDraft} label={drafts.length > 1 ? 'Also a drafter for speculative decoding (faster replies):' : `Also the drafter for speculative decoding, faster replies (${draft.path.split('/').pop()}, ${draftSpecTypeOf(draft.path)}, ${gb(draft.size)})`} />
                    {drafts.length > 1 && (
                      <Select
                        size="sm" aria-label="Drafter" value={draft.path} onChange={setDraftPath} disabled={!withDraft}
                        options={drafts.map((d) => ({ value: d.path, label: `${d.path.split('/').pop()} · ${draftSpecTypeOf(d.path)} · ${gb(d.size)}` }))}
                      />
                    )}
                  </span>
                )}
              </div>
            )}
            <DataTable dense caption="Quantisations" columns={columns} rows={data.variants} rowKey={(v) => v.id} onRowClick={(v) => setSelected(v.id)} />
          </>
        )}
      </Card>
    </div>
  );
}

export type { HubRepo };

/** Discover: recommendations for this server, a search of Hugging Face's GGUF models, and one repository's quantisations with their fit. */
import { useMemo, useState } from 'react';
import clsx from 'clsx';
import { ArrowLeft, CloudDownload, Download, ExternalLink, Eye, Flame, Heart, Layers, Lock, ScrollText, Search, Sparkles, Star, Wrench } from 'lucide-react';
import { Badge, Button, Callout, Checkbox, DataTable, EmptyState, EmptySearch, ErrorCrumbs, Input, Select, Skeleton, type Column } from '@moonpie/ui';
import {
  compact,
  ctxWords,
  defaultDraft,
  defaultMmproj,
  gb,
  paramsWords,
  variantDownloads,
  HUB_SORT_IDS,
  USE_IDS,
  type HardwareProfile,
  type HubRepo,
  type HubSearchResponse,
} from '../../../shared/models-api';
import type { HubVariant, Recommendation } from '@moonpie/shared';
import { call } from '../../lib/ipc';
import { useApp } from '../../lib/store';
import { useAsync } from '../../components/common';
import { FamilyAvatar, FitBadge, FitGauge, QuantLadder } from './parts';
import { callOrToast } from '../../lib/call-or-toast';

type Use = (typeof USE_IDS)[number] | 'all';
type Sort = (typeof HUB_SORT_IDS)[number];

const USES: { id: Use; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'general', label: 'General chat' },
  { id: 'coding', label: 'Coding' },
  { id: 'uncensored', label: 'Uncensored' },
  { id: 'vision', label: 'Vision' },
  { id: 'reasoning', label: 'Reasoning' },
  { id: 'small', label: 'Small and fast' },
];

const HINT: Record<string, { tone: 'ok' | 'info' | 'warn' | 'danger'; label: string }> = {
  fits_one_gpu: { tone: 'ok', label: 'Q4 fits' },
  fits_split: { tone: 'info', label: 'Q4 needs more GPUs' },
  needs_cpu_offload: { tone: 'warn', label: 'CPU offload' },
  too_big: { tone: 'danger', label: 'Too big' },
};

function Flags({ flags }: { flags: Recommendation['flags'] }) {
  return (
    <span className="mm-flags">
      {flags.vision && (
        <Badge size="sm" tone="info" icon={<Eye size={11} />}>
          Vision
        </Badge>
      )}
      {flags.tools && (
        <Badge size="sm" tone="ok" icon={<Wrench size={11} />}>
          Tools
        </Badge>
      )}
      {flags.uncensored && (
        <Badge size="sm" tone="warn">
          Uncensored
        </Badge>
      )}
      {flags.coding && (
        <Badge size="sm" tone="accent">
          Coding
        </Badge>
      )}
      {flags.reasoning && <Badge size="sm">Reasoning</Badge>}
      {flags.moe && (
        <Badge size="sm" outline>
          MoE
        </Badge>
      )}
    </span>
  );
}

export function DiscoverTab({ serverId, hw, onDownloaded }: { serverId: string; hw: HardwareProfile | null; onDownloaded: () => void }) {
  const [repo, setRepo] = useState<string | null>(null);
  const [use, setUse] = useState<Use>('all');
  const [text, setText] = useState('');
  const [q, setQ] = useState('');
  const [sort, setSort] = useState<Sort>('downloads');
  const [fitsOnly, setFitsOnly] = useState(false);
  const rec = useAsync(() => call('models.hub.recommended', { serverId, use: use === 'all' ? null : use }), [serverId, use]);
  const search = useAsync<HubSearchResponse>(() => call('models.hub.search', { serverId, q, sort, limit: 40 }), [serverId, q, sort]);
  const results = useMemo(() => (search.data?.results ?? []).filter((r) => !fitsOnly || r.fit_hint === 'fits_one_gpu'), [search.data, fitsOnly]);

  if (repo) return <RepoView serverId={serverId} repo={repo} hw={hw} onBack={() => setRepo(null)} onDownloaded={onDownloaded} />;

  return (
    <div className="stack stack--loose" data-testid="models-discover">
      <section className="mm-hero">
        <div className="row row--between row--wrap">
          <h3 className="mm-hero__title">
            <Sparkles size={17} aria-hidden /> Recommended for this server{hw?.gpu_count ? ` (${hw.summary})` : ''}
          </h3>
          <div className="mm-chips" role="group" aria-label="Recommended for">
            {USES.map((u) => (
              <button key={u.id} type="button" className={clsx('mm-chip', use === u.id && 'mm-chip--on')} aria-pressed={use === u.id} onClick={() => setUse(u.id)}>
                {u.label}
              </button>
            ))}
          </div>
        </div>
        {rec.error && !rec.data ? (
          <p className="muted small">{rec.error}</p>
        ) : !rec.data ? (
          <div className="mm-recs">
            {[0, 1, 2, 3].map((i) => (
              <Skeleton key={i} height={200} radius={18} />
            ))}
          </div>
        ) : (
          <div className="mm-recs" data-testid="models-recommended">
            {rec.data.items.map((item) => (
              <button key={item.repo} type="button" className={clsx('mm-rec', item.current_default && 'mm-rec--default')} onClick={() => setRepo(item.repo)} aria-label={`Open ${item.title}`}>
                <span className="mm-rec__head">
                  <FamilyAvatar family={item.family} name={item.title} maker={item.maker} uploader={item.repo.split('/')[0]} serverId={serverId} />
                  <span className="mm-rec__titles">
                    <strong className="mp-truncate">{item.title}</strong>
                    <span className="muted tiny mp-truncate">{item.repo}</span>
                  </span>
                  {item.current_default && (
                    <Badge size="sm" tone="gold">
                      In use
                    </Badge>
                  )}
                </span>
                <span className="mm-rec__blurb">{item.blurb}</span>
                <span className="row row--wrap">
                  <FitBadge fit={item.fit} />
                  {item.variant && <span className="mono small">{item.variant}</span>}
                  {item.size !== null && <span className="muted small mp-num">{gb(item.size)}</span>}
                </span>
                <span className="muted tiny">{item.reason}</span>
                <span className="mm-rec__foot">
                  <Flags flags={item.flags} />
                  {item.downloads !== null && (
                    <span className="muted tiny mp-num">
                      <Download size={12} aria-hidden /> {compact(item.downloads)}
                    </span>
                  )}
                </span>
              </button>
            ))}
          </div>
        )}
      </section>

      <section className="stack">
        <h3 className="mm-section-title">
          <Search size={16} aria-hidden /> Search Hugging Face
        </h3>
        <form
          className="mm-searchbar"
          role="search"
          onSubmit={(e) => {
            e.preventDefault();
            setQ(text.trim());
          }}
        >
          <Input aria-label="Search GGUF models" placeholder="qwen, gemma, coder, abliterated…" value={text} onChange={(e) => setText(e.target.value)} data-testid="models-hub-search" />
          <Select aria-label="Sort" value={sort} onChange={(v) => setSort(v as Sort)} options={[{ value: 'downloads', label: 'Most downloaded' }, { value: 'trending', label: 'Trending' }, { value: 'recent', label: 'Recently updated' }, { value: 'likes', label: 'Most liked' }]} />
          <Button type="submit" variant="primary" icon={<Search size={15} />}>
            Search
          </Button>
        </form>
        <Checkbox checked={fitsOnly} onChange={setFitsOnly} label="Only models whose Q4 fits one GPU here" />
        {search.error && !search.data ? (
          <EmptyState compact illustration={<ErrorCrumbs />} title="Hugging Face did not answer" description={search.error} action={<Button onClick={search.reload}>Try again</Button>} />
        ) : !search.data ? (
          <div className="mm-results">
            {[0, 1, 2, 3].map((i) => (
              <Skeleton key={i} height={72} radius={14} />
            ))}
          </div>
        ) : results.length === 0 ? (
          <EmptyState compact illustration={<EmptySearch />} title="Nothing matches" description="Try another name, or a family such as qwen, gemma or llama." />
        ) : (
          <div className="mm-results" data-testid="models-hub-results">
            {results.map((item) => (
              <button key={item.id} type="button" className="mm-result" onClick={() => setRepo(item.id)}>
                <FamilyAvatar family={item.family} name={item.name} maker={item.maker} uploader={item.author} serverId={serverId} size={36} />
                <span className="mm-result__main">
                  <span className="mm-result__name">
                    <strong className="mp-truncate">{item.name}</strong>
                    {item.gated && <Lock size={12} aria-label="Gated" />}
                  </span>
                  <span className="muted tiny mp-truncate">
                    {item.author}
                    {paramsWords(item.params) ? ` · ${paramsWords(item.params)} params` : ''}
                    {item.updated_at ? ` · ${item.updated_at.slice(0, 10)}` : ''}
                  </span>
                  <Flags flags={item.flags} />
                </span>
                <span className="mm-result__side">
                  {item.fit_hint && (
                    <Badge size="sm" tone={HINT[item.fit_hint]?.tone ?? 'info'}>
                      {HINT[item.fit_hint]?.label}
                    </Badge>
                  )}
                  <span className="mp-num muted tiny">
                    <Download size={12} aria-hidden /> {compact(item.downloads)}
                  </span>
                  <span className="mp-num muted tiny">
                    <Heart size={12} aria-hidden /> {compact(item.likes)}
                  </span>
                </span>
              </button>
            ))}
          </div>
        )}
        {search.data && (
          <p className="muted tiny">
            <Flame size={12} aria-hidden /> {results.length} of {search.data.results.length} shown{search.data.cached_s > 0 ? ` · cached ${search.data.cached_s} s ago` : ''}.
          </p>
        )}
      </section>
    </div>
  );
}

const TIER_TONE: Record<string, 'ok' | 'accent' | 'info' | 'warn' | 'danger' | 'neutral'> = { full: 'neutral', near_lossless: 'ok', very_good: 'ok', balanced: 'accent', lossy: 'warn', very_lossy: 'danger', experimental: 'danger' };

function RepoView({ serverId, repo, hw, onBack, onDownloaded }: { serverId: string; repo: string; hw: HardwareProfile | null; onBack: () => void; onDownloaded: () => void }) {
  const toast = useApp((s) => s.toast);
  const fail = useApp((s) => s.fail);
  const res = useAsync<HubRepo>(() => call('models.hub.repo', { serverId, repo }), [serverId, repo]);
  const [selected, setSelected] = useState<string | null>(null);
  const [mmproj, setMmproj] = useState<string>('');
  const [withDraft, setWithDraft] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const data = res.data;

  if (res.error && !data) {
    return (
      <EmptyState
        illustration={<ErrorCrumbs />}
        title="This repository did not load"
        description={res.error}
        action={
          <div className="row">
            <Button onClick={onBack} icon={<ArrowLeft size={15} />}>
              Back
            </Button>
            <Button onClick={res.reload}>Try again</Button>
          </div>
        }
      />
    );
  }
  if (!data) return <Skeleton height={340} radius={20} />;

  const chosenMmproj = mmproj === 'none' ? null : mmproj || defaultMmproj(data.mmproj)?.path || null;
  const draft = defaultDraft(data.drafts);
  const focus = data.variants.find((v) => v.id === selected) ?? data.variants.find((v) => v.recommended) ?? data.variants[0];

  const download = async (variant: HubVariant) => {
    setBusy(variant.id);
    try {
      const items = variantDownloads(data, variant, { mmproj: chosenMmproj, draft: withDraft ? draft?.path ?? null : null });
      const out = await call('models.downloads.start', { serverId, items: items.map(({ url, filename }) => ({ url, filename })) });
      if (out.failed.length) toast(out.started.length ? 'warn' : 'danger', 'Some files were not queued', out.failed.map((f) => `${f.filename}: ${f.error}`).join('\n'));
      if (out.started.length) {
        toast('ok', 'Download started', `${variant.id}${variant.files.length > 1 ? ` (${variant.files.length} parts)` : ''}. Add it as a model under Downloads when it is done.`);
        onDownloaded();
      }
    } catch (err) {
      fail(err, 'The download did not start');
    } finally {
      setBusy(null);
    }
  };

  const columns: Column<HubVariant>[] = [
    {
      id: 'quant',
      header: 'Quantisation',
      sort: (v) => v.size ?? 0,
      cell: (v) => (
        <span className="row row--wrap">
          <span className="mono">{v.id}</span>
          {v.recommended && (
            <Badge size="sm" tone="gold" icon={<Star size={10} />}>
              Best fit
            </Badge>
          )}
          {v.split && (
            <Badge size="sm" outline>
              {v.files.length} parts
            </Badge>
          )}
          {v.installed && (
            <Badge size="sm" tone="ok">
              On disk
            </Badge>
          )}
        </span>
      ),
    },
    { id: 'size', header: 'Size', sort: (v) => v.size ?? 0, cell: (v) => <span className="mp-num">{gb(v.size)}</span> },
    {
      id: 'quality',
      header: 'Quality',
      hideBelow: 900,
      cell: (v) => (
        <Badge size="sm" tone={TIER_TONE[v.tier ?? ''] ?? 'neutral'} outline title={v.quality}>
          {(v.tier ?? 'unknown').replace('_', ' ')}
        </Badge>
      ),
    },
    { id: 'fit', header: 'Fit here', sort: (v) => v.fit?.estimate.total_mb ?? 0, cell: (v) => <FitBadge fit={v.fit} /> },
    {
      id: 'get',
      header: '',
      align: 'right',
      cell: (v) => (
        <Button
          size="sm"
          variant={v.recommended ? 'primary' : 'default'}
          icon={<CloudDownload size={14} />}
          loading={busy === v.id}
          disabled={!!busy || v.installed || v.fit?.verdict === 'too_big'}
          onClick={(e) => {
            e.stopPropagation();
            void download(v);
          }}
          data-testid={`models-download-${v.id}`}
        >
          {v.installed ? 'On disk' : 'Download'}
        </Button>
      ),
    },
  ];

  return (
    <div className="stack stack--loose" data-testid="models-repo">
      <div className="row row--between">
        <Button variant="ghost" size="sm" icon={<ArrowLeft size={15} />} onClick={onBack}>
          All models
        </Button>
        <Button variant="ghost" size="sm" icon={<ExternalLink size={13} />} onClick={() => void callOrToast('app.openExternal', { url: `https://huggingface.co/${data.id}` }, 'Could not open the browser')}>
          huggingface.co/{data.id}
        </Button>
      </div>
      <div className="scard">
        <div className="mm-repo__head">
          <FamilyAvatar family={data.family} name={data.name} maker={data.maker} uploader={data.author} serverId={serverId} size={56} />
          <div className="mm-repo__titles">
            <h3>
              {data.name} {data.gated && <Lock size={15} aria-label="Gated" />}
            </h3>
            <span className="muted small">
              {data.author}
              {paramsWords(data.params) ? ` · ${paramsWords(data.params)} parameters` : ''}
              {data.meta?.architecture ? ` · ${data.meta.architecture}` : ''}
              {data.meta?.context_length ? ` · trained for ${ctxWords(data.meta.context_length)} context` : ''}
            </span>
            <span className="row row--wrap">
              {data.license && (
                <Badge size="sm" outline icon={<ScrollText size={11} />}>
                  {data.license}
                </Badge>
              )}
              <Flags flags={data.flags} />
            </span>
          </div>
          <div className="mm-repo__stats">
            <span className="mp-num">
              <Download size={13} aria-hidden /> {compact(data.downloads)}
            </span>
            <span className="mp-num">
              <Heart size={13} aria-hidden /> {compact(data.likes)}
            </span>
          </div>
        </div>
        {data.summary && <p className="muted">{data.summary}</p>}
      </div>
      {data.gated_note && (
        <Callout tone="warn" title="Gated repository" icon={<Lock size={16} />}>
          {data.gated_note}
        </Callout>
      )}
      {data.template.warning && (
        <Callout tone="warn" title="No tool calling with this template" icon={<Wrench size={16} />}>
          {data.template.warning} Adding the model applies a fix by itself.
        </Callout>
      )}
      <div className="scard">
        <div className="row row--between row--wrap">
          <h3 className="mm-section-title">
            <Layers size={16} aria-hidden /> Quantisations
          </h3>
          <span className="muted small">Judged for {data.hardware}{hw ? ` at ${hw.defaults.parallel} × ${ctxWords(hw.defaults.ctx_per_slot)} context` : ''}</span>
        </div>
        {data.variants.length === 0 ? (
          <EmptyState compact title="No GGUF files here" description="Look for a repository of the same model whose name ends in GGUF." />
        ) : (
          <>
            <QuantLadder steps={data.variants.map((v) => ({ id: v.id, size: v.size, fit: v.fit, recommended: v.recommended }))} selected={focus?.id} onSelect={setSelected} />
            {focus?.fit && (
              <div className="mm-focus">
                <div className="row row--between">
                  <span>
                    <span className="mono">{focus.id}</span> · <span className="muted">{focus.quality}</span>
                  </span>
                  <FitBadge fit={focus.fit} />
                </div>
                <FitGauge fit={focus.fit} />
                <p className="muted small">{focus.fit.summary}</p>
              </div>
            )}
            {(data.mmproj.length > 0 || draft) && (
              <div className="row row--wrap">
                {data.mmproj.length > 0 && (
                  <span className="row">
                    <Eye size={14} aria-hidden />
                    <Select
                      size="sm"
                      aria-label="Vision projector"
                      value={mmproj || chosenMmproj || 'none'}
                      onChange={setMmproj}
                      options={[...data.mmproj.map((m) => ({ value: m.path, label: `Vision projector ${m.quant ?? m.path} (${gb(m.size)})` })), { value: 'none', label: 'No vision projector' }]}
                    />
                  </span>
                )}
                {draft && <Checkbox checked={withDraft} onChange={setWithDraft} label={`Also the drafter for faster replies (${draft.path.split('/').pop()}, ${gb(draft.size)})`} />}
              </div>
            )}
            <DataTable dense caption="Quantisations" columns={columns} rows={data.variants} rowKey={(v) => v.id} onRowClick={(v) => setSelected(v.id)} />
          </>
        )}
      </div>
    </div>
  );
}

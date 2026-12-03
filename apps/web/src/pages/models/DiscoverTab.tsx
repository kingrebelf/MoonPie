/** Discover: recommendations for this server and a search of Hugging Face's GGUF models. */
import { useMemo, useState } from 'react';
import clsx from 'clsx';
import { Download, Eye, Flame, Heart, Lock, Search, Sparkles, Wrench } from 'lucide-react';
import { Badge, Button, Card, EmptyState, ErrorCrumbs, Input, Select, Skeleton } from '@moonpie/ui';
import { api, useQuery, type HubSearchItem, type Recommendation, type RecommendationUse } from '../../api';
import { FamilyAvatar, FitBadge, HardwareLine, compact, gb, params, useHardware } from './parts';

type Sort = 'downloads' | 'trending' | 'recent' | 'likes';
type Filter = 'fits' | 'vision' | 'tools' | 'uncensored' | 'coding';
type SizeCap = 'any' | '8' | '20' | '32' | '64';

const USES: { id: RecommendationUse | 'all'; label: string }[] = [
  { id: 'all', label: 'All' }, { id: 'general', label: 'General chat' }, { id: 'coding', label: 'Coding' }, { id: 'uncensored', label: 'Uncensored' },
  { id: 'vision', label: 'Vision' }, { id: 'reasoning', label: 'Reasoning' }, { id: 'small', label: 'Small and fast' },
];

function Flags({ flags }: { flags: HubSearchItem['flags'] }) {
  return (
    <span className="ml-flags">
      {flags.vision && <Badge size="sm" tone="info" icon={<Eye size={11} />}>Vision</Badge>}
      {flags.tools && <Badge size="sm" tone="ok" icon={<Wrench size={11} />}>Tools</Badge>}
      {flags.uncensored && <Badge size="sm" tone="warn">Uncensored</Badge>}
      {flags.coding && <Badge size="sm" tone="accent">Coding</Badge>}
      {flags.reasoning && <Badge size="sm">Reasoning</Badge>}
      {flags.moe && <Badge size="sm" outline>MoE</Badge>}
    </span>
  );
}

function RecommendationCard({ item, onOpen }: { item: Recommendation; onOpen: () => void }) {
  return (
    <Card className={clsx('ml-rec', item.current_default && 'ml-rec--default')} data-testid={`rec-${item.repo}`}>
      <button type="button" className="ml-rec__open" onClick={onOpen} aria-label={`Open ${item.title}`}>
        <div className="ml-rec__head">
          <FamilyAvatar family={item.family} name={item.title} maker={item.maker} uploader={item.repo.split('/')[0]} />
          <div className="ml-rec__titles">
            <strong className="mp-truncate">{item.title}</strong>
            <span className="mp-dim mp-truncate">{item.repo}</span>
          </div>
          {item.current_default && <Badge size="sm" tone="gold">In use</Badge>}
        </div>
        <p className="ml-rec__blurb">{item.blurb}</p>
        <div className="ml-rec__fit">
          <FitBadge fit={item.fit} />
          {item.variant && <span className="mp-mono">{item.variant}</span>}
          {item.size !== null && <span className="mp-dim mp-num">{gb(item.size)}</span>}
        </div>
        <p className="ml-rec__reason">{item.reason}</p>
        {item.split_option && <p className="ml-rec__split mp-dim">With {item.split_option.gpus} GPUs: {item.split_option.variant}</p>}
        <div className="ml-rec__foot">
          <Flags flags={item.flags} />
          {item.downloads !== null && <span className="mp-dim mp-num"><Download size={12} aria-hidden /> {compact(item.downloads)}</span>}
        </div>
      </button>
    </Card>
  );
}

function ResultCard({ item, onOpen }: { item: HubSearchItem; onOpen: () => void }) {
  return (
    <button type="button" className="ml-result" onClick={onOpen} data-testid={`result-${item.id}`}>
      <FamilyAvatar family={item.family} name={item.name} maker={item.maker} uploader={item.author} size={36} />
      <span className="ml-result__main">
        <span className="ml-result__name">
          <strong className="mp-truncate">{item.name}</strong>
          {item.gated && <Lock size={12} aria-label="Gated" />}
        </span>
        <span className="mp-dim mp-truncate">{item.author}{params(item.params) ? ` · ${params(item.params)} params` : ''}{item.updated_at ? ` · ${item.updated_at.slice(0, 10)}` : ''}</span>
        <Flags flags={item.flags} />
      </span>
      <span className="ml-result__side">
        <span className="mp-num mp-dim"><Download size={12} aria-hidden /> {compact(item.downloads)}</span>
        <span className="mp-num mp-dim"><Heart size={12} aria-hidden /> {compact(item.likes)}</span>
      </span>
    </button>
  );
}

const HINT: Record<string, { tone: 'ok' | 'info' | 'warn' | 'danger'; label: string }> = {
  fits_one_gpu: { tone: 'ok', label: 'Q4 fits' },
  fits_split: { tone: 'info', label: 'Q4 needs more GPUs' },
  needs_cpu_offload: { tone: 'warn', label: 'CPU offload' },
  too_big: { tone: 'danger', label: 'Too big' },
};

export function DiscoverTab({ onOpenRepo }: { onOpenRepo: (id: string) => void }) {
  const hw = useHardware();
  const [use, setUse] = useState<RecommendationUse | 'all'>('all');
  const rec = useQuery(['model-recommended', use], (signal) => api.library.hub.recommended(use === 'all' ? null : use, { signal }));
  const [text, setText] = useState('');
  const [q, setQ] = useState('');
  const [sort, setSort] = useState<Sort>('downloads');
  const [filters, setFilters] = useState<Set<Filter>>(new Set());
  const [cap, setCap] = useState<SizeCap>('any');
  const search = useQuery(['model-hub-search', q, sort], (signal) => api.library.hub.search({ q, sort, limit: 40 }, { signal }));

  const results = useMemo(() => {
    const list = search.data?.results ?? [];
    return list.filter((r) => {
      if (filters.has('fits') && r.fit_hint !== 'fits_one_gpu') return false;
      if (filters.has('vision') && !r.flags.vision) return false;
      if (filters.has('tools') && !r.flags.tools) return false;
      if (filters.has('uncensored') && !r.flags.uncensored) return false;
      if (filters.has('coding') && !r.flags.coding) return false;
      if (cap !== 'any') {
        const q4 = r.params ? (r.params * 4.89) / 8 : r.gguf_bytes;
        if (q4 === null || q4 > Number(cap) * 1e9) return false;
      }
      return true;
    });
  }, [search.data, filters, cap]);
  const toggle = (f: Filter) => setFilters((s) => {
    const next = new Set(s);
    if (next.has(f)) next.delete(f);
    else next.add(f);
    return next;
  });

  return (
    <div className="ml-discover">
      <section className="ml-hero" aria-labelledby="rec-title">
        <div className="ml-hero__head">
          <div>
            <h3 id="rec-title" className="ml-hero__title"><Sparkles size={17} aria-hidden /> Recommended for your {hw.data?.gpu_count ? `${hw.data.summary}` : ''} server</h3>
            <HardwareLine hw={hw.data}>{rec.data && <> · judged at {rec.data.parallel} × {rec.data.ctx_per_slot / 1024}k context</>}</HardwareLine>
          </div>
          <div className="ml-chips" role="group" aria-label="Recommended for">
            {USES.map((u) => (
              <button key={u.id} type="button" className={clsx('ml-chip', use === u.id && 'ml-chip--on')} aria-pressed={use === u.id} onClick={() => setUse(u.id)} data-testid={`use-${u.id}`}>{u.label}</button>
            ))}
          </div>
        </div>
        {rec.error && !rec.data ? (
          <p className="set-note">{rec.error.message}</p>
        ) : !rec.data ? (
          <div className="ml-recs">{[0, 1, 2, 3].map((i) => <Skeleton key={i} height={210} radius={18} />)}</div>
        ) : (
          <>
            <div className="ml-recs" data-testid="recommended">
              {rec.data.items.map((item) => <RecommendationCard key={item.repo} item={item} onOpen={() => onOpenRepo(item.repo)} />)}
            </div>
            {rec.data.errors.length > 0 && <p className="set-note">Hugging Face did not answer for some of these; their sizes come from the built-in list.</p>}
          </>
        )}
      </section>

      <section className="ml-search" aria-labelledby="search-title">
        <h3 id="search-title" className="ml-section-title"><Search size={16} aria-hidden /> Search Hugging Face</h3>
        <form className="ml-search__bar" role="search" onSubmit={(e) => { e.preventDefault(); setQ(text.trim()); }}>
          <Input data-testid="hub-search" aria-label="Search GGUF models" placeholder="qwen, gemma, coder, abliterated…" value={text} onChange={(e) => setText(e.target.value)} />
          <Select aria-label="Sort" value={sort} onChange={(v) => setSort(v as Sort)} options={[{ value: 'downloads', label: 'Most downloaded' }, { value: 'trending', label: 'Trending' }, { value: 'recent', label: 'Recently updated' }, { value: 'likes', label: 'Most liked' }]} />
          <Button type="submit" variant="primary" icon={<Search size={15} />} data-testid="hub-search-go">Search</Button>
        </form>
        <div className="ml-chips" role="group" aria-label="Filters">
          {([['fits', 'Fits my server'], ['vision', 'Vision'], ['tools', 'Tools'], ['uncensored', 'Uncensored'], ['coding', 'Coding']] as const).map(([f, label]) => (
            <button key={f} type="button" className={clsx('ml-chip', filters.has(f) && 'ml-chip--on')} aria-pressed={filters.has(f)} onClick={() => toggle(f)} data-testid={`filter-${f}`}>{label}</button>
          ))}
          <Select size="sm" aria-label="Size" value={cap} onChange={(v) => setCap(v as SizeCap)} options={[{ value: 'any', label: 'Any size' }, { value: '8', label: 'Q4 under 8 GB' }, { value: '20', label: 'Q4 under 20 GB' }, { value: '32', label: 'Q4 under 32 GB' }, { value: '64', label: 'Q4 under 64 GB' }]} />
        </div>
        {search.error && !search.data ? (
          <EmptyState compact illustration={<ErrorCrumbs />} title="Hugging Face did not answer" description={search.error.message} action={<Button onClick={() => void search.refetch()}>Try again</Button>} />
        ) : !search.data ? (
          <div className="ml-results">{[0, 1, 2, 3, 4, 5].map((i) => <Skeleton key={i} height={72} radius={14} />)}</div>
        ) : results.length === 0 ? (
          <EmptyState compact title="Nothing matches" description={search.data.results.length ? 'Loosen a filter to see more.' : 'Try another name, or a family such as qwen, gemma or llama.'} />
        ) : (
          <div className="ml-results" data-testid="hub-results">
            {results.map((item) => (
              <div key={item.id} className="ml-result-wrap">
                <ResultCard item={item} onOpen={() => onOpenRepo(item.id)} />
                {item.fit_hint && <Badge size="sm" tone={HINT[item.fit_hint]?.tone ?? 'info'} className="ml-result__hint" title="A rough guess from the parameter count at Q4_K_M; the repository page has the real numbers per file.">{HINT[item.fit_hint]?.label}</Badge>}
              </div>
            ))}
          </div>
        )}
        {search.data && <p className="set-note"><Flame size={13} aria-hidden /> {results.length} of {search.data.results.length} shown{search.data.cached_s > 0 ? ` · cached ${search.data.cached_s} s ago` : ''}.</p>}
      </section>
    </div>
  );
}

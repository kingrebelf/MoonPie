import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { motion } from 'motion/react';
import { ArrowDown, ArrowUp, BookOpen, Check, Hash, KeyRound, Link2, Search, Telescope, X } from 'lucide-react';
import {
  Badge, Button, EmptySearch, EmptyState, IconKey, IconLlm, IconTile, IconOrbit, IconTokens, Input, Kbd, Reveal, Select, Skeleton, Tooltip, useToast, copyText,
} from '@moonpie/ui';
import { CopyButton, Markdown } from '@moonpie/ui/markdown';
// The reference is the Markdown of docs/API.md, bundled at build time: the server has no route that serves it.
import apiMd from '../../../../../docs/API.md?raw';
import { api, useQuery } from '../../api';
import type { LlmModelInfo } from '../../api';
import { useAuth } from '../../app/auth';
import { Page } from '../../components/Page';
import { useBaseUrls } from '../keys/ConnectClient';
import { licencesSection, slug, splitReference, studioDocsMarkdown, type DocsSection } from './reference';
import { sectionVisual } from './section-icons';
import { TryIt } from './TryIt';
import type { TryItSpec } from './TryIt';
import './docs.css';

// ------------------------------------------------------------------ markdown → blocks with linkable headings

interface HeadingBlock { type: 'heading'; level: 2 | 3; text: string; id: string; anchor: string }
interface BodyBlock { type: 'body'; source: string }
interface ParsedSection { id: string; title: string; blocks: (HeadingBlock | BodyBlock)[]; headings: HeadingBlock[]; text: string }

/** Split a section at its `##` and `###` headings (outside code fences) so each heading can carry an anchor and a copy-link button. */
function parseSection(sec: DocsSection): ParsedSection {
  const blocks: ParsedSection['blocks'] = [];
  const headings: HeadingBlock[] = [];
  const used = new Set<string>();
  let buf: string[] = [];
  let fenced = false;
  const flush = () => {
    const source = buf.join('\n').trim();
    if (source) blocks.push({ type: 'body', source });
    buf = [];
  };
  for (const line of sec.markdown.split('\n')) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    const m = fenced ? null : /^(#{1,3})\s+(.+?)\s*#*$/.exec(line);
    if (!m) { buf.push(line); continue; }
    const level = (m[1] ?? '').length;
    if (level === 1) continue; // the section title is rendered by the page
    flush();
    const anchor = slug(m[2] ?? '');
    let id = `${sec.id}-${anchor}`;
    for (let n = 2; used.has(id); n += 1) id = `${sec.id}-${anchor}-${n}`;
    used.add(id);
    const h: HeadingBlock = { type: 'heading', level: level as 2 | 3, text: (m[2] ?? '').replace(/`/g, ''), id, anchor };
    blocks.push(h);
    headings.push(h);
  }
  flush();
  return { id: sec.id, title: sec.title, blocks, headings, text: sec.markdown.toLowerCase() };
}

// ------------------------------------------------------------------ try-it panels, by section

function tryIts(models: LlmModelInfo[] | undefined, defaultModel: string | null): Record<string, TryItSpec[]> {
  const model = models?.find((m) => m.id === defaultModel)?.id ?? models?.[0]?.id ?? defaultModel ?? 'MODEL_ID';
  return {
    basics: [{ id: 'health', method: 'GET', path: '/health', title: 'server health', blurb: 'Needs no key. Good first call from a new client.', scope: null }],
    llm: [
      { id: 'models', method: 'GET', path: '/v1/models', title: 'list models', blurb: 'The language models you may use, with context size and what each can read.', dialect: 'openai', scope: 'llm' },
      {
        id: 'chat', method: 'POST', path: '/v1/chat/completions', title: 'chat completion', dialect: 'openai', canStream: true, scope: 'llm',
        blurb: 'A short prompt, answered in one piece or streamed token by token. Thinking is off here to keep it quick.',
        body: { model, messages: [{ role: 'user', content: 'Say hello in five words.' }], max_tokens: 64, reasoning_effort: 'none' },
      },
    ],
    generators: [{ id: 'jobs', method: 'GET', path: '/v1/jobs', title: 'recent jobs', blurb: 'Generator jobs of any kind, newest first. Edit the query to filter (kind, state, limit).', query: 'limit=3', scope: 'images' }],
    monitor: [{ id: 'snapshot', method: 'GET', path: '/api/monitor/snapshot', title: 'monitor snapshot', blurb: 'Everything the monitor shows, as one JSON document. Monitor routes and /metrics (Prometheus) answer on this main address only, never on the public API address.', scope: 'monitor:read' }],
  };
}

// ------------------------------------------------------------------ connect box

function CopyRow({ icon, label, value, hint }: { icon: ReactNode; label: string; value: string; hint: string }) {
  return (
    <div className="docs-url">
      <span className="docs-url__icon" aria-hidden>{icon}</span>
      <div className="docs-url__text">
        <span className="mp-eyebrow">{label}</span>
        <code className="docs-url__value">{value}</code>
        <small>{hint}</small>
      </div>
      <CopyButton className="docs-copy" text={value} label={`Copy ${label}`} />
    </div>
  );
}

function ConnectBox({ models, modelsDenied, version }: { models: LlmModelInfo[] | undefined; modelsDenied: boolean; version: string | null }) {
  const origin = typeof location === 'undefined' ? '' : location.origin;
  return (
    <section className="docs-connect" aria-labelledby="docs-connect-h">
      <div className="docs-connect__glow" aria-hidden />
      <header className="docs-connect__head">
        <span className="docs-connect__orb" aria-hidden><IconOrbit size={26} /></span>
        <div>
          <h2 id="docs-connect-h">Connect your tools</h2>
          <p>This server speaks both dialects. Point a client at one of these and add a key.</p>
        </div>
        {version && <Badge tone="neutral" size="sm" className="docs-connect__ver">Server {version}</Badge>}
      </header>
      <div className="docs-connect__grid">
        <CopyRow icon={<IconLlm size={20} />} label="OpenAI base URL" value={`${origin}/v1`} hint="OpenAI SDKs, Cursor, Continue, LiteLLM, anything with a base URL box" />
        <CopyRow icon={<IconTokens size={20} />} label="Anthropic base URL" value={origin} hint="Anthropic SDKs and Claude Code add /v1/messages themselves" />
      </div>
      <div className="docs-connect__models">
        <span className="mp-eyebrow">Model names</span>
        <div className="docs-connect__chips">
          {modelsDenied ? <span className="mp-muted">Your role cannot list the language models.</span> : !models ? <Skeleton width={260} height={30} radius={15} /> : models.length === 0 ? <span className="mp-muted">No language model is configured on this server yet.</span> : models.map((m) => (
            <span key={m.id} className="docs-model">
              <Badge size="sm" tone="neutral">{m.label || m.id}</Badge>
              <code>{m.id}</code>
              <CopyButton className="docs-copy" text={m.id} label={`Copy ${m.id}`} />
            </span>
          ))}
        </div>
      </div>
      <footer className="docs-connect__foot">
        <IconKey size={18} />
        <span>Keys are made under API keys and shown once. The other addresses of this server, snippets for each client and the agent handoff file live there too.</span>
        <Link to="/keys?tab=connect" className="mp-btn mp-btn--outline mp-btn--sm docs-connect__link"><KeyRound size={14} aria-hidden /> Connect your tools</Link>
      </footer>
    </section>
  );
}

// ------------------------------------------------------------------ search highlighting (CSS Custom Highlight API; no DOM edits)

interface HighlightRegistry { set(name: string, h: unknown): void; delete(name: string): void }
function registry(): { reg: HighlightRegistry; make: (ranges: Range[]) => unknown } | null {
  const w = window as unknown as { Highlight?: new (...r: Range[]) => unknown; CSS?: { highlights?: HighlightRegistry } };
  if (!w.Highlight || !w.CSS?.highlights) return null;
  const H = w.Highlight;
  return { reg: w.CSS.highlights, make: (ranges) => new H(...ranges) };
}

function findRanges(root: HTMLElement, query: string): Range[] {
  const q = query.toLowerCase();
  const out: Range[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: (n) => (n.parentElement?.closest('.docs-try, .mp-code-head, button') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
  });
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const text = (n.nodeValue ?? '').toLowerCase();
    for (let i = text.indexOf(q); i !== -1 && out.length < 500; i = text.indexOf(q, i + q.length)) {
      const r = document.createRange();
      r.setStart(n, i);
      r.setEnd(n, i + q.length);
      out.push(r);
    }
  }
  return out;
}

// ------------------------------------------------------------------ page

function HeadingLine({ h, sectionId }: { h: HeadingBlock; sectionId: string }) {
  const toast = useToast();
  const [done, setDone] = useState(false);
  const Tag = h.level === 2 ? 'h3' : 'h4';
  const copy = () => {
    const url = `${location.origin}/docs/${sectionId}#${h.id}`;
    void copyText(url).then((ok) => {
      if (ok) { setDone(true); setTimeout(() => setDone(false), 1400); }
      else toast.toast({ title: 'Could not copy the link', description: url, tone: 'warn' });
    });
  };
  return (
    <Tag id={h.id} className={`docs-h docs-h--${h.level}`} data-docs-heading>
      <span>{h.text}</span>
      <Tooltip content={done ? 'Link copied' : 'Copy link to this heading'}>
        <button type="button" className={`docs-h__link${done ? ' is-done' : ''}`} onClick={copy} aria-label={`Copy link to ${h.text}`}>
          {done ? <Check size={14} /> : <Link2 size={14} />}
        </button>
      </Tooltip>
    </Tag>
  );
}

export default function DocsPage() {
  const { sectionId } = useParams();
  const navigate = useNavigate();
  const toast = useToast();
  const { has } = useAuth();
  const canLlm = has('llm');
  const models = useQuery('docs-models', (signal) => api.models.list({ signal }), { enabled: canLlm }).data;
  const active = useQuery('docs-active-model', (signal) => api.models.active({ signal }), { enabled: canLlm }).data;
  const system = useQuery('docs-system', (signal) => api.system.info({ signal }), { enabled: has('monitor:read') }).data;
  const { studios } = useBaseUrls();
  const origin = typeof location === 'undefined' ? '' : location.origin;
  const sections = useMemo(() => {
    const list = splitReference(apiMd, { origin });
    // The addresses of the legacy studio docs come from this server's listeners; they join the Generators section.
    const extra = studioDocsMarkdown(studios);
    const withStudios = extra ? list.map((s) => (s.id === 'generators' ? { ...s, markdown: `${s.markdown}\n\n${extra}` } : s)) : list;
    return [...withStudios, licencesSection()].map(parseSection);
  }, [origin, studios]);
  const tries = useMemo(() => tryIts(models, active?.name ?? null), [models, active]);
  // In-page links of the file use GitHub heading slugs: map each to the element that carries it here.
  const anchors = useMemo(() => {
    const map = new Map<string, { section: string; id: string }>();
    for (const s of sections) {
      map.set(s.id, { section: s.id, id: `docs-s-${s.id}` });
      for (const h of s.headings) if (!map.has(h.anchor)) map.set(h.anchor, { section: s.id, id: h.id });
    }
    return map;
  }, [sections]);

  const content = useRef<HTMLDivElement>(null);
  const [spy, setActive] = useState<{ section: string; heading: string | null }>({ section: sectionId ?? '', heading: null });
  const [query, setQuery] = useState('');
  const [hits, setHits] = useState<{ total: number; bySection: Record<string, number> }>({ total: 0, bySection: {} });
  const [cursor, setCursor] = useState(0);
  const ranges = useRef<Range[]>([]);
  const jumping = useRef(0);

  const scrollToId = useCallback((id: string, smooth = true) => {
    const el = document.getElementById(id);
    if (!el) return;
    jumping.current = Date.now() + (smooth ? 700 : 100);
    el.scrollIntoView({ behavior: smooth && !matchMedia('(prefers-reduced-motion: reduce)').matches ? 'smooth' : 'auto', block: 'start' });
  }, []);

  // First paint with data: honour /docs/:sectionId and #heading.
  const landed = useRef(false);
  useLayoutEffect(() => {
    if (landed.current || sections.length === 0) return;
    landed.current = true;
    const hash = decodeURIComponent(location.hash.slice(1));
    const target = hash && document.getElementById(hash) ? hash : sectionId ? `docs-s-${sectionId}` : '';
    if (target) requestAnimationFrame(() => scrollToId(target, false));
    setActive({ section: sectionId ?? sections[0]?.id ?? '', heading: hash || null });
  }, [sections, sectionId, scrollToId]);

  const go = (id: string) => {
    setActive({ section: id, heading: null });
    void navigate(`/docs/${id}`, { replace: true, preventScrollReset: true });
    scrollToId(`docs-s-${id}`);
  };

  // Scroll-spy: the last section / heading above a line near the top of the viewport.
  useEffect(() => {
    if (sections.length === 0) return;
    let raf = 0;
    const measure = () => {
      raf = 0;
      if (Date.now() < jumping.current) return;
      const root = content.current;
      if (!root) return;
      const line = 140;
      let section = sections[0]?.id ?? '';
      let heading: string | null = null;
      for (const el of root.querySelectorAll<HTMLElement>('[data-docs-section]')) {
        if (el.getBoundingClientRect().top <= line) section = el.dataset['docsSection'] ?? section;
      }
      const host = root.querySelector<HTMLElement>(`[data-docs-section="${section}"]`);
      for (const el of host?.querySelectorAll<HTMLElement>('[data-docs-heading]') ?? []) {
        if (el.getBoundingClientRect().top <= line) heading = el.id;
      }
      setActive((a) => (a.section === section && a.heading === heading ? a : { section, heading }));
    };
    const onScroll = () => { if (!raf) raf = requestAnimationFrame(measure); };
    window.addEventListener('scroll', onScroll, { passive: true, capture: true });
    return () => {
      window.removeEventListener('scroll', onScroll, { capture: true });
      if (raf) cancelAnimationFrame(raf);
    };
  }, [sections]);

  // Search: highlight every hit in place and count them per section.
  const q = query.trim();
  useEffect(() => {
    const api2 = registry();
    const root = content.current;
    const clear = () => { api2?.reg.delete('docs-hit'); api2?.reg.delete('docs-hit-now'); };
    if (!root || q.length < 2) {
      ranges.current = [];
      setHits({ total: 0, bySection: {} });
      clear();
      return clear;
    }
    const t = setTimeout(() => {
      const found = findRanges(root, q);
      ranges.current = found;
      const bySection: Record<string, number> = {};
      for (const r of found) {
        const id = (r.startContainer.parentElement?.closest<HTMLElement>('[data-docs-section]'))?.dataset['docsSection'];
        if (id) bySection[id] = (bySection[id] ?? 0) + 1;
      }
      setHits({ total: found.length, bySection });
      setCursor(0);
      if (api2) api2.reg.set('docs-hit', api2.make(found));
    }, 120);
    return () => { clearTimeout(t); clear(); };
  }, [q, sections]);

  const step = useCallback((d: number) => {
    const list = ranges.current;
    if (list.length === 0) return;
    setCursor((c) => {
      const next = (c + d + list.length) % list.length;
      const r = list[next];
      const api2 = registry();
      if (r) {
        api2?.reg.set('docs-hit-now', api2.make([r]));
        const el = r.startContainer.parentElement;
        jumping.current = 0;
        el?.scrollIntoView({ block: 'center', behavior: 'auto' });
      }
      return next;
    });
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (e.key === '/' && tag !== 'INPUT' && tag !== 'TEXTAREA' && !e.metaKey && !e.ctrlKey) { e.preventDefault(); [...document.querySelectorAll<HTMLInputElement>('.docs-search input')].find((el) => el.offsetParent !== null)?.focus(); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // Links inside the reference: `#anchor` jumps within the page; a link to another Markdown file of the source
  // tree cannot be opened here, so say where the file is instead of navigating to a 404.
  const onContentClick = (e: MouseEvent<HTMLDivElement>) => {
    const a = (e.target as HTMLElement).closest('a');
    const href = a?.getAttribute('href');
    if (!a || !href || a.closest('.docs-try') || /^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith('/')) return;
    e.preventDefault();
    const hash = href.includes('#') ? decodeURIComponent(href.slice(href.indexOf('#') + 1)) : '';
    const file = href.split('#')[0] ?? '';
    if (file === '') {
      const target = anchors.get(hash);
      if (!target) return;
      setActive({ section: target.section, heading: target.id.startsWith('docs-s-') ? null : target.id });
      void navigate(`/docs/${target.section}${target.id.startsWith('docs-s-') ? '' : `#${target.id}`}`, { replace: true, preventScrollReset: true });
      scrollToId(target.id);
      return;
    }
    toast.toast({ tone: 'info', title: `${file} is not part of this page`, description: `It ships with the server source under docs/${file.replace(/^\.?\//, '')}.` });
  };

  const current = sections.find((s) => s.id === spy.section) ?? sections[0];
  const searching = q.length >= 2;

  const search = (
    <div className="docs-search">
      <Input
        className="docs-search__box"
        prefix={<Search size={15} aria-hidden />}
        placeholder="Search the reference"
        aria-label="Search the reference"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') { e.preventDefault(); step(e.shiftKey ? -1 : 1); }
          else if (e.key === 'Escape') setQuery('');
        }}
        suffix={
          searching ? (
            <span className="docs-search__tools">
              <span className="docs-search__n mp-num" aria-live="polite">{hits.total ? `${Math.min(cursor + 1, hits.total)} / ${hits.total}` : 'No hits'}</span>
              <button type="button" aria-label="Previous hit" disabled={!hits.total} onClick={() => step(-1)}><ArrowUp size={13} /></button>
              <button type="button" aria-label="Next hit" disabled={!hits.total} onClick={() => step(1)}><ArrowDown size={13} /></button>
              <button type="button" aria-label="Clear search" onClick={() => setQuery('')}><X size={13} /></button>
            </span>
          ) : <Kbd>/</Kbd>
        }
      />
    </div>
  );

  let body: ReactNode;
  {
    body = (
      <div className="docs-layout">
        <nav className="docs-nav" aria-label="Sections">
          <div className="docs-nav__in">
            {search}
            <div className="mp-eyebrow docs-nav__label">Reference</div>
            <ul>
              {sections.map((s, i) => {
                const on = s.id === current?.id;
                const n = hits.bySection[s.id] ?? 0;
                return (
                  <li key={s.id}>
                    <a
                      href={`/docs/${s.id}`}
                      className={`docs-nav__item${on ? ' is-on' : ''}${searching && n === 0 ? ' is-dim' : ''}`}
                      aria-current={on ? 'location' : undefined}
                      onClick={(e) => { e.preventDefault(); go(s.id); }}
                    >
                      {on && <motion.span layoutId="docs-nav-pill" className="docs-nav__pill" transition={{ type: 'spring', stiffness: 480, damping: 40 }} />}
                      <span className="docs-nav__num mp-num">{String(i + 1).padStart(2, '0')}</span>
                      <IconTile icon={sectionVisual(s.title).icon} tone={sectionVisual(s.title).tone} size="xs" variant={on ? 'solid' : 'soft'} className="docs-nav__tile" />
                      <span className="docs-nav__text">{s.title}</span>
                      {searching && n > 0 && <span className="docs-nav__hits mp-num">{n}</span>}
                    </a>
                  </li>
                );
              })}
            </ul>
          </div>
        </nav>

        <div className="docs-jump">
          {search}
          <Select aria-label="Jump to section" value={current?.id ?? ''} onChange={go} options={sections.map((s, i) => ({ value: s.id, label: `${i + 1}. ${s.title}${searching && hits.bySection[s.id] ? ` (${hits.bySection[s.id]})` : ''}` }))} />
        </div>

        <div className="docs-content" ref={content} onClick={onContentClick}>
          <Reveal><ConnectBox models={models} modelsDenied={!canLlm} version={system?.version ?? null} /></Reveal>
          {searching && hits.total === 0 && (
            <EmptyState compact illustration={<EmptySearch />} artWidth={170} title={`Nothing mentions "${q}"`} description="Try a route name such as /v1/jobs, a header, or a field." action={<Button variant="outline" onClick={() => setQuery('')}>Clear search</Button>} />
          )}
          {sections.map((s, i) => (
            <section key={s.id} id={`docs-s-${s.id}`} className="docs-section" data-docs-section={s.id} aria-labelledby={`docs-t-${s.id}`}>
              <header className="docs-section__head">
                <IconTile icon={sectionVisual(s.title).icon} tone={sectionVisual(s.title).tone} size="lg" className="docs-section__tile" />
                <h2 id={`docs-t-${s.id}`}>{s.title}</h2>
                <Tooltip content="Copy link to this section">
                  <button type="button" className="docs-h__link" aria-label={`Copy link to ${s.title}`} onClick={() => { const url = `${location.origin}/docs/${s.id}`; void copyText(url).then((ok) => { if (!ok) toast.toast({ title: 'Could not copy the link', description: url, tone: 'warn' }); }); }}><Hash size={15} /></button>
                </Tooltip>
              </header>
              {s.blocks.map((b, j) => (b.type === 'heading' ? <HeadingLine key={b.id} h={b} sectionId={s.id} /> : <Markdown key={j} source={b.source} className="docs-md" />))}
              {(tries[s.id] ?? []).map((t) => <TryIt key={t.id} spec={t} />)}
            </section>
          ))}
          <footer className="docs-end">
            <BookOpen size={16} aria-hidden />
            <span>This reference is <code>docs/API.md</code> of the server source, bundled with this build. The contract behind it is <code>docs/ARCHITECTURE.md</code>.</span>
          </footer>
        </div>

        <aside className="docs-outline" aria-label="On this page">
          <div className="docs-outline__in">
            <div className="mp-eyebrow">On this page</div>
            <a className={`docs-outline__item docs-outline__item--top${spy.heading === null ? ' is-on' : ''}`} href={`#docs-s-${current?.id ?? ''}`} onClick={(e) => { e.preventDefault(); if (current) scrollToId(`docs-s-${current.id}`); }}>
              {current?.title}
            </a>
            {current?.headings.map((h) => (
              <a key={h.id} href={`#${h.id}`} className={`docs-outline__item docs-outline__item--${h.level}${spy.heading === h.id ? ' is-on' : ''}`} onClick={(e) => { e.preventDefault(); scrollToId(h.id); history.replaceState(history.state, '', `/docs/${current.id}#${h.id}`); }}>
                {h.text}
              </a>
            ))}
            {(tries[current?.id ?? ''] ?? []).length > 0 && <div className="docs-outline__try"><Badge tone="accent" size="sm">Try it</Badge> {tries[current?.id ?? '']?.length} live panel{(tries[current?.id ?? '']?.length ?? 0) > 1 ? 's' : ''}</div>}
          </div>
        </aside>
      </div>
    );
  }

  return (
    <Page
      className="docs-page"
      width="wide"
      eyebrow="Help"
      title="API reference"
      icon={<BookOpen size={20} />}
      description="Every route of this server, with examples you can copy and a few you can run right here."
      actions={<Link to="/api-explorer" className="mp-btn mp-btn--outline mp-btn--sm" data-testid="docs-explorer-link"><Telescope size={14} aria-hidden /> API explorer</Link>}
    >
      {body}
    </Page>
  );
}

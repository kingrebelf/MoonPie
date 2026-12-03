import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router';
import { AnimatePresence, motion } from 'motion/react';
import {
  ArrowLeft, Asterisk, BookOpen, ChevronDown, ChevronRight, CornerDownLeft, Download, ListTree, Lock, Play, RotateCcw, Search, ShieldCheck, Square,
  Telescope, Terminal, TriangleAlert, X,
} from 'lucide-react';
import {
  AnimatedNumber, Badge, Button, Callout, Checkbox, EmptySearch, EmptyState, ErrorCrumbs, IconButton, IconTile, Input, Reveal, Skeleton, Switch, Tooltip, formatDuration,
} from '@moonpie/ui';
import { CodeBlock, CopyButton } from '@moonpie/ui/markdown';
import { ApiError, isAbortError, request, requestRaw, useQuery } from '../../api';
import { useAuth } from '../../app/auth';
import { Page } from '../../components/Page';
import { AuthIcon, GenerationIcon, StreamIcon, TagIcon, tagTone } from './explorer-icons';
import {
  OPENAPI_PATH, VERBS, authChip, authLabel, canCall, curlFor, exampleFor, fillPath, filterOperations, groupByTag, isWrite, listOperations, mainType, missingParams,
  pathParams, queryParams, requestSchema, resolveSchema, schemaName, typeLabel, verbCounts,
  type Caller, type ExplorerOp, type HttpVerb, type JsonSchema, type OpenApiDoc,
} from './openapi';
import './docs.css';
import './explorer.css';

const MAX_SHOWN = 24_000;

// ------------------------------------------------------------------ schema tree

function SchemaTree({ schema, doc, depth = 0 }: { schema: JsonSchema | undefined; doc: OpenApiDoc; depth?: number }) {
  const s = resolveSchema(schema, doc);
  const props = Object.entries(s.properties ?? {});
  if (mainType(s) !== 'object' || props.length === 0) {
    return <div className="ex-schema__leaf"><code>{typeLabel(schema, doc)}</code>{s.description && <span className="mp-muted"> {s.description}</span>}</div>;
  }
  const required = new Set(s.required ?? []);
  return (
    <ul className="ex-schema" data-depth={depth}>
      {props.map(([name, prop]) => <SchemaRow key={name} name={name} prop={prop} required={required.has(name)} doc={doc} depth={depth} />)}
    </ul>
  );
}

function SchemaRow({ name, prop, required, doc, depth }: { name: string; prop: JsonSchema; required: boolean; doc: OpenApiDoc; depth: number }) {
  const resolved = resolveSchema(prop, doc);
  const nested = mainType(resolved) === 'object' && Object.keys(resolved.properties ?? {}).length > 0;
  const items = mainType(resolved) === 'array' ? resolveSchema(resolved.items, doc) : null;
  const nestedItems = !!items && mainType(items) === 'object' && Object.keys(items.properties ?? {}).length > 0;
  const [open, setOpen] = useState(depth < 1 && (nested || nestedItems) && Object.keys((nested ? resolved : items)?.properties ?? {}).length <= 8);
  const canOpen = (nested || nestedItems) && depth < 4;
  return (
    <li className="ex-schema__row">
      <div className="ex-schema__line">
        {canOpen ? (
          <button type="button" className="ex-schema__toggle" aria-expanded={open} aria-label={`${open ? 'Hide' : 'Show'} the fields of ${name}`} onClick={() => setOpen((v) => !v)}>
            {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          </button>
        ) : <span className="ex-schema__toggle-space" aria-hidden />}
        <code className="ex-schema__name">{name}</code>
        {required && <Tooltip content="Required"><span className="ex-schema__req" aria-label="required"><Asterisk size={11} /></span></Tooltip>}
        <span className="ex-schema__type">{typeLabel(prop, doc)}</span>
        {resolved.default !== undefined && <span className="ex-schema__default">default <code>{JSON.stringify(resolved.default)}</code></span>}
      </div>
      {resolved.description && <p className="ex-schema__desc">{resolved.description}</p>}
      {canOpen && open && <SchemaTree schema={nested ? prop : resolved.items} doc={doc} depth={depth + 1} />}
    </li>
  );
}

// ------------------------------------------------------------------ runner

interface RunResult {
  status: number;
  ok: boolean;
  ms: number;
  contentType: string;
  requestId: string | null;
  text: string;
  language: string;
  /** For pictures, sound and video: an object URL to show the answer itself. */
  mediaUrl: string | null;
  done: boolean;
}

function pretty(text: string): { text: string; language: string } {
  try {
    const out = JSON.stringify(JSON.parse(text), null, 2);
    return { text: out.length > MAX_SHOWN ? `${out.slice(0, MAX_SHOWN)}\n… (${out.length - MAX_SHOWN} more characters)` : out, language: 'json' };
  } catch {
    return { text: text.slice(0, MAX_SHOWN), language: 'text' };
  }
}

function Runner({ op, doc, caller }: { op: ExplorerOp; doc: OpenApiDoc; caller: Caller }) {
  const id = useId();
  const schema = requestSchema(op.op);
  const write = isWrite(op.method);
  const initialBody = schema ? JSON.stringify(exampleFor(schema, doc), null, 2) : '';
  const [params, setParams] = useState<Record<string, string>>({});
  const [query, setQuery] = useState<Record<string, string>>({});
  const [body, setBody] = useState(initialBody);
  const [bodyError, setBodyError] = useState<string | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<RunResult | null>(null);
  const [showCurl, setShowCurl] = useState(false);
  const abort = useRef<AbortController | null>(null);
  const media = useRef<string | null>(null);
  useEffect(() => () => {
    abort.current?.abort();
    if (media.current) URL.revokeObjectURL(media.current);
  }, []);

  const allowed = canCall(op.op, caller);
  const missing = missingParams(op.op, params);
  const wildcards = new Set(pathParams(op.op).filter((p) => p['x-moonpie-wildcard']).map((p) => p.name));
  const filled = fillPath(op.path, params, wildcards);
  const qs = new URLSearchParams(Object.entries(query).filter(([, v]) => v.trim() !== '')).toString();
  const origin = typeof location === 'undefined' ? '' : location.origin;
  const url = `${origin}${filled}${qs ? `?${qs}` : ''}`;
  const blocked = !allowed || missing.length > 0 || (write && !confirmed);

  const send = async () => {
    let parsed: unknown;
    if (write && body.trim()) {
      try {
        parsed = JSON.parse(body);
        setBodyError(null);
      } catch (e) {
        setBodyError(e instanceof Error ? e.message : 'The body is not valid JSON.');
        return;
      }
    }
    abort.current?.abort();
    const ac = new AbortController();
    abort.current = ac;
    if (media.current) URL.revokeObjectURL(media.current);
    media.current = null;
    setBusy(true);
    const t0 = performance.now();
    try {
      const res = await requestRaw(op.method, filled, {
        signal: ac.signal,
        ...(parsed !== undefined ? { body: parsed } : {}),
        ...(qs ? { query: Object.fromEntries(new URLSearchParams(qs)) } : {}),
        ...(op.op['x-moonpie-dialect'] ? { dialect: op.op['x-moonpie-dialect'] as 'openai' | 'anthropic' } : {}),
        ...(op.op['x-moonpie-stream'] ? { headers: { Accept: 'text/event-stream' } } : {}),
      });
      const head = { status: res.status, ok: true, contentType: (res.headers.get('Content-Type') ?? '').split(';')[0] ?? '', requestId: res.headers.get('X-MoonPie-Request-Id') };
      if (/^(image|audio|video)\//.test(head.contentType)) {
        const blob = await res.blob();
        media.current = URL.createObjectURL(blob);
        setResult({ ...head, ms: performance.now() - t0, text: `${blob.size.toLocaleString('en-US')} bytes of ${head.contentType}`, language: 'text', mediaUrl: media.current, done: true });
      } else if (op.op['x-moonpie-stream'] && res.body) {
        // An event stream: show what arrives until Stop (or the server ends it).
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let text = '';
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          text += decoder.decode(value, { stream: true });
          if (text.length > MAX_SHOWN) text = text.slice(-MAX_SHOWN);
          setResult({ ...head, ms: performance.now() - t0, text, language: 'text', mediaUrl: null, done: false });
        }
        setResult({ ...head, ms: performance.now() - t0, text, language: 'text', mediaUrl: null, done: true });
      } else {
        setResult({ ...head, ms: performance.now() - t0, mediaUrl: null, done: true, ...pretty(await res.text()) });
      }
    } catch (e) {
      if (isAbortError(e)) setResult((r) => (r ? { ...r, done: true } : r));
      else {
        const err = e instanceof ApiError ? e : null;
        setResult({
          status: err?.status ?? 0, ok: false, ms: performance.now() - t0, contentType: 'application/json', requestId: err?.requestId ?? null, mediaUrl: null, done: true,
          ...pretty(JSON.stringify({ error: { code: err?.code ?? 'error', message: e instanceof Error ? e.message : String(e) } })),
        });
      }
    } finally {
      if (abort.current === ac) abort.current = null;
      setBusy(false);
    }
  };

  const reset = () => { setParams({}); setQuery({}); setBody(initialBody); setBodyError(null); setResult(null); setConfirmed(false); };
  const pp = pathParams(op.op);
  const qp = queryParams(op.op);

  return (
    <section className={`docs-try ex-run${busy ? ' is-busy' : ''}`} aria-labelledby={`${id}t`} data-testid={`explorer-run-${op.op.operationId}`}>
      <header className="docs-try__head">
        <span className="docs-try__zap" aria-hidden><Play size={13} fill="currentColor" /></span>
        <div className="docs-try__titles">
          <h3 id={`${id}t`}>Try it</h3>
          <p>Runs on this server with your signed-in session. No key is needed or shown.</p>
        </div>
        {allowed ? <Badge tone="accent" size="sm">Uses your session</Badge> : <Badge tone="warn" size="sm" icon={<Lock size={11} />}>Needs {authLabel(op.op)}</Badge>}
      </header>
      <div className="docs-try__req">
        <div className="docs-try__line">
          <span className={`docs-verb docs-verb--${op.method.toLowerCase()}`}>{op.method}</span>
          <code className="docs-try__path">{filled}{qs ? `?${qs}` : ''}</code>
        </div>
        {(pp.length > 0 || qp.length > 0) && (
          <div className="ex-run__params">
            {pp.map((p) => (
              <label key={`p-${p.name}`} className="ex-run__param">
                <span className="mp-eyebrow">{p.name} <span className="ex-run__where">path{p['x-moonpie-wildcard'] ? ', may hold /' : ''}</span></span>
                <Input size="sm" className="mp-mono" placeholder={p.name === 'id' ? 'an id from a list call' : p.name} value={params[p.name] ?? ''} invalid={missing.includes(p.name) && !!result} onChange={(e) => setParams((v) => ({ ...v, [p.name]: e.target.value }))} />
              </label>
            ))}
            {qp.map((p) => (
              <label key={`q-${p.name}`} className="ex-run__param">
                <span className="mp-eyebrow">{p.name} <span className="ex-run__where">query, optional</span></span>
                <Input size="sm" className="mp-mono" value={query[p.name] ?? ''} onChange={(e) => setQuery((v) => ({ ...v, [p.name]: e.target.value }))} onKeyDown={(e) => { if (e.key === 'Enter' && !blocked) void send(); }} />
              </label>
            ))}
          </div>
        )}
        {write && (
          <div className="docs-try__body">
            <label htmlFor={`${id}b`} className="mp-eyebrow">JSON body {schema ? '(started from the schema: fill in the empty values)' : '(optional; leave empty to send none)'}</label>
            <textarea
              id={`${id}b`}
              className={`docs-try__editor${bodyError ? ' is-bad' : ''}`}
              spellCheck={false}
              rows={Math.min(14, Math.max(3, body.split('\n').length))}
              value={body}
              aria-invalid={!!bodyError}
              onChange={(e) => { setBody(e.target.value); setBodyError(null); }}
              onKeyDown={(e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !blocked) { e.preventDefault(); void send(); } }}
            />
            {bodyError && <span className="docs-try__err" role="alert">{bodyError}</span>}
          </div>
        )}
        {write && allowed && (
          <Callout tone={op.method === 'DELETE' ? 'danger' : 'warn'} icon={<TriangleAlert size={16} />} title={op.method === 'DELETE' ? 'This deletes something for real' : 'This changes something on the server'}>
            <Checkbox checked={confirmed} onChange={setConfirmed} label={`I want to send this ${op.method} to ${filled}`} />
          </Callout>
        )}
        <div className="docs-try__bar">
          <Button size="sm" variant="ghost" icon={<Terminal size={13} />} aria-expanded={showCurl} onClick={() => setShowCurl((v) => !v)}>{showCurl ? 'Hide curl' : 'Show as curl'}</Button>
          <span className="mp-grow" />
          {missing.length > 0 && allowed && <span className="ex-run__hint">Fill in {missing.join(', ')}</span>}
          {(result || body !== initialBody) && (
            <Tooltip content="Reset">
              <IconButton size="sm" variant="ghost" label="Reset" onClick={reset}><RotateCcw size={14} /></IconButton>
            </Tooltip>
          )}
          {busy ? (
            <Button size="sm" variant="outline" icon={<Square size={12} fill="currentColor" />} onClick={() => abort.current?.abort()}>Stop</Button>
          ) : (
            <Button size="sm" variant={op.method === 'DELETE' ? 'danger' : 'primary'} data-testid="explorer-send" icon={<Play size={13} fill="currentColor" />} disabled={blocked} onClick={() => void send()} iconRight={write ? <span className="docs-try__kbd" aria-hidden>Ctrl <CornerDownLeft size={11} /></span> : undefined}>
              Send
            </Button>
          )}
        </div>
      </div>
      {(showCurl || !allowed) && (
        <div className="docs-try__curl">
          <CodeBlock language="bash" filename="the same call with a key" code={curlFor(op.method, url, op.op, write ? body : null)} />
        </div>
      )}
      <AnimatePresence initial={false}>
        {result && (
          <motion.div className="docs-try__res" initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.26, ease: [0.2, 0.8, 0.2, 1] }}>
            <div className="docs-try__res-in">
              <div className="docs-try__meta" aria-live="polite" data-testid="explorer-result" data-status={result.status}>
                <Badge tone={result.ok ? 'ok' : 'danger'} dot pulse={!result.done}>{result.status || 'ERR'}</Badge>
                <span className="docs-try__stat"><b className="mp-num">{formatDuration(result.ms)}</b> {result.done ? 'total' : 'so far'}</span>
                {result.contentType && <span className="docs-try__stat mp-dim">{result.contentType}</span>}
                {result.requestId && <span className="docs-try__stat"><code>{result.requestId}</code><CopyButton className="docs-copy" text={result.requestId} label="Copy request id" /></span>}
              </div>
              {result.mediaUrl && result.contentType.startsWith('image/') && <img className="ex-run__media" src={result.mediaUrl} alt="The picture the server answered with" />}
              {result.mediaUrl && result.contentType.startsWith('audio/') && <audio className="ex-run__media" src={result.mediaUrl} controls />}
              {result.mediaUrl && result.contentType.startsWith('video/') && <video className="ex-run__media" src={result.mediaUrl} controls />}
              <CodeBlock code={result.text || '(empty body)'} language={result.language} maxHeight={340} wrap={result.language === 'text'} filename="response" />
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </section>
  );
}

// ------------------------------------------------------------------ one operation

function OperationCard({ op, doc, caller, open, onToggle }: { op: ExplorerOp; doc: OpenApiDoc; caller: Caller; open: boolean; onToggle: () => void }) {
  const auth = op.op['x-moonpie-auth'];
  const allowed = canCall(op.op, caller);
  const body = requestSchema(op.op);
  const generator = op.op['x-moonpie-generator'];
  const paragraphs = op.description.split('\n\n').filter((p) => p && p !== op.summary);
  const anchor = `op-${op.op.operationId}`;
  return (
    <article id={anchor} className={`ex-op ex-op--${op.method.toLowerCase()}${open ? ' is-open' : ''}${allowed ? '' : ' is-locked'}`} data-testid={`explorer-op-${op.op.operationId}`}>
      <button type="button" className="ex-op__head" aria-expanded={open} aria-controls={`${anchor}-body`} onClick={onToggle}>
        <span className={`docs-verb docs-verb--${op.method.toLowerCase()} ex-op__verb`}>{op.method}</span>
        <code className="ex-op__path">{op.path.split(/(\{[^}]+\})/).map((part, i) => (part.startsWith('{') ? <span key={i} className="ex-op__param">{part}</span> : part))}</code>
        <span className="ex-op__summary">{op.summary}</span>
        <span className="ex-op__badges">
          {op.op['x-moonpie-stream'] && <Tooltip content="Answers with a live event stream"><span className="ex-chip ex-chip--stream"><StreamIcon size={12} /> live</span></Tooltip>}
          {op.op['x-moonpie-generation'] && <Tooltip content="Runs a model: counts against the generation rate"><span className="ex-chip ex-chip--gen"><GenerationIcon size={12} /> model</span></Tooltip>}
          <Tooltip content={`${allowed ? 'You can call this' : 'Your role cannot call this'}: ${authLabel(op.op)}`}>
            <span className={`ex-chip ex-chip--auth${allowed ? '' : ' is-locked'}`}><AuthIcon auth={auth} /> {authChip(op.op)}</span>
          </Tooltip>
        </span>
        <ChevronDown size={16} className="ex-op__caret" aria-hidden />
      </button>
      <AnimatePresence initial={false}>
        {open && (
          <motion.div id={`${anchor}-body`} className="ex-op__body" initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.24, ease: [0.2, 0.8, 0.2, 1] }}>
            <div className="ex-op__in">
              {paragraphs.map((p, i) => <p key={i} className="ex-op__desc">{p}</p>)}
              {generator && (
                <div className="ex-op__gen">
                  <GenerationIcon size={14} aria-hidden />
                  <span>Installed here: <b>{generator.title}</b> ({generator.state}){generator.licence ? `, licence ${generator.licence}` : ''}. The body below is the schema this server checks requests against.</span>
                </div>
              )}
              {(op.op.parameters ?? []).length > 0 && (
                <div className="ex-block">
                  <div className="mp-eyebrow">Parameters</div>
                  <ul className="ex-schema">
                    {(op.op.parameters ?? []).map((p) => (
                      <li key={`${p.in}-${p.name}`} className="ex-schema__row">
                        <div className="ex-schema__line">
                          <span className="ex-schema__toggle-space" aria-hidden />
                          <code className="ex-schema__name">{p.name}</code>
                          {p.required && <span className="ex-schema__req" aria-label="required"><Asterisk size={11} /></span>}
                          <span className="ex-schema__type">{p.in}</span>
                        </div>
                        {p.description && <p className="ex-schema__desc">{p.description}</p>}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              {body && (
                <div className="ex-block">
                  <div className="mp-eyebrow">Request body {schemaName(body) && <code className="ex-block__name">{schemaName(body)}</code>}</div>
                  <SchemaTree schema={body} doc={doc} />
                </div>
              )}
              <div className="ex-block">
                <div className="mp-eyebrow">Answers</div>
                <ul className="ex-responses">
                  {Object.entries(op.op.responses ?? {}).map(([status, res]) => {
                    const schema = Object.values(res.content ?? {})[0]?.schema;
                    const kind = status.startsWith('2') ? 'ok' : status === 'default' ? 'neutral' : 'bad';
                    return (
                      <li key={status} className={`ex-res ex-res--${kind}`}>
                        <span className="ex-res__status mp-num">{status}</span>
                        <span>{res.$ref ? `Error (${res.$ref.split('/').pop()})` : res.description}</span>
                        {res.content && <code className="ex-res__type">{Object.keys(res.content).join(', ')}{schema && schemaName(schema) ? ` · ${schemaName(schema)}` : ''}</code>}
                      </li>
                    );
                  })}
                </ul>
              </div>
              <Runner op={op} doc={doc} caller={caller} />
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </article>
  );
}

// ------------------------------------------------------------------ page

function VerbMix({ counts, total }: { counts: Record<HttpVerb, number>; total: number }) {
  return (
    <div className="ex-mix" aria-label="Operations by method">
      <div className="ex-mix__bar">
        {VERBS.filter((v) => counts[v] > 0).map((v) => (
          <motion.span key={v} className={`ex-mix__seg ex-mix__seg--${v.toLowerCase()}`} initial={{ width: 0 }} animate={{ width: `${(counts[v] / Math.max(1, total)) * 100}%` }} transition={{ duration: 0.7, ease: [0.2, 0.8, 0.2, 1] }} title={`${v}: ${counts[v]}`} />
        ))}
      </div>
      <div className="ex-mix__legend">
        {VERBS.filter((v) => counts[v] > 0).map((v) => <span key={v} className="ex-mix__item"><i className={`ex-mix__dot ex-mix__seg--${v.toLowerCase()}`} aria-hidden />{v} <b className="mp-num">{counts[v]}</b></span>)}
      </div>
    </div>
  );
}

export default function ExplorerPage() {
  const { has } = useAuth();
  const caller = useMemo<Caller>(() => ({ has, session: true }), [has]);
  const spec = useQuery('openapi-doc', (signal) => request<OpenApiDoc>('GET', OPENAPI_PATH, { signal }));
  const doc = spec.data;
  const [query, setQuery] = useState('');
  const [verbs, setVerbs] = useState<Set<HttpVerb>>(new Set());
  const [tag, setTag] = useState<string | null>(null);
  const [mine, setMine] = useState(false);
  const [open, setOpen] = useState<Set<string>>(() => new Set(typeof location !== 'undefined' && location.hash.startsWith('#op-') ? [location.hash.slice(1)] : []));

  const all = useMemo(() => (doc ? listOperations(doc) : []), [doc]);
  const shown = useMemo(() => filterOperations(all, { query, verbs, tag, caller: mine ? caller : null }), [all, query, verbs, tag, mine, caller]);
  const groups = useMemo(() => (doc ? groupByTag(shown, doc) : []), [shown, doc]);
  const allGroups = useMemo(() => (doc ? groupByTag(all, doc) : []), [all, doc]);
  const callable = useMemo(() => all.filter((op) => canCall(op.op, caller)).length, [all, caller]);
  const counts = useMemo(() => verbCounts(all), [all]);

  // A shared link (`/api-explorer#op-getV1Jobs`) opens and scrolls to that operation once the document is in.
  useEffect(() => {
    if (!doc || typeof location === 'undefined' || !location.hash.startsWith('#op-')) return;
    requestAnimationFrame(() => document.getElementById(location.hash.slice(1))?.scrollIntoView({ block: 'start', behavior: 'smooth' }));
  }, [doc]);

  const toggle = (anchor: string) => setOpen((prev) => {
    const next = new Set(prev);
    if (next.has(anchor)) next.delete(anchor);
    else {
      next.add(anchor);
      history.replaceState(history.state, '', `#${anchor}`);
    }
    return next;
  });
  const flipVerb = (v: HttpVerb) => setVerbs((prev) => {
    const next = new Set(prev);
    if (next.has(v)) next.delete(v);
    else next.add(v);
    return next;
  });
  const download = () => {
    if (!doc) return;
    const href = URL.createObjectURL(new Blob([JSON.stringify(doc, null, 2)], { type: 'application/json' }));
    const a = Object.assign(document.createElement('a'), { href, download: 'moonpie-openapi.json' });
    a.click();
    setTimeout(() => URL.revokeObjectURL(href), 1000);
  };
  const filtering = query.trim() !== '' || verbs.size > 0 || tag !== null || mine;

  let body;
  if (spec.error && !doc) {
    body = <EmptyState illustration={<ErrorCrumbs />} artWidth={200} title="Could not load the API description" description={spec.error.message || 'The server did not send /v1/openapi.json. An older server does not have it yet.'} action={<Button variant="outline" icon={<RotateCcw size={14} />} onClick={() => void spec.refetch()}>Try again</Button>} />;
  } else if (!doc) {
    body = <div className="ex-loading"><Skeleton height={120} radius={20} /><Skeleton height={44} radius={12} /><Skeleton height={56} radius={14} /><Skeleton height={56} radius={14} /></div>;
  } else {
    body = (
      <>
        <Reveal>
          <section className="ex-hero docs-connect" aria-label="Summary">
            <div className="docs-connect__glow" aria-hidden />
            <div className="ex-hero__row">
              <span className="docs-connect__orb ex-hero__orb" aria-hidden><Telescope size={24} /></span>
              <div className="ex-hero__text">
                <h2>{doc.info.title} <Badge tone="neutral" size="sm">v{doc.info.version}</Badge> <Badge tone="accent" size="sm">OpenAPI {doc.openapi}</Badge></h2>
                <p>Every route this address serves, read live from the server. Open one to see its fields and run it.</p>
              </div>
            </div>
            <div className="ex-hero__stats">
              <div className="ex-stat"><IconTile icon={ListTree} tone="violet" size="sm" /><b className="mp-num"><AnimatedNumber value={all.length} /></b><span>operations</span></div>
              <div className="ex-stat"><IconTile icon={BookOpen} tone="ice" size="sm" /><b className="mp-num"><AnimatedNumber value={allGroups.length} /></b><span>sections</span></div>
              <div className="ex-stat"><IconTile icon={ShieldCheck} tone="ok" size="sm" /><b className="mp-num"><AnimatedNumber value={callable} /></b><span>you can call</span></div>
              <VerbMix counts={counts} total={all.length} />
            </div>
          </section>
        </Reveal>

        <div className="ex-tools">
          <Input
            className="ex-tools__search"
            prefix={<Search size={15} aria-hidden />}
            suffix={query ? <button type="button" className="ex-tools__clear" aria-label="Clear search" onClick={() => setQuery('')}><X size={14} /></button> : undefined}
            placeholder="Search routes: jobs, keys, /v1/images, stream…"
            aria-label="Search routes"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <div className="ex-tools__verbs" role="group" aria-label="Filter by method" title="Show only these methods (none picked: all)">
            {VERBS.map((v) => (
              <button key={v} type="button" className={`ex-verb-chip docs-verb docs-verb--${v.toLowerCase()}${verbs.has(v) ? ' is-on' : ''}`} aria-pressed={verbs.has(v)} onClick={() => flipVerb(v)}>{v}</button>
            ))}
          </div>
          <Switch checked={mine} onChange={setMine} label="Only what I can call" />
          <span className="ex-tools__count mp-dim" aria-live="polite">{shown.length} of {all.length}</span>
        </div>

        <div className="ex-layout">
          <nav className="ex-nav" aria-label="Sections of the API">
            <div className="ex-nav__in">
              <button type="button" className={`ex-nav__item${tag === null ? ' is-on' : ''}`} aria-pressed={tag === null} onClick={() => setTag(null)}>
                <IconTile icon={ListTree} tone="violet" size="sm" variant={tag === null ? 'solid' : 'soft'} /><span className="ex-nav__text">Everything</span><span className="ex-nav__n mp-num">{all.length}</span>
              </button>
              {allGroups.map((g) => (
                <button key={g.tag} type="button" className={`ex-nav__item${tag === g.tag ? ' is-on' : ''}`} aria-pressed={tag === g.tag} title={g.description} onClick={() => setTag(tag === g.tag ? null : g.tag)}>
                  <IconTile icon={<TagIcon tag={g.tag} size={15} />} tone={tagTone(g.tag)} size="sm" variant={tag === g.tag ? 'solid' : 'soft'} /><span className="ex-nav__text">{g.tag}</span><span className="ex-nav__n mp-num">{g.ops.length}</span>
                </button>
              ))}
            </div>
          </nav>
          <div className="ex-main">
            {groups.length === 0 && (
              <EmptyState compact illustration={<EmptySearch />} artWidth={170} title="No route matches" description="Try fewer words, another method, or turn off the filters." action={filtering ? <Button variant="outline" onClick={() => { setQuery(''); setVerbs(new Set()); setTag(null); setMine(false); }}>Clear filters</Button> : undefined} />
            )}
            {groups.map((g) => (
              <section key={g.tag} className="ex-group" aria-labelledby={`ex-g-${g.tag}`}>
                <header className="ex-group__head">
                  <IconTile icon={<TagIcon tag={g.tag} size={18} />} tone={tagTone(g.tag)} size="lg" />
                  <div>
                    <h2 id={`ex-g-${g.tag}`}>{g.tag} <span className="ex-group__n mp-num">{g.ops.length}</span></h2>
                    {g.description && <p>{g.description}</p>}
                  </div>
                </header>
                <div className="ex-group__ops">
                  {g.ops.map((op) => <OperationCard key={op.key} op={op} doc={doc} caller={caller} open={open.has(`op-${op.op.operationId}`)} onToggle={() => toggle(`op-${op.op.operationId}`)} />)}
                </div>
              </section>
            ))}
          </div>
        </div>
      </>
    );
  }

  return (
    <Page
      className="docs-page ex-page"
      width="wide"
      eyebrow="Help"
      title="API explorer"
      icon={<Telescope size={20} />}
      description="Browse every route with its fields, who may call it, and a live runner."
      actions={(
        <>
          <Link to="/docs" className="mp-btn mp-btn--ghost mp-btn--sm"><ArrowLeft size={14} aria-hidden /> Reference</Link>
          <Button size="sm" variant="outline" icon={<Download size={14} />} disabled={!doc} onClick={download} title="Save the OpenAPI document, for code generators and API tools">openapi.json</Button>
        </>
      )}
    >
      {body}
    </Page>
  );
}

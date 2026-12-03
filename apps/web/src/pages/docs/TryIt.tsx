import { useEffect, useId, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { CornerDownLeft, Lock, Play, RotateCcw, Square, Terminal, Zap } from 'lucide-react';
import { Badge, Button, IconButton, Input, Switch, Tooltip, formatDuration } from '@moonpie/ui';
import { CodeBlock, CopyButton } from '@moonpie/ui/markdown';
import { ApiError, isAbortError, parseSSE, queuePositionFromComment, requestRaw } from '../../api';
import type { Dialect, Scope } from '../../api';
import { useAuth } from '../../app/auth';
import { tryItCurl } from './tryit-curl';

export interface TryItSpec {
  id: string;
  method: 'GET' | 'POST';
  path: string;
  title: string;
  blurb: string;
  dialect?: Dialect;
  /** Default query string for GET routes (editable). */
  query?: string;
  /** Default JSON body for POST routes (editable). */
  body?: Record<string, unknown>;
  /** Offer a "stream" switch that sets `stream: true` and reads server-sent events. */
  canStream?: boolean;
  /** Scope the route needs; `null` for a public route. The panel is locked when the signed-in role lacks it. */
  scope: Scope | null;
}

interface Result {
  status: number;
  statusText: string;
  ok: boolean;
  ms: number;
  firstMs: number | null;
  requestId: string | null;
  queuePosition: number | null;
  contentType: string;
  body: string;
  language: string;
  streamed: boolean;
  chunks: number;
  done: boolean;
}

const STATUS_TEXT: Record<number, string> = { 0: 'No answer', 200: 'OK', 201: 'Created', 400: 'Bad request', 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not found', 409: 'Conflict', 429: 'Too many requests', 500: 'Server error', 503: 'Unavailable' };
const MAX_SHOWN = 24_000;

function pretty(text: string): { body: string; language: string } {
  try {
    const out = JSON.stringify(JSON.parse(text), null, 2);
    return { body: out.length > MAX_SHOWN ? `${out.slice(0, MAX_SHOWN)}\n… (${out.length - MAX_SHOWN} more characters)` : out, language: 'json' };
  } catch {
    return { body: text.slice(0, MAX_SHOWN), language: 'text' };
  }
}

function parseQuery(q: string): Record<string, string> {
  const out: Record<string, string> = {};
  new URLSearchParams(q.replace(/^\?/, '')).forEach((v, k) => { out[k] = v; });
  return out;
}

/** A small request runner for one route. Uses the browser session, so no key is needed or shown. */
export function TryIt({ spec }: { spec: TryItSpec }) {
  const id = useId();
  const initialBody = spec.body ? JSON.stringify(spec.body, null, 2) : '';
  const [body, setBody] = useState(initialBody);
  const [query, setQuery] = useState(spec.query ?? '');
  const [stream, setStream] = useState(false);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<Result | null>(null);
  const [bodyError, setBodyError] = useState<string | null>(null);
  const [showCurl, setShowCurl] = useState(false);
  const { has } = useAuth();
  const locked = spec.scope !== null && !has(spec.scope);
  const origin = typeof location === 'undefined' ? '' : location.origin;
  const abort = useRef<AbortController | null>(null);
  // The model id in the default body arrives after the first render; adopt it unless the user has edited.
  const touched = useRef(false);
  useEffect(() => { if (!touched.current) setBody(initialBody); }, [initialBody]);
  useEffect(() => () => abort.current?.abort(), []);

  const send = async () => {
    let parsed: Record<string, unknown> | undefined;
    if (spec.method === 'POST') {
      try {
        parsed = JSON.parse(body) as Record<string, unknown>;
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('The body must be a JSON object.');
        setBodyError(null);
      } catch (e) {
        setBodyError(e instanceof Error ? e.message : 'The body is not valid JSON.');
        return;
      }
      if (spec.canStream) parsed = { ...parsed, stream };
    }
    abort.current?.abort();
    const ac = new AbortController();
    abort.current = ac;
    setBusy(true);
    const t0 = performance.now();
    const streaming = !!(spec.canStream && stream);
    const base = { ok: true, firstMs: null, streamed: streaming, chunks: 0, done: false } as const;
    try {
      const res = await requestRaw(spec.method, spec.path, {
        signal: ac.signal,
        ...(spec.dialect ? { dialect: spec.dialect } : {}),
        ...(parsed ? { body: parsed } : {}),
        ...(spec.method === 'GET' && query.trim() ? { query: parseQuery(query) } : {}),
        ...(streaming ? { headers: { Accept: 'text/event-stream' } } : {}),
      });
      const head = {
        status: res.status,
        statusText: res.statusText || STATUS_TEXT[res.status] || '',
        requestId: res.headers.get('X-MoonPie-Request-Id'),
        queuePosition: res.headers.get('X-MoonPie-Queue-Position') !== null && res.headers.get('X-MoonPie-Queue-Position') !== '' ? Number(res.headers.get('X-MoonPie-Queue-Position')) : null,
        contentType: (res.headers.get('Content-Type') ?? '').split(';')[0] ?? '',
      };
      if (streaming && res.body) {
        let text = '';
        let chunks = 0;
        let firstMs: number | null = null;
        let queuePosition = head.queuePosition;
        let frame = 0;
        const flush = (done: boolean) => {
          frame = 0;
          setResult({ ...base, ...head, queuePosition, ms: performance.now() - t0, firstMs, body: text, language: 'text', chunks, done });
        };
        flush(false);
        for await (const msg of parseSSE(res.body, ac.signal)) {
          const pos = queuePositionFromComment(msg.comment);
          if (pos !== null) queuePosition = pos;
          if (msg.comment !== null || msg.data === '' || msg.data === '[DONE]') continue;
          try {
            const j = JSON.parse(msg.data) as { choices?: { delta?: { content?: string; reasoning_content?: string } }[]; error?: { message?: string; code?: string } };
            if (j.error) {
              // Once a stream has started the status is already 200: an error arrives as a data line.
              text += `${text ? '\n\n' : ''}[error in the stream] ${j.error.code ?? 'error'}: ${j.error.message ?? ''}`;
              continue;
            }
            const delta = j.choices?.[0]?.delta;
            if (delta?.reasoning_content && firstMs === null) firstMs = performance.now() - t0;
            const piece = delta?.content;
            if (piece) {
              if (firstMs === null) firstMs = performance.now() - t0;
              text += piece;
              chunks += 1;
              // One React update per frame, however fast the tokens arrive.
              if (!frame) frame = requestAnimationFrame(() => flush(false));
            }
          } catch {
            /* not JSON: skip */
          }
        }
        if (frame) cancelAnimationFrame(frame);
        flush(true);
      } else {
        const raw = await res.text();
        setResult({ ...base, ...head, ms: performance.now() - t0, done: true, ...pretty(raw) });
      }
    } catch (e) {
      if (isAbortError(e)) {
        setResult((r) => (r ? { ...r, done: true } : r));
      } else {
        const err = e instanceof ApiError ? e : null;
        setResult({
          ...base, ok: false, done: true, status: err?.status ?? 0, statusText: STATUS_TEXT[err?.status ?? 0] ?? 'Error', ms: performance.now() - t0, requestId: err?.requestId ?? null,
          queuePosition: null, contentType: 'application/json', streamed: false,
          body: JSON.stringify({ error: { code: err?.code ?? 'error', message: e instanceof Error ? e.message : String(e) } }, null, 2), language: 'json',
        });
      }
    } finally {
      if (abort.current === ac) abort.current = null;
      setBusy(false);
    }
  };

  const reset = () => { touched.current = false; setBody(initialBody); setQuery(spec.query ?? ''); setBodyError(null); setResult(null); };

  return (
    <section className={`docs-try${busy ? ' is-busy' : ''}`} aria-labelledby={`${id}t`} data-testid={`tryit-${spec.id}`}>
      <header className="docs-try__head">
        <span className="docs-try__zap" aria-hidden><Zap size={14} /></span>
        <div className="docs-try__titles">
          <h3 id={`${id}t`}>Try it: {spec.title}</h3>
          <p>{spec.blurb}</p>
        </div>
        {locked ? <Badge tone="warn" size="sm" icon={<Lock size={11} />}>Needs {spec.scope}</Badge> : <Badge tone="accent" size="sm">Uses your session</Badge>}
      </header>

      <div className="docs-try__req">
        <div className="docs-try__line">
          <span className={`docs-verb docs-verb--${spec.method.toLowerCase()}`}>{spec.method}</span>
          <code className="docs-try__path">{spec.path}</code>
          {spec.method === 'GET' && spec.query !== undefined && (
            <Input
              size="sm"
              className="docs-try__query mp-mono"
              prefix={<span className="mp-dim">?</span>}
              aria-label="Query string"
              placeholder="limit=5"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') void send(); }}
            />
          )}
        </div>
        {spec.method === 'POST' && (
          <div className="docs-try__body">
            <label htmlFor={`${id}b`} className="mp-eyebrow">JSON body</label>
            <textarea
              id={`${id}b`}
              className={`docs-try__editor${bodyError ? ' is-bad' : ''}`}
              spellCheck={false}
              rows={Math.min(12, Math.max(4, body.split('\n').length))}
              value={body}
              aria-invalid={!!bodyError}
              onChange={(e) => { touched.current = true; setBody(e.target.value); setBodyError(null); }}
              onKeyDown={(e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); void send(); } }}
            />
            {bodyError && <span className="docs-try__err" role="alert">{bodyError}</span>}
          </div>
        )}
        <div className="docs-try__bar">
          {spec.canStream && <Switch checked={stream} onChange={setStream} label="Stream the answer" />}
          <Button size="sm" variant="ghost" icon={<Terminal size={13} />} aria-expanded={showCurl} onClick={() => setShowCurl((v) => !v)}>{showCurl ? 'Hide curl' : 'Show as curl'}</Button>
          <span className="mp-grow" />
          {(result || body !== initialBody) && (
            <Tooltip content="Reset">
              <IconButton size="sm" variant="ghost" label="Reset" onClick={reset}><RotateCcw size={14} /></IconButton>
            </Tooltip>
          )}
          {busy ? (
            <Button size="sm" variant="outline" icon={<Square size={12} fill="currentColor" />} onClick={() => abort.current?.abort()}>Stop</Button>
          ) : (
            <Button size="sm" variant="primary" data-testid="tryit-send" icon={<Play size={13} fill="currentColor" />} disabled={locked} title={locked ? `Your role does not have the ${spec.scope ?? ''} scope this route needs.` : undefined} onClick={() => void send()} iconRight={spec.method === 'POST' ? <span className="docs-try__kbd" aria-hidden>Ctrl <CornerDownLeft size={11} /></span> : undefined}>
              Send
            </Button>
          )}
        </div>
      </div>

      {locked && <p className="docs-try__locked">Your role does not have the <code>{spec.scope}</code> scope this route needs, so it cannot be run from here. The curl form below works with a key that has it.</p>}
      {(showCurl || locked) && (
        <div className="docs-try__curl">
          <CodeBlock language="bash" filename="the same call with a key" code={tryItCurl(spec, origin, query, body, stream)} />
        </div>
      )}

      <AnimatePresence initial={false}>
        {result && (
          <motion.div className="docs-try__res" initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.28, ease: [0.2, 0.8, 0.2, 1] }}>
            <div className="docs-try__res-in">
              <div className="docs-try__meta" aria-live="polite" data-testid="tryit-result" data-status={result.status} data-done={result.done || undefined}>
                <Badge tone={result.ok ? 'ok' : 'danger'} dot>{result.status || 'ERR'} {result.statusText}</Badge>
                <span className="docs-try__stat"><b className="mp-num">{formatDuration(result.ms)}</b> {result.streamed && !result.done ? 'so far' : 'total'}</span>
                {result.firstMs !== null && <span className="docs-try__stat"><b className="mp-num">{formatDuration(result.firstMs)}</b> to first token</span>}
                {result.streamed && <span className="docs-try__stat"><b className="mp-num">{result.chunks}</b> chunks</span>}
                {result.contentType && <span className="docs-try__stat mp-dim">{result.contentType}</span>}
              </div>
              <dl className="docs-try__headers">
                <div>
                  <dt>X-MoonPie-Request-Id</dt>
                  <dd>{result.requestId ? <><code>{result.requestId}</code><CopyButton className="docs-copy" text={result.requestId} label="Copy request id" /></> : <span className="mp-dim">not sent</span>}</dd>
                </div>
                <div>
                  <dt>X-MoonPie-Queue-Position</dt>
                  <dd>{result.queuePosition !== null ? <code>{result.queuePosition}</code> : <span className="mp-dim">not sent (no wait)</span>}</dd>
                </div>
              </dl>
              <CodeBlock code={result.body || (result.done ? '(empty body)' : '…')} language={result.language} maxHeight={340} wrap={result.language === 'text'} filename={result.streamed ? 'streamed text' : 'response'} className={result.streamed && !result.done ? 'docs-try__live' : undefined} />
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </section>
  );
}

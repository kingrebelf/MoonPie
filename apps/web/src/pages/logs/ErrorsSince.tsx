/**
 * "All errors since…" (UI-F09): every error line of every log (and its rotated copies) written since a time, read on
 * the server (`GET /api/log-errors`), not only the lines one file's tail holds in this page.
 */
import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router';
import { CircleX, Download, History, RefreshCw, X } from 'lucide-react';
import { Badge, Button, Card, EmptyScene, EmptyState, IconTile, Input, Segmented, Spinner, formatBytes, formatDateTime } from '@moonpie/ui';
import { ApiError, api, isAbortError } from '../../api';
import type { LogErrors } from '../../api';
import { LogLines } from './lines';

export type SinceChoice = '1h' | '6h' | '24h' | '7d' | 'custom';
const HOURS: Record<Exclude<SinceChoice, 'custom'>, number> = { '1h': 1, '6h': 6, '24h': 24, '7d': 24 * 7 };

/** Unix seconds for a choice; `custom` reads a `datetime-local` value (local time). Null when it does not parse. */
export function sinceSeconds(choice: SinceChoice, custom: string, nowMs = Date.now()): number | null {
  if (choice !== 'custom') return Math.floor(nowMs / 1000 - HOURS[choice] * 3600);
  const t = Date.parse(custom);
  return Number.isFinite(t) ? Math.floor(t / 1000) : null;
}

/** The text a Save writes: one line per error, with its time and log in front. */
export function errorsText(r: Pick<LogErrors, 'matches'>): string {
  return r.matches.map((m) => `${new Date(m.time * 1000).toISOString()} [${m.log_id}${m.rotation ? `.${m.rotation}` : ''}] ${m.text}`).join('\n');
}

export function ErrorsSince({ onClose }: { onClose: () => void }) {
  const [choice, setChoice] = useState<SinceChoice>('24h');
  const [custom, setCustom] = useState('');
  const [run, setRun] = useState(0);
  const [result, setResult] = useState<LogErrors | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const since = sinceSeconds(choice, custom);

  useEffect(() => {
    if (since === null) return;
    const ctl = new AbortController();
    setLoading(true);
    setError(null);
    api.logs.errors(since, { limit: 1000 }, { signal: ctl.signal }).then(
      (r) => {
        setResult(r);
        setLoading(false);
      },
      (e: unknown) => {
        if (isAbortError(e)) return;
        setError(e instanceof ApiError ? e.message : 'The logs could not be read.');
        setLoading(false);
      },
    );
    return () => ctl.abort();
    // `since` moves with the clock for the relative choices: read again only when asked.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [choice, custom, run]);

  const lines = useMemo(
    () => (result?.matches ?? []).map((m, i) => ({
      text: m.text, level: m.level, key: i,
      note: <span className="lg-errs__note" title={formatDateTime(m.time * 1000)}><Link to={`/logs/${encodeURIComponent(m.log_id)}`}>{m.log_id}{m.rotation ? `.${m.rotation}` : ''}</Link> · {new Date(m.time * 1000).toLocaleString()}</span>,
    })),
    [result],
  );
  const logsWithErrors = useMemo(() => new Set((result?.matches ?? []).map((m) => m.log_id)).size, [result]);
  const save = () => {
    if (!result) return;
    const url = URL.createObjectURL(new Blob([`${errorsText(result)}\n`], { type: 'text/plain' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `moonpie-errors-since-${new Date(result.since * 1000).toISOString().slice(0, 16).replace(/[:T]/g, '-')}.log`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  return (
    <Card className="lg-viewer" data-testid="log-errors">
      <header className="lg-viewer__head">
        <IconTile icon={CircleX} tone="danger" size="lg" className="lg-viewer__icon" />
        <div className="mp-grow" style={{ minWidth: 0 }}>
          <h2 className="lg-viewer__title">Every error since…</h2>
          <small className="mp-muted">All logs and their older copies, read on the server{result ? ` · ${result.files_read} files, ${formatBytes(result.scanned_bytes)}` : ''}</small>
        </div>
        <div className="lg-counts">
          <Badge tone="danger" icon={<CircleX size={12} />} title="Error lines found">{result?.matches.length ?? 0}</Badge>
          <Badge tone="neutral" title="Logs with errors">{logsWithErrors} logs</Badge>
        </div>
      </header>
      <div className="lg-toolbar">
        <Segmented<SinceChoice>
          size="sm" aria-label="Since" value={choice} onChange={setChoice} data-testid="log-errors-since"
          options={[{ value: '1h', label: 'Last hour' }, { value: '6h', label: '6 hours' }, { value: '24h', label: '24 hours' }, { value: '7d', label: '7 days' }, { value: 'custom', label: 'Since…' }]}
        />
        {choice === 'custom' && <Input size="sm" type="datetime-local" value={custom} onChange={(e) => setCustom(e.target.value)} aria-label="Since this time" data-testid="log-errors-custom" />}
        <span className="mp-grow" />
        <Button size="sm" variant="ghost" icon={<RefreshCw size={13} />} onClick={() => setRun((n) => n + 1)} disabled={since === null}>Read again</Button>
        <Button size="sm" variant="ghost" icon={<Download size={13} />} onClick={save} disabled={!result?.matches.length} title="Save these lines as a text file, each with its time and log">Save</Button>
        <Button size="sm" variant="ghost" icon={<X size={13} />} onClick={onClose}>Close</Button>
      </div>
      {result && (result.truncated || result.undated > 0) && (
        <p className="lg-hint">
          <History size={13} aria-hidden />
          {result.truncated ? ` The newest 1,000 are shown${result.files_skipped ? `; ${result.files_skipped} older files were not read (64 MB per request)` : ''}. Pick a later time to see the rest.` : ''}
          {result.undated > 0 ? ` ${result.undated} error lines had no time before them and are left out.` : ''}
        </p>
      )}
      <div className="lg-box">
        {since === null ? (
          <EmptyState compact illustration={<EmptyScene name="no-results" />} artWidth={200} title="Pick a time" description="Choose when to start: every error written since then is listed." />
        ) : loading && !result ? (
          <div className="lg-box__wait"><Spinner /> Reading every log…</div>
        ) : error ? (
          <EmptyState compact illustration={<EmptyScene name="error" />} artWidth={200} title="The logs could not be read" description={error} />
        ) : lines.length === 0 ? (
          <EmptyState compact illustration={<EmptyScene name="all-done" />} artWidth={200} title="No errors" description={`Nothing at error level since ${formatDateTime(since * 1000)}.`} />
        ) : (
          <LogLines lines={lines} needle="" wrap label="Error lines of every log" testId="log-errors-lines" />
        )}
      </div>
    </Card>
  );
}

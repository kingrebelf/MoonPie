import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router';
import {
  ArrowDownToLine, Bot, Cloud, Copy, Cpu, Download, FileText, Filter, History, ListFilter, Pause, Play, RefreshCw, ScrollText, Search, Server, TriangleAlert,
  CircleX, WrapText, X,
} from 'lucide-react';
import {
  Badge, Button, Card, Checkbox, EmptyScene, EmptyState, IconTile, Input, Segmented, Skeleton, Spinner, copyText, formatBytes, formatRelativeTime, useToast, type AccentTone,
} from '@moonpie/ui';
import { ApiError, api, isAbortError, useQuery } from '../../api';
import type { LogFileInfo, LogLevel, LogLine } from '../../api';
import { Page } from '../../components/Page';
import { LogLines, levelCounts } from './lines';
import { ErrorsSince } from './ErrorsSince';
import './logs.css';

/** Most lines the viewer keeps while following; older ones fall off the top. */
export const KEEP_LINES = 5000;
const FOLLOW_MS = 2000;

type LevelFilter = 'all' | 'info' | 'warn' | 'error';
const LEVEL_OPTIONS: { value: LevelFilter; label: string; icon: ReactNode; title: string }[] = [
  { value: 'all', label: 'All', icon: <ScrollText size={13} aria-hidden />, title: 'Every line, debug output included' },
  { value: 'info', label: 'Info+', icon: <ListFilter size={13} aria-hidden />, title: 'Info, warnings and errors' },
  { value: 'warn', label: 'Warnings', icon: <TriangleAlert size={13} aria-hidden />, title: 'Warnings and errors only' },
  { value: 'error', label: 'Errors', icon: <CircleX size={13} aria-hidden />, title: 'Errors (and their tracebacks) only' },
];

export const SOURCE_META: Record<LogFileInfo['source'], { label: string; icon: typeof Server; tone: AccentTone }> = {
  server: { label: 'Moon-Pie server', icon: Server, tone: 'gold' },
  worker: { label: 'Generator worker', icon: Cpu, tone: 'rose' },
  llm: { label: 'Language model', icon: Bot, tone: 'violet' },
  tunnel: { label: 'Tunnel', icon: Cloud, tone: 'ice' },
  other: { label: 'Other', icon: FileText, tone: 'neutral' },
};

/** Failed follow requests in a row after which following pauses and says so. */
export const FOLLOW_MAX_FAILURES = 3;

/**
 * The follow loop: ask for what was written since the last offset, wait `intervalMs` after each answer, ask again.
 * One request at a time (a slow answer never overlaps the next, so no line arrives twice). After
 * {@link FOLLOW_MAX_FAILURES} failures in a row it stops and calls `onPaused`. Returns a stop function.
 */
export function startFollow(opts: {
  poll: (signal: AbortSignal) => Promise<void>;
  intervalMs: number;
  onPaused: () => void;
  isHidden?: () => boolean;
}): () => void {
  const ctl = new AbortController();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let failures = 0;
  const schedule = () => {
    if (!ctl.signal.aborted) timer = setTimeout(() => void tick(), opts.intervalMs);
  };
  const tick = async () => {
    timer = null;
    if (opts.isHidden?.()) return schedule();
    try {
      await opts.poll(ctl.signal);
      failures = 0;
    } catch (e) {
      if (ctl.signal.aborted || isAbortError(e)) return;
      failures += 1;
      if (failures >= FOLLOW_MAX_FAILURES) {
        opts.onPaused();
        return;
      }
    }
    schedule();
  };
  schedule();
  return () => {
    ctl.abort();
    if (timer) clearTimeout(timer);
  };
}

/** Keep the newest `max` lines of `lines` plus `more`, each with a stable key. */
export function appendLines<T>(lines: readonly T[], more: readonly T[], max = KEEP_LINES): T[] {
  const all = lines.concat(more);
  return all.length > max ? all.slice(all.length - max) : all;
}

interface Keyed extends LogLine {
  key: number;
  rotation?: number;
}

function FileList({ files, active, onPick }: { files: LogFileInfo[]; active: string | undefined; onPick: (id: string) => void }) {
  const [filter, setFilter] = useState('');
  const shown = files.filter((file) => file.id.toLowerCase().includes(filter.trim().toLowerCase()));
  return (
    <Card className="lg-files" data-testid="log-files">
      <Input size="sm" value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Find a log" aria-label="Find a log by name" prefix={<Filter size={14} aria-hidden className="lg-files__find" />} />
      <ul className="lg-files__list">
        {shown.map((file) => (
          <li key={file.id}>
            <button type="button" className={`lg-file lg-file--${file.source}${file.id === active ? ' is-on' : ''}`} aria-current={file.id === active ? 'true' : undefined} onClick={() => onPick(file.id)} data-testid={`log-file-${file.id}`}>
              <span className="lg-file__icon" title={SOURCE_META[file.source].label}><IconTile icon={SOURCE_META[file.source].icon} tone={SOURCE_META[file.source].tone} size="md" variant={file.id === active ? 'solid' : 'soft'} /></span>
              <span className="lg-file__main">
                <strong className="mp-truncate">{file.id}</strong>
                <small className="mp-muted">
                  {formatBytes(file.size)} · {file.modified_at ? formatRelativeTime(file.modified_at * 1000) : 'empty'}
                  {file.rotated.length > 0 && <> · <History size={11} aria-hidden /> {file.rotated.length} older</>}
                </small>
              </span>
              {file.service && <span className={`lg-file__dot lg-file__dot--${file.service.state}`} title={`Service ${file.service.state}`} aria-label={`Service ${file.service.state}`} />}
            </button>
          </li>
        ))}
        {shown.length === 0 && <li className="lg-files__none mp-muted">No log matches “{filter}”.</li>}
      </ul>
    </Card>
  );
}

/** The search box keeps its own draft, so typing does not redraw the viewer (and its thousands of lines). */
function SearchBox({ query, onSearch, children }: { query: string; onSearch: (q: string) => void; children?: ReactNode }) {
  const [draft, setDraft] = useState(query);
  useEffect(() => setDraft(query), [query]);
  return (
    <form className="lg-search" role="search" onSubmit={(e) => { e.preventDefault(); onSearch(draft); }}>
      <Input
        size="sm" value={draft} onChange={(e) => setDraft(e.target.value)} placeholder="Search this log" aria-label="Search this log" maxLength={200}
        prefix={<Search size={14} aria-hidden className="lg-files__find" />}
        suffix={query ? <button type="button" className="lg-search__clear" aria-label="Clear the search" onClick={() => { setDraft(''); onSearch(''); }}><X size={13} /></button> : undefined}
      />
      {children}
    </form>
  );
}

function Viewer({ file }: { file: LogFileInfo }) {
  const toast = useToast();
  const [params, setParams] = useSearchParams();
  const [level, setLevel] = useState<LevelFilter>('all');
  const [follow, setFollow] = useState(true);
  const [wrap, setWrap] = useState(true);
  const [rotated, setRotated] = useState(false);
  const query = params.get('q') ?? '';
  /** Following stopped because the server did not answer; Retry starts it again. */
  const [paused, setPaused] = useState(false);
  const [followRun, setFollowRun] = useState(0);
  const [lines, setLines] = useState<Keyed[]>([]);
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [error, setError] = useState<string | null>(null);
  const [truncated, setTruncated] = useState(false);
  const offset = useRef(0);
  const serial = useRef(0);
  const box = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const levelParam: LogLevel | undefined = level === 'all' ? undefined : level;
  const keyed = useCallback((list: readonly (LogLine & { rotation?: number })[]): Keyed[] => list.map((line) => ({ ...line, key: ++serial.current })), []);

  // Load the tail (or the search) whenever the file, the level or the search changes.
  useEffect(() => {
    const ctl = new AbortController();
    setStatus('loading');
    setError(null);
    const load = query
      ? api.logs.search(file.id, { q: query, level: levelParam, rotated, limit: 1000 }, { signal: ctl.signal }).then((r) => ({ lines: r.matches, truncated: r.truncated, offset: 0 }))
      : api.logs.tail(file.id, { lines: 1000, level: levelParam }, { signal: ctl.signal }).then((r) => ({ lines: r.lines, truncated: r.truncated, offset: r.offset }));
    load
      .then((r) => {
        setLines(keyed(r.lines));
        setTruncated(r.truncated);
        offset.current = r.offset;
        stick.current = true;
        setStatus('ready');
      })
      .catch((e: unknown) => {
        if (isAbortError(e)) return;
        setError(e instanceof ApiError ? e.message : 'The log could not be read.');
        setStatus('error');
      });
    return () => ctl.abort();
  }, [file.id, levelParam, query, rotated, keyed]);

  // Follow: ask for what was written since the last offset, one request at a time.
  useEffect(() => {
    if (!follow || query || status !== 'ready') return;
    setPaused(false);
    return startFollow({
      intervalMs: FOLLOW_MS,
      isHidden: () => document.hidden,
      onPaused: () => setPaused(true),
      poll: async (signal) => {
        const r = await api.logs.tail(file.id, { since: offset.current, level: levelParam }, { signal });
        offset.current = r.offset;
        if (r.reset) setLines(keyed(r.lines));
        else if (r.lines.length) setLines((old) => appendLines(old, keyed(r.lines)));
      },
    });
  }, [follow, query, status, file.id, levelParam, keyed, followRun]);

  // Stay at the bottom while following, unless the reader scrolled up.
  useEffect(() => {
    const el = box.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [lines]);
  const onScroll = () => {
    const el = box.current;
    if (el) stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
  };
  const toBottom = () => {
    const el = box.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    stick.current = true;
  };

  const counts = useMemo(() => levelCounts(lines), [lines]);
  const text = () => lines.map((line) => line.text).join('\n');
  const copy = async () => {
    if (await copyText(text())) toast.ok('Copied', `${lines.length} lines`);
    else toast.error('Copy failed', 'The browser did not allow it. Use Download instead.');
  };
  const download = () => {
    const url = URL.createObjectURL(new Blob([`${text()}\n`], { type: 'text/plain' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `${file.id}${query ? '-search' : ''}.log`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  const runSearch = useCallback((q: string) => {
    const next = new URLSearchParams(params);
    if (q.trim()) next.set('q', q.trim());
    else next.delete('q');
    setParams(next, { replace: true });
  }, [params, setParams]);
  // Built once per change of the lines, not on every render (a keystroke in the search box no longer redraws them).
  const shown = useMemo(() => lines.map((line) => (line.rotation ? { ...line, note: <span title={`From ${file.id}.log.${line.rotation}`}>.{line.rotation}</span> } : line)), [lines, file.id]);

  return (
    <Card className="lg-viewer" data-testid="log-viewer">
      <header className="lg-viewer__head">
        <IconTile icon={SOURCE_META[file.source].icon} tone={SOURCE_META[file.source].tone} size="lg" className="lg-viewer__icon" />
        <div className="mp-grow" style={{ minWidth: 0 }}>
          <h2 className="lg-viewer__title mp-truncate">{file.id}</h2>
          <small className="mp-muted">{SOURCE_META[file.source].label} · {formatBytes(file.size)}{file.service ? ` · service ${file.service.state}` : ''}</small>
        </div>
        <div className="lg-counts" aria-label="Lines by level">
          <Badge tone="danger" icon={<CircleX size={12} />} title="Error lines shown">{counts.error}</Badge>
          <Badge tone="warn" icon={<TriangleAlert size={12} />} title="Warning lines shown">{counts.warn}</Badge>
          <Badge tone="neutral" icon={<ScrollText size={12} />} title="Lines shown">{lines.length}</Badge>
        </div>
      </header>

      <div className="lg-toolbar">
        <Segmented size="sm" aria-label="Show lines at this level or above" value={level} onChange={setLevel} options={LEVEL_OPTIONS} />
        <SearchBox query={query} onSearch={runSearch}>
          {file.rotated.length > 0 && <Checkbox checked={rotated} onChange={setRotated} label="Older files too" />}
        </SearchBox>
        <span className="mp-grow" />
        <Button size="sm" variant={follow && !query && !paused ? 'primary' : 'ghost'} icon={follow ? <Pause size={13} /> : <Play size={13} />} onClick={() => setFollow((f) => !f)} disabled={!!query} title={query ? 'Clear the search to follow the log' : follow ? 'Stop showing new lines as they are written' : 'Show new lines as they are written'} data-testid="log-follow">
          {follow && !query && !paused ? 'Following' : 'Follow'}
        </Button>
        <Button size="sm" variant="ghost" icon={<WrapText size={13} />} aria-pressed={wrap} onClick={() => setWrap((w) => !w)} title="Wrap long lines">Wrap</Button>
        <Button size="sm" variant="ghost" icon={<ArrowDownToLine size={13} />} onClick={toBottom} title="Jump to the newest line">End</Button>
        <Button size="sm" variant="ghost" icon={<Copy size={13} />} onClick={() => void copy()} disabled={!lines.length} title="Copy the lines shown">Copy</Button>
        <Button size="sm" variant="ghost" icon={<Download size={13} />} onClick={download} disabled={!lines.length} title="Save the lines shown as a text file">Save</Button>
      </div>

      {query && status === 'ready' && (
        <p className="lg-hint"><Search size={13} aria-hidden /> {lines.length} {lines.length === 1 ? 'line matches' : 'lines match'} “{query}”{truncated ? ' (the newest are shown)' : ''}.</p>
      )}
      {!query && truncated && status === 'ready' && <p className="lg-hint"><History size={13} aria-hidden /> Showing the end of the file. Search to look further back.</p>}
      {paused && follow && !query && (
        <p className="lg-hint lg-hint--warn" data-testid="log-follow-paused" role="status">
          <TriangleAlert size={13} aria-hidden /> Follow paused: the server is not answering.
          <Button size="sm" variant="ghost" icon={<RefreshCw size={13} />} onClick={() => { setPaused(false); setFollowRun((n) => n + 1); }}>Retry</Button>
        </p>
      )}

      <div className="lg-box" ref={box} onScroll={onScroll}>
        {status === 'loading' ? (
          <div className="lg-box__wait"><Spinner /> Reading the log…</div>
        ) : status === 'error' ? (
          <EmptyState compact illustration={<EmptyScene name="error" />} artWidth={200} title="The log could not be read" description={error} />
        ) : lines.length === 0 ? (
          <EmptyState compact illustration={<EmptyScene name={query ? 'no-results' : 'all-done'} />} artWidth={200} title={query ? 'Nothing matches' : 'No lines here'} description={query ? 'Try other words, a lower level, or the older files.' : level !== 'all' ? 'Nothing at this level. Pick “All” to see every line.' : 'The file is empty.'} />
        ) : (
          <LogLines lines={shown} needle={query} wrap={wrap} label={`Lines of ${file.id}`} testId="log-lines" />
        )}
      </div>
      <p className="lg-foot mp-muted">Anything that looks like a key, token or password is replaced by [redacted] before it leaves the server.</p>
    </Card>
  );
}

/** The owner's log viewer: every file in the server's `logs/` folder, followed live, searched and filtered by level. */
export default function LogsPage() {
  const { logId } = useParams();
  const navigate = useNavigate();
  // "All errors since…" over every log, in place of one file's viewer (`?errors=1`, so it survives a reload).
  const [search, setSearch] = useSearchParams();
  const errorsOpen = search.get('errors') === '1';
  const setErrorsOpen = (on: boolean) => {
    const next = new URLSearchParams(search);
    if (on) next.set('errors', '1');
    else next.delete('errors');
    setSearch(next, { replace: true });
  };
  const q = useQuery('logs', (signal) => api.logs.list({ signal }), { refreshMs: 10_000 });
  const files = q.data?.files;
  const file = files?.find((f) => f.id === logId);

  useEffect(() => {
    // No file picked yet: open the server's own log, else the most recent.
    if (!logId && files?.length) navigate(`/logs/${encodeURIComponent((files.find((f) => f.id === 'server') ?? files[0] as LogFileInfo).id)}`, { replace: true });
  }, [logId, files, navigate]);

  const troubled = files?.filter((f) => f.service && ['failed', 'backoff', 'unhealthy'].includes(f.service.state)).length ?? 0;

  return (
    <Page
      title="Logs"
      icon={<ScrollText size={22} />}
      eyebrow="Owner"
      width="wide"
      className="lg-page"
      description={<>What the server and each worker wrote, live. Pick a file, follow it, filter by level or search. The folder is <code className="mp-mono">{q.data?.dir ?? 'logs/'}</code>.</>}
      actions={
        <>
          {troubled > 0 && <Badge tone="warn" icon={<TriangleAlert size={12} />} title="A red dot in the list marks them">{troubled} service{troubled === 1 ? '' : 's'} in trouble</Badge>}
          <Button size="sm" variant={errorsOpen ? 'primary' : 'default'} icon={<CircleX size={13} />} onClick={() => setErrorsOpen(!errorsOpen)} data-testid="log-errors-open" title="Every error line of every log since a time">All errors since…</Button>
          <Button size="sm" icon={<RefreshCw size={13} />} onClick={() => void q.refetch()}>Refresh list</Button>
        </>
      }
    >
      {q.error && !files ? (
        <EmptyState illustration={<EmptyScene name="error" />} title="The logs did not load" description={q.error.message} action={<Button onClick={() => void q.refetch()}>Try again</Button>} />
      ) : !files ? (
        <div className="lg-layout"><Skeleton height={360} radius={20} /><Skeleton height={360} radius={20} /></div>
      ) : files.length === 0 ? (
        <EmptyState illustration={<EmptyScene name="tools" />} title="No logs yet" description="Each worker, language model and the tunnel writes a log here once it has started. The server writes server.log when it runs as a service." />
      ) : (
        <div className="lg-layout">
          <FileList files={files} active={errorsOpen ? undefined : logId} onPick={(id) => navigate(`/logs/${encodeURIComponent(id)}`)} />
          {errorsOpen ? <ErrorsSince onClose={() => setErrorsOpen(false)} /> : file ? <Viewer key={file.id} file={file} /> : logId ? <EmptyState compact illustration={<EmptyScene name="not-found" />} artWidth={200} title="No such log" description={`There is no ${logId}.log any more. Pick another file.`} /> : <Skeleton height={360} radius={20} />}
        </div>
      )}
    </Page>
  );
}

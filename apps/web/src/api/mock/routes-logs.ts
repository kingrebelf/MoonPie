/**
 * Mock of the log viewer (`apps/server/src/admin/log-routes.ts`): a few log files that keep growing while followed,
 * level filters, search, and the excerpt of a failed job. Who may call it is decided in `index.ts` (`admin`).
 */
import { LOG_LEVELS } from '../types';
import type { JobLogExcerpt, LogErrors, LogFileInfo, LogLevel, LogLine, LogSearch, LogTail } from '../types';
import { err, json } from './router';
import type { Router } from './router';

const RANK: Record<LogLevel, number> = { debug: 0, plain: 1, info: 2, warn: 3, error: 4 };
const stamp = (offsetS: number): string => new Date(Date.now() - offsetS * 1000).toISOString().replace('T', ' ').replace('Z', '').replace('.', ',');

function seed(id: string): LogLine[] {
  const worker = id.replace(/^worker-/, '').replace(/-gpu.*$/, '');
  if (id === 'server') {
    return [
      { text: '{"level":30,"time":"2026-11-28T09:00:00.000Z","service":"moonpie-server","msg":"listening","listener":"main"}', level: 'info' },
      { text: '{"level":40,"time":"2026-11-28T09:05:00.000Z","service":"moonpie-server","msg":"config change needs a restart to take effect"}', level: 'warn' },
      { text: '{"level":50,"time":"2026-11-28T09:10:00.000Z","service":"moonpie-server","model":"video","msg":"replica failed"}', level: 'error' },
    ];
  }
  return [
    { text: `[moonpie ${new Date(Date.now() - 3600_000).toISOString()}] starting: python -m moonpie_worker --port 9300`, level: 'info' },
    { text: `${stamp(3500)} INFO [${worker}] worker ${worker} listening on 127.0.0.1:9300, CUDA_VISIBLE_DEVICES=2`, level: 'info' },
    { text: `${stamp(3400)} INFO [${worker}] ${worker} loaded in 41.2s`, level: 'info' },
    { text: `${stamp(600)} DEBUG [${worker}] scheduler step 1/30`, level: 'debug' },
    { text: '100%|██████████| 30/30 [00:09<00:00,  3.21it/s]', level: 'plain' },
    { text: `${stamp(300)} WARNING [${worker}] slow step: 2.4s`, level: 'warn' },
    { text: `${stamp(120)} ERROR [${worker}] job img_mockfailed000000001 failed: CUDA out of memory`, level: 'error' },
    { text: 'Traceback (most recent call last):', level: 'error' },
    { text: '  File "engine.py", line 212, in generate', level: 'error' },
    { text: '    images = self.pipe(prompt, num_inference_steps=steps)', level: 'error' },
    { text: 'torch.OutOfMemoryError: CUDA out of memory. Tried to allocate 2.00 GiB', level: 'error' },
    { text: `${stamp(60)} INFO [${worker}] idle`, level: 'info' },
  ];
}

const FILES: Omit<LogFileInfo, 'modified_at'>[] = [
  { id: 'server', source: 'server', size: 48_211, rotated: [], service: null },
  { id: 'worker-image-gpu2', source: 'worker', size: 1_284_400, rotated: [{ index: 1, size: 20_971_000, modified_at: 1_764_300_000 }], service: { id: 'worker-image-gpu2', kind: 'worker:image', state: 'running' } },
  { id: 'worker-3d-gpu1', source: 'worker', size: 402_118, rotated: [], service: { id: 'worker-3d-gpu1', kind: 'worker:3d', state: 'failed' } },
  { id: 'llm-qwen-gpu0', source: 'llm', size: 88_002, rotated: [], service: { id: 'llm-qwen-gpu0', kind: 'llm', state: 'running' } },
  { id: 'cloudflared', source: 'tunnel', size: 5_120, rotated: [], service: null },
];

export function registerLogs(router: Router): void {
  const contents = new Map<string, LogLine[]>(FILES.map((file) => [file.id, seed(file.id)]));
  let tick = 0;
  /** Each read of a running worker's log finds a new line, so follow mode has something to show. */
  const grow = (id: string): void => {
    const file = FILES.find((f) => f.id === id);
    if (file?.service?.state !== 'running') return;
    tick += 1;
    const level: LogLevel = tick % 9 === 0 ? 'warn' : tick % 4 === 0 ? 'debug' : 'info';
    const tag = level === 'warn' ? 'WARNING' : level.toUpperCase();
    contents.get(id)?.push({ text: `${stamp(0)} ${tag} [${id}] heartbeat ${tick}`, level });
  };
  const levelOf = (raw: string | null): LogLevel | undefined | 'bad' => (!raw || raw === 'all' ? undefined : (LOG_LEVELS as readonly string[]).includes(raw) ? (raw as LogLevel) : 'bad');

  router.get('/api/logs', () => json({ dir: '/srv/moonpie-data/logs', files: FILES.map((file) => ({ ...file, modified_at: Date.now() / 1000 - (file.service?.state === 'running' ? 5 : 3600) })) }));

  // "All errors since…": the error lines of every file, each with the time it (or the record it belongs to) states.
  router.get('/api/log-errors', ({ query }) => {
    const since = Number(query.get('since'));
    if (!query.get('since') || !Number.isFinite(since)) return err(400, 'invalid_request', 'since: unix seconds, required');
    const ids = (query.get('ids') ?? '').split(',').filter(Boolean);
    const timeOf = (text: string): number | null => {
      const m = /"time":"([^"]+)"/.exec(text) ?? /^\[moonpie ([^\]]+)\]/.exec(text) ?? /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})/.exec(text);
      const t = m ? Date.parse(m[1]!.includes('T') ? m[1]! : `${m[1]!.replace(' ', 'T')}Z`) : NaN;
      return Number.isFinite(t) ? t / 1000 : null;
    };
    const matches: LogErrors['matches'] = [];
    let undated = 0;
    for (const [id, lines] of contents) {
      if (ids.length && !ids.includes(id)) continue;
      let time: number | null = null;
      for (const line of lines) {
        time = timeOf(line.text) ?? time;
        if (line.level !== 'error') continue;
        if (time === null) undated += 1;
        else if (time >= since) matches.push({ ...line, log_id: id, rotation: 0, time });
      }
    }
    matches.sort((a, b) => a.time - b.time);
    const body: LogErrors = { since, matches, truncated: false, files_read: contents.size, files_skipped: 0, undated, scanned_bytes: 64_000 };
    return json(body);
  });

  router.get('/api/logs/jobs/:id', ({ params }) => {
    const id = params.id ?? '';
    const lines = seed('worker-image-gpu2').slice(-7, -1);
    const body: JobLogExcerpt = { job_id: id, log_id: 'worker-image-gpu2', lines, captured_at: Date.now() / 1000 - 120, source: 'stored' };
    return json(body);
  });

  router.get('/api/logs/:id', ({ params, query }) => {
    const id = params.id ?? '';
    const all = contents.get(id);
    if (!all) return err(404, 'not_found', 'no such log');
    const level = levelOf(query.get('level'));
    if (level === 'bad') return err(400, 'invalid_request', `level must be one of ${LOG_LEVELS.join(', ')}`);
    const keep = (line: LogLine): boolean => !level || RANK[line.level] >= RANK[level];
    const q = query.get('q');
    if (q) {
      const matches = all.filter((line) => keep(line) && line.text.toLowerCase().includes(q.toLowerCase())).map((line) => ({ ...line, rotation: 0 }));
      const body: LogSearch = { id, query: q, matches, truncated: false, scanned_bytes: all.reduce((n, line) => n + line.text.length + 1, 0) };
      return json(body);
    }
    const since = query.get('since');
    if (since !== null) grow(id);
    const from = since !== null ? Math.min(Number(since) || 0, all.length) : 0;
    const lines = all.slice(from).filter(keep);
    // The mock's offsets count lines, not bytes; the page only passes them back.
    const body: LogTail = { id, rotation: 0, size: all.length, offset: all.length, reset: false, truncated: false, lines: since !== null ? lines : lines.slice(-Number(query.get('lines') ?? 500)) };
    return json(body);
  });
}

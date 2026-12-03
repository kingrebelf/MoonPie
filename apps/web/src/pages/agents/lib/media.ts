/**
 * Media tools in a session transcript: `tool_call_finished.meta.media` (what a media tool saved into the project)
 * and `tool_call_progress.data` (its progress). Both are read defensively: older servers send neither, and the
 * transcript may carry a stored copy.
 */
import type { MediaFile, MediaProgressData, MediaResultMeta } from '@moonpie/shared';

type Dict = Record<string, unknown>;
const isDict = (v: unknown): v is Dict => typeof v === 'object' && v !== null && !Array.isArray(v);
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

const KINDS = new Set(['image', 'cutout', '3d', 'sound', 'speech', 'video']);
const ROLES = new Set(['main', 'glb', 'poster', 'thumb', 'export']);

function fileOf(v: unknown): MediaFile | null {
  if (!isDict(v)) return null;
  const path = str(v['path']);
  if (!path) return null;
  const role = str(v['role']) ?? 'main';
  const f: MediaFile = {
    path: path.replace(/^\/+/, ''),
    abs_path: str(v['abs_path']) ?? path,
    mime: str(v['mime']) ?? 'application/octet-stream',
    bytes: num(v['bytes']) ?? 0,
    role: (ROLES.has(role) ? role : 'main') as MediaFile['role'],
  };
  const width = num(v['width']);
  const height = num(v['height']);
  const duration = num(v['duration']);
  const job = str(v['job_id']);
  if (width !== undefined) f.width = width;
  if (height !== undefined) f.height = height;
  if (duration !== undefined) f.duration = duration;
  if (job) f.job_id = job;
  return f;
}

/** `meta.media` of a finished media tool, or null. */
export function mediaResultOf(v: unknown): MediaResultMeta | null {
  if (!isDict(v)) return null;
  const kind = str(v['kind']);
  if (!kind || !KINDS.has(kind) || !Array.isArray(v['files'])) return null;
  const files = v['files'].map(fileOf).filter((f): f is MediaFile => f !== null);
  const m: MediaResultMeta = {
    kind: kind as MediaResultMeta['kind'],
    tool: (str(v['tool']) ?? 'generate_image') as MediaResultMeta['tool'],
    settings: isDict(v['settings']) ? v['settings'] : {},
    job_ids: Array.isArray(v['job_ids']) ? v['job_ids'].filter((j): j is string => typeof j === 'string') : [],
    files,
  };
  const prompt = str(v['prompt']);
  if (prompt) m.prompt = prompt;
  if (isDict(v['metadata'])) m.metadata = v['metadata'];
  const elapsed = num(v['elapsed_s']);
  if (elapsed !== undefined) m.elapsed_s = elapsed;
  return m;
}

/** `data` of a `tool_call_progress` event when it is a media progress, else null. */
export function mediaProgressOf(v: unknown): MediaProgressData | null {
  if (!isDict(v) || v['type'] !== 'media_progress') return null;
  const d: MediaProgressData = {
    type: 'media_progress',
    tool: (str(v['tool']) ?? 'generate_image') as MediaProgressData['tool'],
    stage: str(v['stage']) ?? 'running',
    message: str(v['message']) ?? '',
  };
  const job = str(v['job_id']);
  if (job) d.job_id = job;
  const progress = num(v['progress']);
  if (progress !== undefined) d.progress = progress;
  if (v['queue_position'] === null) d.queue_position = null;
  else {
    const q = num(v['queue_position']);
    if (q !== undefined) d.queue_position = q;
  }
  const eta = num(v['eta_s']);
  if (eta !== undefined) d.eta_s = eta;
  const index = num(v['index']);
  const count = num(v['count']);
  if (index !== undefined) d.index = index;
  if (count !== undefined) d.count = count;
  return d;
}

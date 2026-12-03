import { copyFileSync, existsSync, linkSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Database, Row } from '../db/database.js';
import { isRecord } from '../util/misc.js';
import { KIND_DIR } from './jobs.js';

/**
 * Registers what the legacy stack (`ai3d`) generated as Moon-Pie jobs, so the Studio galleries are not empty after
 * cutover: the image library, 3D assets, sounds and videos under `<root>/{images,3d,sound,video}`, and the avatar's
 * looks, voices and presets.
 *
 * Rules:
 *  - legacy files are never moved, changed or deleted. Each one is hard-linked into the job's own directory
 *    (`outputs/<kind>/<job id>/<fixed name>`); across file systems, where a hard link is impossible, it is
 *    referenced in place by a symbolic link (`symlinked` in the report: workers then need the legacy root among
 *    their read roots to post-process those files);
 *  - ids are derived from the legacy UUIDs (`img_<32 hex>`), so the import can be repeated: what is already there is
 *    skipped, and parent / reference / clip links between items survive;
 *  - original timestamps, names, favourites, prompts, seeds and every other stored field are kept;
 *  - everything belongs to one owner (a user or an API key), who then sees it like their own work. No usage events
 *    are written and imported jobs carry no start time, so the monitor's generation time is not counted twice (the
 *    legacy usage log is imported separately).
 */

export interface ImportOptions {
  /** The legacy outputs directory (holds `images`, `3d`, `sound`, `video`). */
  root: string;
  /** The legacy avatar data directory (holds `looks`, `voices`, `presets.json`), or null to skip the avatar. */
  avatarData: string | null;
  /** False: only count. Nothing is written anywhere. */
  apply: boolean;
  /** Who the imported items belong to. Required with `apply`. */
  owner: { userId?: string | null; keyId?: string | null } | null;
  /** `auto`: hard link, else symbolic link. */
  link?: 'auto' | 'hard' | 'symlink';
  kinds?: ('images' | '3d' | 'sound' | 'video' | 'avatar')[];
}

export interface KindReport {
  /** Legacy records found (metadata files, or pictures for the image library). */
  found: number;
  /** Of those, how many can be (or were) registered. */
  importable: number;
  imported: number;
  /** Already registered by an earlier import. */
  existing: number;
  /** Records by final state. */
  succeeded: number;
  failed: number;
  /** Why records were left out, with counts. */
  skipped: Record<string, number>;
  files: number;
  bytes: number;
  hardlinked: number;
  symlinked: number;
}

export interface ImportReport {
  apply: boolean;
  root: string;
  images: KindReport;
  '3d': KindReport & { bakes: number };
  sound: KindReport;
  video: KindReport;
  avatar: { looks: number; builtin_looks: number; prepared_looks: number; voices: number; presets: number; imported: number; existing: number; files: number; bytes: number; hardlinked: number; symlinked: number } | null;
  /** Things worth a look (unreadable metadata, pictures without a record, ...). */
  notes: string[];
}

export interface ImportContext {
  db: Database;
  paths: { outputs: string };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const emptyReport = (): KindReport => ({ found: 0, importable: 0, imported: 0, existing: 0, succeeded: 0, failed: 0, skipped: {}, files: 0, bytes: 0, hardlinked: 0, symlinked: 0 });
const PREFIX = { images: 'img_', '3d': 'a3d_', sound: 'snd_', video: 'vid_' } as const;

/** The Moon-Pie id of a legacy UUID: stable, so links between items and repeated imports work. */
export function legacyJobId(kind: keyof typeof PREFIX, uuid: string): string {
  return `${PREFIX[kind]}${uuid.replace(/-/g, '')}`;
}

function readJson(file: string): Record<string, unknown> | null {
  try {
    const value = JSON.parse(readFileSync(file, 'utf8')) as unknown;
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

function listing(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

function size(file: string): number | null {
  try {
    const stat = statSync(file);
    return stat.isFile() ? stat.size : null;
  } catch {
    return null;
  }
}

const num = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null);
const skip = (report: KindReport, reason: string): void => void (report.skipped[reason] = (report.skipped[reason] ?? 0) + 1);

interface PlannedFile {
  /** Legacy file. */
  from: string;
  /** Name inside the job directory. */
  name: string;
  kind?: string;
}

interface PlannedJob {
  id: string;
  kind: 'image' | '3d' | 'sound' | 'video';
  model: string;
  state: 'succeeded' | 'failed';
  createdAt: number;
  finishedAt: number | null;
  gpu: number | null;
  error: string | null;
  op: string;
  public: Record<string, unknown>;
  meta: Record<string, unknown>;
  result: Record<string, unknown>;
  files: PlannedFile[];
  /** Outputs in `jobs.outputs` order (names of `files` that are results, not inputs). */
  outputs: string[];
}

class Importer {
  private readonly mode: 'auto' | 'hard' | 'symlink';

  constructor(
    private readonly ctx: ImportContext,
    private readonly options: ImportOptions,
    private readonly report: ImportReport,
  ) {
    this.mode = options.link ?? 'auto';
  }

  private exists(id: string): boolean {
    return this.ctx.db.get<Row>('SELECT id FROM jobs WHERE id = ?', id) !== undefined;
  }

  /** Put a legacy file at `target` without copying its content. Returns how. */
  private place(from: string, target: string, counter: { hardlinked: number; symlinked: number }): void {
    mkdirSync(dirname(target), { recursive: true });
    if (existsSync(target)) return;
    if (this.mode !== 'symlink') {
      try {
        linkSync(from, target);
        counter.hardlinked += 1;
        return;
      } catch (error) {
        if (this.mode === 'hard') throw error;
      }
    }
    symlinkSync(from, target);
    counter.symlinked += 1;
  }

  private write(job: PlannedJob, report: KindReport): void {
    report.importable += 1;
    report[job.state] += 1;
    const files = job.files.map((file) => ({ ...file, bytes: size(file.from) })).filter((file): file is PlannedFile & { bytes: number } => file.bytes !== null);
    report.files += files.length;
    report.bytes += files.reduce((sum, file) => sum + file.bytes, 0);
    if (this.exists(job.id)) {
      report.existing += 1;
      return;
    }
    if (!this.options.apply) return;
    const dir = join(this.ctx.paths.outputs, KIND_DIR[job.kind], job.id);
    for (const file of files) this.place(file.from, join(dir, file.name), report);
    mkdirSync(dir, { recursive: true });
    const outputs = job.outputs.filter((name) => files.some((file) => file.name === name));
    const params = {
      op: job.op,
      spec: {},
      public: job.public,
      meta: { ...job.meta, imported: { source: 'ai3d', at: Date.now() / 1000 } },
      lease: true,
      attempts: 1,
      files: files.filter((file) => outputs.includes(file.name)).map((file) => ({ name: file.name, kind: file.kind, bytes: file.bytes })),
      result: job.result,
    };
    this.ctx.db.run(
      'INSERT INTO jobs (id, kind, model, state, class, key_id, user_id, progress, message, params, outputs, error_code, error_message, gpu, created_at, started_at, finished_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      job.id,
      job.kind,
      job.model,
      job.state,
      'standard',
      this.options.owner?.keyId ?? null,
      this.options.owner?.keyId ? null : (this.options.owner?.userId ?? null),
      job.state === 'succeeded' ? 1 : 0,
      job.state === 'succeeded' ? 'complete' : 'failed',
      JSON.stringify(params),
      JSON.stringify(outputs),
      job.state === 'failed' ? 'failed' : null,
      job.state === 'failed' ? (job.error ?? 'failed') : null,
      job.gpu,
      job.createdAt,
      // No start time: the monitor sums `finished_at - started_at` as generation time, and that history is imported
      // with the legacy usage log. The duration is kept in `result.elapsed_seconds`.
      null,
      job.finishedAt ?? job.createdAt,
    );
    report.imported += 1;
  }

  private timing(meta: Record<string, unknown>, fallback: number): { createdAt: number; finishedAt: number | null } {
    const createdAt = num(meta.created_at) ?? fallback;
    return { createdAt, finishedAt: num(meta.finished_at) ?? (num(meta.elapsed_seconds) !== null && num(meta.started_at) !== null ? (num(meta.started_at) as number) + (num(meta.elapsed_seconds) as number) : null) };
  }

  private state(meta: Record<string, unknown>, hasResult: boolean): { state: 'succeeded' | 'failed'; error: string | null } {
    const status = String(meta.status ?? 'succeeded');
    if (status === 'succeeded' && hasResult) return { state: 'succeeded', error: null };
    if (status === 'succeeded') return { state: 'failed', error: 'The result file of this job is gone' };
    if (status === 'failed') return { state: 'failed', error: typeof meta.error === 'string' && meta.error ? meta.error : 'failed' };
    return { state: 'failed', error: 'The service restarted before this finished' };
  }

  // ---- images: <root>/images/<uuid>.png + .cache/.<uuid>.json (flux_api.py) ------------------------------------

  images(): void {
    const report = this.report.images;
    const dir = join(this.options.root, 'images');
    const names = listing(dir);
    const pictures = new Set(names.filter((name) => name.endsWith('.png') && UUID.test(name.slice(0, -4))).map((name) => name.slice(0, -4)));
    const records = listing(join(dir, '.cache')).filter((name) => /^\.[0-9a-f-]{36}\.json$/.test(name)).map((name) => name.slice(1, -5));
    let orphans = 0;
    for (const uuid of records) if (!pictures.has(uuid)) orphans += 1;
    if (orphans) this.report.notes.push(`images: ${orphans} metadata records have no picture any more (deleted from the library); they are not imported`);
    report.found = pictures.size;
    for (const uuid of [...pictures].sort()) {
      const file = join(dir, `${uuid}.png`);
      const stat = statSync(file);
      // A picture without a record is listed by the legacy library as kind "legacy" with its file time.
      const meta = readJson(join(dir, '.cache', `.${uuid}.json`)) ?? { id: uuid, kind: 'legacy', created_at: stat.mtimeMs / 1000, prompt: null };
      const { createdAt, finishedAt } = this.timing(meta, stat.mtimeMs / 1000);
      const references = Array.isArray(meta.reference_ids) ? meta.reference_ids.filter((id): id is string => typeof id === 'string' && UUID.test(id)).map((id) => legacyJobId('images', id)) : [];
      this.write(
        {
          id: legacyJobId('images', uuid),
          kind: 'image',
          model: 'image',
          state: 'succeeded',
          error: null,
          createdAt,
          finishedAt,
          gpu: num(meta.assigned_gpu),
          op: 'generate',
          public: { prompt: meta.prompt ?? null, width: meta.width ?? null, height: meta.height ?? null, seed: meta.seed ?? null, steps: meta.steps ?? null, references: meta.references ?? 0, reference_ids: references },
          meta: {
            name: meta.name ?? null,
            favorite: meta.favorite === true,
            parent_id: typeof meta.parent_id === 'string' && UUID.test(meta.parent_id) ? legacyJobId('images', meta.parent_id) : null,
            kind: meta.kind ?? 'generate',
            ...(meta.has_alpha !== undefined ? { has_alpha: meta.has_alpha === true } : {}),
            legacy_id: uuid,
            logical_op: 'generate',
          },
          result: { width: meta.width ?? null, height: meta.height ?? null, seed: meta.seed ?? null, peak_allocated_gib: meta.peak_allocated_gib ?? null, elapsed_seconds: meta.elapsed_seconds ?? null, model: meta.model ?? null },
          files: [{ from: file, name: 'image.png', kind: 'image' }],
          outputs: ['image.png'],
        },
        report,
      );
    }
  }

  // ---- 3D: <root>/3d/<uuid>.json + .npz, .t2vox.pt, .in<i>.png, .thumb.jpg, .parts.npz, .pbr-*.glb (studio_api.py) --

  assets(): void {
    const report = this.report['3d'];
    const dir = join(this.options.root, '3d');
    const names = listing(dir);
    const byId = new Map<string, string[]>();
    for (const name of names) {
      const uuid = name.slice(0, 36);
      if (UUID.test(uuid)) byId.set(uuid, [...(byId.get(uuid) ?? []), name.slice(36)]);
    }
    let meshOnly = 0;
    for (const [uuid, suffixes] of [...byId.entries()].sort(([a], [b]) => (a < b ? -1 : 1))) {
      if (!suffixes.includes('.json')) {
        // The Studio hid a mesh without a record (a leftover of the retired TRELLIS v1 service).
        if (suffixes.includes('.npz')) meshOnly += 1;
        continue;
      }
      report.found += 1;
      const meta = readJson(join(dir, `${uuid}.json`));
      if (!meta) {
        skip(report, 'unreadable metadata');
        continue;
      }
      const hasMesh = suffixes.includes('.npz');
      const { state, error } = this.state(meta, hasMesh);
      const { createdAt, finishedAt } = this.timing(meta, statSync(join(dir, `${uuid}.json`)).mtimeMs / 1000);
      const files: PlannedFile[] = [];
      const outputs: string[] = [];
      const add = (suffix: string, name: string, kind: string, output = true): void => {
        if (!suffixes.includes(suffix)) return;
        files.push({ from: join(dir, `${uuid}${suffix}`), name, kind });
        if (output) outputs.push(name);
      };
      add('.npz', 'mesh.npz', 'mesh');
      add('.t2vox.pt', 'voxels.t2vox.pt', 'voxels');
      for (const suffix of suffixes.filter((entry) => /^\.in\d+\.png$/.test(entry)).sort()) add(suffix, suffix.slice(1), 'input');
      add('.gaussian.ply', 'gaussian.ply', 'gaussian');
      add('.thumb.jpg', 'thumb.jpg', 'thumb', false);
      add('.parts.npz', 'parts.npz', 'parts', false);
      const id = legacyJobId('3d', uuid);
      this.write(
        {
          id,
          kind: '3d',
          model: '3d',
          state,
          error,
          createdAt,
          finishedAt,
          gpu: num(meta.assigned_gpu),
          op: meta.engine === 'pixal3d' ? 'generate_pixal' : 'generate',
          public: { engine: meta.engine ?? 'trellis2', seed: meta.seed ?? null, mode: meta.mode ?? 'stochastic', params: isRecord(meta.params) ? meta.params : {}, gaussian: meta.gaussian === true, resolution: meta.resolution ?? null, smooth_shading: meta.smooth_shading === true, inputs: meta.inputs ?? 1 },
          meta: { name: meta.name ?? null, legacy_id: uuid, logical_op: meta.engine === 'pixal3d' ? 'generate_pixal' : 'generate' },
          result: { faces: meta.faces ?? null, peak_allocated_gib: meta.peak_allocated_gib ?? null, elapsed_seconds: meta.elapsed_seconds ?? null, resolution: meta.resolution ?? null },
          files,
          outputs,
        },
        report,
      );
      // Cached PBR bakes become the hidden bake jobs the Studio looks for, so opening an imported asset does not
      // bake again (`pbr-<faces>-<size>-<remesh>.glb`; only remeshed bakes are the ones the Studio asks for).
      if (state !== 'succeeded') continue;
      for (const suffix of suffixes) {
        const match = /^\.pbr-(\d+)-(\d+)-1\.glb$/.exec(suffix);
        if (!match) continue;
        const from = join(dir, `${uuid}${suffix}`);
        const bakeId = `a3d_${uuid.replace(/-/g, '').slice(0, 22)}b${match[1]}x${match[2]}`.slice(0, 44);
        const bytes = size(from);
        if (bytes === null) continue;
        this.report['3d'].bakes += 1;
        report.files += 1;
        report.bytes += bytes;
        if (!this.options.apply || this.exists(bakeId)) continue;
        const name = `pbr-${match[1]}-${match[2]}-1.glb`;
        this.place(from, join(this.ctx.paths.outputs, KIND_DIR['3d'], bakeId, name), report);
        const params = { op: 'bake', spec: {}, public: {}, meta: { parent_id: id, hidden: true, keep: true, cache_key: `pbr-${match[1]}-${match[2]}-1`, logical_op: 'bake', imported: { source: 'ai3d' } }, lease: true, attempts: 1, files: [{ name, kind: 'model', bytes }], result: { cached: true, target_faces: Number(match[1]), texture_size: Number(match[2]) } };
        const at = statSync(from).mtimeMs / 1000;
        this.ctx.db.run(
          "INSERT INTO jobs (id, kind, model, state, class, key_id, user_id, progress, message, params, outputs, created_at, finished_at) VALUES (?,?,?,'succeeded','batch',?,?,1,'complete',?,?,?,?)",
          bakeId,
          '3d',
          '3d',
          this.options.owner?.keyId ?? null,
          this.options.owner?.keyId ? null : (this.options.owner?.userId ?? null),
          JSON.stringify(params),
          JSON.stringify([name]),
          at,
          at,
        );
      }
    }
    if (meshOnly) this.report.notes.push(`3d: ${meshOnly} meshes have no Studio record (the legacy Studio hid them too); they are not imported`);
  }

  // ---- sound: <root>/sound/<uuid>.json + .wav (sfx_api.py) -----------------------------------------------------

  sounds(): void {
    const report = this.report.sound;
    const dir = join(this.options.root, 'sound');
    for (const name of listing(dir).filter((entry) => entry.endsWith('.json') && UUID.test(entry.slice(0, -5))).sort()) {
      const uuid = name.slice(0, -5);
      report.found += 1;
      const meta = readJson(join(dir, name));
      if (!meta) {
        skip(report, 'unreadable metadata');
        continue;
      }
      const wav = join(dir, `${uuid}.wav`);
      const { state, error } = this.state(meta, size(wav) !== null);
      const { createdAt, finishedAt } = this.timing(meta, statSync(join(dir, name)).mtimeMs / 1000);
      const engine = meta.engine === 'sa3' ? 'sa3' : 'moss';
      const clipOf = typeof meta.clip_of === 'string' && UUID.test(meta.clip_of) ? legacyJobId('sound', meta.clip_of) : null;
      this.write(
        {
          id: legacyJobId('sound', uuid),
          kind: 'sound',
          model: engine === 'sa3' ? 'sound-sa3' : 'sound',
          state,
          error,
          createdAt,
          finishedAt,
          gpu: num(meta.assigned_gpu),
          op: clipOf ? 'clip' : 'generate',
          public: { prompt: meta.prompt ?? null, engine, seconds: meta.seconds ?? null, seed: meta.seed ?? null, steps: meta.steps ?? null, cfg_scale: meta.cfg_scale ?? null, negative_prompt: meta.negative_prompt ?? '', normalize: meta.normalize ?? true, window_seconds: meta.window_seconds ?? null },
          meta: { name: meta.name ?? null, legacy_id: uuid, logical_op: clipOf ? 'clip' : 'generate', ...(clipOf ? { parent_id: clipOf, clip: isRecord(meta.clip) ? meta.clip : {} } : {}) },
          result: { sample_rate: meta.sample_rate ?? null, duration: meta.duration ?? null, ...(meta.channels !== undefined ? { channels: meta.channels } : {}), elapsed_seconds: meta.elapsed_seconds ?? null, seed: meta.seed ?? null },
          files: [{ from: wav, name: 'audio.wav', kind: 'audio' }],
          outputs: ['audio.wav'],
        },
        report,
      );
    }
  }

  // ---- video: <root>/video/<uuid>.json + .mp4, .poster.jpg, .last.png, inputs/<uuid>/*.png (video_api.py) ---------

  videos(): void {
    const report = this.report.video;
    const dir = join(this.options.root, 'video');
    for (const name of listing(dir).filter((entry) => entry.endsWith('.json') && UUID.test(entry.slice(0, -5))).sort()) {
      const uuid = name.slice(0, -5);
      report.found += 1;
      const meta = readJson(join(dir, name));
      if (!meta) {
        skip(report, 'unreadable metadata');
        continue;
      }
      const mp4 = join(dir, `${uuid}.mp4`);
      const { state, error } = this.state(meta, size(mp4) !== null);
      const { createdAt, finishedAt } = this.timing(meta, statSync(join(dir, name)).mtimeMs / 1000);
      const files: PlannedFile[] = [
        { from: mp4, name: 'video.mp4', kind: 'video' },
        { from: join(dir, `${uuid}.poster.jpg`), name: 'poster.jpg', kind: 'poster' },
        { from: join(dir, `${uuid}.last.png`), name: 'last.png', kind: 'last_frame' },
      ];
      const inputs: Record<string, unknown>[] = [];
      const base = (path: unknown): string | null => (typeof path === 'string' && /^(keyframe|reference)-\d+(-[a-z]+)?\.png$/.test(path.split('/').pop() ?? '') ? (path.split('/').pop() as string) : null);
      if (isRecord(meta.keyframes)) {
        for (const [frame, path] of Object.entries(meta.keyframes)) {
          const file = base(path);
          if (!file) continue;
          inputs.push({ kind: 'keyframe', frame: Number(frame), name: file });
          files.push({ from: join(dir, 'inputs', uuid, file), name: `inputs/${file}`, kind: 'input' });
        }
      }
      if (Array.isArray(meta.references)) {
        for (const reference of meta.references) {
          const file = isRecord(reference) ? base(reference.path) : null;
          if (!file || !isRecord(reference)) continue;
          inputs.push({ kind: String(reference.role ?? 'subject'), name: file });
          files.push({ from: join(dir, 'inputs', uuid, file), name: `inputs/${file}`, kind: 'input' });
        }
      }
      // The legacy cancel left `failed` with stage `cancelled`; it stays a failure with the legacy error text.
      this.write(
        {
          id: legacyJobId('video', uuid),
          kind: 'video',
          model: 'video',
          state,
          error,
          createdAt,
          finishedAt,
          gpu: num(meta.assigned_gpu),
          op: 'generate',
          public: {
            prompt: meta.prompt ?? null,
            negative_prompt: meta.negative_prompt ?? '',
            mode: meta.mode ?? 'text',
            width: meta.width ?? null,
            height: meta.height ?? null,
            aspect: meta.aspect ?? null,
            resolution: meta.resolution ?? null,
            num_frames: meta.num_frames ?? null,
            fps: meta.fps ?? 16,
            seconds: meta.seconds ?? null,
            quality: meta.quality ?? null,
            steps: meta.steps ?? null,
            guidance: meta.guidance ?? null,
            conditioning_scale: meta.conditioning_scale ?? null,
            seed: meta.seed ?? null,
            inputs,
          },
          meta: { name: meta.name ?? null, legacy_id: uuid, logical_op: 'generate' },
          result: { frames: meta.frames ?? null, duration: meta.duration ?? null, elapsed_seconds: meta.elapsed_seconds ?? null, peak_vram_mib: meta.peak_vram_mib ?? null, total_seconds: meta.total_seconds ?? null, seed: meta.seed ?? null },
          files,
          outputs: ['video.mp4', 'poster.jpg', 'last.png', ...files.filter((file) => file.kind === 'input').map((file) => file.name)],
        },
        report,
      );
    }
  }

  // ---- avatar: looks/<id>/, voices/<id>.{wav,json}, presets.json, kokoro-voices.json (avatar_api.py) -----------------

  private tree(dir: string, prefix = ''): string[] {
    const out: string[] = [];
    for (const name of listing(dir)) {
      const path = join(dir, name);
      let stat;
      try {
        stat = statSync(path);
      } catch {
        continue;
      }
      if (stat.isDirectory()) out.push(...this.tree(path, `${prefix}${name}/`));
      else if (stat.isFile() && !name.endsWith('.tmp') && !name.endsWith('.upload')) out.push(`${prefix}${name}`);
    }
    return out;
  }

  avatar(): void {
    const report = this.report.avatar;
    const data = this.options.avatarData;
    if (!report || !data) return;
    const target = join(this.ctx.paths.outputs, 'avatar');
    const owner = this.options.owner?.keyId ? `key:${this.options.owner.keyId}` : this.options.owner?.userId ? `user:${this.options.owner.userId}` : null;
    for (const look of listing(join(data, 'looks')).sort()) {
      const meta = readJson(join(data, 'looks', look, 'look.json'));
      if (!meta || !/^[a-z0-9][a-z0-9-]{0,40}$/.test(look)) continue;
      report.looks += 1;
      if (meta.builtin) report.builtin_looks += 1;
      if (existsSync(join(data, 'looks', look, 'prepared', 'neutral', 'meta.json'))) report.prepared_looks += 1;
      const files = this.tree(join(data, 'looks', look)).filter((name) => name !== 'look.json');
      report.files += files.length + 1;
      for (const name of files) report.bytes += size(join(data, 'looks', look, name)) ?? 0;
      if (existsSync(join(target, 'looks', look, 'look.json'))) {
        report.existing += 1;
        continue;
      }
      if (!this.options.apply) continue;
      // The prepared material is linked file by file: a later prepare replaces `prepared/<variant>` in the new
      // tree and never writes into the legacy one.
      for (const name of files) this.place(join(data, 'looks', look, name), join(target, 'looks', look, name), report);
      mkdirSync(join(target, 'looks', look), { recursive: true });
      // `look.json` is written, not linked: a look somebody uploaded gets its owner; built-in looks stay shared.
      writeFileSync(join(target, 'looks', look, 'look.json'), JSON.stringify({ ...meta, ...(meta.builtin || !owner ? {} : { owner }) }), { mode: 0o640 });
      report.imported += 1;
    }
    for (const name of listing(join(data, 'voices')).filter((entry) => /^v[0-9a-f]{8}\.json$/.test(entry)).sort()) {
      const id = name.slice(0, -5);
      const row = readJson(join(data, 'voices', name));
      const wav = join(data, 'voices', `${id}.wav`);
      if (!row || size(wav) === null) continue;
      report.voices += 1;
      report.files += 2;
      report.bytes += size(wav) ?? 0;
      if (existsSync(join(target, 'voices', name))) {
        report.existing += 1;
        continue;
      }
      if (!this.options.apply) continue;
      this.place(wav, join(target, 'voices', `${id}.wav`), report);
      writeFileSync(join(target, 'voices', name), JSON.stringify({ ...row, ...(owner ? { owner } : {}) }), { mode: 0o640 });
      report.imported += 1;
    }
    let presets: unknown = [];
    try {
      presets = JSON.parse(readFileSync(join(data, 'presets.json'), 'utf8')) as unknown;
    } catch {
      presets = [];
    }
    const rows = Array.isArray(presets) ? presets.filter(isRecord) : [];
    report.presets = rows.length;
    if (this.options.apply && rows.length) {
      const file = join(target, 'presets.json');
      let current: Record<string, unknown>[] = [];
      try {
        const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown;
        current = Array.isArray(parsed) ? parsed.filter(isRecord) : [];
      } catch {
        current = [];
      }
      const known = new Set(current.map((row) => row.id));
      const added = rows.filter((row) => !known.has(row.id)).map((row) => ({ ...row, ...(owner ? { owner } : {}) }));
      report.existing += rows.length - added.length;
      report.imported += added.length;
      if (added.length) {
        mkdirSync(target, { recursive: true });
        writeFileSync(file, JSON.stringify([...current, ...added], null, 1), { mode: 0o640 });
      }
    }
    // The cached Kokoro voice list (shown while the avatar is off).
    const voices = join(data, 'kokoro-voices.json');
    if (this.options.apply && (size(voices) ?? 0) > 2 && !existsSync(join(target, 'kokoro-voices.json'))) {
      mkdirSync(target, { recursive: true });
      copyFileSync(voices, join(target, 'kokoro-voices.json'));
    }
  }
}

/** Count (dry run) or register (`apply`) the legacy output libraries. Synchronous; safe to repeat. */
export function importLegacyOutputs(ctx: ImportContext, options: ImportOptions): ImportReport {
  if (options.apply && !options.owner?.userId && !options.owner?.keyId) throw new Error('an owner (a user or an API key) is needed to import');
  const kinds = options.kinds ?? ['images', '3d', 'sound', 'video', 'avatar'];
  const report: ImportReport = {
    apply: options.apply,
    root: options.root,
    images: emptyReport(),
    '3d': { ...emptyReport(), bakes: 0 },
    sound: emptyReport(),
    video: emptyReport(),
    avatar: options.avatarData && kinds.includes('avatar') ? { looks: 0, builtin_looks: 0, prepared_looks: 0, voices: 0, presets: 0, imported: 0, existing: 0, files: 0, bytes: 0, hardlinked: 0, symlinked: 0 } : null,
    notes: [],
  };
  const importer = new Importer(ctx, options, report);
  const run = (): void => {
    if (kinds.includes('images')) importer.images();
    if (kinds.includes('3d')) importer.assets();
    if (kinds.includes('sound')) importer.sounds();
    if (kinds.includes('video')) importer.videos();
    if (kinds.includes('avatar')) importer.avatar();
  };
  if (options.apply) ctx.db.transaction(run);
  else run();
  for (const kind of ['images', '3d', 'sound', 'video'] as const) {
    if (!existsSync(join(options.root, kind))) report.notes.push(`${kind}: ${join(options.root, kind)} does not exist`);
    if (report[kind].symlinked) report.notes.push(`${kind}: ${report[kind].symlinked} files are on another file system and were linked symbolically; add ${options.root} to the workers' read roots (MOONPIE_WORKER_READ_ROOTS) so they can be post-processed`);
  }
  return report;
}

/** The report as the lines the CLI prints. */
export function formatImportReport(report: ImportReport): string {
  const mb = (bytes: number): string => `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  const lines: string[] = [`${report.apply ? 'Imported' : 'Dry run (nothing was written)'}: ${report.root}`, ''];
  for (const kind of ['images', '3d', 'sound', 'video'] as const) {
    const row = report[kind];
    const skipped = Object.entries(row.skipped).map(([reason, count]) => `${count} ${reason}`).join(', ');
    lines.push(
      `${kind.padEnd(7)} found ${row.found}, importable ${row.importable} (${row.succeeded} succeeded, ${row.failed} failed)${kind === '3d' ? `, ${report['3d'].bakes} cached PBR bakes` : ''}, ${row.files} files, ${mb(row.bytes)}` +
        `${row.existing ? `, ${row.existing} already imported` : ''}${report.apply ? `, ${row.imported} imported (${row.hardlinked} hard links, ${row.symlinked} symbolic links)` : ''}${skipped ? `; skipped: ${skipped}` : ''}`,
    );
  }
  if (report.avatar) {
    const avatar = report.avatar;
    lines.push(`avatar  ${avatar.looks} looks (${avatar.builtin_looks} built-in, ${avatar.prepared_looks} prepared), ${avatar.voices} voices, ${avatar.presets} presets, ${avatar.files} files, ${mb(avatar.bytes)}${avatar.existing ? `, ${avatar.existing} already imported` : ''}${report.apply ? `, ${avatar.imported} imported` : ''}`);
  }
  if (report.notes.length) lines.push('', ...report.notes.map((note) => `note: ${note}`));
  return `${lines.join('\n')}\n`;
}

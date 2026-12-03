import { readFileSync, statSync } from 'node:fs';
import { extname } from 'node:path';
import type { Principal } from '../auth/principal.js';
import { principalAllows } from '../auth/principal.js';
import type { AppContext } from '../context.js';
import type { GeneratorsExtension } from '../generators/index.js';
import type { JobRecord } from '../generators/jobs.js';
import { GeneratorsConfigSchema } from '../generators/files.js';
import { ApiError } from '../http/errors.js';
import type { OutboundFile } from './connector.js';
import type { MediaKind } from './router.js';

const MIME: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
  '.wav': 'audio/wav', '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg', '.opus': 'audio/ogg', '.flac': 'audio/flac', '.aac': 'audio/aac',
  '.mp4': 'video/mp4', '.webm': 'video/webm',
};

const SCOPE: Record<MediaKind, 'images' | 'sound' | 'video' | 'voice'> = { image: 'images', sound: 'sound', video: 'video', speech: 'voice' };
const WAIT_MS: Record<MediaKind, number> = { image: 10 * 60_000, sound: 10 * 60_000, video: 45 * 60_000, speech: 5 * 60_000 };
/** Chat platforms take files up to about 50 MB (Telegram bots) / 25 MB (Discord without boosts). */
const MAX_SEND_BYTES = 24 * 1024 * 1024;

/**
 * The media shortcuts (`/image`, `/sound`, `/video`, `/say`) and voice-note transcription, in process on the
 * generators' job system: queued, quota-checked and accounted to the identity's credential exactly like
 * `POST /v1/images/generations` and friends. When the generators module is not installed these say so.
 */
export class ChannelMedia {
  constructor(private readonly ctx: AppContext, private readonly generators: () => GeneratorsExtension | null) {}

  /** The job system, for modules that post finished results (recipes, Moonlight). */
  jobs(): import('../generators/index.js').JobService | null {
    return this.generators()?.jobs ?? null;
  }

  get installed(): boolean {
    const ext = this.generators();
    return Boolean(ext?.jobs && ext.api);
  }

  /** Kinds this credential may make here (the generators exist and the scope allows it). */
  kinds(principal: Principal, allowed: (scope: string) => boolean): MediaKind[] {
    if (!this.installed) return [];
    return (Object.keys(SCOPE) as MediaKind[]).filter((kind) => allowed(SCOPE[kind]) && principalAllows(principal, SCOPE[kind]));
  }

  scopeOf(kind: MediaKind): string {
    return SCOPE[kind];
  }

  private voiceModel(): string {
    const parsed = GeneratorsConfigSchema.safeParse(this.ctx.config.value.generators ?? {});
    return parsed.success ? parsed.data.voice_model : 'voice';
  }

  /** Make one picture / sound / video / speech and wait for it. */
  async make(principal: Principal, kind: MediaKind, prompt: string, signal?: AbortSignal): Promise<OutboundFile> {
    const ext = this.generators();
    if (!ext?.jobs || !ext.api) throw new ApiError(503, 'not_implemented', 'the generators are not installed on this server');
    const { jobs, api } = ext;
    if (principal.kind === 'key') this.ctx.limits.checkKey(principal.key);
    const caller = { principal, cls: 'interactive' as const };
    let record: JobRecord;
    let preferred: string[];
    switch (kind) {
      case 'image':
        record = api.gen.images(caller, { prompt, seed: null })[0] as JobRecord;
        preferred = ['image.png'];
        break;
      case 'sound':
        record = api.gen.sounds(caller, { prompt: prompt.slice(0, 600) })[0] as JobRecord;
        preferred = ['audio.wav', 'audio.mp3'];
        break;
      case 'video':
        record = api.gen.videos(caller, { prompt: prompt.slice(0, 2000) })[0] as JobRecord;
        preferred = ['video.mp4'];
        break;
      case 'speech':
        record = api.gen.speech(caller, { input: prompt.slice(0, 4096), response_format: 'mp3' }, this.voiceModel());
        preferred = ['speech.mp3'];
        break;
    }
    const cancel = (): void => void jobs.cancel(record.id).catch(() => undefined);
    signal?.addEventListener('abort', cancel, { once: true });
    try {
      const done = await jobs.wait(record.id, WAIT_MS[kind]);
      if (done.state !== 'succeeded') throw new ApiError(502, 'upstream_error', done.error?.message ?? `the ${kind} job ${done.state}`);
      let path: string | null = null;
      for (const name of [...preferred, ...done.outputs]) {
        path = jobs.file(done, name);
        if (path) break;
      }
      if (!path) throw new ApiError(502, 'upstream_error', `the ${kind} job finished without a file`);
      const size = statSync(path).size;
      if (size > MAX_SEND_BYTES) throw new ApiError(413, 'payload_too_large', `the ${kind} is ${Math.round(size / 1048576)} MiB, too large to send in a chat; it is in your library (job ${done.id})`);
      const name = path.split('/').pop() as string;
      const mime = MIME[extname(name).toLowerCase()] ?? 'application/octet-stream';
      const fileKind: OutboundFile['kind'] = kind === 'image' ? 'photo' : kind === 'video' ? 'video' : 'audio';
      return { kind: fileKind, name, mime, data: readFileSync(path), caption: oneCaption(kind, prompt, done.id) };
    } finally {
      signal?.removeEventListener('abort', cancel);
    }
  }

  /** Speech to text with the voice worker (`stt`); null when it is not installed. */
  async transcribe(principal: Principal, audio: Buffer, allowed: (scope: 'voice' | 'agents') => boolean = (scope) => principalAllows(principal, scope)): Promise<string | null> {
    const ext = this.generators();
    if (!ext?.jobs) return null;
    // `allowed` is the identity's own check (its link scopes AND the credential): a link narrowed to, say, images
    // does not spend speech-to-text GPU time (SEC-27).
    if (!allowed('voice') && !allowed('agents')) return null;
    const jobs = ext.jobs;
    const model = this.voiceModel();
    const record = jobs.submit({
      id: jobs.newId('voice'),
      kind: 'voice',
      model,
      op: 'stt',
      spec: { audio: { base64: audio.toString('base64') }, format: 'auto' },
      meta: { hidden: true, logical_op: 'stt' },
      principal,
      cls: 'interactive',
    });
    const done = await jobs.wait(record.id, 180_000);
    if (done.state !== 'succeeded') throw new ApiError(502, 'upstream_error', done.error?.message ?? 'the voice worker could not transcribe the note');
    const text = done.params.result.text;
    return typeof text === 'string' ? text.trim() : '';
  }
}

function oneCaption(kind: MediaKind, prompt: string, jobId: string): string {
  const what = { image: '🖼', sound: '🔊', video: '🎬', speech: '🗣' }[kind];
  const flat = prompt.replace(/\s+/g, ' ').trim();
  return `${what} ${flat.length > 180 ? `${flat.slice(0, 179)}…` : flat}\n\`${jobId}\``;
}

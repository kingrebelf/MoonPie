import { statSync } from 'node:fs';
import { join } from 'node:path';
import {
  MIX_BANDS,
  MIX_LIMITS,
  MIX_PRESETS,
  MIX_STEM_LABELS,
  MIX_STEM_NAMES,
  MixError,
  audibleStems,
  cleanMusicMix,
  defaultMix,
  panGains,
  type MixStemName,
  type MusicMix,
  type MusicMixView,
} from '@moonpie/shared';
import type { Principal } from '../auth/principal.js';
import { ApiError } from '../http/errors.js';
import { refuseInIncognito } from '../incognito.js';
import type { RouteContext } from '../http/registry.js';
import { isRecord } from '../util/misc.js';
import type { Api } from './api.js';
import { PREPARED_RESULT, type JobRecord } from './jobs.js';
import { ffmpeg } from './media.js';

/**
 * The stem mixer of a song (docs/MUSIC-MIXER.md): settings saved on the song (`meta.mix`, non-destructive), and "Save
 * mix" renders them into a new take: a `music` job derived from the song whose work the server does itself with ffmpeg
 * (a preparer, like narrations; no GPU, no worker). The take has the mixed `audio.wav` and the stems as set
 * (`vocals.wav`, `instrumental.wav`, ...), before the master limiter.
 */

export const MIX_PREPARER = 'music_mix';
const RENDERS_KEPT = 20;

const bad = (message: string, param?: string): ApiError => new ApiError(422, 'invalid_request', message, param ? { param } : {});

/** The song whose stems a mix uses: the song itself, or for a rendered mix the song it was mixed from. */
function sourceOf(api: Api, principal: Principal, record: JobRecord): JobRecord {
  const from = record.params.meta.mix_of;
  if (typeof from === 'string' && from) {
    const source = api.jobs.get(from);
    if (source && api.jobs.visible(principal, source)) return source;
  }
  return record;
}

export function stemsOf(api: Pick<Api, 'jobs'>, record: JobRecord): MixStemName[] {
  return MIX_STEM_NAMES.filter((name) => api.jobs.file(record, `${name}.wav`));
}

function mixOf(record: JobRecord, stems: MixStemName[]): { mix: MusicMix; saved: boolean } {
  const stored = record.params.meta.mix;
  if (isRecord(stored)) {
    try {
      return { mix: cleanMusicMix(stored, stems), saved: true };
    } catch {
      // The song lost a stem since: start again from the defaults.
    }
  }
  return { mix: defaultMix(stems), saved: false };
}

function songOf(api: Api, principal: Principal, rc: RouteContext): JobRecord {
  const id = (rc.req.params as { id?: string }).id ?? '';
  const record = api.jobs.require(principal, id, ['music'], 'Unknown song id');
  if (record.state !== 'succeeded') throw new ApiError(409, 'conflict', 'The song is not finished yet');
  return record;
}

export function mixView(api: Api, principal: Principal, record: JobRecord): MusicMixView {
  const source = sourceOf(api, principal, record);
  const stems = stemsOf(api, source);
  const { mix, saved } = mixOf(source, stems);
  const renders = (Array.isArray(source.params.meta.mix_renders) ? (source.params.meta.mix_renders as string[]) : [])
    .map((id) => api.jobs.get(id))
    .filter((job): job is JobRecord => !!job && api.jobs.visible(principal, job))
    .map((job) => ({ job_id: job.id, state: job.state, created_at: job.createdAt }))
    .reverse();
  return {
    job_id: record.id,
    source_job_id: source.id,
    stems: stems.map((name) => ({ name, label: MIX_STEM_LABELS[name], url: `/v1/jobs/${source.id}/files/${name}.wav` })),
    original_url: `/v1/jobs/${source.id}/files/audio.wav`,
    mix,
    saved,
    renders,
    presets: MIX_PRESETS,
    bands: MIX_BANDS,
    limits: MIX_LIMITS,
    needs: stems.length ? null : 'This song has no stems yet: split it into vocals and backing first (POST /v1/music/stems), then mix the split.',
  };
}

function parseMix(input: unknown, stems: MixStemName[]): MusicMix {
  try {
    return cleanMusicMix(input, stems);
  } catch (error) {
    if (error instanceof MixError) throw bad(error.message, error.param);
    throw error;
  }
}

/** The ffmpeg filter of one stem: level, the three bands, balance (the same numbers as the browser's preview). */
export function stemFilter(input: number, settings: MusicMix['stems'][MixStemName], rate: number): string {
  const s = settings ?? { gain_db: 0, pan: 0, eq: { low_db: 0, mid_db: 0, high_db: 0 }, mute: false, solo: false };
  const [left, right] = panGains(s.pan);
  return [
    `[${input}:a]aformat=sample_fmts=fltp:channel_layouts=stereo,aresample=${rate}`,
    `volume=${s.gain_db}dB`,
    `lowshelf=f=${MIX_BANDS.low.frequency}:g=${s.eq.low_db}`,
    `equalizer=f=${MIX_BANDS.mid.frequency}:t=q:w=${MIX_BANDS.mid.q}:g=${s.eq.mid_db}`,
    `highshelf=f=${MIX_BANDS.high.frequency}:g=${s.eq.high_db}`,
    `pan=stereo|c0=${left.toFixed(4)}*c0|c1=${right.toFixed(4)}*c1`,
  ].join(',');
}

/** The whole ffmpeg graph: each audible stem filtered and split in two (its own file, and the mix), summed, master level, limiter. */
export function mixGraph(mix: MusicMix, stems: MixStemName[], rate: number): { graph: string; outputs: { label: string; name: string }[] } {
  const playing = audibleStems(mix).filter((name) => stems.includes(name));
  const parts: string[] = [];
  const outputs: { label: string; name: string }[] = [];
  playing.forEach((name, i) => {
    parts.push(`${stemFilter(stems.indexOf(name), mix.stems[name], rate)},asplit=2[m${i}][o${i}]`);
    outputs.push({ label: `o${i}`, name: `${name}.wav` });
  });
  const master = [`volume=${mix.master_db}dB`, ...(mix.limiter ? ['alimiter=limit=0.891:attack=5:release=150:level=false'] : [])].join(',');
  const sum = playing.length === 1 ? `[m0]anull` : `${playing.map((_, i) => `[m${i}]`).join('')}amix=inputs=${playing.length}:normalize=0:dropout_transition=0`;
  parts.push(`${sum},${master}[mix]`);
  return { graph: parts.join(';'), outputs: [{ label: 'mix', name: 'audio.wav' }, ...outputs] };
}

export class MusicMixer {
  constructor(private readonly api: Api) {}

  view(rc: RouteContext, principal: Principal): MusicMixView {
    return mixView(this.api, principal, songOf(this.api, principal, rc));
  }

  /** `PUT /v1/music/{id}/mix`: keep the settings with the song (nothing is rendered). */
  save(rc: RouteContext, principal: Principal): MusicMixView {
    const record = songOf(this.api, principal, rc);
    const source = sourceOf(this.api, principal, record);
    const stems = stemsOf(this.api, source);
    if (!stems.length) throw new ApiError(409, 'conflict', 'This song has no stems to mix yet: split it first (POST /v1/music/stems)');
    const body = isRecord(rc.req.body) ? rc.req.body : {};
    const mix = parseMix(body.mix ?? body, stems);
    this.api.jobs.patchMeta(source, { mix });
    return mixView(this.api, principal, record);
  }

  /** `DELETE /v1/music/{id}/mix`: back to the original balance (rendered takes stay). */
  reset(rc: RouteContext, principal: Principal): MusicMixView {
    const record = songOf(this.api, principal, rc);
    const source = sourceOf(this.api, principal, record);
    this.api.jobs.patchMeta(source, { mix: null });
    return mixView(this.api, principal, record);
  }

  /** `POST /v1/music/{id}/mix/render`: save the settings (when sent) and render them into a new take. */
  render(rc: RouteContext, principal: Principal): JobRecord {
    refuseInIncognito(rc, 'A saved mix');
    const api = this.api;
    const record = songOf(api, principal, rc);
    const source = sourceOf(api, principal, record);
    const stems = stemsOf(api, source);
    if (!stems.length) throw new ApiError(409, 'conflict', 'This song has no stems to mix yet: split it first (POST /v1/music/stems)');
    const body = isRecord(rc.req.body) ? rc.req.body : {};
    const mix = body.mix !== undefined || body.stems !== undefined ? parseMix(body.mix ?? body, stems) : mixOf(source, stems).mix;
    if (!audibleStems(mix).filter((name) => stems.includes(name)).length) throw bad('Every stem is muted: nothing would be heard', 'mix.stems');
    api.jobs.patchMeta(source, { mix });
    const caller = api.caller(rc, principal);
    const pub = source.params.public;
    const songName = typeof source.params.meta.name === 'string' && source.params.meta.name ? source.params.meta.name : 'Song';
    const name = typeof body.name === 'string' && body.name.trim() ? body.name.trim().slice(0, 80) : `${songName} (mix)`.slice(0, 80);
    const commercial = source.params.meta.commercial_use === true || pub.commercial_use === true;
    const job = api.jobs.submit({
      id: api.jobs.newId('music'),
      kind: 'music',
      model: source.model,
      op: 'mix',
      spec: { source_job_id: source.id, mix: mix as unknown as Record<string, unknown> },
      public: {
        engine: 'mix', source_job_id: source.id, mix, stems,
        prompt: typeof pub.prompt === 'string' ? pub.prompt : '', lyrics: typeof pub.lyrics === 'string' ? pub.lyrics : '', instrumental: pub.instrumental === true,
        source_engine: pub.engine ?? null, license: pub.license ?? null, commercial_use: commercial,
      },
      meta: { prepare: { type: MIX_PREPARER }, logical_op: 'mix', name, favorite: false, parent_id: source.id, mix_of: source.id, commercial_use: commercial },
      principal: caller.principal,
      cls: caller.cls,
      lease: false,
      incognito: caller.incognito ?? null,
    });
    const renders = [...(Array.isArray(source.params.meta.mix_renders) ? (source.params.meta.mix_renders as string[]) : []), job.id].slice(-RENDERS_KEPT);
    api.jobs.patchMeta(source, { mix_renders: renders });
    return job;
  }

  /** The preparer of a mix take: ffmpeg renders it into the take's folder; the job then finishes without a worker. */
  async prepare(record: JobRecord): Promise<Record<string, unknown>> {
    const api = this.api;
    const sourceId = String(record.params.spec.source_job_id ?? '');
    const source = api.jobs.get(sourceId);
    if (!source || source.state !== 'succeeded') throw new ApiError(409, 'conflict', 'The song to mix is gone or not finished');
    const stems = stemsOf(api, source);
    const mix = cleanMusicMix(record.params.spec.mix, stems);
    const rate = typeof source.params.result.sample_rate === 'number' ? source.params.result.sample_rate : 48000;
    const { graph, outputs } = mixGraph(mix, stems, rate);
    const dir = api.jobs.dirOf(record);
    const args = ['-y', '-v', 'error', '-nostdin'];
    for (const name of stems) args.push('-f', 'wav', '-i', api.jobs.file(source, `${name}.wav`) as string);
    args.push('-filter_complex', graph);
    for (const out of outputs) args.push('-map', `[${out.label}]`, '-c:a', 'pcm_s24le', '-ar', String(rate), join(dir, out.name));
    api.jobs.progress(record.id, 0.2, 'mixing the stems');
    const result = await ffmpeg(args, { timeoutMs: 600_000 });
    if (result.code !== 0) throw new ApiError(500, 'internal_error', `The mix could not be rendered: ${result.stderr.slice(0, 300)}`);
    const files = outputs.map((out) => ({ name: out.name, kind: out.name === 'audio.wav' ? 'audio' : out.name.replace(/\.wav$/, ''), bytes: statSync(join(dir, out.name)).size, mime: 'audio/wav' }));
    const duration = typeof source.params.result.duration === 'number' ? source.params.result.duration : null;
    return { [PREPARED_RESULT]: { files, metadata: { engine: 'mix', sample_rate: rate, channels: 2, duration, stems: outputs.slice(1).map((o) => o.name), limiter: mix.limiter } } };
  }
}

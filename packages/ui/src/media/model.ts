/** Pure helpers of the media cards: which files to show, which follow-ups make sense, the words of progress. */
import type { ModelKind } from '../icons/KindBadge';
import type { MediaFile, MediaProgressData, MediaQuickAction, MediaResultKind, MediaResultMeta } from './types';

export const MEDIA_KIND_LABEL: Record<MediaResultKind, string> = {
  image: 'Image',
  cutout: 'Cutout',
  '3d': '3D model',
  sound: 'Sound',
  music: 'Song',
  speech: 'Speech',
  video: 'Video',
  render: 'Render',
};

/** The KindBadge tile of a result kind. */
export function badgeKind(kind: MediaResultKind): ModelKind {
  return kind === 'speech' ? 'voice' : kind;
}

const TOOL_KIND: Record<string, MediaResultKind> = {
  generate_image: 'image',
  edit_image: 'image',
  remove_background: 'cutout',
  upscale_image: 'image',
  image_to_3d: '3d',
  generate_sound: 'sound',
  generate_music: 'music',
  generate_speech: 'speech',
  generate_video: 'video',
  voice_swap: 'music',
  add_sound_to_video: 'video',
  render_scene: 'render',
};
/** The library voice a song was sung in (`generate_music` `singer_voice`, `voice_swap`), or null. */
export function singerOf(meta: Pick<MediaResultMeta, 'settings'>): string | null {
  const name = meta.settings?.['singer_voice_name'] ?? meta.settings?.['singer_voice'];
  return typeof name === 'string' && name.trim() ? name.trim() : null;
}

/** The result kind a media tool makes (`image` for unknown tools). */
export function toolKind(tool: string): MediaResultKind {
  return TOOL_KIND[tool] ?? 'image';
}

export const MEDIA_TOOL_LABEL: Record<string, string> = {
  list_media_capabilities: 'Media capabilities',
  generate_image: 'Generate image',
  edit_image: 'Edit image',
  remove_background: 'Remove background',
  upscale_image: 'Upscale image',
  image_to_3d: 'Image to 3D',
  generate_sound: 'Generate sound',
  generate_music: 'Generate music',
  generate_speech: 'Generate speech',
  generate_video: 'Generate video',
  list_voices: 'List voices',
  voice_swap: 'Sing in a voice',
  add_sound_to_video: 'Add sound to a video',
  render_scene: 'Render a 3D scene',
};

export const QUICK_ACTION_LABEL: Record<MediaQuickAction, string> = {
  variations: 'Variations',
  higher_quality: 'Higher quality',
  cut_out: 'Cut out',
  make_3d: 'Make 3D',
  add_sound: 'Add sound',
  use_as_reference: 'Use as reference',
};

const ACTIONS: Record<MediaResultKind, MediaQuickAction[]> = {
  image: ['variations', 'higher_quality', 'cut_out', 'make_3d'],
  cutout: ['make_3d'],
  '3d': ['variations', 'higher_quality'],
  sound: ['variations', 'higher_quality'],
  music: ['variations'],
  speech: ['variations'],
  video: ['variations', 'higher_quality', 'add_sound'],
  render: [],
};
/** The follow-up chips of a result kind, in order. */
export function quickActionsFor(kind: MediaResultKind): MediaQuickAction[] {
  return ACTIONS[kind] ?? [];
}
/** Actions offered on one picture (thumbnail overlay and lightbox). */
export function fileActionsFor(kind: MediaResultKind): MediaQuickAction[] {
  if (kind === 'image') return ['use_as_reference', 'cut_out', 'make_3d'];
  if (kind === 'cutout') return ['use_as_reference', 'make_3d'];
  return [];
}

export const fileName = (file: Pick<MediaFile, 'path'>): string => file.path.split('/').pop() || file.path;

const isGlb = (f: MediaFile): boolean => f.role === 'glb' || f.mime === 'model/gltf-binary' || /\.glb$/i.test(f.path);
const isImage = (f: MediaFile): boolean => f.mime.startsWith('image/');
const isAudio = (f: MediaFile): boolean => f.mime.startsWith('audio/');
const isVideo = (f: MediaFile): boolean => f.mime.startsWith('video/');

/** The files a card shows as its results (one per job or variation). */
export function mainFiles(meta: Pick<MediaResultMeta, 'kind' | 'files'>): MediaFile[] {
  const want = (f: MediaFile): boolean => {
    switch (meta.kind) {
      case 'image':
      case 'cutout':
        return isImage(f);
      case '3d':
        return isGlb(f);
      case 'sound':
      case 'music':
      case 'speech':
        return isAudio(f);
      case 'video':
        return isVideo(f);
      case 'render':
        // An animation's MP4, else the rendered picture (never the poster or the frames' zip).
        return meta.files.some((g) => g.role === 'main' && isVideo(g)) ? isVideo(f) : isImage(f);
    }
  };
  const main = meta.files.filter((f) => f.role === 'main' && want(f));
  if (main.length > 0) return main;
  const any = meta.files.filter((f) => (meta.kind === '3d' ? isGlb(f) : want(f) && f.role !== 'thumb' && f.role !== 'poster'));
  return any.length > 0 ? any : meta.files.filter((f) => f.role === 'main');
}

/** A picture that stands for `file` (its poster or thumbnail, same job), if there is one. */
export function pictureFor(meta: Pick<MediaResultMeta, 'files'>, file: MediaFile, roles: MediaFile['role'][] = ['poster', 'thumb']): MediaFile | null {
  for (const role of roles) {
    const same = meta.files.find((f) => f.role === role && isImage(f) && (file.job_id === undefined || f.job_id === undefined || f.job_id === file.job_id));
    if (same) return same;
  }
  return null;
}

/** "1024 × 1024 · 1.2 MiB" style facts of a file. */
export function fileFacts(file: MediaFile, formatBytes: (n: number) => string): string {
  const parts: string[] = [];
  if (file.width && file.height) parts.push(`${file.width} × ${file.height}`);
  if (typeof file.duration === 'number' && file.duration > 0) parts.push(formatSeconds(file.duration));
  if (file.bytes > 0) parts.push(formatBytes(file.bytes));
  return parts.join(' · ');
}

/** 4.2 s, 1 min 05 s, 1 h 02 min. */
export function formatSeconds(s: number): string {
  if (!Number.isFinite(s) || s < 0) return '';
  if (s < 10) return `${Math.round(s * 10) / 10} s`;
  if (s < 60) return `${Math.round(s)} s`;
  if (s < 3600) return `${Math.floor(s / 60)} min ${String(Math.round(s % 60)).padStart(2, '0')} s`;
  return `${Math.floor(s / 3600)} h ${String(Math.round((s % 3600) / 60)).padStart(2, '0')} min`;
}

const STAGE_LABEL: Record<string, string> = {
  submitting: 'Submitting',
  queued: 'Queued',
  loading: 'Loading the model',
  running: 'Generating',
  downloading: 'Downloading',
  exporting: 'Exporting',
  done: 'Done',
};
export function stageLabel(stage: string): string {
  return STAGE_LABEL[stage] ?? (stage ? stage.charAt(0).toUpperCase() + stage.slice(1) : 'Working');
}

/** The small facts line of a progress card: "42 % · 3rd in queue · ~40 s left · 2 of 4". */
export function progressFacts(d: MediaProgressData): string[] {
  const out: string[] = [];
  if (typeof d.progress === 'number' && d.stage !== 'queued' && d.stage !== 'submitting') out.push(`${Math.round(Math.max(0, Math.min(1, d.progress)) * 100)} %`);
  if (typeof d.queue_position === 'number' && d.queue_position > 0) out.push(`#${d.queue_position} in queue`);
  if (typeof d.eta_s === 'number' && d.eta_s > 0) out.push(`~${formatSeconds(d.eta_s)} left`);
  if (typeof d.count === 'number' && d.count > 1) out.push(`${(d.index ?? 0) + 1} of ${d.count}`);
  return out;
}

const quote = (s: string): string => (s.length > 160 ? `${s.slice(0, 157)}…` : s);

/**
 * The follow-up message a chip sends to the agent ("Turn media/image/x.png into a 3D model."). Clients that send a
 * user message for a chip use this, so the wording is the same everywhere. `ref` names the source (a workspace path,
 * or a job id where there is no workspace).
 */
export function quickActionPrompt(action: MediaQuickAction, meta: Pick<MediaResultMeta, 'kind' | 'prompt' | 'files'>, file?: MediaFile, ref?: string): string {
  const target = file ?? mainFiles(meta)[0];
  const what = ref ?? (target ? target.path : 'the last result');
  const about = meta.prompt ? ` ("${quote(meta.prompt)}")` : '';
  switch (action) {
    case 'variations':
      return `Make 3 variations of ${what}${about}, with the same settings and new seeds.`;
    case 'higher_quality':
      return `Make ${what}${about} again at higher quality (more steps or a higher resolution).`;
    case 'cut_out':
      return `Remove the background of ${what}.`;
    case 'make_3d':
      return `Turn ${what} into a 3D model.`;
    case 'add_sound':
      return `Generate a sound track that fits ${what}${about}.`;
    case 'use_as_reference':
      return `Use ${what} as the reference image for the next picture. Ask me what to make if you are unsure.`;
  }
}

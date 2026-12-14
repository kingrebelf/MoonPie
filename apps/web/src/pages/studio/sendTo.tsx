import type { ReactNode } from 'react';
import { Box, Dices, Film, RotateCcw, Send, SkipForward, UserRound } from 'lucide-react';
import { IconButton, Menu } from '@moonpie/ui';
import type { MenuEntry } from '@moonpie/ui';
import { api, ApiError } from '../../api';
import type { RerunRequest } from '../../api';
import type { ImgSource } from './formParts';
import { titleOf } from './util';
import type { Job } from './util';

/**
 * "Send to": a finished result handed to another studio without downloading and uploading it again, and "Run
 * again": the same job once more with its stored inputs (`POST /v1/jobs/{id}/rerun`).
 *
 *  - image (or cutout)  -> video, as the start frame
 *  - image (or cutout)  -> avatar, as a new look (a face to talk to)
 *  - image (or cutout)  -> 3D (the older "Send to 3D")
 *  - video              -> video, its last frame as the start of the next clip
 */

export type SendTarget = 'video' | 'avatar' | '3d' | 'next-video';

interface TargetInfo {
  label: string;
  hint: string;
  icon: (size: number) => ReactNode;
}

export const SEND_TARGETS: Record<SendTarget, TargetInfo> = {
  video: { label: 'Video: start frame', hint: 'Animate it: the clip begins on this picture', icon: (s) => <Film size={s} /> },
  'next-video': { label: 'Video: continue the clip', hint: 'Its last frame starts the next clip', icon: (s) => <SkipForward size={s} /> },
  avatar: { label: 'Avatar: new look', hint: 'A face for the avatar to talk with', icon: (s) => <UserRound size={s} /> },
  '3d': { label: '3D model', hint: 'Turn the picture into a 3D model', icon: (s) => <Box size={s} /> },
};

const PICTURE = new Set(['image', 'cutout']);

/** Where this job can be sent, among the destinations this Studio can reach (`reachable`). */
export function targetsFor(job: Job, reachable: ReadonlySet<SendTarget>): SendTarget[] {
  if (job.state !== 'succeeded') return [];
  const out: SendTarget[] = [];
  if (PICTURE.has(job.kind)) out.push('video', 'avatar', '3d');
  if (job.kind === 'video') out.push('next-video');
  return out.filter((t) => reachable.has(t));
}

/** Menu entries under a "Send to" heading (empty when there is nowhere to send it). */
export function sendToEntries(job: Job, reachable: ReadonlySet<SendTarget>, send: (job: Job, to: SendTarget) => void): MenuEntry[] {
  const targets = targetsFor(job, reachable);
  if (!targets.length) return [];
  return [
    { heading: 'Send to' },
    ...targets.map((t) => ({ id: `send-${t}`, label: SEND_TARGETS[t].label, hint: SEND_TARGETS[t].hint, icon: SEND_TARGETS[t].icon(15), onSelect: () => send(job, t) })),
  ];
}

/** Menu entries to run a job again: the same seed, or a new one (a variation). */
export function againEntries(job: Job, again: (job: Job, change?: RerunRequest) => void): MenuEntry[] {
  const hasSeed = job.kind !== 'cutout' && job.kind !== 'voice' && job.kind !== 'avatar' && job.model !== 'image-upscale';
  return [
    { id: 'again', label: 'Run again', hint: 'Same settings and inputs, nothing to upload', icon: <RotateCcw size={15} />, onSelect: () => again(job) },
    ...(hasSeed ? [{ id: 'again-new-seed', label: 'Run with a new seed', hint: 'Same inputs, a different take', icon: <Dices size={15} />, onSelect: () => again(job, { seed: 'random' as const }) }] : []),
  ];
}

/** A small "Send to" button that opens the destinations (for a tile's hover actions). Null when there are none. */
export function SendToButton({ job, reachable, send, size = 14 }: { job: Job; reachable: ReadonlySet<SendTarget>; send: (job: Job, to: SendTarget) => void; size?: number }) {
  const targets = targetsFor(job, reachable);
  if (!targets.length) return null;
  const title = titleOf(job);
  return (
    <Menu
      label={`Send ${title} to`}
      align="end"
      trigger={<IconButton label={`Send ${title} to another studio`} size="sm" variant="ghost" data-testid="send-to"><Send size={size} /></IconButton>}
      items={sendToEntries(job, reachable, send)}
    />
  );
}

/** The last frame of a finished video as a picture source (the start of the next clip). */
export function lastFrameOf(job: Job): ImgSource {
  const url = job.last_frame_url ?? api.jobs.urls.lastFrame(job.id);
  return { key: `${job.id}#last`, name: `${titleOf(job)} (last frame)`, jobId: job.id, thumbUrl: url, fullUrl: url };
}

/**
 * Should a failed rerun fall back to filling the form? 409: the server cannot repeat this job (voice, avatar, input
 * files gone); 404 or 405: a server from before `/rerun` (the job itself was visible a moment ago).
 */
export function rerunFallsBack(e: unknown): boolean {
  return e instanceof ApiError && (e.status === 409 || e.status === 404 || e.status === 405);
}

/** A file name for a picture sent on (the avatar keeps the upload's name). */
export const pictureFileName = (job: Job): string => `${titleOf(job).replace(/[^A-Za-z0-9 _-]+/g, '').trim().replace(/\s+/g, '-').slice(0, 60) || job.id}.png`;

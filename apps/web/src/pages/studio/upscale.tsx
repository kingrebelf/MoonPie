/**
 * Upscale a finished picture (`POST /v1/images/upscale`, Real-ESRGAN): 2x, 4x or 8x, the long side capped at 8192 px.
 * The result is a new image beside the original, queued like any other job. Offered only when the server lists the
 * `upscale` generator (`GET /v1/capabilities`).
 */
import { Maximize2 } from 'lucide-react';
import { IconButton, Menu } from '@moonpie/ui';
import type { MenuEntry } from '@moonpie/ui';
import { upscaleChoices } from '@moonpie/shared';
import type { UpscaleChoice } from '@moonpie/shared';
import { sizeOf, titleOf } from './util';
import type { Job } from './util';

/** The choices for one picture (`upscaleChoices` of @moonpie/shared): none unless it is a finished image or cutout. */
export function choicesFor(job: Job): UpscaleChoice[] {
  if (job.state !== 'succeeded' || (job.kind !== 'image' && job.kind !== 'cutout')) return [];
  const size = sizeOf(job);
  return upscaleChoices(size?.width ?? null, size?.height ?? null);
}

/** Menu entries for a picture's "Upscale" choices (a tile's ⋯ menu, the upscale button). */
export function upscaleEntries(job: Job, upscale: (job: Job, scale: number) => void): MenuEntry[] {
  const choices = choicesFor(job);
  if (!choices.length) return [];
  return [
    { heading: 'Upscale' },
    ...choices.map((c) => ({ id: `upscale-${c.scale}`, label: c.label, hint: c.hint, icon: <Maximize2 size={15} />, onSelect: () => upscale(job, c.scale) })),
  ];
}

/** A small "Upscale" button that opens the choices (a tile's hover actions). Null when nothing can be offered. */
export function UpscaleButton({ job, upscale, size = 14 }: { job: Job; upscale: (job: Job, scale: number) => void; size?: number }) {
  const items = upscaleEntries(job, upscale);
  if (!items.length) return null;
  const title = titleOf(job);
  return (
    <Menu
      label={`Upscale ${title}`}
      align="end"
      trigger={<IconButton label={`Upscale ${title}`} size="sm" variant="ghost" data-testid="upscale"><Maximize2 size={size} /></IconButton>}
      items={items}
    />
  );
}

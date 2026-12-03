/** The small picture of a job (its thumbnail through main), or its kind's icon on a tinted backdrop when it has none. */
import { useEffect, useState } from 'react';
import { KindIcon, kindVisual, toneStyle, type IconTileSize } from '@moonpie/ui';
import { jobFileUrl } from './blobs';

export function JobThumb({ jobId, kind, hasThumb, alt, size = 'lg', cover = null }: { jobId: string; kind: string; hasThumb: boolean; alt: string; /** The kind tile's size when there is no picture. */ size?: IconTileSize; /** A song's current cover version: its cover art is shown instead of the waveform. */ cover?: string | null }) {
  const [src, setSrc] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [art, setArt] = useState<string | null>(null);
  useEffect(() => {
    if (!cover) return;
    let live = true;
    jobFileUrl(jobId, 'cover', cover).then((u) => live && setArt(u), () => undefined);
    return () => {
      live = false;
    };
  }, [jobId, cover]);
  useEffect(() => {
    if (!hasThumb) return;
    let live = true;
    jobFileUrl(jobId, 'thumb').then(
      (u) => live && setSrc(u),
      () => {
        // Images without a thumbnail yet: the picture itself.
        if (kind === 'image' || kind === 'cutout') jobFileUrl(jobId, 'result').then((u) => live && setSrc(u), () => live && setFailed(true));
        else if (live) setFailed(true);
      },
    );
    return () => {
      live = false;
    };
  }, [jobId, kind, hasThumb]);
  if (art) return <img src={art} alt={alt} draggable={false} className="sd-thumb--cover" data-testid="studio-cover" />;
  if (src && !failed) return <img src={src} alt={alt} draggable={false} className={kind === 'sound' || kind === 'music' ? 'sd-thumb--wave' : undefined} />;
  return (
    <span className="sd-thumb__badge" data-size={size} style={toneStyle(kindVisual(kind).tone)}>
      <KindIcon kind={kind} size={size} variant="solid" />
    </span>
  );
}

/** The cover version a song's job object shows, if any (`cover.current`, docs/MUSIC.md "Cover art"). */
export function coverVersion(job: { kind: string; cover?: unknown }): string | null {
  if (job.kind !== 'music' || !job.cover || typeof job.cover !== 'object') return null;
  const current = (job.cover as { current?: unknown }).current;
  return typeof current === 'string' && /^[A-Za-z0-9._-]{1,200}$/.test(current) ? current : null;
}

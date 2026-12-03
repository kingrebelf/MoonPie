import { useMemo, useState } from 'react';
import { Scissors } from 'lucide-react';
import { Button, IconTile, Skeleton, useToast } from '@moonpie/ui';
import { TrimEditor, type TrimRequest } from '@moonpie/ui/media';
import { api, invalidateQueries, useQuery } from '../../api';
import { useBlobUrl } from './blobs';
import { durationOf, errorText, titleOf } from './util';
import type { Job } from './util';
import './trim-panel.css';

/** A finished sound or song the caller may change: these get the trim and fade editor. */
export function canTrim(job: Job, canWrite: boolean): boolean {
  return canWrite && job.state === 'succeeded' && (job.kind === 'sound' || job.kind === 'music');
}

/**
 * "Trim & fade" for a finished sound or song in the job drawer: a button that opens the editor on the master, which
 * saves through `POST /v1/jobs/{id}/clip` as a new library item (the original is left alone).
 */
export function TrimPanel({ job, onSaved }: { job: Job; onSaved?: (clip: Job) => void }) {
  const [open, setOpen] = useState(false);
  const noun = job.kind === 'music' ? 'song' : 'sound';
  return (
    <section className="st-dr__sec st-trim" data-testid="studio-trim">
      {open ? (
        <TrimBody job={job} noun={noun} onClose={() => setOpen(false)} onSaved={(clip) => { setOpen(false); onSaved?.(clip); }} />
      ) : (
        <div className="st-trim__cta">
          <IconTile icon={Scissors} size="md" variant="solid" tone="var(--st-kind, var(--mp-accent))" />
          <div className="mp-grow" style={{ minWidth: 0 }}>
            <b>Trim &amp; fade</b>
            <small>Cut this {noun} down, fade it in or out, or change its volume. Saves a new {noun}.</small>
          </div>
          <Button size="sm" variant="outline" icon={<Scissors size={13} />} onClick={() => setOpen(true)}>Open editor</Button>
        </div>
      )}
    </section>
  );
}

function TrimBody({ job, noun, onClose, onSaved }: { job: Job; noun: string; onClose: () => void; onSaved: (clip: Job) => void }) {
  const toast = useToast();
  const audio = useBlobUrl(job.audio_url ?? api.jobs.urls.audio(job.id));
  // Same query key as the drawer's player, so the peaks are fetched once.
  const peaksQ = useQuery(['studio-peaks', job.id], (signal) => api.jobs.peaks(job.id, 600, { signal }));
  const peaks = useMemo(() => {
    const raw = peaksQ.data?.peaks;
    const top = raw?.length ? Math.max(...raw.map((p) => Math.abs(p))) : 0;
    return raw && top > 0 ? raw.map((p) => Math.abs(p) / top) : undefined;
  }, [peaksQ.data]);
  const duration = peaksQ.data?.duration || durationOf(job) || undefined;

  const save = async (request: TrimRequest) => {
    try {
      const clip = await api.jobs.clip(job.id, request);
      invalidateQueries('studio-jobs');
      toast.toast({ tone: 'ok', title: `New ${noun} saved`, description: titleOf(clip) });
      onSaved(clip);
    } catch (e) {
      throw new Error(errorText(e));
    }
  };

  if (audio.error) return <div className="st-audio-missing">The audio could not be loaded. {errorText(audio.error)}</div>;
  if (!audio.src || peaksQ.loading) return <Skeleton height={320} radius={14} />;
  return (
    <TrimEditor
      src={audio.src}
      {...(audio.blob ? { data: audio.blob } : {})}
      {...(peaks?.length ? { peaks } : {})}
      {...(duration ? { duration } : {})}
      title={titleOf(job)}
      noun={noun}
      onSave={save}
      onClose={onClose}
    />
  );
}

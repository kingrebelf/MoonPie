/**
 * "Trim & fade" in the Studio viewer for a finished sound or song: the shared `TrimEditor` on the file the viewer
 * already loaded, saving through `studio.clip` (main calls `POST /v1/jobs/{id}/clip`; the key never reaches here).
 */
import { useState } from 'react';
import { Scissors } from 'lucide-react';
import { Button } from '@moonpie/ui';
import { TrimEditor, type TrimRequest } from '@moonpie/ui/media';
import type { JobView } from '../../../shared/media';
import { call, errorMessage } from '../../lib/ipc';
import { useApp } from '../../lib/store';
import { titleOf } from './parts';

/** Sounds and songs that finished can be trimmed. */
export function canTrimJob(job: Pick<JobView, 'kind' | 'state'> | null): boolean {
  return !!job && job.state === 'succeeded' && (job.kind === 'sound' || job.kind === 'music');
}

/** The clip request as the IPC channel takes it. */
export function clipCall(job: Pick<JobView, 'id'>, request: TrimRequest): { jobId: string } & TrimRequest {
  return { jobId: job.id, ...request };
}

export function JobTrim({ job, src, onSaved }: { job: JobView; src: string; onSaved?: (clip: JobView) => void }) {
  const [open, setOpen] = useState(false);
  const toast = useApp((s) => s.toast);
  const noun = job.kind === 'music' ? 'song' : 'sound';
  const duration = typeof job.metadata?.duration === 'number' ? job.metadata.duration : undefined;
  if (!open) {
    return (
      <div className="row sd-trim-cta" data-testid="studio-trim-open">
        <Button size="sm" variant="outline" icon={<Scissors size={14} />} onClick={() => setOpen(true)}>
          Trim &amp; fade
        </Button>
        <span className="muted tiny">Cut it down, fade it, change its volume. Saves a new {noun}.</span>
      </div>
    );
  }
  const save = async (request: TrimRequest) => {
    try {
      const clip = await call('studio.clip', clipCall(job, request));
      toast('ok', `New ${noun} saved`, titleOf(clip));
      setOpen(false);
      onSaved?.(clip);
    } catch (e) {
      throw new Error(errorMessage(e));
    }
  };
  return <TrimEditor src={src} {...(duration ? { duration } : {})} title={titleOf(job)} noun={noun} onSave={save} onClose={() => setOpen(false)} />;
}

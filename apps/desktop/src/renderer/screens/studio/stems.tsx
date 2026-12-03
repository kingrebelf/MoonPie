/**
 * The vocals and backing track of a song (LeVo with stems, a voice swap, or a split made with "Split vocals /
 * backing" / `POST /v1/music/stems`), each with its own player, in the song viewer.
 */
import { useEffect, useState } from 'react';
import { Guitar, MicVocal } from 'lucide-react';
import { Skeleton } from '@moonpie/ui';
import { WaveformPlayer } from '@moonpie/ui/media';
import type { JobView } from '../../../shared/media';
import { errorMessage } from '../../lib/ipc';
import { jobFileUrl } from './blobs';

const STEMS = [
  { name: 'vocals.wav', label: 'Vocals', hint: 'The voice alone', Icon: MicVocal },
  { name: 'instrumental.wav', label: 'Backing track', hint: 'Everything but the voice', Icon: Guitar },
] as const;

function StemPlayer({ job, stem }: { job: JobView; stem: (typeof STEMS)[number] }) {
  const [state, setState] = useState<{ src: string | null; error: string | null }>({ src: null, error: null });
  useEffect(() => {
    let live = true;
    jobFileUrl(job.id, 'file', stem.name).then(
      (src) => live && setState({ src, error: null }),
      (e: unknown) => live && setState({ src: null, error: errorMessage(e) }),
    );
    return () => {
      live = false;
    };
  }, [job.id, stem.name]);
  const { Icon } = stem;
  return (
    <div className="sd-stem" data-testid={`studio-stem-${stem.name}`}>
      <div className="row">
        <Icon size={15} aria-hidden />
        <b>{stem.label}</b>
        <span className="muted tiny">{stem.hint}</span>
      </div>
      {state.error ? <p className="muted small">Could not load it: {state.error}</p> : state.src ? <WaveformPlayer src={state.src} title={`${stem.label}`} compact /> : <Skeleton height={44} radius={10} />}
    </div>
  );
}

/** Both stems when the song has the pair, else nothing. */
export function SongStems({ job }: { job: JobView }) {
  const names = new Set((job.files ?? []).map((f) => f.name));
  if (!STEMS.every((s) => names.has(s.name))) return null;
  return (
    <div className="sd-stems" data-testid="studio-song-stems">
      {STEMS.map((s) => <StemPlayer key={s.name} job={job} stem={s} />)}
    </div>
  );
}

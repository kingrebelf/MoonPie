/**
 * The Foley and Lyric Video dialogs as the Studio and the Library use them: `WorkflowDialogs` is mounted once and
 * shows whichever dialog a card asked for (media-host.ts); `WorkflowCardButton`, `workflowMenuEntries` and
 * `WorkflowDrawer` are the entry points on a card, in its menu and in its details. The dialogs themselves are loaded
 * on first use.
 */
import { Suspense, lazy, useSyncExternalStore, type ReactNode } from 'react';
import { AudioLines, Captions, Clapperboard } from 'lucide-react';
import { Button, IconButton, Tooltip, type MenuEntry } from '@moonpie/ui';
import { LYRIC_VIDEO_STYLE_INFO, foleyInfoOf, lyricVideoInfoOf, type JobView } from '@moonpie/shared';
import { FOLEY_ENGINES } from '@moonpie/shared';
import { askFoley, askLyricVideo, canFoley, canLyricVideo, closeAsked, isSounded, workflowAsk } from './media-host';

const FoleyDialog = lazy(() => import('./foley/FoleyDialog'));
const LyricVideoDialog = lazy(() => import('./lyric-video/LyricVideoDialog'));

const nameOf = (job: Pick<JobView, 'name' | 'params' | 'id'>): string => job.name || (typeof job.params['prompt'] === 'string' && job.params['prompt'] ? job.params['prompt'].slice(0, 60) : job.id);

/** Mounted once per view. `onMade` gets the new video's job as soon as it is queued (the view adds it to its list). */
export function WorkflowDialogs({ onMade }: { onMade?: (job: JobView) => void }) {
  const foley = useSyncExternalStore(workflowAsk.subscribe, workflowAsk.foley, workflowAsk.foley);
  const lyric = useSyncExternalStore(workflowAsk.subscribe, workflowAsk.lyric, workflowAsk.lyric);
  return (
    <Suspense fallback={null}>
      {foley && <FoleyDialog target={foley} onClose={() => closeAsked('foley')} {...(onMade ? { onMade } : {})} />}
      {lyric && <LyricVideoDialog target={lyric} onClose={() => closeAsked('lyric')} {...(onMade ? { onMade } : {})} />}
    </Suspense>
  );
}

/** The small button on a video card ("Add sound") or a song row ("Make video"); nothing for other jobs. */
export function WorkflowCardButton({ job, canWrite }: { job: JobView; canWrite: boolean }): ReactNode {
  if (!canWrite) return null;
  if (canFoley(job)) {
    const label = isSounded(job) ? 'Change sound' : 'Add sound';
    return <Tooltip content={label}><IconButton size="sm" variant="ghost" label={`${label}: ${nameOf(job)}`} data-testid="clip-foley" onClick={() => askFoley({ id: job.id, name: nameOf(job) })}><AudioLines size={15} /></IconButton></Tooltip>;
  }
  if (canLyricVideo(job)) {
    return <Tooltip content="Make video"><IconButton size="sm" variant="ghost" label={`Make a video of ${nameOf(job)}`} data-testid="song-video" onClick={() => askLyricVideo({ id: job.id, name: nameOf(job) })}><Clapperboard size={15} /></IconButton></Tooltip>;
  }
  return null;
}

/** The entries of a card's `...` menu. */
export function workflowMenuEntries(job: JobView): MenuEntry[] {
  if (canFoley(job)) {
    const sounded = isSounded(job);
    return [{ id: 'foley', label: sounded ? 'Change sound…' : 'Add sound…', hint: sounded ? 'Redo a cue, move cues or set levels; saved as a new clip' : 'Sounds proposed for this clip, made and mixed into a new clip', icon: <AudioLines size={15} />, onSelect: () => askFoley({ id: job.id, name: nameOf(job) }) }];
  }
  if (canLyricVideo(job)) {
    return [{ id: 'lyric-video', label: 'Make video…', hint: 'Karaoke lyrics, a visualiser or a music video of this song', icon: <Clapperboard size={15} />, onSelect: () => askLyricVideo({ id: job.id, name: nameOf(job) }) }];
  }
  return [];
}

/** In a job's details: what a sounded clip or a lyric video was made from, and the button to open the dialog. */
export function WorkflowDrawer({ job, canWrite, onOpen }: { job: JobView; canWrite: boolean; onOpen?: ((id: string) => void) | undefined }): ReactNode {
  const foley = foleyInfoOf(job.params);
  const lyric = lyricVideoInfoOf(job.params);
  const source = (id: string, words: string): ReactNode => (onOpen ? <button type="button" className="st-linkbtn" style={{ padding: 0 }} onClick={() => onOpen(id)}>{words}</button> : <code>{id}</code>);
  return (
    <>
      {foley && (
        <section className="st-dr__sec" data-testid="drawer-foley">
          <h5 className="mp-eyebrow st-dr__eb"><AudioLines size={12} aria-hidden />Sound</h5>
          <p className="st-hint">Sound added to {source(foley.source_job_id, 'the silent clip')}. The original is unchanged.</p>
          <ul className="st-hint" style={{ margin: 0, paddingLeft: 18 }}>
            {foley.cues.filter((cue) => cue.enabled).map((cue) => <li key={cue.id}><span className="mp-num">{cue.start.toFixed(1)} to {cue.end.toFixed(1)} s</span> · {cue.description} <span className="mp-dim">({FOLEY_ENGINES[cue.engine].short})</span></li>)}
          </ul>
        </section>
      )}
      {lyric && (
        <section className="st-dr__sec" data-testid="drawer-lyric-video">
          <h5 className="mp-eyebrow st-dr__eb"><Captions size={12} aria-hidden />Lyric video</h5>
          <p className="st-hint">{LYRIC_VIDEO_STYLE_INFO[lyric.style]?.label ?? 'Video'} of {source(lyric.source_job_id, 'the song')}{lyric.lines ? `, ${lyric.lines} lines` : ''}.{job.params['commercial_use'] === false ? ' Personal use only: the song\'s licence does not allow commercial use.' : ''}</p>
        </section>
      )}
      {canWrite && canFoley(job) && <Button size="sm" variant="outline" icon={<AudioLines size={13} />} onClick={() => askFoley({ id: job.id, name: nameOf(job) })} data-testid="drawer-foley-open">{foley ? 'Change sound…' : 'Add sound…'}</Button>}
      {canWrite && canLyricVideo(job) && <Button size="sm" variant="outline" icon={<Clapperboard size={13} />} onClick={() => askLyricVideo({ id: job.id, name: nameOf(job) })} data-testid="drawer-lyric-open">Make video…</Button>}
    </>
  );
}

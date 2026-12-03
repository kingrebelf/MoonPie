/** The Foley workflow page: pick one of your clips and give it sound; your sounded clips are listed with their cue sheets. */
import { AudioLines, Film } from 'lucide-react';
import { Badge, Button, StatusPill, formatRelativeTime, formatSeconds } from '@moonpie/ui';
import { foleyInfoOf, type JobView } from '@moonpie/shared';
import { AuthImg } from '../../studio/blobs';
import { askFoley, canFoley } from '../media-host';
import { WorkflowDialogs } from '../media-dialogs';
import { PickState, WorkflowFrame, useFinished, useWorkflowScopes } from '../media-page';
import entry from './workflow';
import './foley.css';

const nameOf = (job: JobView): string => job.name || String(job.params['prompt'] ?? job.id).slice(0, 60);
const secondsOf = (job: JobView): number => Number(job.metadata['duration'] ?? job.params['seconds'] ?? 0);

function Pick({ job }: { job: JobView }) {
  const info = foleyInfoOf(job.params);
  const done = job.state === 'succeeded';
  return (
    <li className="fo-pick" data-testid="foley-pick" data-job-id={job.id}>
      <div className="fo-pick__media">
        {done && job.thumb_url ? <AuthImg src={job.thumb_url} alt="" lazy fallback={<Film size={28} aria-hidden />} /> : <Film size={28} aria-hidden />}
        {info && <Badge size="sm" tone="ok" className="fo-pick__tag" icon={<AudioLines size={11} />}>{info.cues.filter((cue) => cue.enabled).length} sounds</Badge>}
      </div>
      <div className="fo-pick__body">
        <b className="mp-truncate">{nameOf(job)}</b>
        <small>{done ? `${formatSeconds(secondsOf(job))} · ${formatRelativeTime((job.finished_at ?? job.created_at) * 1000)}` : <StatusPill status={job.state} label={job.message || job.state} />}</small>
        {done && canFoley(job) && <Button size="sm" variant={info ? 'outline' : 'primary'} icon={<AudioLines size={13} />} onClick={() => askFoley({ id: job.id, name: nameOf(job) })} data-testid="foley-open">{info ? 'Change sound' : 'Add sound'}</Button>}
      </div>
    </li>
  );
}

export default function FoleyPage() {
  useWorkflowScopes();
  const list = useFinished('video');
  const sounded = list.jobs.filter((job) => foleyInfoOf(job.params));
  const silent = list.jobs.filter((job) => !foleyInfoOf(job.params) && job.state === 'succeeded');
  return (
    <WorkflowFrame entry={entry} tone="var(--mp-aurora-1)" steps={[
      <>Pick a clip and press <b>Add sound</b>. Moon-Pie looks at it and proposes a cue sheet.</>,
      <>Tick what you want, fix a description, drag a cue to the right moment.</>,
      <>Press <b>Make it</b>. The clip with sound appears next to the silent one; the original stays.</>,
      <>Not happy with one sound? <b>Redo</b> only that cue, or change the levels.</>,
    ]}>
      <section>
        <h2>Your clips <small>Finished videos from the Video studio. Also on every video card: the sound button.</small></h2>
        <PickState loading={list.loading} error={list.error} empty={silent.length === 0} emptyTitle="No clips yet" emptyWords="Make a video in the Video studio first; it shows up here when it is finished." studio="/studio/video" studioLabel="Open the Video studio">
          <ul className="fo-picks">{silent.map((job) => <Pick key={job.id} job={job} />)}</ul>
        </PickState>
      </section>
      {sounded.length > 0 && (
        <section>
          <h2>Clips with sound <small>Each is its own clip next to its original. Open one to redo a cue or change levels.</small></h2>
          <ul className="fo-picks" data-testid="foley-sounded">{sounded.map((job) => <Pick key={job.id} job={job} />)}</ul>
        </section>
      )}
      <WorkflowDialogs onMade={() => list.refetch()} />
    </WorkflowFrame>
  );
}

/** The Lyric Video workflow page: pick one of your songs and make a video of it; the videos you made are listed below. */
import { Captions, Clapperboard, Film, Music2 } from 'lucide-react';
import { Badge, Button, StatusPill, formatRelativeTime, formatSeconds } from '@moonpie/ui';
import { LYRIC_VIDEO_SHAPES, LYRIC_VIDEO_STYLE_INFO, lyricVideoInfoOf, type JobView } from '@moonpie/shared';
import { AuthImg } from '../../studio/blobs';
import { askLyricVideo, canLyricVideo } from '../media-host';
import { WorkflowDialogs } from '../media-dialogs';
import { Link } from 'react-router';
import { PickState, WorkflowFrame, useFinished, useWorkflowScopes } from '../media-page';
import entry from './workflow';
import '../foley/foley.css';
import './lyric-video.css';

const nameOf = (job: JobView): string => job.name || String(job.params['prompt'] ?? job.id).slice(0, 60);
const secondsOf = (job: JobView): number => Number(job.metadata['duration'] ?? job.params['seconds'] ?? 0);

function Song({ job }: { job: JobView }) {
  const cover = (job as JobView & { cover?: { thumb_url?: string | null } | null }).cover?.thumb_url ?? null;
  const instrumental = job.params['instrumental'] === true;
  return (
    <li className="lv-song" data-testid="lyric-song" data-job-id={job.id}>
      <span className="lv-song__art">{cover ? <AuthImg src={cover} alt="" lazy fallback={<Music2 size={24} aria-hidden />} /> : <Music2 size={24} aria-hidden />}</span>
      <span className="lv-song__text">
        <b className="mp-truncate">{nameOf(job)}</b>
        <small className="mp-truncate">{instrumental ? 'Instrumental' : 'Song'} · {formatSeconds(secondsOf(job))} · {formatRelativeTime((job.finished_at ?? job.created_at) * 1000)}</small>
      </span>
      <Button size="sm" variant="primary" icon={<Clapperboard size={13} />} onClick={() => askLyricVideo({ id: job.id, name: nameOf(job) })} data-testid="lyric-open">Make video</Button>
    </li>
  );
}

function Video({ job }: { job: JobView }) {
  const info = lyricVideoInfoOf(job.params);
  const done = job.state === 'succeeded';
  return (
    <li className="fo-pick" data-testid="lyric-made" data-job-id={job.id}>
      <div className="fo-pick__media">
        {done && job.thumb_url ? <AuthImg src={job.thumb_url} alt="" lazy fallback={<Film size={28} aria-hidden />} /> : <Film size={28} aria-hidden />}
        {info && <Badge size="sm" tone="accent" className="fo-pick__tag" icon={<Captions size={11} />}>{LYRIC_VIDEO_STYLE_INFO[info.style]?.label} · {LYRIC_VIDEO_SHAPES[info.shape]?.label}</Badge>}
      </div>
      <div className="fo-pick__body">
        <b className="mp-truncate">{nameOf(job)}</b>
        <small>{done ? `${formatSeconds(secondsOf(job))} · ${formatRelativeTime((job.finished_at ?? job.created_at) * 1000)}` : <StatusPill status={job.state} label={job.state === 'running' ? `${job.message || 'rendering'} ${Math.round(job.progress * 100)}%` : job.message || job.state} />}</small>
        {done && <Link className="mp-btn mp-btn--outline mp-btn--sm" to={`/studio/video?job=${job.id}`}>Open</Link>}
      </div>
    </li>
  );
}

export default function LyricVideoPage() {
  useWorkflowScopes();
  const songs = useFinished('music');
  const videos = useFinished('video');
  const usable = songs.jobs.filter((job) => canLyricVideo(job));
  const made = videos.jobs.filter((job) => lyricVideoInfoOf(job.params));
  return (
    <WorkflowFrame entry={entry} tone="var(--mp-rose)" steps={[
      <>Pick a song and press <b>Make video</b>. Choose <b>Karaoke</b>, <b>Visualiser</b> or <b>Music video</b>.</>,
      <>The preview plays at once in the browser. Choose tall, square or wide, the font and the colour.</>,
      <>Press <b>Render</b>. The MP4 lands in the Library next to the song.</>,
    ]}>
      <section>
        <h2>Your songs <small>Finished songs from the Music studio. Also on every song row: the video button.</small></h2>
        <PickState loading={songs.loading} error={songs.error} empty={usable.length === 0} emptyTitle="No songs yet" emptyWords="Make or upload a song in the Music studio first; it shows up here when it is finished." studio="/studio/music" studioLabel="Open the Music studio">
          <ul className="lv-songs">{usable.map((job) => <Song key={job.id} job={job} />)}</ul>
        </PickState>
      </section>
      {made.length > 0 && (
        <section>
          <h2>Videos you made <small>Each sits next to its song in the Library.</small></h2>
          <ul className="fo-picks" data-testid="lyric-videos">{made.map((job) => <Video key={job.id} job={job} />)}</ul>
        </section>
      )}
      <WorkflowDialogs onMade={() => videos.refetch()} />
    </WorkflowFrame>
  );
}

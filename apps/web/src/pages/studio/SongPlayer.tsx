/**
 * A song's player with its lyrics. When the song has timed lyrics (`lyrics.lrc`, written by ACE-Step for songs up to
 * 3 minutes) they can scroll along with the music, karaoke style ("Sing along"); otherwise the plain lyrics fold out.
 */
import { useMemo, useState } from 'react';
import { ChevronDown, MicVocal, ScrollText } from 'lucide-react';
import { SyncedLyrics, hasSyncedWords, parseLrc } from '@moonpie/ui/media';
import { api, useQuery } from '../../api';
import { JobAudio } from './media';
import { durationOf } from './util';
import type { Job } from './util';
import './song-player.css';

export const LRC_NAME = 'lyrics.lrc';

/** Whether a finished song has a timed-lyrics file. */
export function hasLrc(job: Job): boolean {
  return job.state === 'succeeded' && job.kind === 'music' && job.files.some((f) => f.name === LRC_NAME);
}

/** The song's timed lyrics, parsed; null while loading, when there are none, or when they carry no words. */
export function useSongLrc(job: Job, enabled: boolean) {
  const q = useQuery(['studio-lrc', job.id], async (signal) => (await api.jobs.blob(api.jobs.urls.file(job.id, LRC_NAME), { signal })).text(), { enabled: enabled && hasLrc(job) });
  const lrc = useMemo(() => (q.data ? parseLrc(q.data) : null), [q.data]);
  return { lrc: lrc && hasSyncedWords(lrc) ? lrc : null, read: q.data !== undefined, error: q.error };
}

type View = 'closed' | 'text' | 'sync';

export function SongPlayer({ job, title, lyrics, compact, startSynced = false }: { job: Job; title?: string; lyrics: string; compact?: boolean; startSynced?: boolean }) {
  const timed = hasLrc(job);
  const [view, setView] = useState<View>(startSynced && timed ? 'sync' : 'closed');
  const [audio, setAudio] = useState<HTMLAudioElement | null>(null);
  // Fetch the LRC only once someone asks for it (a gallery may hold dozens of songs).
  const { lrc, read, error } = useSongLrc(job, view === 'sync');
  const syncFailed = view === 'sync' && !lrc && (error !== null || read);
  const toggle = (v: View) => setView((cur) => (cur === v ? 'closed' : v));
  return (
    <>
      <JobAudio job={job} {...(compact ? { compact } : {})} {...(title ? { title } : {})} onAudio={setAudio} />
      {(lyrics || timed) && (
        <div className="st-song__lyrics st-songlyrics">
          <div className="st-songlyrics__tabs">
            {timed && (
              <button type="button" className={`st-linkbtn st-songlyrics__tab${view === 'sync' ? ' is-on' : ''}`} aria-expanded={view === 'sync'} onClick={() => toggle('sync')} data-testid="song-sing-along" title="Lyrics that scroll and light up in time with the song">
                <MicVocal size={13} aria-hidden /> {view === 'sync' ? 'Hide sing-along' : 'Sing along'}
              </button>
            )}
            {lyrics && (
              <button type="button" className={`st-linkbtn st-songlyrics__tab${view === 'text' ? ' is-on' : ''}`} aria-expanded={view === 'text'} onClick={() => toggle('text')}>
                {timed ? <ScrollText size={13} aria-hidden /> : <ChevronDown size={13} aria-hidden style={{ transform: view === 'text' ? 'rotate(180deg)' : undefined, transition: 'transform .2s' }} />}
                {' '}{view === 'text' ? 'Hide lyrics' : 'Lyrics'}
              </button>
            )}
          </div>
          {view === 'text' && <pre className="st-song__text">{lyrics}</pre>}
          {view === 'sync' && (lrc
            ? <SyncedLyrics lrc={lrc} audio={audio} duration={durationOf(job) || undefined} height={compact ? 200 : 260} />
            : syncFailed
              ? <p className="st-hint st-songlyrics__note">The timed lyrics could not be read.{lyrics ? ' Here are the plain lyrics instead.' : ''}</p>
              : <p className="st-hint st-songlyrics__note">Loading the timed lyrics…</p>)}
          {view === 'sync' && syncFailed && lyrics && <pre className="st-song__text">{lyrics}</pre>}
        </div>
      )}
    </>
  );
}

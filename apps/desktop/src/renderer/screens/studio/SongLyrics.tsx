/**
 * A song in the viewer: the player, and its lyrics. When the song has timed lyrics they scroll along with the music,
 * karaoke style (`SyncedLyrics` of `@moonpie/ui/media`); otherwise, or if they cannot be read, the plain lyrics show.
 */
import { useEffect, useMemo, useState } from 'react';
import { MicVocal, ScrollText } from 'lucide-react';
import { SyncedLyrics, WaveformPlayer, hasSyncedWords, parseLrc, type Lrc } from '@moonpie/ui/media';
import type { JobView } from '../../../shared/media';
import { call } from '../../lib/ipc';
import { LRC_NAME, lrcText, songHasLrc } from './song-lyrics';
import './song-lyrics.css';

function useSongLrc(job: JobView): Lrc | null {
  const [text, setText] = useState<string | null>(null);
  const timed = songHasLrc(job);
  useEffect(() => {
    setText(null);
    if (!timed) return;
    let live = true;
    call('studio.file', { jobId: job.id, which: 'file', name: LRC_NAME }).then(
      (bytes) => {
        if (live) setText(lrcText(bytes));
      },
      () => undefined, // no timed lyrics: the plain ones show
    );
    return () => {
      live = false;
    };
  }, [job.id, timed]);
  return useMemo(() => {
    const lrc = text ? parseLrc(text) : null;
    return lrc && hasSyncedWords(lrc) ? lrc : null;
  }, [text]);
}

export function SongPlayer({ job, src, title, lyrics }: { job: JobView; src: string; title: string; lyrics: string }) {
  const [audio, setAudio] = useState<HTMLAudioElement | null>(null);
  const lrc = useSongLrc(job);
  const [synced, setSynced] = useState(true);
  return (
    <>
      <WaveformPlayer src={src} title={title} onAudio={setAudio} />
      {lrc && lyrics && (
        <div className="row sd-song__tabs">
          <button type="button" className={`sd-song__tab${synced ? ' is-on' : ''}`} aria-pressed={synced} onClick={() => setSynced(true)} data-testid="studio-song-sync">
            <MicVocal size={13} aria-hidden /> Sing along
          </button>
          <button type="button" className={`sd-song__tab${!synced ? ' is-on' : ''}`} aria-pressed={!synced} onClick={() => setSynced(false)}>
            <ScrollText size={13} aria-hidden /> All lyrics
          </button>
        </div>
      )}
      {lrc && (synced || !lyrics) ? <SyncedLyrics lrc={lrc} audio={audio} height={240} /> : lyrics ? <pre className="sd-song__lyrics">{lyrics}</pre> : null}
    </>
  );
}

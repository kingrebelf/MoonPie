/** The narrations of this visit (script mode), newest first: their parts as they are spoken, then the recording. */
import { useEffect, useState } from 'react';
import { Ban, BookOpen, CircleAlert, CircleCheck, Download, Headphones, Hourglass, Layers, Loader, ScrollText, UserRound, X } from 'lucide-react';
import { Badge, Button, IconButton, Meter, Tooltip, useToast } from '@moonpie/ui';
import { WaveformPlayer } from '@moonpie/ui/media';
import type { NarrationPart, SpeechFormat } from '@moonpie/shared';
import { useIncognitoHere } from '../incognito';
import { errorText, saveBlob } from '../util';
import { cancelNarration, dismissNarration, isFinished, retryAudio, stopLive, useNarrations } from './narrations';
import type { Narration } from './narrations';
import { NARRATOR, speakerColor } from './script';

function useObjectUrl(blob: Blob | null): string | null {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!blob) {
      setUrl(null);
      return;
    }
    const u = URL.createObjectURL(blob);
    setUrl(u);
    return () => URL.revokeObjectURL(u);
  }, [blob]);
  return url;
}

const STATE_LABEL: Record<NarrationPart['state'], string> = { waiting: 'waiting', queued: 'queued', running: 'speaking', succeeded: 'ready', failed: 'failed', cancelled: 'cancelled' };

/** A strip of the parts, one block per part, coloured by speaker; the one playing is marked. */
function PartStrip({ item }: { item: Narration }) {
  const parts = item.progress?.parts ?? [];
  if (!parts.length) return null;
  const colorOf = (speaker: string): string => (speaker === NARRATOR ? speakerColor(-1) : speakerColor(Math.max(0, item.speakers.filter((s) => s !== NARRATOR).indexOf(speaker))));
  const total = parts.reduce((n, p) => n + p.characters, 0) || 1;
  return (
    <ol className="vs-parts" aria-label="Parts" data-testid="voice-narration-parts">
      {parts.map((part) => (
        <li
          key={part.n}
          className={`vs-parts__part is-${part.state}${item.playing === part.n ? ' is-playing' : ''}`}
          style={{ ['--vs-who' as string]: colorOf(part.speaker), flexGrow: Math.max(1, Math.round((part.characters / total) * 100)) }}
          title={`Part ${part.n + 1} · ${part.speaker} · ${STATE_LABEL[part.state]}\n${part.preview}`}
        >
          <span className="mp-sr-only">Part {part.n + 1}, {part.speaker}, {STATE_LABEL[part.state]}</span>
        </li>
      ))}
    </ol>
  );
}

function NarrationCard({ item }: { item: Narration }) {
  const toast = useToast();
  const src = useObjectUrl(item.audio);
  const job = item.job;
  const done = isFinished(item);
  const parts = item.progress?.parts ?? [];
  const ready = parts.filter((p) => p.state === 'succeeded').length;
  const format = (job?.params as { response_format?: SpeechFormat } | undefined)?.response_format ?? 'mp3';
  const speaking = parts.find((p) => p.state === 'running');
  const status = !job ? 'Sending…' : job.state === 'succeeded' ? 'Ready' : job.state === 'failed' ? 'Failed' : job.state === 'cancelled' ? 'Cancelled' : job.message ?? 'Queued';
  const tone = job?.state === 'succeeded' ? 'ok' : job?.state === 'failed' ? 'danger' : job?.state === 'cancelled' ? 'neutral' : 'info';
  const cancel = async () => {
    try {
      await cancelNarration(item.id);
    } catch (e) {
      toast.toast({ tone: 'danger', title: 'Could not cancel', description: errorText(e) });
    }
  };
  return (
    <article className="vs-narration" data-testid="voice-narration" data-state={job?.state ?? 'sending'}>
      <header className="vs-narration__head">
        <span className="vs-narration__icon" aria-hidden><ScrollText size={18} /></span>
        <div className="vs-narration__title">
          <div className="mp-eyebrow">{item.progress?.script ? 'Script' : 'Narration'} · {parts.length} part{parts.length === 1 ? '' : 's'}</div>
          <strong>{item.title}</strong>
        </div>
        <Badge size="sm" tone={tone} icon={job?.state === 'succeeded' ? <CircleCheck size={12} /> : job?.state === 'failed' ? <CircleAlert size={12} /> : done ? <Ban size={12} /> : <Loader size={12} className="vs-spin" />}>{status}</Badge>
        {done ? (
          <IconButton size="sm" variant="ghost" label="Hide this narration" onClick={() => dismissNarration(item.id)}><X size={14} /></IconButton>
        ) : (
          <Tooltip content="Stop making it: the parts not spoken yet are dropped"><Button size="sm" variant="ghost" icon={<Ban size={13} />} onClick={() => void cancel()} data-testid="voice-narration-cancel">Cancel</Button></Tooltip>
        )}
      </header>
      {item.speakers.length > 0 && (
        <ul className="vs-narration__cast" aria-label="Voices">
          {item.speakers.map((name) => {
            const index = item.speakers.filter((s) => s !== NARRATOR).indexOf(name);
            return (
              <li key={name} style={{ ['--vs-who' as string]: name === NARRATOR ? speakerColor(-1) : speakerColor(index) }}>
                {name === NARRATOR ? <BookOpen size={12} aria-hidden /> : <UserRound size={12} aria-hidden />} {name}
              </li>
            );
          })}
        </ul>
      )}
      <PartStrip item={item} />
      {!done && (
        <div className="vs-narration__progress">
          <Meter value={parts.length ? ready / parts.length : undefined} label="Parts ready" />
          <span className="vs-note"><Layers size={12} aria-hidden /> {ready} of {parts.length || '…'} parts ready{speaking ? ` · speaking ${speaking.speaker}` : ''}</span>
          {item.live && (
            <span className="vs-note vs-narration__live" data-testid="voice-narration-live">
              <Headphones size={12} aria-hidden /> {item.playing !== null ? `Playing part ${item.playing + 1}` : 'Plays as each part is ready'}
              <Button size="sm" variant="ghost" onClick={() => stopLive(item.id)}>Stop</Button>
            </span>
          )}
        </div>
      )}
      {item.error && <p className="vs-take__error" role="alert">{item.error}</p>}
      {done && job?.state === 'succeeded' && (
        src ? (
          <div className="vs-narration__result">
            <WaveformPlayer src={src} data={item.audio ?? undefined} title={item.title} compact />
            <Button size="sm" variant="outline" icon={<Download size={13} />} onClick={() => item.audio && saveBlob(item.audio, item.title, format)} data-testid="voice-narration-download">Download {format.toUpperCase()}</Button>
          </div>
        ) : item.audioError ? (
          <p className="vs-take__error" role="alert">{item.audioError} <Button size="sm" variant="ghost" onClick={() => void retryAudio(item.id)} data-testid="voice-narration-retry">Try again</Button></p>
        ) : (
          <p className="vs-note"><Hourglass size={12} aria-hidden /> Fetching the recording…</p>
        )
      )}
    </article>
  );
}

/** Nothing until the first narration is sent. */
export function NarrationBoard() {
  const incognito = useIncognitoHere();
  const items = useNarrations().filter((n) => n.incognito === incognito);
  if (!items.length) return null;
  return (
    <section className="vs-board vs-narrations" aria-label="Scripts and narrations" data-testid="voice-narrations">
      {items.map((item) => <NarrationCard key={item.id} item={item} />)}
    </section>
  );
}

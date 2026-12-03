import { useEffect, useId, useState, type FormEvent } from 'react';
import { AudioLines, Download } from 'lucide-react';
import { Button, Callout, Field, Input, Select, Slider, Textarea } from '@moonpie/ui';
import { api, useQuery } from '../../api';
import type { SpeechFormat, SpeechRequest } from '../../api';
import { WaveformPlayer } from '@moonpie/ui/media';
import { errorText, extOf, saveBlob } from './util';

/** A line the server just spoke: the audio came back in the answer itself. */
export interface Take {
  text: string;
  voice: string;
  audio: Blob;
  jobId: string | null;
}

// Formats a browser can play back; the API also takes `pcm` (raw samples), which is for code, not for this page.
const FORMATS: { value: SpeechFormat; label: string }[] = [
  { value: 'mp3', label: 'MP3' }, { value: 'wav', label: 'WAV' }, { value: 'flac', label: 'FLAC' }, { value: 'opus', label: 'Opus' }, { value: 'aac', label: 'AAC' },
];
const MAX = 4096;

export function VoiceForm({ canCreate, denyReason, voicesFromAvatar, onTake }: { canCreate: boolean; denyReason: string; voicesFromAvatar: boolean; onTake: (take: Take) => void }) {
  const [text, setText] = useState('');
  const [voice, setVoice] = useState('af_heart');
  const [speed, setSpeed] = useState(1);
  const [format, setFormat] = useState<SpeechFormat>('mp3');
  const [tried, setTried] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const textId = useId();
  const voiceId = useId();
  // There is no voice list on the speech route. The avatar keeps one (`/v1/avatars/voices`); it is used when the
  // caller may read it, otherwise the voice is typed by id.
  const voices = useQuery('studio-voice-list', (signal) => api.studio.avatar.voices({ signal }), { enabled: voicesFromAvatar });
  const options = voices.data?.kokoro ?? [];

  const err = tried && !text.trim() ? 'Write something to say.' : text.length > MAX ? `Keep it under ${MAX.toLocaleString('en')} characters.` : undefined;
  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setTried(true);
    if (!text.trim() || text.length > MAX || busy) return;
    setBusy(true);
    setError(null);
    try {
      const body: SpeechRequest = { input: text.trim(), voice: voice.trim() || 'af_heart', response_format: format, ...(speed !== 1 ? { speed } : {}) };
      const answer = await api.studio.speech(body);
      onTake({ text: body.input, voice: body.voice ?? 'af_heart', audio: answer.audio, jobId: answer.jobId });
      setTried(false);
    } catch (e2) {
      setError(errorText(e2));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="st-form" onSubmit={(e) => void onSubmit(e)} noValidate>
      <Field label="Text" htmlFor={textId} error={err} action={<span className={`st-count mp-num${text.length > MAX ? ' is-over' : ''}`}>{text.length} / {MAX}</span>}>
        <Textarea id={textId} data-testid="voice-text" rows={6} value={text} invalid={!!err} placeholder="Your render is ready. I saved it to the gallery." onChange={(e) => setText(e.target.value)} className="st-prompt" />
      </Field>
      {options.length > 1 ? (
        <Field label="Voice">
          <Select<string> value={options.some((v) => v.id === voice) ? voice : (options[0]?.id ?? voice)} onChange={setVoice} aria-label="Voice" options={options.map((v) => ({ value: v.id, label: `${v.name} · ${v.language}, ${v.gender}` }))} />
        </Field>
      ) : (
        <Field label="Voice" htmlFor={voiceId} hint="The id of a voice the speech model has. The default is af_heart.">
          <Input id={voiceId} value={voice} maxLength={64} placeholder="af_heart" onChange={(e) => setVoice(e.target.value)} />
        </Field>
      )}
      <Slider label="Speed" value={speed} onChange={setSpeed} min={0.5} max={2} step={0.05} format={(v) => `${v.toFixed(2)}×`} />
      <Field label="Format" hint="What the download is encoded as.">
        <Select<SpeechFormat> value={format} onChange={setFormat} options={FORMATS} aria-label="Format" />
      </Field>
      <div className="st-go">
        {error && <Callout tone="danger" title="The server did not take that" className="st-go__error">{error}</Callout>}
        <Button type="submit" data-testid="voice-speak" variant="gold" size="lg" block loading={busy} disabled={!canCreate} title={canCreate ? undefined : denyReason} icon={<AudioLines size={17} />} className="st-go__btn">Speak it</Button>
        <div className="st-go__est st-go__est--ok" aria-live="polite">
          <span>{busy ? 'Waiting for the audio. The answer is the sound itself, so there is no progress to show.' : 'The line plays here as soon as the server answers.'}</span>
        </div>
        {!canCreate && <p className="st-go__note">{denyReason}</p>}
      </div>
    </form>
  );
}

/** The line that was just spoken, playing from the answer of the request. */
export function LatestTake({ take }: { take: Take }) {
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    const url = URL.createObjectURL(take.audio);
    setSrc(url);
    return () => URL.revokeObjectURL(url);
  }, [take.audio]);
  return (
    <section className="st-take" data-testid="voice-take" aria-label="The line just spoken">
      <header className="st-take__head">
        <div style={{ minWidth: 0 }}>
          <div className="mp-eyebrow">Just spoken · {take.voice}</div>
          <blockquote className="st-take__text">{take.text}</blockquote>
        </div>
        <Button size="sm" variant="outline" icon={<Download size={14} />} onClick={() => saveBlob(take.audio, take.text.slice(0, 40) || 'speech', extOf(take.audio, 'mp3'))}>Download</Button>
      </header>
      {src && <WaveformPlayer src={src} data={take.audio} title={take.text} />}
    </section>
  );
}

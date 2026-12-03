import { useEffect, useId, useRef, useState, type DragEvent, type ReactNode } from 'react';
import { ArrowRight, FileAudio, Mic, Music2, ShieldAlert, Sparkles, Upload, X } from 'lucide-react';
import { Button, Callout, Checkbox, Field, Input } from '@moonpie/ui';
import { MUSIC_UPLOAD_LIMITS } from '@moonpie/shared';
import type { VoiceLibraryEntry } from '@moonpie/shared';
import { songUploadProblem } from '../../api/endpoints/music-upload';
import './music-upload.css';

/*
 * "Sing my upload in a library voice": drop a song you have (WAV, FLAC, MP3 or OGG, up to 10 minutes), pick a cloned
 * voice of your library, and the server takes the vocals out, sings them again in that voice and mixes them back.
 * The voice controls are the Music studio's own (passed in as `fields`), so both swap panels look and work the same.
 */

export interface UploadSing {
  file: File;
  name: string;
  commercial: boolean;
}

const mb = (bytes: number): string => `${(bytes / (1024 * 1024)).toFixed(bytes < 10 * 1024 * 1024 ? 1 : 0)} MB`;
const clock = (s: number): string => `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, '0')}`;

/** The three steps as a picture: your song, a library voice, a new song. */
function Steps({ file, voice }: { file: boolean; voice: boolean }) {
  return (
    <ol className="mu-steps" aria-label="How it works">
      <li className={file ? 'is-done' : ''}><span className="mu-steps__icon"><FileAudio size={16} aria-hidden /></span><small>Your song</small></li>
      <li aria-hidden className="mu-steps__arrow"><ArrowRight size={14} /></li>
      <li className={voice ? 'is-done' : ''}><span className="mu-steps__icon"><Mic size={16} aria-hidden /></span><small>Library voice</small></li>
      <li aria-hidden className="mu-steps__arrow"><ArrowRight size={14} /></li>
      <li><span className="mu-steps__icon"><Sparkles size={16} aria-hidden /></span><small>New song</small></li>
    </ol>
  );
}

/** One song file: dropped, pasted or picked, checked for type and size, previewed with its length. */
function SongDrop({ file, onFile, onTooLong }: { file: File | null; onFile: (f: File | null) => void; onTooLong: (long: boolean) => void }) {
  const input = useRef<HTMLInputElement>(null);
  const [over, setOver] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [url, setUrl] = useState<string | null>(null);
  const [seconds, setSeconds] = useState<number | null>(null);

  useEffect(() => {
    if (!file || typeof URL === 'undefined' || !URL.createObjectURL) return;
    const u = URL.createObjectURL(file);
    setUrl(u);
    setSeconds(null);
    return () => URL.revokeObjectURL(u);
  }, [file]);

  const take = (files: File[]) => {
    const f = files[0];
    if (!f) return;
    const why = songUploadProblem(f);
    setProblem(why ? `${f.name}: ${why}` : null);
    onFile(why ? null : f);
  };
  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setOver(false);
    take([...e.dataTransfer.files]);
  };
  const long = seconds !== null && seconds > MUSIC_UPLOAD_LIMITS.maxSeconds + 0.5;
  useEffect(() => onTooLong(long), [long, onTooLong]);

  return (
    <div
      className={`st-drop mu-drop${over ? ' is-over' : ''}${problem || long ? ' is-invalid' : ''}${file ? ' has-items' : ''}`}
      data-testid="music-upload-drop"
      onDragOver={(e) => { e.preventDefault(); setOver(true); }}
      onDragLeave={() => setOver(false)}
      onDrop={onDrop}
      onPaste={(e) => { const files = [...e.clipboardData.files]; if (files.length) { e.preventDefault(); take(files); } }}
    >
      <input ref={input} type="file" accept=".wav,.flac,.mp3,.ogg,audio/wav,audio/flac,audio/mpeg,audio/ogg" className="mp-sr-only" tabIndex={-1} aria-hidden="true" onChange={(e) => { take([...(e.target.files ?? [])]); e.target.value = ''; }} />
      {file ? (
        <div className="mu-file">
          <span className="mu-file__icon" aria-hidden><FileAudio size={20} /></span>
          <div className="mu-file__body">
            <b className="mp-truncate">{file.name}</b>
            <small className="mp-dim">{mb(file.size)}{seconds !== null ? ` · ${clock(seconds)}` : ''}</small>
            {url && <audio className="mu-file__audio" controls preload="metadata" src={url} onLoadedMetadata={(e) => { const d = e.currentTarget.duration; if (Number.isFinite(d)) setSeconds(d); }} />}
          </div>
          <button type="button" className="st-linkbtn" aria-label="Remove the song" onClick={() => { onFile(null); setProblem(null); }}><X size={14} /></button>
        </div>
      ) : (
        <button type="button" className="st-drop__zone" onClick={() => input.current?.click()}>
          <span className="st-drop__icon" aria-hidden><Upload size={18} /></span>
          <span className="st-drop__text">Drop your song here, or click to choose</span>
          <span className="st-drop__sub">WAV, FLAC, MP3 or OGG · up to {MUSIC_UPLOAD_LIMITS.maxSeconds / 60} min · {MUSIC_UPLOAD_LIMITS.maxBytes / (1024 * 1024)} MB</span>
        </button>
      )}
      {(problem || long) && <p className="mu-drop__error" role="alert">{problem ?? `This song is ${clock(seconds ?? 0)} long; at most ${MUSIC_UPLOAD_LIMITS.maxSeconds / 60} minutes can be sung in another voice.`}</p>}
    </div>
  );
}

/** The panel the Music studio opens from "Sing my upload in a library voice". */
export function UploadSwapPanel({ voices, available, voiceChosen, fields, onClose, onSing }: {
  voices: VoiceLibraryEntry[] | null;
  available: boolean;
  /** A voice is picked in `fields`. */
  voiceChosen: boolean;
  /** The voice, resemblance, pitch and quality controls. */
  fields: ReactNode;
  onClose: () => void;
  onSing: (u: UploadSing) => Promise<void>;
}) {
  const [file, setFile] = useState<File | null>(null);
  const [name, setName] = useState('');
  const [commercial, setCommercial] = useState(false);
  const [busy, setBusy] = useState(false);
  const [tooLong, setTooLong] = useState(false);
  const nameId = useId();
  const ready = available && !!voices && voices.length > 0;

  return (
    <Callout tone="info" className="st-swap-panel mu-panel" title="Sing my upload in a library voice" data-testid="music-upload-panel">
      <Steps file={!!file} voice={voiceChosen} />
      {!available ? 'Singing in a library voice is not installed on this server.' : !voices ? 'Loading your voices…' : voices.length === 0 ? 'Your voice library has no cloned voices yet: add one in the Voice studio first.' : (
        <>
          <SongDrop file={file} onFile={setFile} onTooLong={setTooLong} />
          {fields}
          <Field label="Name" optional htmlFor={nameId} hint="Leave empty to use the file name and the voice.">
            <Input id={nameId} value={name} maxLength={80} placeholder="My song (new voice)" onChange={(e) => setName(e.target.value)} />
          </Field>
          <div className="mu-licence">
            <ShieldAlert size={14} aria-hidden />
            <span>The new song is marked <b>user upload</b> and <b>not for commercial use</b>, unless you tick the box.</span>
          </div>
          <Checkbox checked={commercial} onChange={setCommercial} label="I own this recording (or have permission) and may use it commercially." />
          <p className="st-hint">The vocals are taken out, sung again in the voice you picked and mixed back over the music. Only use songs and voices you have the right to use.</p>
        </>
      )}
      <div className="st-row-btns">
        <Button type="button" variant="ghost" onClick={onClose}>Close</Button>
        {ready && (
          <Button type="button" icon={<Music2 size={14} />} disabled={!file || tooLong || !voiceChosen || busy} loading={busy} data-testid="music-upload-go" onClick={() => {
            if (!file) return;
            setBusy(true);
            void onSing({ file, name: name.trim(), commercial }).finally(() => setBusy(false));
          }}>Sing it</Button>
        )}
      </div>
    </Callout>
  );
}

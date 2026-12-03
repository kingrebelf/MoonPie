import { useEffect, useId, useRef, useState } from 'react';
import { CheckCircle2, FileAudio, Mic, Play, Square, Upload } from 'lucide-react';
import { Button, Callout, Checkbox, Dialog, DialogClose, Field, Input, Segmented, Select, Spinner, Textarea } from '@moonpie/ui';
import type { VoiceCreated, VoiceLimits } from '@moonpie/shared';
import { api, useQuery } from '../../../api';
import { errorText } from '../util';
import { CLONE_ACCEPT, CLONE_MAX_BYTES, CLONE_SCRIPT, parseTags, validateClone, useRecorder, LevelMeter, DevicePicker, TakeCheckNote, TakeList } from '@moonpie/ui/studio';
import type { CloneDraft } from '@moonpie/ui/studio';
import type { Preview } from './preview';

type Source = 'upload' | 'record' | 'clip';
const TEST_LINE = 'Hello! This is my new voice. How does it sound to you?';

export function CloneDialog({ open, onClose, onCreated, limits, preview }: { open: boolean; onClose: () => void; onCreated: (entry: VoiceCreated) => void; limits: VoiceLimits | null; preview: Preview }) {
  const minSeconds = limits?.min_seconds ?? 5;
  const maxBytes = limits?.max_upload_bytes ?? CLONE_MAX_BYTES;
  const [source, setSource] = useState<Source>('upload');
  const [draft, setDraft] = useState<CloneDraft>({ name: '', description: '', language: 'English', tags: '', consent: false, file: null, seconds: null });
  const [filename, setFilename] = useState('');
  const [clip, setClip] = useState({ job: '', start: '', end: '' });
  const [tried, setTried] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [made, setMade] = useState<VoiceCreated | null>(null);
  const [testing, setTesting] = useState(false);
  const rec = useRecorder(30);
  const fileRef = useRef<HTMLInputElement>(null);
  const ids = { name: useId(), desc: useId(), lang: useId(), tags: useId() };
  const clips = useQuery('studio-voice-clips', (signal) => api.jobs.list({ kind: 'voice', state: 'succeeded', limit: 30 }, { signal }), { enabled: open && source === 'clip' });

  useEffect(() => {
    if (!open) return;
    setSource('upload');
    setDraft({ name: '', description: '', language: 'English', tags: '', consent: false, file: null, seconds: null });
    setFilename('');
    setClip({ job: '', start: '', end: '' });
    setTried(false);
    setError(null);
    setMade(null);
    rec.clear();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // Closed (Escape, backdrop, Cancel, Create): stop a recording and give the microphone back.
  useEffect(() => {
    if (!open) rec.clear();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);
  const recordingNow = rec.state === 'recording' || rec.state === 'asking';
  // A take (or file) that has not been cloned yet: closing the dialog asks first (UI-03).
  const unsaved = !made && !busy && (recordingNow || !!draft.file || (source === 'clip' && !!clip.job));

  useEffect(() => {
    if (rec.recording) {
      setDraft((d) => ({ ...d, file: rec.recording?.blob ?? null, seconds: rec.recording?.seconds ?? null }));
      setFilename(rec.recording.filename);
    }
  }, [rec.recording]);

  const forClip = source === 'clip';
  const errors = validateClone(forClip ? { ...draft, file: clip.job ? new Blob() : null, seconds: null } : draft, minSeconds, maxBytes);
  if (forClip && errors.file) errors.file = 'Pick a line from your history.';
  const shown = tried ? errors : {};

  const create = async () => {
    setTried(true);
    setError(null);
    if (Object.keys(errors).length || busy) return;
    setBusy(true);
    try {
      const common = { name: draft.name.trim(), description: draft.description.trim(), language: draft.language.trim(), tags: parseTags(draft.tags), consent: true };
      let entry: VoiceCreated;
      if (forClip) {
        const start = clip.start === '' ? undefined : Number(clip.start);
        const end = clip.end === '' ? undefined : Number(clip.end);
        entry = await api.studio.voices.cloneFrom({ ...common, from_job: { job_id: clip.job, ...(start !== undefined ? { start } : {}), ...(end !== undefined ? { end } : {}) } });
      } else {
        entry = await api.studio.voices.clone({ ...common, source: source === 'record' ? 'recording' : 'upload', file: draft.file as Blob, filename: filename || 'voice.wav' });
      }
      setMade(entry);
      onCreated(entry);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const test = async () => {
    if (!made) return;
    setTesting(true);
    try {
      const answer = await api.studio.speech({ input: TEST_LINE, voice: made.id, response_format: 'mp3' });
      await preview.play(`test-${made.id}`, answer.audio);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setTesting(false);
    }
  };

  const footer = made ? (
    <>
      <Button variant="ghost" icon={testing ? <Spinner size={14} /> : <Play size={14} />} disabled={testing} onClick={() => void test()} data-testid="voice-clone-test">Play a test sentence</Button>
      <Button variant="primary" onClick={onClose} data-testid="voice-clone-done">Use this voice</Button>
    </>
  ) : (
    <>
      <DialogClose />
      <Button variant="gold" loading={busy} onClick={() => void create()} data-testid="voice-clone-create">Clone the voice</Button>
    </>
  );

  return (
    <Dialog open={open} onClose={onClose} confirmClose={unsaved ? { title: 'Discard this recording?', description: 'The take or file you added and the details you typed are not saved. Clone the voice to keep them.', confirmLabel: 'Discard' } : false} title={made ? 'Voice cloned' : 'Clone a voice'} description={made ? undefined : `10 to 20 seconds of one person speaking clearly, no music, little room echo. At least ${minSeconds} seconds of speech is kept after the silences are cut; at most 20.`} width={600} footer={footer} className="vs-dialog">
      {made ? (
        <div className="vs-made" data-testid="voice-clone-result">
          <p className="vs-made__title"><CheckCircle2 size={18} aria-hidden /> <b>{made.name}</b> is in My voices: {made.seconds ? `${made.seconds.toFixed(1)} s of clean speech kept.` : 'ready.'}</p>
          {made.warnings.map((w) => <Callout key={w} tone="warn">{w}</Callout>)}
          <p className="vs-note">It speaks with the Chatterbox engine, so the Emotion sliders all work with it. The avatar can use it too.</p>
          {error && <Callout tone="danger" title="The test sentence did not work">{error}</Callout>}
        </div>
      ) : (
        <form className="vs-clone" onSubmit={(e) => { e.preventDefault(); void create(); }} noValidate>
          <Segmented<Source>
            aria-label="Where the voice comes from"
            value={source}
            onChange={setSource}
            options={[{ value: 'upload', label: 'Upload', icon: <Upload size={14} /> }, { value: 'record', label: 'Record', icon: <Mic size={14} /> }, { value: 'clip', label: 'From a line', icon: <FileAudio size={14} /> }]}
          />
          {source === 'upload' && (
            <Field label="Recording" error={shown.file} hint="WAV, MP3, M4A, OGG, WebM or FLAC, up to 40 MB.">
              <div className="vs-file">
                <input ref={fileRef} type="file" accept={CLONE_ACCEPT} className="mp-sr-only" data-testid="voice-clone-file" aria-label="Choose an audio file" onChange={(e) => {
                  const f = e.target.files?.[0] ?? null;
                  setDraft((d) => ({ ...d, file: f, seconds: null, name: d.name || (f ? f.name.replace(/\.[^.]+$/, '').slice(0, 40) : '') }));
                  setFilename(f?.name ?? '');
                }} />
                <Button type="button" variant="outline" icon={<Upload size={14} />} onClick={() => fileRef.current?.click()}>Choose a file</Button>
                <span className="mp-truncate vs-file__name">{filename || 'No file chosen'}</span>
              </div>
            </Field>
          )}
          {source === 'record' && (
            <div className="vs-record">
              <p className="vs-note">Read this aloud at your normal pace, about 15 seconds:</p>
              <blockquote className="vs-script">{CLONE_SCRIPT.map((line) => <p key={line}>{line}</p>)}</blockquote>
              <div className="vs-record__bar">
                {rec.state === 'recording' ? (
                  <Button type="button" variant="danger" icon={<Square size={14} />} onClick={rec.stop} data-testid="voice-record-stop">Stop</Button>
                ) : (
                  <Button type="button" variant="primary" icon={<Mic size={14} />} loading={rec.state === 'asking'} onClick={() => void rec.start()} data-testid="voice-record-start">{rec.recording ? 'Record again' : 'Start recording'}</Button>
                )}
                <LevelMeter source={rec.meter} />
                <span className="mp-num vs-record__time" aria-live="off">{rec.state === 'recording' ? `${rec.elapsed.toFixed(1)} s` : rec.recording ? `${rec.recording.seconds.toFixed(1)} s` : '0.0 s'}</span>
              </div>
              <DevicePicker kind="audioinput" disabled={recordingNow} />
              <span className="mp-sr-only" aria-live="polite">{rec.state === 'recording' ? 'Recording' : rec.state === 'done' ? 'Recording finished' : ''}</span>
              {rec.state === 'done' && <TakeCheckNote check={rec.recording?.check} />}
              <TakeList takes={rec.takes} current={rec.recording} onPick={rec.pick} disabled={recordingNow} />
              {rec.recording && (
                <Button type="button" size="sm" variant="ghost" icon={<Play size={13} />} onClick={() => void preview.play('recording', rec.recording!.blob)}>Listen back</Button>
              )}
              {rec.state === 'denied' && <Callout tone="warn" title="The microphone is blocked">Allow the microphone for this site in the browser's address bar, or upload a recording instead.</Callout>}
              {rec.state === 'unsupported' && <Callout tone="warn" title="Recording is not available here">This browser cannot record audio on this page (recording needs HTTPS or localhost). Upload a recording instead.</Callout>}
              {rec.state === 'error' && <Callout tone="danger">{rec.error}</Callout>}
              {shown.file && <span className="mp-field__error" role="alert">{shown.file}</span>}
            </div>
          )}
          {source === 'clip' && (
            <div className="vs-clip">
              <Field label="Line from your history" error={shown.file}>
                <Select<string> value={clip.job} onChange={(job) => setClip((c) => ({ ...c, job }))} aria-label="Line" options={[{ value: '', label: clips.loading ? 'Loading…' : 'Pick a line' }, ...(clips.data?.jobs ?? []).map((j) => ({ value: j.id, label: `${String(j.params['input'] ?? j.id).slice(0, 60)}` }))]} />
              </Field>
              <div className="vs-row2">
                <Field label="From (s)" optional><Input type="number" min={0} step={0.1} value={clip.start} onChange={(e) => setClip((c) => ({ ...c, start: e.target.value }))} /></Field>
                <Field label="To (s)" optional><Input type="number" min={0} step={0.1} value={clip.end} onChange={(e) => setClip((c) => ({ ...c, end: e.target.value }))} /></Field>
              </div>
              <p className="vs-note">Useful to copy a voice you made from a clone you only had briefly, or a clip from an avatar call saved there.</p>
            </div>
          )}
          <Field label="Name" htmlFor={ids.name} error={shown.name}>
            <Input id={ids.name} value={draft.name} maxLength={40} data-testid="voice-clone-name" onChange={(e) => setDraft((d) => ({ ...d, name: e.target.value }))} placeholder="Narrator, Grandad, Me on a good day…" />
          </Field>
          <div className="vs-row2">
            <Field label="Language" htmlFor={ids.lang} optional><Input id={ids.lang} value={draft.language} maxLength={40} onChange={(e) => setDraft((d) => ({ ...d, language: e.target.value }))} /></Field>
            <Field label="Tags" htmlFor={ids.tags} optional hint="Comma separated"><Input id={ids.tags} value={draft.tags} maxLength={200} onChange={(e) => setDraft((d) => ({ ...d, tags: e.target.value }))} placeholder="warm, narration" /></Field>
          </div>
          <Field label="Description" htmlFor={ids.desc} optional>
            <Textarea id={ids.desc} rows={2} value={draft.description} maxLength={300} onChange={(e) => setDraft((d) => ({ ...d, description: e.target.value }))} />
          </Field>
          <div className="vs-consent" data-testid="voice-clone-consent">
            <Checkbox checked={draft.consent} onChange={(consent) => setDraft((d) => ({ ...d, consent }))} label="I have the right to use this voice: it is mine, or its owner agreed to it being cloned." />
            {shown.consent && <span className="mp-field__error" role="alert">{shown.consent}</span>}
          </div>
          <p className="vs-note vs-note--muted">Only you (and admins) can see and use voices you clone. Chatterbox marks everything it says with an inaudible watermark.</p>
          {busy && <p className="vs-note vs-note--row" role="status"><Spinner size={14} /> Uploading and cleaning the recording: cutting silence and rumble, evening out the loudness…</p>}
          {error && <Callout tone="danger" title="The voice was not cloned">{error}</Callout>}
        </form>
      )}
    </Dialog>
  );
}

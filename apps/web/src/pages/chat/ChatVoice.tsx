/**
 * Voice in the chat page: the mic button of the composer (dictation through `POST /v1/audio/transcriptions`) and the
 * speaker button on answers (read aloud through `POST /v1/audio/speech`). Neither keeps anything on the server: the
 * transcription job is deleted by the server, and the read-aloud speech job is deleted once its audio has arrived.
 */
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import clsx from 'clsx';
import { AnimatePresence, motion } from 'motion/react';
import { AudioLines, Loader2, Mic, MicOff, Square, Volume2 } from 'lucide-react';
import { IconButton, Tooltip, useToast } from '@moonpie/ui';
import { ApiError, api, isAbortError } from '../../api';
import { recordingType } from '@moonpie/ui/studio';
import { DICTATION_MAX_MS, clock, speakableText } from './lib/voice';
import './chat-voice.css';

// ---------------------------------------------------------------- read aloud

interface ChatVoiceCtx {
  /** Show the speaker button on answers. */
  readAloud: boolean;
}
const Ctx = createContext<ChatVoiceCtx>({ readAloud: false });

export function ChatVoiceProvider({ readAloud, children }: { readAloud: boolean; children: ReactNode }) {
  return <Ctx.Provider value={{ readAloud }}>{children}</Ctx.Provider>;
}

/** One answer is read at a time: starting another stops the one playing. */
let playing: { stop: () => void } | null = null;

type SpeakState = 'idle' | 'loading' | 'playing';

export function ReadAloudAction({ text }: { text: string }) {
  const { readAloud } = useContext(Ctx);
  const [state, setState] = useState<SpeakState>('idle');
  const toast = useToast();
  const handle = useRef<{ stop: () => void } | null>(null);
  useEffect(() => () => handle.current?.stop(), []);

  const stop = useCallback(() => handle.current?.stop(), []);

  const start = async () => {
    const input = speakableText(text);
    if (!input) return;
    playing?.stop();
    const abort = new AbortController();
    let audio: HTMLAudioElement | null = null;
    let url: string | null = null;
    const me = {
      stop: () => {
        abort.abort();
        audio?.pause();
        if (url) URL.revokeObjectURL(url);
        url = null;
        if (playing === me) playing = null;
        if (handle.current === me) handle.current = null;
        setState('idle');
      },
    };
    playing = me;
    handle.current = me;
    setState('loading');
    try {
      const answer = await api.studio.speech({ input, response_format: 'mp3' }, { signal: abort.signal });
      // Read aloud is not a studio take: the server's copy is dropped as soon as the audio is here.
      if (answer.jobId) void api.jobs.remove(answer.jobId).catch(() => undefined);
      if (abort.signal.aborted) return;
      url = URL.createObjectURL(answer.audio);
      audio = new Audio(url);
      audio.onended = () => me.stop();
      audio.onerror = () => me.stop();
      await audio.play();
      if (handle.current === me) setState('playing');
    } catch (error) {
      me.stop();
      if (isAbortError(error)) return;
      toast.toast({ tone: 'danger', title: 'Could not read this answer aloud', description: error instanceof ApiError ? error.message : 'The browser could not play the audio.' });
    }
  };

  if (!readAloud) return null;
  const label = state === 'idle' ? 'Read aloud' : state === 'loading' ? 'Getting the voice ready… click to cancel' : 'Stop reading';
  return (
    <Tooltip content={label}>
      <IconButton label={state === 'idle' ? 'Read answer aloud' : 'Stop reading aloud'} size="sm" variant="ghost" onClick={() => (state === 'idle' ? void start() : stop())} data-testid="chat-read-aloud">
        <AnimatePresence mode="wait" initial={false}>
          <motion.span key={state} className={clsx('chat-ico', state === 'playing' && 'chat-voice__wave')} initial={{ scale: 0.5, opacity: 0 }} animate={{ scale: 1, opacity: 1 }} exit={{ scale: 0.5, opacity: 0 }} transition={{ duration: 0.12 }}>
            {state === 'idle' ? <Volume2 size={15} /> : state === 'loading' ? <Loader2 size={15} className="chat-voice__spin" /> : <AudioLines size={15} />}
          </motion.span>
        </AnimatePresence>
      </IconButton>
    </Tooltip>
  );
}

// ---------------------------------------------------------------- dictation

type MicState = 'idle' | 'asking' | 'recording' | 'transcribing';

export interface DictateButtonProps {
  /** Shown and usable. When false with a `reason`, a crossed-out mic explains why. */
  available: boolean;
  reason: string | null;
  /** The words heard, to put in the message box. */
  onText: (text: string) => void;
}

/** The composer's mic: click to start recording, click again to stop; the words then appear in the box. */
export function DictateButton({ available, reason, onText }: DictateButtonProps) {
  const [state, setState] = useState<MicState>('idle');
  const [elapsed, setElapsed] = useState(0);
  const toast = useToast();
  const rec = useRef<{ recorder: MediaRecorder; stream: MediaStream; chunks: Blob[]; ext: string; cancelled: boolean; timer: number; tick: number; started: number } | null>(null);
  const abort = useRef<AbortController | null>(null);
  const onTextRef = useRef(onText);
  onTextRef.current = onText;

  const release = useCallback(() => {
    const r = rec.current;
    if (!r) return;
    window.clearTimeout(r.timer);
    window.clearInterval(r.tick);
    for (const track of r.stream.getTracks()) track.stop();
    rec.current = null;
  }, []);

  const mounted = useRef(true);
  // Leaving the page stops the microphone and any upload.
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (rec.current) {
        rec.current.cancelled = true;
        if (rec.current.recorder.state !== 'inactive') rec.current.recorder.stop();
      }
      release();
      abort.current?.abort();
    };
  }, [release]);

  const send = useCallback(async (blob: Blob, ext: string) => {
    setState('transcribing');
    const ctrl = new AbortController();
    abort.current = ctrl;
    try {
      const { text } = await api.studio.transcribe(blob, { filename: `dictation.${ext}` }, { signal: ctrl.signal });
      if (text.trim()) onTextRef.current(text.trim());
      else toast.toast({ tone: 'info', title: 'No words heard', description: 'Nothing was said, or it was too quiet. Try again closer to the microphone.' });
    } catch (error) {
      if (!isAbortError(error)) {
        toast.toast({ tone: 'danger', title: 'Could not turn the recording into text', description: error instanceof ApiError ? error.message : 'The server could not be reached.' });
      }
    } finally {
      if (abort.current === ctrl) abort.current = null;
      setState('idle');
    }
  }, [toast]);

  const startRecording = async () => {
    setState('asking');
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
    } catch (error) {
      setState('idle');
      const denied = error instanceof DOMException && (error.name === 'NotAllowedError' || error.name === 'SecurityError');
      toast.toast({ tone: 'warn', title: denied ? 'Microphone blocked' : 'No microphone', description: denied ? 'Allow the microphone for this site in the browser, then try again.' : 'No microphone was found on this device.' });
      return;
    }
    // The page was left while the browser asked for the microphone: let it go at once.
    if (!mounted.current) {
      for (const track of stream.getTracks()) track.stop();
      return;
    }
    const format = typeof MediaRecorder.isTypeSupported === 'function' ? recordingType((t) => MediaRecorder.isTypeSupported(t)) : { mime: '', ext: 'webm' };
    let recorder: MediaRecorder;
    try {
      recorder = format.mime ? new MediaRecorder(stream, { mimeType: format.mime }) : new MediaRecorder(stream);
    } catch {
      for (const track of stream.getTracks()) track.stop();
      setState('idle');
      toast.toast({ tone: 'danger', title: 'This browser cannot record audio' });
      return;
    }
    const started = Date.now();
    const entry = {
      recorder, stream, chunks: [] as Blob[], ext: format.ext, cancelled: false, started,
      // Long recordings stop by themselves.
      timer: window.setTimeout(() => { if (recorder.state === 'recording') recorder.stop(); }, DICTATION_MAX_MS),
      tick: window.setInterval(() => setElapsed(Date.now() - started), 250),
    };
    rec.current = entry;
    recorder.ondataavailable = (e) => { if (e.data.size > 0) entry.chunks.push(e.data); };
    recorder.onstop = () => {
      const { chunks, cancelled, ext } = entry;
      release();
      if (cancelled) {
        setState('idle');
        return;
      }
      const blob = new Blob(chunks, { type: recorder.mimeType || format.mime || 'audio/webm' });
      if (blob.size === 0) {
        setState('idle');
        return;
      }
      void send(blob, ext);
    };
    setElapsed(0);
    recorder.start(1000);
    setState('recording');
  };

  const stopRecording = (cancel: boolean) => {
    const r = rec.current;
    if (!r) return;
    r.cancelled = cancel;
    if (r.recorder.state !== 'inactive') r.recorder.stop();
    else release();
  };

  if (!available) {
    if (!reason) return null;
    return (
      <Tooltip content={reason}>
        <button type="button" className="chat-dock__btn" aria-label="Dictation unavailable" aria-disabled data-testid="chat-dictate">
          <MicOff size={17} />
        </button>
      </Tooltip>
    );
  }

  const tip = state === 'idle' ? 'Dictate: speak, then click again to put the words in the box'
    : state === 'asking' ? 'Waiting for the microphone…'
      : state === 'recording' ? 'Listening. Click to stop and turn it into text (Esc cancels)'
        : 'Turning your words into text… click to cancel';
  return (
    <span className="chat-voice__mic">
      <Tooltip content={tip}>
        <button
          type="button" data-testid="chat-dictate" data-state={state}
          className={clsx('chat-dock__btn', 'chat-voice__micbtn', state === 'recording' && 'chat-voice__micbtn--rec', state === 'transcribing' && 'chat-voice__micbtn--busy')}
          aria-label={state === 'recording' ? 'Stop dictating' : state === 'transcribing' ? 'Cancel transcription' : 'Dictate'}
          aria-pressed={state === 'recording'}
          onClick={() => {
            if (state === 'idle') void startRecording();
            else if (state === 'recording') stopRecording(false);
            else if (state === 'transcribing') abort.current?.abort();
          }}
          onKeyDown={(e) => {
            if (e.key === 'Escape' && state === 'recording') {
              e.preventDefault();
              stopRecording(true);
            }
          }}
        >
          {state === 'recording' && <span className="chat-voice__pulse" aria-hidden />}
          {state === 'transcribing' || state === 'asking' ? <Loader2 size={17} className="chat-voice__spin" /> : state === 'recording' ? <Square size={12} fill="currentColor" /> : <Mic size={17} />}
        </button>
      </Tooltip>
      <AnimatePresence initial={false}>
        {state === 'recording' && (
          <motion.span key="rec" className="chat-voice__rec mp-num" role="status" initial={{ width: 0, opacity: 0 }} animate={{ width: 'auto', opacity: 1 }} exit={{ width: 0, opacity: 0 }} transition={{ duration: 0.16 }}>
            <span className="chat-voice__dot" aria-hidden />
            <span className="chat-voice__bars" aria-hidden><i /><i /><i /><i /></span>
            {clock(elapsed)}
          </motion.span>
        )}
        {state === 'transcribing' && (
          <motion.span key="busy" className="chat-voice__rec chat-voice__rec--busy" role="status" initial={{ width: 0, opacity: 0 }} animate={{ width: 'auto', opacity: 1 }} exit={{ width: 0, opacity: 0 }} transition={{ duration: 0.16 }}>
            <AudioLines size={14} aria-hidden /> Writing…
          </motion.span>
        )}
      </AnimatePresence>
    </span>
  );
}

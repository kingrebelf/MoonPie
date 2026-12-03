/**
 * Talk and listen (docs/DESKTOP.md): the mic button that types what you say into a box (sessions composer, Studio
 * prompts), and the "Read aloud" button under assistant answers. Recording uses the microphone permission the Voice
 * tab already has (main/shell.ts: audio only, the app's own page only); the server does the speech-to-text and the
 * speech, through main (shared/voice-io.ts).
 */
import { createContext, useCallback, useContext, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { Loader2, Mic, Square, Volume2, X } from 'lucide-react';
import { Tooltip } from '@moonpie/ui';
import { DICTATION_MAX_SECONDS, clock, insertDictation, type VoiceTarget } from '../../shared/voice-io';
import { call, errorMessage } from '../lib/ipc';
import { windowReadAloudPlayer } from '../lib/read-aloud';
import { useApp } from '../lib/store';
import { useRecorder, type LevelSource } from '@moonpie/ui/studio';
import './voice-io.css';

/* ------------------------------------------------------------ target */

const TargetContext = createContext<VoiceTarget>({});

/** Which server dictation and read-aloud below this point use (a session's, the Studio's; default: the active one). */
export function VoiceTargetProvider({ value, children }: { value: VoiceTarget; children: ReactNode }) {
  // Leaving a session (or the screen) stops an answer of it being read.
  useEffect(() => (value.sessionId ? () => windowReadAloudPlayer().stop() : undefined), [value.sessionId]);
  return <TargetContext.Provider value={value}>{children}</TargetContext.Provider>;
}

export const useVoiceTarget = (): VoiceTarget => useContext(TargetContext);

/* --------------------------------------------------------- dictation */

export type DictationPhase = 'idle' | 'asking' | 'recording' | 'transcribing';

/** Record the microphone, send it to the server, and hand back the words. */
export function useDictation(onText: (text: string) => void, target?: VoiceTarget) {
  const toast = useApp((s) => s.toast);
  const ctxTarget = useVoiceTarget();
  const rec = useRecorder(DICTATION_MAX_SECONDS, { echoCancellation: true, noiseSuppression: true, autoGainControl: true });
  const [transcribing, setTranscribing] = useState(false);
  const discard = useRef(false);
  const latest = useRef({ onText, target: target ?? ctxTarget });
  latest.current = { onText, target: target ?? ctxTarget };

  useEffect(() => {
    if (rec.state === 'denied') {
      toast('warn', 'The microphone is blocked', "Allow Moon-Pie to use the microphone in your system's privacy settings.");
      rec.clear();
    } else if (rec.state === 'unsupported' || rec.state === 'error') {
      toast('danger', 'The microphone could not be opened', rec.error ?? 'This computer has no way to record here.');
      rec.clear();
    }
    if (rec.state !== 'done' || !rec.recording) return;
    const recording = rec.recording;
    rec.clear();
    if (discard.current) {
      discard.current = false;
      return;
    }
    if (recording.seconds < 0.4 || recording.blob.size === 0) {
      toast('info', 'Too short to hear', 'Hold the mic on a little longer, then press it again to stop.');
      return;
    }
    setTranscribing(true);
    void recording.blob
      .arrayBuffer()
      .then((buf) => call('voice.transcribe', { audio: { data: new Uint8Array(buf), mime: recording.blob.type, name: recording.filename }, ...latest.current.target }))
      .then((res) => {
        if (res.text) latest.current.onText(res.text);
        else toast('info', 'Nothing was heard', 'The recording had no words the server could make out.');
      })
      .catch((e: unknown) => toast('danger', 'Dictation failed', errorMessage(e)))
      .finally(() => setTranscribing(false));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rec.state, rec.recording]);

  const phase: DictationPhase = transcribing ? 'transcribing' : rec.state === 'asking' ? 'asking' : rec.state === 'recording' ? 'recording' : 'idle';
  const toggle = useCallback(() => {
    if (phase === 'recording') rec.stop();
    else if (phase === 'idle') {
      discard.current = false;
      void rec.start();
    }
  }, [phase, rec]);
  const cancel = useCallback(() => {
    discard.current = true;
    rec.stop();
  }, [rec]);
  return { phase, meter: rec.meter, elapsed: rec.elapsed, toggle, cancel };
}

const BAR_WEIGHTS = [0.55, 0.8, 1, 0.8, 0.55];
const barScale = (level: number, w: number): string => `scaleY(${Math.max(0.15, Math.min(1, level * 1.6 * w))})`;

/** Five bars that follow the voice level (0..1), moved by the level source itself: no React render per frame (UI-23). */
function LevelBars({ source }: { source: LevelSource }) {
  const box = useRef<HTMLSpanElement>(null);
  useEffect(() => source.subscribe((level) => {
    const bars = box.current?.children;
    if (!bars) return;
    BAR_WEIGHTS.forEach((w, i) => { const bar = bars[i] as HTMLElement | undefined; if (bar) bar.style.transform = barScale(level, w); });
  }), [source]);
  const level = source.get();
  return (
    <span ref={box} className="vio-bars" aria-hidden>
      {BAR_WEIGHTS.map((w, i) => <span key={i} style={{ transform: barScale(level, w) }} />)}
    </span>
  );
}

export interface DictateButtonProps {
  /** Called with the words heard (the caller puts them into its box, e.g. with `insertDictation`). */
  onText(text: string): void;
  target?: VoiceTarget;
  disabled?: boolean;
  /** `compact`: an icon only until it records (Studio prompt boxes). */
  compact?: boolean;
  testId?: string;
}

/** The mic button: press to talk, press again to stop; the words land in the box. Esc while recording throws it away. */
export function DictateButton({ onText, target, disabled, compact, testId = 'dictate' }: DictateButtonProps) {
  const d = useDictation(onText, target);
  const recording = d.phase === 'recording';
  const cancelRef = useRef(d.cancel);
  cancelRef.current = d.cancel;

  useEffect(() => {
    if (!recording) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        cancelRef.current();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [recording]);

  if (recording) {
    return (
      <span className="vio-rec" data-testid={`${testId}-recording`} role="status" aria-live="polite">
        <span className="vio-rec__dot" aria-hidden />
        <LevelBars source={d.meter} />
        <span className="vio-rec__time mp-num">{clock(d.elapsed)}</span>
        <Tooltip content="Throw this recording away (Esc)">
          <button type="button" className="vio-rec__btn" aria-label="Cancel dictation" onClick={d.cancel} data-testid={`${testId}-cancel`}>
            <X size={13} />
          </button>
        </Tooltip>
        <Tooltip content="Stop and type what I said">
          <button type="button" className="vio-rec__btn vio-rec__btn--stop" aria-label="Stop and type it in" onClick={d.toggle} data-testid={`${testId}-stop`}>
            <Square size={11} fill="currentColor" />
            {!compact && <span>Done</span>}
          </button>
        </Tooltip>
      </span>
    );
  }
  const busy = d.phase === 'transcribing' || d.phase === 'asking';
  return (
    <Tooltip content={d.phase === 'transcribing' ? 'Writing down what you said…' : d.phase === 'asking' ? 'Opening the microphone…' : `Dictate: talk and the words are typed in for you (up to ${DICTATION_MAX_SECONDS / 60} minutes)`}>
      <button
        type="button"
        className={`mp-btn mp-btn--ghost mp-btn--sm mp-btn--icon vio-mic${compact ? ' vio-mic--compact' : ''}`}
        aria-label={d.phase === 'transcribing' ? 'Writing down what you said' : 'Dictate'}
        data-busy={busy || undefined}
        disabled={disabled || busy}
        onClick={d.toggle}
        data-testid={testId}
      >
        {busy ? <Loader2 size={16} className="vio-spin" /> : <Mic size={16} />}
      </button>
    </Tooltip>
  );
}

/* -------------------------------------------------------- read aloud */

export function useReadAloud() {
  const player = windowReadAloudPlayer();
  return { player, state: useSyncExternalStore(player.subscribe, player.get) };
}

/** "Read aloud" under an answer: the server speaks it (piece by piece for long ones); press again to stop. */
export function ReadAloudButton({ id, text, target }: { id: string; text: string; target?: VoiceTarget }) {
  const toast = useApp((s) => s.toast);
  const ctxTarget = useVoiceTarget();
  const { player, state } = useReadAloud();
  const mine = state.id === id && state.phase !== 'idle';
  const loading = mine && state.phase === 'loading';
  const onClick = () => {
    player.toggle(id, text, target ?? ctxTarget).catch((e: unknown) => toast('danger', 'Could not read it aloud', errorMessage(e)));
  };
  const label = !mine ? 'Read aloud' : loading ? (state.part === 0 ? 'Preparing…' : `Part ${state.part + 1} of ${state.parts}…`) : state.parts > 1 ? `Stop (${state.part + 1}/${state.parts})` : 'Stop';
  const hint = !mine ? 'Have the server read this answer out loud (code is skipped)' : state.truncated ? 'Reading the start of this long answer. Press to stop.' : 'Press to stop reading';
  return (
    <Tooltip content={hint}>
      <button type="button" className={`mp-code-copy vio-read${mine ? ' is-active' : ''}`} onClick={onClick} aria-pressed={mine} aria-label={mine ? 'Stop reading aloud' : 'Read aloud'} data-testid="read-aloud">
        <span className="vio-read__icon" aria-hidden>
          {loading ? <Loader2 size={14} className="vio-spin" /> : mine ? <Square size={12} fill="currentColor" /> : <Volume2 size={14} />}
        </span>
        <span className="mp-code-copy-text">{label}</span>
        {mine && state.phase === 'playing' && <span className="vio-wave" aria-hidden><span /><span /><span /></span>}
      </button>
    </Tooltip>
  );
}

/**
 * A text box with a mic in its corner (the Studio's prompt boxes): what you say is added to `value`. Requests go to
 * the Studio's server, incognito while the Studio is.
 */
export function DictationBox({ value, onChange, children, target = { studio: true }, testId = 'studio-dictate' }: { value: string; onChange(next: string): void; children: ReactNode; target?: VoiceTarget; testId?: string }) {
  const latest = useRef(value);
  latest.current = value;
  return (
    <div className="vio-field">
      {children}
      <span className="vio-field__mic">
        <DictateButton compact target={target} onText={(spoken) => onChange(insertDictation(latest.current, spoken))} testId={testId} />
      </span>
    </div>
  );
}

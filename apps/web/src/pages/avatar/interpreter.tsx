/**
 * Interpreter mode of the live avatar: the language pair and voice (the bar above the call controls), "where the
 * seconds go" (the side card), and the two-language transcript. The call itself is `call.ts`; what a turn carries is
 * `lib/interpreter.ts`.
 */
import { useEffect, useRef } from 'react';
import { ArrowLeftRight, Captions, Ear, Languages, Mic, Send, Timer, UserRound } from 'lucide-react';
import { Button, Segmented, Select, Switch, Tooltip } from '@moonpie/ui';
import { languageName } from '@moonpie/shared';
import type { InterpretOptions } from '@moonpie/shared';
import type { TranscriptLine } from './call';
import { ownVoice, setLanguage, stageRows } from './lib/interpreter';
import type { InterpreterPrefs } from './lib/interpreter';

export interface InterpreterBarProps {
  prefs: InterpreterPrefs;
  options: InterpretOptions | null;
  hasSample: boolean;
  onChange: (next: InterpreterPrefs) => void;
}

/** "I speak English ⇄ they speak Spanish", the voice, and how the conversation runs. */
export function InterpreterBar({ prefs, options, hasSample, onChange }: InterpreterBarProps) {
  const languages = (options?.languages ?? []).map((l) => ({ value: l.code, label: l.fast ? l.name : `${l.name} (slower voice)` }));
  const list = languages.length ? languages : [prefs.from, prefs.to].map((code) => ({ value: code, label: languageName(code) }));
  const own = ownVoice(prefs, hasSample);
  return (
    <div className="av-interp" data-testid="interpreter-bar">
      <div className="av-interp__pair">
        <label>
          <span>I speak</span>
          <Select size="sm" value={prefs.from} options={list} onChange={(code) => onChange(setLanguage(prefs, 'from', code))} aria-label="The language I speak" data-testid="interpreter-from" />
        </label>
        <Tooltip content="Swap the two languages">
          <button type="button" className="av-interp__swap" aria-label="Swap the two languages" onClick={() => onChange({ ...prefs, from: prefs.to, to: prefs.from })} data-testid="interpreter-swap">
            <ArrowLeftRight size={15} aria-hidden />
          </button>
        </Tooltip>
        <label>
          <span>They speak</span>
          <Select size="sm" value={prefs.to} options={list} onChange={(code) => onChange(setLanguage(prefs, 'to', code))} aria-label="The language they speak" data-testid="interpreter-to" />
        </label>
        <span className="av-interp__grow" />
        <Segmented
          size="sm"
          aria-label="Voice"
          value={prefs.voice === 'mine' && own.ok ? 'mine' : 'builtin'}
          onChange={(voice) => onChange({ ...prefs, voice })}
          options={[
            { value: 'mine', label: 'My voice (slower)', title: own.ok ? 'Your cloned voice speaks the other language: about 3 seconds a sentence.' : own.why },
            { value: 'builtin', label: 'Built-in (fast)', title: 'A built-in voice of the other language: well under a second a sentence.' },
          ]}
        />
      </div>
      {prefs.voice === 'mine' && !own.ok && <p className="av-interp__hint" role="status" data-testid="interpreter-voice-hint">{own.why} Until then a built-in voice speaks.</p>}
      <div className="av-interp__toggles">
        <Switch checked={prefs.sentences} onChange={(sentences) => onChange({ ...prefs, sentences })} label="Speak sentence by sentence, do not wait for the end" />
        <Switch checked={prefs.conversation} onChange={(conversation) => onChange({ ...prefs, conversation })} label="Conversation: the other person answers on this microphone" />
        {prefs.conversation && <Switch checked={prefs.speak_back} onChange={(speak_back) => onChange({ ...prefs, speak_back })} label={`Say their words aloud in ${languageName(prefs.from)} (off: captions only)`} />}
      </div>
      <p className="av-interp__tip">Speak in whole sentences, then pause. The avatar says it in {languageName(prefs.to)} a few seconds later; captions show both languages so names and numbers can be checked.</p>
    </div>
  );
}

/** "Where the seconds go": each stage of the last sentence, or the estimates before the first one. */
export function SecondsCard({ timings, options, voice, llm }: { timings: Partial<Record<string, number>> | null; options: InterpretOptions | null; voice: 'mine' | 'builtin'; llm: string }) {
  const { rows, total, measured } = stageRows(timings, options?.estimate, voice, llm);
  const longest = Math.max(0.2, ...rows.map((row) => row.seconds));
  const ICONS = { listen: <Ear size={14} aria-hidden />, translate: <Languages size={14} aria-hidden />, speak: <Mic size={14} aria-hidden />, lips: <UserRound size={14} aria-hidden /> };
  return (
    <section className="av-card av-seconds" aria-labelledby="av-seconds-h" data-testid="interpreter-seconds" data-measured={measured ? '1' : '0'}>
      <div className="av-cardhead"><h2 id="av-seconds-h"><Timer size={15} aria-hidden /> Where the seconds go</h2></div>
      <ul>
        {rows.map((row) => (
          <li key={row.key} data-stage={row.key}>
            <span className="av-seconds__name">{ICONS[row.key]} <b>{row.label}</b> <small>{row.what}</small></span>
            <span className="av-seconds__value mp-num">{row.measured ? '' : '~'}{row.seconds.toFixed(2)} s</span>
            <span className="av-seconds__bar" aria-hidden><i style={{ width: `${Math.max(3, Math.round((row.seconds / longest) * 100))}%` }} /></span>
          </li>
        ))}
      </ul>
      <p className="av-seconds__total"><span>{measured ? 'Last sentence, to the first moving lips' : `Estimate, ${voice === 'mine' ? 'cloned voice' : 'built-in voice'}`}</span><b className="mp-num">{measured ? '' : 'about '}{total.toFixed(1)} s</b></p>
      <p className="av-note">
        {voice === 'mine'
          ? 'Your own voice is consecutive interpreting: a pause of four to six seconds. A built-in voice cuts it to about two.'
          : 'A built-in voice answers in about two seconds. Your own cloned voice takes about three seconds more per sentence.'}
      </p>
      <div className="av-voicemail">
        <Send size={16} aria-hidden />
        <p><b>Video voicemail.</b> For a message rather than a conversation: make a talking video once in the Avatar studio, then press Translate on it to send it in other languages.</p>
        {/* A plain link: this panel also runs in the focused studio page, which has no router. */}
        <a className="mp-btn mp-btn--sm" href="/studio/avatar" data-testid="interpreter-voicemail">Open the Avatar studio</a>
      </div>
    </section>
  );
}

/** Both languages of every sentence: what was said, and under it what it became. */
export function InterpreterTranscript({ lines, from, to }: { lines: TranscriptLine[]; from: string; to: string }) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = box.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [lines]);
  return (
    <div ref={box} className="av-log av-log--interp" role="log" aria-live="polite" aria-relevant="additions" aria-label="Interpreted conversation" tabIndex={0} data-testid="interpreter-transcript">
      {lines.length === 0 && <p className="av-log__empty"><Captions size={14} aria-hidden /> What is said appears here in {languageName(from)} and {languageName(to)}.</p>}
      {lines.map((line) => {
        if (!line.speaker) {
          return (
            <p key={line.id} className={`av-line av-line--${line.who}`} data-who={line.who}>
              <span className="av-line__who">{line.who === 'error' ? 'Problem' : line.who === 'you' ? 'You' : 'Note'}</span>
              <span className="av-line__text">{line.text}</span>
            </p>
          );
        }
        return (
          <p key={line.id} className={`av-line av-pair av-pair--${line.speaker}`} aria-busy={line.live === true} data-who={line.speaker} data-testid="interpreter-line">
            <span className="av-line__who">{line.speaker === 'me' ? 'You' : 'Them'}</span>
            <span className="av-pair__text">
              <span className="av-pair__said" lang={line.language}>{line.text}</span>
              <span className="av-pair__became av-line__text" lang={line.into}>{line.translation || (line.live ? 'translating…' : '')}{line.interrupted && <span className="av-line__cut"> (interrupted)</span>}</span>
            </span>
          </p>
        );
      })}
    </div>
  );
}

/** The two hold-to-talk buttons of a two-person conversation. */
export function HoldPair({ holding, disabled, from, to, onHold }: { holding: boolean; disabled: boolean; from: string; to: string; onHold: (down: boolean, speaker: 'me' | 'them') => void }) {
  const button = (speaker: 'me' | 'them', label: string) => (
    <Button
      size="lg"
      icon={<Mic size={17} />}
      disabled={disabled}
      onPointerDown={() => onHold(true, speaker)}
      onPointerUp={() => onHold(false, speaker)}
      onPointerLeave={() => onHold(false, speaker)}
      onKeyDown={(e) => { if ((e.key === ' ' || e.key === 'Enter') && !e.repeat) { e.preventDefault(); onHold(true, speaker); } }}
      onKeyUp={(e) => { if (e.key === ' ' || e.key === 'Enter') onHold(false, speaker); }}
      onBlur={() => onHold(false, speaker)}
      data-testid={`interpreter-hold-${speaker}`}
    >
      {label}
    </Button>
  );
  return (
    <>
      {button('me', holding ? 'Listening… release to send' : `Hold: I talk (${languageName(from)})`)}
      {button('them', `Hold: they talk (${languageName(to)})`)}
    </>
  );
}

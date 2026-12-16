/**
 * Live mode, the screen: pick a character, start the call and talk (microphone or typing). The character's ASCII
 * face talks back in its own voice; everything the background agent does scrolls underneath. "Behind the scenes"
 * shows the briefs the character sends the agent and the narrator's decisions. Shared by the web app and the
 * desktop app; each hands in its own `LiveBackend`, speech and transcription.
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import clsx from 'clsx';
import {
  AlertTriangle, Brain, CheckCircle2, Circle, Clapperboard, Eye, EyeOff, Hand, HelpCircle, Loader2, MessageSquareText, Mic, MicOff, Phone, PhoneOff, Send, ShieldQuestion,
  Square, Users, Wrench, XCircle,
} from 'lucide-react';
import { Button, Callout, Input, Segmented, StatusPill } from '../components/core';
import { LiveDirector, type LiveBackend, type LiveState } from './director';
import { LiveFace } from './LiveFace';
import { PERSONAS, allWhiskers, personaById, type Persona } from './personas';
import { LiveMic, LiveSpeaker, type SpeechFetch } from './voice';
import type { WorkItem } from './work';
import './live.css';

export interface LiveStageProps {
  backend: LiveBackend;
  /** The server's voice for one piece of text (raw PCM). Null: the browser's voice. */
  speech: SpeechFetch | null;
  /** A spoken sentence (16 kHz WAV) to text. Null: typing only. */
  transcribe: ((wav: Blob, signal: AbortSignal) => Promise<string>) | null;
  /** Keep memories about the user (off in incognito). */
  remember?: boolean;
  /** Open the background agent's own session (its full transcript). */
  onOpenWork?: (() => void) | null;
  /** Where the user's choices are kept (persona, chattiness). */
  storageKey?: string;
}

const PHASE_LABEL: Record<LiveState['phase'], [string, string]> = {
  off: ['stopped', 'Not started'],
  starting: ['loading', 'Starting'],
  listening: ['ready', 'Listening'],
  hearing: ['running', 'Hearing you'],
  thinking: ['running', 'Thinking'],
  speaking: ['ready', 'Talking'],
};

function load<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw === null ? fallback : (JSON.parse(raw) as T);
  } catch {
    return fallback;
  }
}
function save(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* optional */
  }
}

const KIND_ICON: Record<WorkItem['kind'], typeof Wrench> = {
  brief: Clapperboard,
  tool: Wrench,
  text: MessageSquareText,
  todo: CheckCircle2,
  ask: HelpCircle,
  permission: ShieldQuestion,
  subagent: Users,
  done: CheckCircle2,
  error: AlertTriangle,
  memory: Brain,
  note: Circle,
};

function StateIcon({ item }: { item: WorkItem }) {
  if (item.state === 'running') return <Loader2 size={14} className="live-spin" aria-label="working" />;
  if (item.state === 'failed') return <XCircle size={14} aria-label="failed" />;
  const Icon = KIND_ICON[item.kind];
  return <Icon size={14} aria-hidden />;
}

function WorkFeed({ items, backstage, state, director }: { items: WorkItem[]; backstage: boolean; state: LiveState; director: LiveDirector | null }) {
  const box = useRef<HTMLDivElement>(null);
  const shown = useMemo(() => items.filter((i) => backstage || !i.backstage), [items, backstage]);
  const stick = useRef(true);
  useEffect(() => {
    const el = box.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [shown]);
  return (
    <div className="live-feed" data-testid="live-feed">
      <div
        ref={box}
        className="live-feed__list"
        role="log"
        aria-live="off"
        aria-label="Work in the background"
        tabIndex={0}
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
        }}
      >
        {shown.length === 0 && <p className="live-feed__empty">When you ask for something, the work shows up here as it happens.</p>}
        {shown.map((i) => (
          <div key={i.id} className={clsx('live-item', `live-item--${i.kind}`, `live-item--${i.state}`, i.backstage && 'live-item--backstage')} data-kind={i.kind}>
            <span className="live-item__icon">
              <StateIcon item={i} />
            </span>
            <span className="live-item__text">
              <span className="live-item__title">{i.title}</span>
              {i.detail && <span className="live-item__detail">{i.detail}</span>}
            </span>
            <time className="live-item__time">{new Date(i.at).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit', second: '2-digit' })}</time>
          </div>
        ))}
      </div>
      {state.permission && (
        <div className="live-need" data-testid="live-permission">
          <ShieldQuestion size={16} aria-hidden />
          <span>Wants to {state.permission.summary || state.permission.tool}</span>
          <Button size="sm" variant="primary" onClick={() => director?.decide(true)}>Allow</Button>
          <Button size="sm" variant="ghost" onClick={() => director?.decide(false)}>Refuse</Button>
        </div>
      )}
      {state.ask && state.ask.options.length > 0 && (
        <div className="live-need" data-testid="live-question">
          <HelpCircle size={16} aria-hidden />
          <span>{state.ask.question}</span>
          {state.ask.options.slice(0, 4).map((o) => (
            <Button key={o} size="sm" onClick={() => director?.answer(o)}>{o}</Button>
          ))}
        </div>
      )}
    </div>
  );
}

function PersonaPicker({ value, onPick }: { value: string; onPick: (p: Persona) => void }) {
  return (
    <div className="live-personas" role="radiogroup" aria-label="Character">
      {PERSONAS.map((p) => (
        <button key={p.id} type="button" role="radio" aria-checked={p.id === value} className={clsx('live-persona', p.id === value && 'live-persona--on')} onClick={() => onPick(p)} data-testid={`live-persona-${p.id}`}>
          <LiveFace persona={p} mood={p.resting === 'bored' ? 'smirk' : p.resting} still columns={64} className="live-persona__face" label={p.name} />
          <span className="live-persona__name">{p.name}</span>
          <span className="live-persona__tag">{p.tagline}</span>
        </button>
      ))}
    </div>
  );
}

export function LiveStage({ backend, speech, transcribe, remember = true, onOpenWork = null, storageKey = 'moonpie.live' }: LiveStageProps) {
  const [personaId, setPersonaId] = useState<string>(() => load(`${storageKey}.persona`, PERSONAS[0]?.id ?? 'rook'));
  const persona = personaById(personaId);
  const [chatty, setChatty] = useState<'0' | '1' | '2'>(() => load(`${storageKey}.chatty`, '1'));
  const [backstage, setBackstage] = useState(false);
  const [micWanted, setMicWanted] = useState<boolean>(() => load(`${storageKey}.mic`, true));
  const [micError, setMicError] = useState<string | null>(null);
  const [micOn, setMicOn] = useState(false);
  const [text, setText] = useState('');
  const [director, setDirector] = useState<LiveDirector | null>(null);
  const speaker = useMemo(() => new LiveSpeaker(persona, speech ?? (async () => null)), []); // eslint-disable-line react-hooks/exhaustive-deps
  speaker.fetchSpeech = speech ?? (async () => null);
  speaker.browserOnly = speech === null;
  const mic = useRef<LiveMic | null>(null);
  const transcribing = useRef<AbortController | null>(null);

  const idle = useMemo(() => new LiveDirector({ persona, backend, voice: speaker }), []); // eslint-disable-line react-hooks/exhaustive-deps
  const active = director ?? idle;
  const state = useSyncExternalStore(active.subscribe, active.getState, active.getState);
  const live = director !== null;

  const pick = useCallback(
    (p: Persona) => {
      setPersonaId(p.id);
      save(`${storageKey}.persona`, p.id);
      speaker.persona = p;
      speaker.clearFillers();
      if (director) {
        director.setPersona(p);
        void speaker.prime(allWhiskers(p));
      }
    },
    [director, speaker, storageKey],
  );

  const startMic = useCallback(
    async (d: LiveDirector) => {
      if (!transcribe) return;
      setMicError(null);
      const m = new LiveMic(
        {
          onStart: () => d.bargeIn(),
          onNoise: () => d.heardNothing(),
          onPause: () => d.paused(),
          onSentence: (wav) => {
            d.heard();
            transcribing.current?.abort();
            const abort = new AbortController();
            transcribing.current = abort;
            transcribe(wav, abort.signal)
              .then((said) => {
                if (!abort.signal.aborted) d.userSaid(said);
              })
              .catch(() => !abort.signal.aborted && d.heardNothing());
          },
        },
        { guard: () => speaker.speaking },
      );
      try {
        await m.start();
        mic.current = m;
        setMicOn(true);
      } catch (e) {
        setMicError(e instanceof Error && e.name === 'NotAllowedError' ? 'The microphone is blocked for this page. Allow it in the browser, or type instead.' : 'No microphone could be opened. You can type instead.');
        setMicOn(false);
      }
    },
    [speaker, transcribe],
  );

  const stopMic = useCallback(() => {
    mic.current?.stop();
    mic.current = null;
    setMicOn(false);
  }, []);

  const start = useCallback(async () => {
    speaker.unlock();
    speaker.persona = persona;
    const d = new LiveDirector({ persona, backend, voice: speaker, chattiness: Number(chatty), remember });
    setDirector(d);
    void speaker.prime(allWhiskers(persona));
    await d.start();
    if (micWanted) await startMic(d);
  }, [backend, chatty, micWanted, persona, remember, speaker, startMic]);

  const end = useCallback(async () => {
    stopMic();
    transcribing.current?.abort();
    const d = director;
    setDirector(null);
    await d?.stop();
  }, [director, stopMic]);

  useEffect(() => () => {
    mic.current?.stop();
    void director?.stop();
  }, [director]);

  useEffect(() => {
    if (director) director.chattiness = Number(chatty);
    save(`${storageKey}.chatty`, chatty);
  }, [chatty, director, storageKey]);

  // Escape stops the character talking.
  useEffect(() => {
    if (!director) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') director.interrupt();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [director]);

  const send = (): void => {
    const t = text.trim();
    if (!t || !director) return;
    setText('');
    director.userSaid(t);
  };

  const [label, status] = [PHASE_LABEL[state.phase][1], PHASE_LABEL[state.phase][0]];
  const level = useCallback(() => speaker.level(), [speaker]);
  const recent = state.lines.slice(-6);

  return (
    <div className="live" data-phase={state.phase} data-testid="live">
      {!live && (
        <section className="live-card">
          <h2>Pick who you talk to</h2>
          <p className="live-muted">They chat with you while an agent does the work in the background, with every tool it normally has. Interrupt any time by talking, pressing Stop or Escape.</p>
          <PersonaPicker value={persona.id} onPick={pick} />
          <details className="live-story">
            <summary>{persona.name}'s story</summary>
            <p>{persona.backstory}</p>
          </details>
        </section>
      )}

      <section className="live-main">
        <div className="live-stage">
          <LiveFace persona={live ? state.persona : persona} mood={live ? state.mood : persona.resting} level={level} className="live-stage__face" />
          <div className="live-stage__top">
            <StatusPill status={status} label={label} data-testid="live-phase" data-phase={state.phase} />
            {state.running && <StatusPill status="running" label="Working in the background" />}
            {state.firstWordMs !== null && <span className="live-stage__ms" title="From what you said to the first spoken word">{(state.firstWordMs / 1000).toFixed(1)} s</span>}
          </div>
          {state.caption && <p className="live-stage__caption" data-testid="live-caption">{state.caption}</p>}
          {!live && (
            <div className="live-stage__start">
              <Button variant="primary" size="lg" icon={<Phone size={18} />} onClick={() => void start()} data-testid="live-start">
                Talk to {persona.name}
              </Button>
            </div>
          )}
        </div>

        {live && (
          <div className="live-controls">
            <Button variant={state.phase === 'speaking' ? 'primary' : 'default'} icon={<Square size={15} />} onClick={() => director?.interrupt()} disabled={state.phase !== 'speaking' && state.phase !== 'thinking'} title="Stop talking (Esc)" data-testid="live-interrupt">
              Stop
            </Button>
            {transcribe && (
              <Button
                icon={micOn ? <Mic size={15} /> : <MicOff size={15} />}
                active={micOn}
                onClick={() => {
                  const next = !micOn;
                  setMicWanted(next);
                  save(`${storageKey}.mic`, next);
                  if (next && director) void startMic(director);
                  else stopMic();
                }}
                data-testid="live-mic"
              >
                {micOn ? 'Mic on' : 'Mic off'}
              </Button>
            )}
            <Segmented
              size="sm"
              aria-label="How often they talk about the work"
              value={chatty}
              onChange={setChatty}
              options={[
                { value: '0', label: 'Quiet', title: 'Only when it matters: done, a question, a problem' },
                { value: '1', label: 'Normal', title: 'Key moments and the odd update' },
                { value: '2', label: 'Chatty', title: 'Frequent updates and banter' },
              ]}
            />
            <Button variant="ghost" icon={backstage ? <EyeOff size={15} /> : <Eye size={15} />} onClick={() => setBackstage(!backstage)} data-testid="live-backstage">
              {backstage ? 'Hide behind the scenes' : 'Behind the scenes'}
            </Button>
            {state.running && (
              <Button variant="ghost" icon={<Hand size={15} />} onClick={() => director?.stopWork()}>
                Stop the work
              </Button>
            )}
            {onOpenWork && (
              <Button variant="ghost" onClick={onOpenWork}>
                Open the agent
              </Button>
            )}
            <select className="live-switch" aria-label="Switch character" value={persona.id} onChange={(e) => pick(personaById(e.target.value))}>
              {PERSONAS.map((p) => (
                <option key={p.id} value={p.id}>{p.name}</option>
              ))}
            </select>
            <Button variant="danger" icon={<PhoneOff size={15} />} onClick={() => void end()} data-testid="live-end">
              End
            </Button>
          </div>
        )}

        {micError && <Callout tone="warn">{micError}</Callout>}
        {state.error && <Callout tone="danger" title="Something went wrong">{state.error}</Callout>}

        {live && (
          <form
            className="live-type"
            onSubmit={(e) => {
              e.preventDefault();
              send();
            }}
          >
            <Input value={text} onChange={(e) => setText(e.target.value)} placeholder={micOn ? 'Talk, or type here' : `Type to ${persona.name}`} aria-label="Say something" data-testid="live-input" />
            <Button type="submit" variant="primary" icon={<Send size={15} />} disabled={!text.trim()}>
              Say
            </Button>
          </form>
        )}

        {recent.length > 0 && (
          <div className="live-talk" aria-label="Conversation" data-testid="live-talk">
            {recent.map((l) => (
              <p key={l.id} className={clsx('live-line', `live-line--${l.who}`)}>
                <span className="live-line__who">{l.who === 'you' ? (state.userName ?? 'You') : state.persona.name}</span>
                <span>{l.text}{l.cut && <span className="live-muted"> (cut off)</span>}</span>
              </p>
            ))}
          </div>
        )}

        <WorkFeed items={state.work} backstage={backstage} state={state} director={director} />
        {live && remember && (
          <p className="live-muted live-memo">
            <Brain size={13} aria-hidden /> {state.userName ? `Talking with ${state.userName}. ` : ''}
            {state.memories ? `${state.memories} things remembered about you.` : 'Nothing remembered about you yet.'} New facts are saved to your memory as you talk.
          </p>
        )}
      </section>
    </div>
  );
}

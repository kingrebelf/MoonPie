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
import { Button, Callout, Segmented, StatusPill } from '../components/core';
import { Markdown } from '../markdown/Markdown';
import type { SavedCall } from './calls';
import { LiveDirector, type LiveBackend, type LiveState } from './director';
import { MeetingRoom } from './MeetingRoom';
import { initialMeeting, readMeeting, type Meeting } from './meeting';
import { LiveFace } from './LiveFace';
import { PERSONAS, TRAITS, allWhiskers, personaById, type Attitude, type Persona } from './personas';
import { LiveMic, LiveSpeaker, voiceRequest, type SpeechFetch } from './voice';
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
  onOpenWork?: (id: string) => void;
  callId?: string | null;
  onSaved?: (id: string) => void;
  models?: readonly { id: string; label?: string | null }[];
  defaultVoice?: string;
  defaultWorker?: string;
  modelKey?: string;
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
          <span>{state.permission.summary || state.permission.tool}{state.pendingCount > 1 ? ` · ${state.pendingCount} requests waiting` : ''}</span>
          <Button size="sm" variant="primary" onClick={() => director?.decide(true, state.permission?.requestId)}>Allow</Button>
          <Button size="sm" variant="ghost" onClick={() => director?.decide(false, state.permission?.requestId)}>Refuse</Button>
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

/** The character's attitude sliders. The same dials move when the user asks out loud ("15% more serious"). */
function AttitudeDials({ name, value, defaults, onChange }: { name: string; value: Attitude; defaults: Attitude; onChange: (a: Attitude) => void }) {
  const changed = TRAITS.some((t) => value[t.key] !== defaults[t.key]);
  return (
    <details className="live-attitude" data-testid="live-attitude">
      <summary>
        {name}'s attitude{changed ? ' (changed)' : ''}
        <span className="live-muted"> · or just say it: "funnier", "polite filter down 20%", "15% more serious"</span>
      </summary>
      <div className="live-attitude__grid">
        {TRAITS.map((t) => (
          <label key={t.key} className="live-dial" title={`0: ${t.low}. 100: ${t.high}.`}>
            <span className="live-dial__name">{t.label}</span>
            <input type="range" min={0} max={100} step={5} value={value[t.key]} onChange={(e) => onChange({ ...value, [t.key]: Number(e.target.value) })} aria-label={t.label} data-testid={`live-dial-${t.key}`} />
            <span className="live-dial__value">{value[t.key]}</span>
          </label>
        ))}
      </div>
      {changed && (
        <Button size="sm" variant="ghost" onClick={() => onChange({ ...defaults })}>
          Back to {name}'s usual self
        </Button>
      )}
    </details>
  );
}

export function LiveStage({ backend, speech, transcribe, remember = true, onOpenWork, storageKey = 'moonpie.live',
  callId = null, onSaved, models = [], defaultVoice, defaultWorker, modelKey = storageKey }: LiveStageProps) {
  const [personaId, setPersonaId] = useState<string>(() => load(`${storageKey}.persona`, PERSONAS[0]?.id ?? 'rook'));
  const persona = personaById(personaId);
  const [chatty, setChatty] = useState<'0' | '1' | '2'>(() => load(`${storageKey}.chatty`, '1'));
  const [backstage, setBackstage] = useState(false);
  const [micWanted, setMicWanted] = useState<boolean>(() => load(`${storageKey}.mic`, true));
  const [auto, setAuto] = useState<boolean>(() => load(`${storageKey}.auto`, false));
  // Attitude dials per character: their own defaults until changed (by the sliders or by asking).
  const [attitudes, setAttitudes] = useState<Record<string, Attitude>>(() => load(`${storageKey}.attitude`, {}));
  const attitudeOf = useCallback((p: Persona): Attitude => ({ ...p.attitude, ...(attitudes[p.id] ?? {}) }), [attitudes]);
  const keepAttitude = useCallback(
    (id: string, a: Attitude) =>
      setAttitudes((all) => {
        const next = { ...all, [id]: a };
        save(`${storageKey}.attitude`, next);
        return next;
      }),
    [storageKey],
  );
  const [resume, setResume] = useState<SavedCall | null>(null);
  const [meeting, setRoom] = useState<Meeting | null>(null);
  const [draftTarget, setDraftTarget] = useState('');
  const [loading, setLoading] = useState(!!callId);
  const [voiceOn, setVoiceOn] = useState(false);
  const [voiceModel, setVoiceModel] = useState(() => load(`${modelKey}.voiceModel`, ''));
  const [workerModel, setWorkerModel] = useState(() => load(`${modelKey}.workerModel`, ''));
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const saved = useCallback((call: SavedCall) => {
    window.dispatchEvent(new Event('moonpie-live-saved'));
    if (mounted.current) onSaved?.(call.id);
  }, [onSaved]);
  useEffect(() => {
    backend.configureModels?.(voiceModel, workerModel);
  }, [backend, voiceModel, workerModel]);
  const personaRef = useRef(persona);
  personaRef.current = persona;
  const [micError, setMicError] = useState<string | null>(null);
  const [micOn, setMicOn] = useState(false);
  const [text, setText] = useState('');
  const [director, setDirector] = useState<LiveDirector | null>(null);
  const speaker = useMemo(() => new LiveSpeaker(persona, speech ?? (async () => null)), []); // eslint-disable-line react-hooks/exhaustive-deps
  speaker.fetchSpeech = speech ?? (async () => null);
  speaker.browserOnly = speech === null;
  const mic = useRef<LiveMic | null>(null);
  const micAttempt = useRef(0);
  const transcribing = useRef<AbortController | null>(null);
  /** Sentences are turned into text side by side but handed over in the order they were said. */
  const heardOrder = useRef<Promise<void>>(Promise.resolve());
  const [micLevel] = useState(() => ({ value: 0 }));

  const idle = useMemo(() => new LiveDirector({ persona, backend, voice: speaker }), []); // eslint-disable-line react-hooks/exhaustive-deps
  const active = director ?? idle;
  const state = useSyncExternalStore(active.subscribe, active.getState, active.getState);
  const live = director !== null && voiceOn;
  const target = director ? state.target : draftTarget;
  const address = (id: string) => director ? director.address(id) : setDraftTarget(id);
  const changeMeeting = (next: Meeting | null) => {
    if (next) save(`${modelKey}.meeting`, next);
    setDraftTarget('');
    setRoom(next);
    director?.setMeeting(next);
  };
  const [waiting, setWaiting] = useState(false);
  useEffect(() => {
    setWaiting(false);
    if (state.phase !== 'thinking' && state.phase !== 'starting') return;
    const timer = setTimeout(() => setWaiting(true), 3500);
    return () => clearTimeout(timer);
  }, [state.phase]);

  const pick = useCallback(
    (p: Persona) => {
      setPersonaId(p.id);
      save(`${storageKey}.persona`, p.id);
      speaker.persona = p;
      speaker.clearFillers();
      if (director) {
        director.setPersona(p, attitudeOf(p));
        if (live) void speaker.prime(allWhiskers(p));
      }
    },
    [attitudeOf, director, live, speaker, storageKey],
  );

  const startMic = useCallback(
    async (d: LiveDirector) => {
      if (!transcribe) return;
      const attempt = ++micAttempt.current;
      setMicError(null);
      const m = new LiveMic(
        {
          onStart: () => d.stir(),
          onSpeech: () => d.bargeIn(),
          onNoise: () => d.heardNothing(),
          onPause: () => d.paused(),
          onLevel: (v) => {
            micLevel.value = v;
          },
          onSentence: (wav, seconds) => {
            d.heard(seconds);
            // A sentence still being turned into text is not thrown away when the next one ends: both are kept, in order.
            const abort = (transcribing.current ??= new AbortController());
            const words = voiceRequest(abort.signal, 18_000, (signal) => transcribe(wav, signal));
            heardOrder.current = heardOrder.current.then(async () => {
              const said = await words;
              if (abort.signal.aborted) return;
              setMicError(said === null ? 'Speech recognition is unavailable. Try speaking again or type below.' : null);
              d.heardWords(said ?? '', seconds, navigator.language);
            });
          },
        },
        { guard: () => speaker.speaking },
      );
      try {
        await m.start();
        if (attempt !== micAttempt.current || d.getState().phase === 'off') return m.stop();
        mic.current = m;
        setMicOn(true);
      } catch (e) {
        m.stop();
        if (attempt !== micAttempt.current || d.getState().phase === 'off') return;
        setMicError(e instanceof Error && e.name === 'NotAllowedError' ? 'The microphone is blocked for this page. Allow it in the browser, or type instead.' : 'No microphone could be opened. You can type instead.');
        setMicOn(false);
      }
    },
    [micLevel, speaker, transcribe],
  );

  const stopMic = useCallback(() => {
    ++micAttempt.current;
    mic.current?.stop();
    mic.current = null;
    setMicOn(false);
  }, []);

  const start = useCallback(async (withMic: boolean, typing = false) => {
    setMicError(null);
    if (!typing) speaker.unlock();
    speaker.selectPersona(meeting ? personaById(meeting.members[0]?.id) : persona);
    setVoiceOn(!typing);
    const d = director ?? new LiveDirector({ persona, backend, voice: speaker, resume, meeting, target: draftTarget, keepCall: remember, onSaved: saved, chattiness: Number(chatty), remember, autoApprove: auto, onAutoApprove: setAuto, attitude: attitudeOf(persona), onAttitude: (a) => keepAttitude(personaRef.current.id, a) });
    if (!director) {
      setDirector(d);
      await d.start(typing);
    } else d.setTextOnly(typing);
    if (!typing && mounted.current && d.getState().phase !== 'off') {
      if (!meeting) void speaker.prime(allWhiskers(persona));
      if (withMic) await startMic(d);
    }
    return d;
  }, [attitudeOf, auto, backend, chatty, director, draftTarget, keepAttitude, meeting, persona, saved, remember, resume, speaker, startMic]);

  useEffect(() => {
    if (!callId) return;
    let done = false;
    void backend.calls?.load(callId).then((call) => {
      if (done || !call) return;
      setResume(call);
      setRoom(readMeeting(call.meeting));
      const p = personaById(call.persona);
      setPersonaId(p.id);
      speaker.persona = p;
      if (call.attitude) setAttitudes((prev) => ({ ...prev, [p.id]: call.attitude! }));
    }).catch(() => undefined).finally(() => { if (!done) setLoading(false); });
    return () => { done = true; };
  }, [backend, callId, speaker]);

  const dial = useCallback(
    (a: Attitude) => {
      keepAttitude(persona.id, a);
      director?.setAttitude(a);
    },
    [director, keepAttitude, persona.id],
  );
  const attitude = live ? state.attitude : attitudeOf(persona);

  const end = useCallback(async () => {
    stopMic();
    transcribing.current?.abort();
    transcribing.current = null;
    setMicError(null);
    director?.setTextOnly(true);
    setVoiceOn(false);
  }, [director, stopMic]);

  useEffect(() => () => {
    mic.current?.stop();
    transcribing.current?.abort();
    transcribing.current = null;
    void director?.stop();
  }, [director]);
  useEffect(() => () => speaker.close(), [speaker]);
  // Wake the server's voice while the user is still choosing who to talk to: loading it takes several seconds, which
  // would otherwise swallow the greeting.
  useEffect(() => {
    if (!speech) return;
    void speech('Mm.', personaRef.current.voice, AbortSignal.timeout(30_000)).catch(() => undefined);
  }, [speech]);

  useEffect(() => {
    if (director) director.chattiness = Number(chatty);
    save(`${storageKey}.chatty`, chatty);
  }, [chatty, director, storageKey]);

  useEffect(() => {
    director?.setAutoApprove(auto);
    save(`${storageKey}.auto`, auto);
  }, [auto, director, storageKey]);

  // Escape stops the character talking.
  useEffect(() => {
    if (!director || !(live || meeting)) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') director.interrupt();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [director, live, meeting]);

  const send = async (message = text, group = false): Promise<void> => {
    const t = message.trim();
    if (!t || (!live && state.permission) || state.phase === 'starting') return;
    // A typed correction must not be interrupted later by a stale transcription.
    transcribing.current?.abort();
    transcribing.current = null;
    setText('');
    const d = director ?? await start(false, true);
    if (group) d.address('');
    if (d.getState().phase !== 'off') d.userSaid(t);
  };

  const [label, status] = [PHASE_LABEL[state.phase][1], PHASE_LABEL[state.phase][0]];
  const level = useCallback(() => speaker.level(), [speaker]);
  const vowel = useCallback(() => speaker.vowel(), [speaker]);
  const heardLevel = useCallback(() => micLevel.value, [micLevel]);
  const lines = director ? state.lines : (resume?.lines ?? []).map((l, i) => ({ ...l, id: i }));
  const sessionId = backend.sessionId?.() ?? resume?.sessionId;
  const scroll = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  useEffect(() => {
    const el = scroll.current;
    if (el && following.current) el.scrollTop = el.scrollHeight;
  }, [lines.length, lines.at(-1)?.text, state.running, state.permission, state.ask, live]);
  const modelSelect = (voice: boolean) => {
    const value = voice ? voiceModel : workerModel;
    const fallback = voice ? defaultVoice : defaultWorker;
    const locked = !voice && (!!backend.sessionId?.() || state.running);
    return (
      <label className="live-model" title={locked ? 'Start a new Live chat to change the agent model.' : undefined}>
        {voice ? 'Voice model' : 'Background agent model'}
        <select className="live-switch" disabled={locked} value={value} onChange={(e) => {
          const next = e.target.value;
          if (voice) setVoiceModel(next);
          else setWorkerModel(next);
          save(`${modelKey}.${voice ? 'voiceModel' : 'workerModel'}`, next);
        }}>
          <option value="">{voice ? 'Auto' : 'Default'}{fallback ? ` · ${fallback}` : ''}</option>
          {value && !models.some((m) => m.id === value) && <option value={value}>{value} (unavailable)</option>}
          {models.map((m) => <option value={m.id} key={m.id}>{m.label || m.id}</option>)}
        </select>
      </label>
    );
  };

  if (loading) return <p className="live-muted">Loading conversation…</p>;
  if (callId && !resume) return <Callout tone="warn">This Live chat couldn’t be loaded. Reopen it from history or start a new one.</Callout>;

  return (
    <div className="live" data-phase={state.phase} data-testid="live">
      <div className="live-bar">
        <Segmented size="sm" aria-label="Live mode" value={meeting ? 'meeting' : 'solo'}
          options={[{ value: 'solo', label: 'Solo' }, { value: 'meeting', label: 'Meeting' }]}
          onChange={(value) => changeMeeting(value === 'meeting' ? readMeeting(load(`${modelKey}.meeting`, null)) ?? initialMeeting(persona.id) : null)} />
        {!meeting && <select className="live-switch" aria-label="Switch character" value={persona.id} onChange={(e) => pick(personaById(e.target.value))}>
          {PERSONAS.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>}
        {meeting && !live && state.floor && <Button size="sm" icon={<Square size={15} />} onClick={() => director?.interrupt()}>Stop discussion</Button>}
        {!live ? (
          <>
            <Button variant="primary" size="sm" icon={<Phone size={15} />} disabled={state.phase === 'starting'} onClick={() => void start(micWanted)} data-testid="live-start">
              {micWanted && transcribe ? (meeting ? 'Join by voice' : `Talk to ${persona.name}`) : 'Start voice'}
            </Button>
            {transcribe && micWanted && <Button size="sm" icon={<MicOff size={15} />} disabled={state.phase === 'starting'} onClick={() => void start(false)} data-testid="live-start-muted">Start muted</Button>}
          </>
        ) : (
          <>
            <Button size="sm" variant={state.phase === 'speaking' ? 'primary' : 'default'} icon={<Square size={15} />} onClick={() => director?.interrupt()} disabled={state.phase !== 'speaking' && state.phase !== 'thinking'} title="Stop talking (Esc)" data-testid="live-interrupt">
              Stop
            </Button>
            {transcribe && (
              <Button size="sm"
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
            <Button size="sm" variant="danger" disabled={state.phase === 'starting'} icon={<PhoneOff size={15} />} onClick={() => void end()} data-testid="live-end">End voice</Button>
          </>
        )}
        {state.running && <Button size="sm" variant="ghost" icon={<Hand size={15} />} onClick={() => director?.stopWork()}>Stop the work</Button>}
        {onOpenWork && sessionId && <Button size="sm" variant="ghost" onClick={() => onOpenWork(sessionId)}>Open the agent</Button>}
      </div>
      <div className="live-body" data-voice={live} data-meeting={!!meeting}>
        {meeting && <MeetingRoom meeting={meeting} change={changeMeeting} target={target} address={address}
          models={models} state={state} live={live} level={level} vowel={vowel} heard={micOn ? heardLevel : undefined} />}
        {!meeting && live && (
          <div className="live-stage">
            <LiveFace persona={state.persona} mood={state.mood} level={level} vowel={vowel} heard={micOn ? heardLevel : undefined} speaking={state.phase === 'speaking'} attentive={state.phase === 'hearing'} nods={state.nods} className="live-stage__face" />
            <div className="live-stage__top">
              <StatusPill status={status} label={waiting ? 'Waiting for the server' : label} data-testid="live-phase" data-phase={state.phase} />
              {state.firstWordMs !== null && <span className="live-stage__ms">{(state.firstWordMs / 1000).toFixed(1)} s</span>}
            </div>
          </div>
        )}
        <div className="live-thread" ref={scroll} onScroll={(e) => {
          const el = e.currentTarget;
          following.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
        }}>
          {!lines.length && meeting && (
            <div className="live-welcome live-meeting-intro">
              <Users size={25} aria-hidden />
              <h2>What’s on the table?</h2>
              <p>Share an idea with everyone, or say a name to ask one person.</p>
              <p className="live-muted">Try “{personaById(meeting.members[0]?.id).name}, what could go wrong?” or “Hash it out and come to a consensus.”</p>
            </div>
          )}
          {!lines.length && !meeting && !live && (
            <div className="live-welcome">
              <LiveFace persona={persona} mood={persona.resting} still columns={96} className="live-welcome__face" />
              <h2>Live with {persona.name}</h2>
              <p className="live-muted">Message the agent directly, or start voice to talk with {persona.name}.</p>
            </div>
          )}
          <div className="live-talk selectable" aria-label="Conversation" data-testid="live-talk">
            {lines.map((l) => (
              <div key={l.id} className={clsx('live-line', `live-line--${l.who}`, l.conclusion && 'live-line--conclusion')}>
                <span className="live-line__who">{l.who === 'you' ? (state.userName ?? 'You') : l.agent ? 'Agent' : personaById(l.persona ?? persona.id).name}
                  {l.role && <span className="live-line__role"> · {l.role}</span>}{l.conclusion && ' · Meeting summary'}</span>
                {l.agent ? <Markdown source={l.text} relativeLinks={false} /> : <span>{l.text}{l.cut && <span className="live-muted"> (cut off)</span>}</span>}
              </div>
            ))}
            {state.running && <StatusPill status="running" label="Working in the background" />}
          </div>
          {state.work.length > 0 && (state.running || state.ask || state.permission || backstage || state.work.some((i) => i.kind === 'error')) && (
            <WorkFeed items={state.work} backstage={backstage} state={state} director={director} />
          )}
        </div>
      </div>
      {micError && <Callout tone="warn">{micError}</Callout>}
      {state.error && <Callout tone="danger" title="Something went wrong">{state.error}</Callout>}
      <div className="live-dock">
        {meeting && <div className="live-address">
          <select className="live-switch" aria-label="Who should respond next" value={target} onChange={(e) => address(e.target.value)}>
            <option value="">Everyone</option>
            {meeting.members.map((m) => <option key={m.id} value={m.id}>{personaById(m.id).name} only</option>)}
            <option value="agent">Background agent</option>
          </select>
          <span className="live-muted">{target === 'agent' ? 'Send the next request to the agent with tools.' :
            target ? 'For the next reply' : live && micOn ? 'Speak to interrupt' : 'Click a face to ask just them'}</span>
          <Button size="sm" disabled={(!lines.length && !text.trim()) || state.phase === 'starting' || !!state.permission || !!state.ask}
            onClick={() => {
              following.current = true;
              void send([text.trim(), 'Please hash it out and come to a consensus.'].filter(Boolean).join('\n'), true);
            }}>Hash it out</Button>
        </div>}
        <form className="live-type" onSubmit={(e) => { e.preventDefault(); following.current = true; void send(); }}>
          <textarea value={text} onChange={(e) => setText(e.target.value)} rows={2} placeholder={meeting && !state.ask ? target === 'agent' ? 'Give the agent a task' : target ? `Ask ${personaById(target).name}` : 'Share an idea or ask the group' : live ? (micOn ? 'Talk, or type here' : `Type to ${persona.name}`) : state.ask ? 'Answer the agent' : 'Message the agent'} aria-label="Say something" data-testid="live-input"
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); e.currentTarget.form?.requestSubmit(); }
            }} />
          <Button type="submit" variant="primary" icon={<Send size={15} />} disabled={!text.trim() || state.phase === 'starting' || (!live && !!state.permission)}>Send</Button>
        </form>
        <div className="live-models">
          {modelSelect(true)}{modelSelect(false)}
        </div>
        <details className="live-options">
          <summary>Voice and agent settings</summary>
          {!meeting && <PersonaPicker value={persona.id} onPick={pick} />}
          {!meeting && <AttitudeDials name={persona.name} value={attitude} defaults={persona.attitude} onChange={dial} />}
          <div className="live-controls">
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
            <label className="live-check" title="Approve what the agent asks for without stopping to ask you. Risky actions (deleting, sending, spending) are still asked. You can also just say it.">
              <input type="checkbox" checked={auto} onChange={(e) => setAuto(e.target.checked)} data-testid="live-auto" />
              Keep working without asking
            </label>
            <Button variant="ghost" icon={backstage ? <EyeOff size={15} /> : <Eye size={15} />} onClick={() => setBackstage(!backstage)} data-testid="live-backstage">
              {backstage ? 'Hide behind the scenes' : 'Behind the scenes'}
            </Button>
          </div>
          {!meeting && remember && director && <p className="live-muted live-memo"><Brain size={13} aria-hidden />{state.memories} saved memories. New facts can be remembered as you talk.</p>}
          {backend.sessionId?.() && <p className="live-muted">Start a new Live chat to change the background agent model.</p>}
        </details>
      </div>
    </div>
  );
}

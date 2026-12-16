/**
 * The avatar: a face you talk to. Power, the stage (still face, idle loop, talking pictures), the call controls
 * (hands-free or hold-to-talk microphone, typing, interrupting), the optional camera, the transcript and every
 * setting of the legacy avatar page. Data comes from `/v1/avatars/*`; the conversation itself is `call.ts`.
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties } from 'react';
import { Camera, CameraOff, Languages, Mic, MicOff, Phone, PhoneOff, Power, RotateCcw, Send, Square } from 'lucide-react';
import { Button, Callout, Dialog, EmptyState, Input, KindBadge, Meter, OfflineSatellite, Segmented, Skeleton, StatusPill, useConfirm, useToast } from '@moonpie/ui';
import { languageName } from '@moonpie/shared';
import { ApiError, api, useQuery } from '../../api';
import type { AvatarPreset, AvatarState } from '../../api';
import { DevicePicker } from '@moonpie/ui/studio/recording-kit';
import { useBlobUrl } from '../studio/blobs';
import { AvatarCall, FPS, policyAllows } from './call';
import type { CallHost, CallState, TranscriptLine } from './call';
import { adoptAsciiDefault, mergeSettings, newSessionId, pictureStyle, timingParts } from './lib/settings';
import { AsciiLayer } from './AsciiLayer';
import type { AvatarSchema, AvatarSettings } from './lib/settings';
import { HoldPair, InterpreterBar, InterpreterTranscript, SecondsCard } from './interpreter';
import { cleanPrefs, interpretRequest, ownVoice } from './lib/interpreter';
import type { InterpreterPrefs } from './lib/interpreter';
import { PresetBar, SettingsPanel } from './SettingsPanel';
import type { AvatarLook, SettingsActions } from './SettingsPanel';
import './avatar.css';

const store = {
  get<T>(key: string, fallback: T): T {
    try {
      const raw = localStorage.getItem(`moonpie.avatar.${key}`);
      return raw === null ? fallback : (JSON.parse(raw) as T);
    } catch {
      return fallback;
    }
  },
  set(key: string, value: unknown): void {
    try {
      localStorage.setItem(`moonpie.avatar.${key}`, JSON.stringify(value));
    } catch {
      /* storage is optional */
    }
  },
};

const errorText = (e: unknown): string => (e instanceof ApiError ? e.message : e instanceof Error ? e.message : String(e));
const asLooks = (state: AvatarState | null | undefined): AvatarLook[] => (state?.looks ?? []) as unknown as AvatarLook[];

/** What the power-on is doing, as steps the user can follow. */
function startStep(message: string): number {
  if (/^Loading/i.test(message)) return 2;
  if (/^Waiting/i.test(message)) return 1;
  return 0;
}
const START_STEPS = ['Ask for a GPU', 'Wait for a free GPU', 'Load the voice and face models', 'Prepare the face'] as const;

function PhaseLabel({ call, power, lookReady, mode, preparingError, interpreting }: { call: CallState; power: AvatarState['power']; lookReady: boolean; mode: string; preparingError: string; interpreting: boolean }) {
  let status = 'stopped';
  let text = 'Off';
  if (power.state === 'starting') {
    status = 'loading';
    text = power.message || 'Starting';
  } else if (power.state === 'error') {
    status = 'failed';
    text = power.message || 'Could not start';
  } else if (power.state === 'on' && !lookReady) {
    status = preparingError ? 'failed' : 'loading';
    text = preparingError || 'Preparing this face';
  } else if (power.state === 'on') {
    status = 'ready';
    if (!call.live) text = 'Ready';
    else if (call.phase === 'speaking') text = 'Speaking';
    else if (call.phase === 'thinking') {
      status = 'running';
      text = interpreting ? 'Translating…' : 'Thinking';
    } else if (call.phase === 'hearing') text = 'Hearing you';
    else text = call.muted ? 'Muted' : mode === 'push' ? 'Hold the button and talk' : call.mic === 'on' ? 'Listening' : 'Ready to type';
  } else if (power.message) text = `Off · ${power.message}`;
  return <StatusPill status={status} label={text} data-testid="avatar-phase" data-phase={power.state === 'on' && lookReady ? (call.live ? call.phase : 'ready') : power.state} />;
}

const WHO: Record<TranscriptLine['who'], string> = { you: 'You', them: 'Avatar', heard: 'It heard', saw: 'It saw', note: 'Note', error: 'Problem' };

function Transcript({ lines, name }: { lines: TranscriptLine[]; name: string }) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = box.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [lines]);
  return (
    // A log: additions are announced politely, in order; the line being written is announced when it is complete.
    <div ref={box} className="av-log" role="log" aria-live="polite" aria-relevant="additions" aria-label="Conversation transcript" tabIndex={0} data-testid="avatar-transcript">
      {lines.length === 0 && <p className="av-log__empty">What you both say appears here.</p>}
      {lines.map((line) => (
        <p key={line.id} className={`av-line av-line--${line.who}`} aria-busy={line.live === true} data-who={line.who}>
          <span className="av-line__who">{line.who === 'them' ? name || 'Avatar' : WHO[line.who]}</span>
          <span className="av-line__text">{line.text}{line.interrupted && <span className="av-line__cut"> (interrupted)</span>}</span>
        </p>
      ))}
    </div>
  );
}

export interface AvatarExperienceProps {
  /** The signed-in role (or key) holds the `avatar` scope. */
  canUse: boolean;
  /**
   * Incognito session of the studio tab (its requests carry it through the transport). The conversation id is then
   * a fresh one that is not remembered, and saving looks, voices and characters is refused (they are stored by design).
   */
  incognito?: string | null;
}

/** What is not offered in incognito, and why. */
const INCOGNITO_REFUSED = 'Not in incognito: looks, voices and characters are saved by design. Leave incognito to add one.';

export function AvatarExperience({ canUse, incognito = null }: AvatarExperienceProps) {
  const toast = useToast();
  const incognitoRef = useRef(incognito);
  incognitoRef.current = incognito;
  const schemaQ = useQuery('avatar-schema', (signal) => api.studio.avatar.schema<AvatarSchema>({ signal }), { enabled: canUse });
  const [fast, setFast] = useState(false);
  const stateQ = useQuery('studio-avatar-state', (signal) => api.studio.avatar.state({ signal }), { refreshMs: fast ? 1000 : 2500, enabled: canUse });
  const presetsQ = useQuery('studio-avatar-presets', (signal) => api.studio.avatar.presets({ signal }), { enabled: canUse });
  const voicesQ = useQuery('studio-avatar-voices', (signal) => api.studio.avatar.voices({ signal }), { enabled: canUse });

  const schema = schemaQ.data ?? null;
  const [settings, setSettings] = useState<AvatarSettings | null>(null);
  useEffect(() => {
    if (schema && settings === null) setSettings(mergeSettings(schema.defaults, adoptAsciiDefault(store.get('settings', {}))));
  }, [schema, settings]);
  const [presetId, setPresetId] = useState<string>(() => store.get('preset', ''));
  const [session, setSession] = useState<string>(() => {
    // In incognito the conversation has an id of its own that is never remembered.
    if (incognito) return newSessionId();
    const saved = store.get('session', '');
    if (/^[A-Za-z0-9_-]{4,64}$/.test(saved)) return saved;
    const fresh = newSessionId();
    store.set('session', fresh);
    return fresh;
  });
  const [open, setOpen] = useState<Record<string, boolean>>(() => store.get('open', { look: true }));
  const [missing, setMissing] = useState<string | null>(null);
  const [powerBusy, setPowerBusy] = useState(false);
  const [text, setText] = useState('');
  const [cameraAsk, setCameraAsk] = useState(false);
  const [cameraConsent, setCameraConsent] = useState<boolean>(() => store.get('cameraConsent', false));
  const [idleVariant, setIdleVariant] = useState('neutral');
  // Interpreter mode (docs/INTERPRETER.md): remembered in this browser; `/avatar?mode=interpreter` opens in it.
  const [interp, setInterpState] = useState<InterpreterPrefs>(() => {
    const saved = cleanPrefs(store.get('interpreter', {}));
    try {
      if (new URLSearchParams(window.location.search).get('mode') === 'interpreter') return { ...saved, on: true };
    } catch {
      /* no address to read */
    }
    return saved;
  });
  const setInterp = useCallback((next: InterpreterPrefs) => {
    store.set('interpreter', next);
    setInterpState(next);
  }, []);
  const interpretQ = useQuery('avatar-interpret-options', (signal) => api.studio.avatar.interpretOptions({ signal }), { enabled: canUse && interp.on });

  const power = stateQ.data?.power ?? null;
  const looks = asLooks(stateQ.data);
  const preparing = stateQ.data?.preparing ?? { look: null, variant: null, error: null, error_look: null };
  const lookId = typeof settings?.['look'] === 'string' ? settings['look'] : '';
  const look = looks.find((l) => l.id === lookId) ?? null;
  const chin = Number(settings?.['chin'] ?? 10);
  const on = power?.state === 'on';
  const starting = power?.state === 'starting';
  const lookReady = on && look !== null && look.prepared && look.chin === chin;
  const preparingError = preparing.error && preparing.error_look === lookId ? preparing.error : '';

  // ---- the call engine ---------------------------------------------------------------------------------------
  const hasSample = typeof settings?.['sample'] === 'string' && settings['sample'] !== '';
  const live = useRef({ settings: settings ?? {}, session, ready: false, interp, hasSample });
  live.current = { settings: settings ?? {}, session, ready: lookReady, interp, hasSample };
  const idleVideo = useRef<HTMLVideoElement>(null);
  const cycle = look?.frames ?? 1;
  const cycleRef = useRef(cycle);
  cycleRef.current = cycle;
  const seekTo = useRef<number | null>(null);
  const restTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const toastRef = useRef(toast);
  toastRef.current = toast;

  const [call] = useState(() => {
    const host: CallHost = {
      settings: () => live.current.settings,
      session: () => live.current.session,
      ready: () => live.current.ready,
      idleFrame: () => Math.floor((idleVideo.current?.currentTime ?? 0) * FPS) % Math.max(1, cycleRef.current),
      onExpression: (variant, frame) => {
        if (restTimer.current) clearTimeout(restTimer.current);
        seekTo.current = frame;
        setIdleVariant(variant);
      },
      onTurnEnd: (lastFrame) => {
        const v = idleVideo.current;
        if (v && lastFrame !== null && v.readyState >= 1) {
          try {
            v.currentTime = ((lastFrame + 1) % Math.max(1, cycleRef.current)) / FPS;
          } catch {
            /* the loop simply continues where it is */
          }
        }
        void v?.play().catch(() => undefined);
        // Back to the resting face a moment after it stops speaking.
        const s = live.current.settings;
        if (s['hold_expression'] !== true) {
          if (restTimer.current) clearTimeout(restTimer.current);
          restTimer.current = setTimeout(() => setIdleVariant(typeof s['resting'] === 'string' ? s['resting'] : 'neutral'), 1400);
        }
      },
      toast: (tone, title, description) => toastRef.current.toast({ tone, title, ...(description ? { description } : {}) }),
      interpret: (speaker) => interpretRequest(live.current.interp, live.current.hasSample, speaker),
    };
    return new AvatarCall(host);
  });
  const cs = useSyncExternalStore(call.subscribe, call.getSnapshot);
  useEffect(() => {
    call.mount();
    const leave = (): void => call.stopTurn(false);
    window.addEventListener('pagehide', leave);
    return () => {
      window.removeEventListener('pagehide', leave);
      if (restTimer.current) clearTimeout(restTimer.current);
      call.dispose();
    };
  }, [call]);

  // Poll faster while something is in progress, so progress reads as progress.
  useEffect(() => setFast(starting || preparing.look !== null || cs.wantLive), [starting, preparing.look, cs.wantLive]);

  // Power went away under the call (idle timeout, the GPU was needed elsewhere, another tab switched it off).
  const wasOn = useRef(false);
  useEffect(() => {
    if (wasOn.current && !on && (cs.live || cs.wantLive) && !starting) call.end();
    if (on && !wasOn.current) void voicesQ.refetch();
    wasOn.current = on;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [on, starting]);
  useEffect(() => {
    if (power?.state === 'error' && cs.wantLive) call.end();
  }, [power?.state, cs.wantLive, call]);

  // Prepare the chosen look when needed: first use, the mouth-area setting changed, or its expressions are missing.
  const asked = useRef('');
  const wantAll = settings?.['expressions'] === true && look?.still === true;
  useEffect(() => {
    if (!on || !look || preparing.look) return;
    const ready = look.prepared && look.chin === chin;
    if (ready && !(wantAll && look.variants.length < 5)) return;
    const ask = `${look.id}:${chin}:${wantAll}`;
    if (asked.current === ask) return;
    asked.current = ask;
    api.studio.avatar.prepareLook(look.id, { chin, expressions: wantAll }).then(() => stateQ.refetch(), (e: unknown) => toastRef.current.toast({ tone: 'danger', title: 'The face could not be prepared', description: errorText(e) }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [on, look?.id, look?.prepared, look?.chin, look?.variants.length, chin, wantAll, preparing.look]);
  useEffect(() => {
    if (!on) asked.current = '';
  }, [on]);

  // The call goes live once the avatar is on and the face is ready.
  useEffect(() => {
    call.maybeGoLive();
  }, [call, lookReady, cs.wantLive, cs.live]);

  // The camera follows "Let it see you", after the user agreed once.
  const seeUser = settings?.['see_user'] === true;
  useEffect(() => {
    if (seeUser && cs.live && !cameraConsent) setCameraAsk(true);
    void call.syncCamera(cameraConsent);
  }, [call, seeUser, cs.live, cameraConsent]);

  // ---- settings ----------------------------------------------------------------------------------------------
  const setValue = useCallback((key: string, value: unknown) => {
    setSettings((current) => {
      if (!current) return current;
      const next = { ...current, [key]: value };
      store.set('settings', next);
      return next;
    });
    setPresetId('');
    store.set('preset', '');
    if (key === 'resting' && typeof value === 'string') setIdleVariant(value);
    if (key === 'look') setIdleVariant('neutral');
  }, []);
  const replaceSettings = useCallback((next: AvatarSettings, preset: string) => {
    store.set('settings', next);
    store.set('preset', preset);
    setSettings(next);
    setPresetId(preset);
    setIdleVariant(typeof next['resting'] === 'string' ? next['resting'] : 'neutral');
  }, []);
  /** Replace every setting at once (a character, "Reset all") with an Undo toast that puts the old ones back. */
  const replaceWithUndo = useCallback((next: AvatarSettings, preset: string, title: string) => {
    const before = settings;
    const beforePreset = presetId;
    replaceSettings(next, preset);
    if (before) toast.toast({ title, description: 'The personality, rules and voice you had are kept for a moment.', action: { label: 'Undo', onClick: () => replaceSettings(before, beforePreset) }, duration: 8000 });
  }, [settings, presetId, replaceSettings, toast]);
  const confirm = useConfirm();

  const newConversation = useCallback((greet = true) => {
    void api.studio.avatar.reset(live.current.session).catch(() => undefined);
    const fresh = newSessionId();
    // An incognito conversation id is not remembered: the next visit starts a new conversation.
    if (!incognitoRef.current) store.set('session', fresh);
    setSession(fresh);
    live.current.session = fresh;
    call.clearTranscript();
    // A new conversation starts the way a call does: the avatar speaks first when it is set to.
    if (greet) call.maybeGoLive();
  }, [call]);

  // Incognito switched on: a conversation of its own (the saved one is left alone). Switched off: the server forgets
  // the incognito conversation and the saved one comes back.
  const seenIncognito = useRef(incognito);
  useEffect(() => {
    const before = seenIncognito.current;
    if (before === incognito) return;
    seenIncognito.current = incognito;
    if (before) void api.studio.avatar.reset(live.current.session).catch(() => undefined);
    const saved = store.get('session', '');
    const next = incognito || !/^[A-Za-z0-9_-]{4,64}$/.test(saved) ? newSessionId() : saved;
    if (!incognito && next !== saved) store.set('session', next);
    setSession(next);
    live.current.session = next;
    call.clearTranscript();
  }, [incognito, call]);

  const actions = useMemo<SettingsActions>(() => {
    const fail = (title: string) => (e: unknown) => {
      toastRef.current.toast({ tone: 'danger', title, description: errorText(e) });
    };
    const refused = (): boolean => {
      if (!incognitoRef.current) return false;
      toastRef.current.toast({ tone: 'info', title: 'Not available in incognito', description: INCOGNITO_REFUSED });
      return true;
    };
    const voiceMade = async (send: () => Promise<{ id: string }>) => {
      if (refused()) return;
      try {
        const row = await send();
        await voicesQ.refetch();
        setValue('engine', 'chatterbox');
        setValue('sample', row.id);
        toastRef.current.toast({ tone: 'ok', title: 'Voice added and selected', description: 'Press Test to hear it.' });
      } catch (e) {
        fail('The voice could not be made')(e);
      }
    };
    return {
      set: setValue,
      testVoice: () => {
        if (!live.current.ready) {
          toastRef.current.toast({ tone: 'warn', title: 'Switch the avatar on first', description: 'The voice plays once the avatar is on and its face is ready.' });
          return;
        }
        call.unlockAudio();
        void call.runTurn({ say: `Hi, I'm ${typeof live.current.settings['name'] === 'string' && live.current.settings['name'] ? live.current.settings['name'] : 'your avatar'}. This is how I sound with these settings.` });
      },
      addLook: async (file, name) => {
        if (refused()) return;
        try {
          const row = await api.studio.avatar.addLook(file, file.name, name);
          await stateQ.refetch();
          setValue('look', row.id);
          toastRef.current.toast({ tone: 'ok', title: 'Look added', description: 'It is prepared the first time it is used, while the avatar is on.' });
        } catch (e) {
          fail('The look could not be added')(e);
        }
      },
      deleteLook: async (target) => {
        try {
          await api.studio.avatar.deleteLook(target.id);
          await stateQ.refetch();
        } catch (e) {
          fail('The look could not be deleted')(e);
        }
      },
      addVoice: (file, filename, name) => voiceMade(() => api.studio.avatar.addVoice(file, filename, name)),
      voiceFromCall: (name) => voiceMade(() => api.studio.avatar.voiceFromCall(live.current.session, name)),
      deleteVoice: async (id) => {
        try {
          await api.studio.avatar.deleteVoice(id);
          setValue('sample', '');
          await voicesQ.refetch();
        } catch (e) {
          fail('The voice could not be deleted')(e);
        }
      },
      setRecording: (recording) => {
        if (recording) call.stopTurn(true);
        call.setMuted(recording);
      },
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [call, setValue]);

  // A deleted look that was selected: fall back to the first one there is.
  useEffect(() => {
    if (settings && stateQ.data && lookId && !look && looks.length > 0) setValue('look', (looks[0] as AvatarLook).id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lookId, look === null, looks.length]);

  // ---- power and call controls -------------------------------------------------------------------------------
  const setPower = async (want: boolean): Promise<boolean> => {
    setPowerBusy(true);
    try {
      await api.studio.avatar.power(want);
      setMissing(null);
      await stateQ.refetch();
      return true;
    } catch (e) {
      if (e instanceof ApiError && e.status === 503) setMissing(errorText(e));
      else toast.toast({ tone: 'danger', title: want ? 'The avatar did not switch on' : 'The avatar did not switch off', description: errorText(e) });
      return false;
    } finally {
      setPowerBusy(false);
    }
  };
  const onMain = async () => {
    if (cs.live || cs.wantLive) {
      call.end();
      return;
    }
    call.start();
    if (!on && !starting && !(await setPower(true))) call.end();
  };
  const onOff = async () => {
    call.end();
    await setPower(false);
  };
  const send = () => {
    const value = text.trim();
    if (!value) return;
    if (!lookReady) {
      toast.toast({ tone: 'warn', title: 'Switch the avatar on first', description: 'It answers once it is on and its face is ready.' });
      return;
    }
    setText('');
    call.unlockAudio();
    void call.runTurn({ text: value });
  };

  // Hold the space bar to talk (push-to-talk), unless a control has the focus.
  const pushMode = settings?.['mode'] === 'push';
  useEffect(() => {
    if (!cs.live || !pushMode) return;
    const typing = (): boolean => /^(INPUT|TEXTAREA|SELECT|BUTTON|SUMMARY|A)$/.test(document.activeElement?.tagName ?? '');
    const down = (e: KeyboardEvent): void => {
      if (e.code !== 'Space' || e.repeat || typing()) return;
      e.preventDefault();
      call.hold(true);
    };
    const up = (e: KeyboardEvent): void => {
      if (e.code === 'Space') call.hold(false);
    };
    window.addEventListener('keydown', down);
    window.addEventListener('keyup', up);
    return () => {
      window.removeEventListener('keydown', down);
      window.removeEventListener('keyup', up);
      call.hold(false);
    };
  }, [call, cs.live, pushMode]);

  // ---- the picture -------------------------------------------------------------------------------------------
  const poster = useBlobUrl(look ? api.studio.avatar.posterUrl(look.id) : null);
  const [posterBroken, setPosterBroken] = useState(false);
  useEffect(() => setPosterBroken(false), [poster.src]);
  const variant = look?.variants.includes(idleVariant) ? idleVariant : 'neutral';
  const idle = useBlobUrl(lookReady && look ? api.studio.avatar.idleUrl(look.id, variant) : null);
  const [idleOk, setIdleOk] = useState(false);
  const mediaBox = useRef<HTMLDivElement>(null);
  useEffect(() => setIdleOk(false), [idle.src]);
  const reduceMotion = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true;

  if (!canUse) return null;
  if ((schemaQ.loading || stateQ.loading || settings === null) && !schemaQ.error && !stateQ.error) {
    return <div className="av" aria-busy="true"><div className="av__main"><Skeleton height={420} radius={18} /><Skeleton height={160} radius={18} /></div><div className="av__side"><Skeleton height={140} radius={18} /><Skeleton height={320} radius={18} /></div></div>;
  }
  if (!schema || !stateQ.data || !power || !settings) {
    const error = schemaQ.error ?? stateQ.error;
    return (
      <EmptyState
        illustration={<OfflineSatellite />}
        artWidth={240}
        title="The avatar did not answer"
        description={error ? errorText(error) : 'The server sent no state.'}
        action={<Button onClick={() => { void schemaQ.refetch(); void stateQ.refetch(); }}>Try again</Button>}
      />
    );
  }

  const pic = pictureStyle(settings);
  const frame = typeof settings['frame'] === 'string' ? settings['frame'] : 'card';
  const aspect = frame === 'circle' ? '1' : look?.width && look.height ? `${look.width} / ${look.height}` : '1';
  const name = typeof settings['name'] === 'string' ? settings['name'] : '';
  const showSelf = cs.camera === 'on' && settings['self_view'] === true;
  const step = starting ? startStep(power.message) : on && !lookReady ? 3 : -1;
  const waitingGpu = starting && /^Waiting/i.test(power.message);
  const sinceS = Math.max(0, Math.round(Date.now() / 1000 - power.since));
  const timing = timingParts(cs.timings ?? undefined);
  // Interpreter captions show both languages: the sentence being spoken and what was said.
  const saidNow = interp.on ? ([...cs.transcript].reverse().find((line) => line.speaker)?.text ?? '') : '';
  const micPolicy = policyAllows('microphone');

  return (
    <div className="av" data-testid="avatar-root" data-power={power.state} data-look-ready={lookReady ? '1' : '0'} data-live={cs.live ? '1' : '0'} data-turns={cs.turns}>
      <div className="av__main">
        {missing && (
          <div data-testid="avatar-missing">
            <Callout tone="warn" title="The avatar is not set up on this server">
              {missing}. An owner installs the avatar worker and adds it to the GPU pool; until then you can look around and set up a character, but it cannot be switched on.
            </Callout>
          </div>
        )}
        <section className="av-card av-callcard" aria-label="Avatar call">
          <div className={`av-stage av-stage--${frame}`} style={{ aspectRatio: aspect } as CSSProperties} data-testid="avatar-stage">
            <div ref={mediaBox} className={`av-stage__media${pic.ascii ? ' av-stage__media--ascii' : ''}`} style={{ filter: pic.filter, transform: pic.transform }}>
              {poster.src && !posterBroken
                ? <img className="av-stage__poster" src={poster.src} alt={look ? `${look.name}, the avatar's face` : ''} onError={() => setPosterBroken(true)} />
                : <div className="av-stage__blank" aria-hidden><KindBadge kind="avatar" size={72} title="" /></div>}
              {idle.src && !reduceMotion && (
                <video
                  ref={idleVideo}
                  className={`av-stage__idle${idleOk ? ' av-stage__idle--on' : ''}`}
                  src={idle.src}
                  muted
                  loop
                  playsInline
                  autoPlay
                  aria-hidden
                  onLoadedData={(e) => {
                    const v = e.currentTarget;
                    if (seekTo.current !== null) {
                      try {
                        v.currentTime = seekTo.current / FPS;
                      } catch {
                        /* starts from the beginning */
                      }
                      seekTo.current = null;
                    }
                    setIdleOk(true);
                  }}
                  onError={() => setIdleOk(false)}
                />
              )}
              <canvas ref={(el) => { call.canvas = el; }} className="av-stage__talk" aria-hidden data-testid="avatar-canvas" />
              {pic.ascii && <AsciiLayer look={pic.ascii} media={mediaBox} />}
            </div>
            <div className="av-stage__vignette" style={{ opacity: pic.vignette }} aria-hidden />
            {pic.scanlines && <div className="av-stage__scan" aria-hidden />}
            <video ref={(el) => { call.selfView = el; }} className={`av-stage__self${showSelf ? '' : ' av-stage__self--hidden'}`} muted playsInline aria-label="Your camera" />
            {step >= 0 && (
              <div className="av-stage__msg" role="status" data-testid="avatar-progress">
                <strong>{step === 3 ? (preparingError || 'Preparing this face…') : `${power.message || 'Starting'}…`}</strong>
                <ol className="av-steps">
                  {START_STEPS.map((label, i) => <li key={label} className={i < step ? 'av-steps__done' : i === step ? 'av-steps__now' : ''} aria-current={i === step ? 'step' : undefined}>{label}</li>)}
                </ol>
                {!preparingError && <Meter label={step === 3 ? 'Preparing the face' : 'Starting the avatar'} />}
                <small>
                  {waitingGpu
                    ? `Every GPU is busy. The avatar is in line and starts as soon as one is free (${sinceS} s so far). Other models make room first.`
                    : step === 3 ? 'One to two minutes the first time for a face; instant after that.' : 'About a minute: it borrows a GPU, then loads its voice and face.'}
                </small>
              </div>
            )}
            {power.state === 'error' && <div className="av-stage__msg av-stage__msg--bad" role="alert"><strong>{power.message || 'The avatar could not start'}</strong></div>}
            {!look && on && <div className="av-stage__msg" role="status"><strong>No face yet</strong><small>Add a face under Look to talk to the avatar.</small></div>}
            {interp.on && (
              <>
                <span className="av-stage__badge" data-testid="interpreter-badge">Your avatar · {interp.voice === 'mine' && ownVoice(interp, hasSample).ok ? 'your voice' : 'built-in voice'}</span>
                <span className="av-stage__badge av-stage__badge--pair"><Languages size={13} aria-hidden /> {languageName(interp.from)} ⇄ {languageName(interp.to)}</span>
                {cs.busy && cs.phase === 'thinking' && <div className="av-stage__translating" role="status" data-testid="interpreter-translating">translating…</div>}
              </>
            )}
            {(settings['captions'] === true || interp.on) && cs.caption && (
              <div className={`av-stage__caption${interp.on ? ' av-stage__caption--both' : ''}`} aria-hidden data-testid="avatar-caption">
                {cs.caption}
                {interp.on && saidNow && <small className="av-stage__caption-src">{saidNow}</small>}
              </div>
            )}
          </div>

          <div className="av-status">
            <PhaseLabel call={cs} power={power} lookReady={lookReady} mode={String(settings['mode'])} preparingError={preparingError} interpreting={interp.on} />
            {on && <span className="av-status__gpu mp-num">GPU {power.gpu ?? '?'}{stateQ.data.llm.name ? ` · ${stateQ.data.llm.label}${stateQ.data.llm.loaded === false ? ' (loading)' : ''}` : ''}</span>}
            <div className={`av-meter${cs.mic === 'on' ? '' : ' av-meter--off'}`} role="img" aria-label={cs.mic === 'on' ? 'Microphone level' : 'Microphone is off'} title="Microphone level"><i ref={(el) => { call.meter = el; }} /></div>
            <span className="av-status__grow" />
            <dl className="av-latency" data-testid="avatar-latency" data-first-audio-ms={cs.latency?.firstAudioMs ?? ''} data-first-frame-ms={cs.latency?.firstFrameMs ?? ''}>
              <div title="From sending your words to the first sound playing"><dt>First audio</dt><dd className="mp-num">{cs.latency?.firstAudioMs != null ? `${cs.latency.firstAudioMs} ms` : '—'}</dd></div>
              <div title="From sending your words to the first talking picture"><dt>First frame</dt><dd className="mp-num">{cs.latency?.firstFrameMs != null ? `${cs.latency.firstFrameMs} ms` : '—'}</dd></div>
            </dl>
          </div>
          {timing.length > 0 && <p className="av-timing mp-num" data-testid="avatar-timings">Server: {timing.map((t) => `${t.label} ${t.seconds.toFixed(2)} s`).join(' · ')}{cs.stats ? ` · ${cs.stats.frames} pictures, ${cs.stats.audioSeconds.toFixed(1)} s of sound` : ''}</p>}

          <div className="av-mode">
            <Segmented
              size="sm"
              aria-label="What the avatar does"
              value={interp.on ? 'interpreter' : 'talk'}
              onChange={(mode) => { call.stopTurn(true); setInterp({ ...interp, on: mode === 'interpreter' }); }}
              options={[{ value: 'talk', label: 'Conversation', title: 'The avatar answers you.' }, { value: 'interpreter', label: 'Interpreter', icon: <Languages size={14} aria-hidden />, title: 'You speak your language; the avatar says it in theirs.' }]}
            />
            {interp.on && <span className="av-mode__what">You speak {languageName(interp.from)}; your avatar says it in {languageName(interp.to)}.</span>}
          </div>
          {interp.on && <InterpreterBar prefs={interp} options={interpretQ.data ?? null} hasSample={hasSample} onChange={setInterp} />}

          <div className="av-controls">
            <Button
              variant={cs.live || cs.wantLive ? 'outline' : 'gold'}
              size="lg"
              icon={cs.live || cs.wantLive ? <PhoneOff size={17} /> : on ? <Phone size={17} /> : <Power size={17} />}
              loading={(powerBusy && !cs.live) || (cs.wantLive && starting)}
              disabled={!look && on}
              onClick={() => void onMain()}
              data-testid="avatar-main"
            >
              {cs.live ? (interp.on ? 'End' : 'End call') : cs.wantLive ? (starting ? 'Starting…' : 'Cancel') : on ? (interp.on ? 'Start interpreting' : 'Start talking') : interp.on ? 'Switch on and interpret' : 'Switch on and talk'}
            </Button>
            {cs.live && pushMode && interp.on && interp.conversation && (
              <HoldPair holding={cs.holding} disabled={cs.mic !== 'on'} from={interp.from} to={interp.to} onHold={(down, speaker) => call.hold(down, speaker)} />
            )}
            {cs.live && pushMode && !(interp.on && interp.conversation) && (
              <Button
                size="lg"
                variant={cs.holding ? 'primary' : 'default'}
                icon={<Mic size={17} />}
                disabled={cs.mic !== 'on'}
                aria-pressed={cs.holding}
                onPointerDown={() => call.hold(true)}
                onPointerUp={() => call.hold(false)}
                onPointerLeave={() => call.hold(false)}
                onKeyDown={(e) => { if ((e.key === ' ' || e.key === 'Enter') && !e.repeat) { e.preventDefault(); call.hold(true); } }}
                onKeyUp={(e) => { if (e.key === ' ' || e.key === 'Enter') call.hold(false); }}
                onBlur={() => call.hold(false)}
                data-testid="avatar-hold"
              >
                {cs.holding ? 'Listening… release to send' : 'Hold to talk'}
              </Button>
            )}
            {cs.live && !pushMode && (
              <Button size="lg" icon={cs.muted ? <MicOff size={17} /> : <Mic size={17} />} aria-pressed={cs.muted} disabled={cs.mic !== 'on'} onClick={() => call.setMuted(!cs.muted)} data-testid="avatar-mute">
                {cs.muted ? 'Unmute' : 'Mute'}
              </Button>
            )}
            {cs.busy && <Button size="lg" variant="danger" icon={<Square size={15} />} onClick={() => call.stopTurn(true)} data-testid="avatar-stop">Stop talking</Button>}
            {!cs.live && !cs.wantLive && (
              // Which microphone and camera the call uses (UI-F07); remembered in this browser.
              <span className="av-devices"><DevicePicker kind="audioinput" />{seeUser && <DevicePicker kind="videoinput" />}</span>
            )}
            <span className="av-status__grow" />
            {(on || starting) && <Button size="lg" variant="ghost" icon={<Power size={17} />} onClick={() => void onOff()} loading={powerBusy && (on || starting)} data-testid="avatar-off">{starting ? 'Cancel start' : 'Switch off'}</Button>}
          </div>

          <form className="av-say" onSubmit={(e) => { e.preventDefault(); send(); }}>
            <Input value={text} maxLength={2000} placeholder={interp.on ? `Or type a sentence in ${languageName(interp.from)}` : cs.mic === 'on' ? 'Or type what you want to say' : 'Type what you want to say'} aria-label={interp.on ? 'Type a sentence to translate' : 'Type what you want to say'} autoComplete="off" onChange={(e) => setText(e.target.value)} data-testid="avatar-say" />
            <Button type="submit" variant="primary" icon={<Send size={15} />} disabled={!text.trim()} data-testid="avatar-send">{interp.on ? 'Translate' : 'Send'}</Button>
          </form>

          {(cs.mic === 'denied' || cs.mic === 'unavailable') && (
            <div data-testid="avatar-mic-denied">
              <Callout tone="warn" title={cs.mic === 'denied' ? 'The microphone is blocked' : 'No microphone here'} icon={<MicOff size={17} aria-hidden />} action={micPolicy ? <Button size="sm" onClick={() => void call.micOn()}>Try the microphone again</Button> : undefined}>
                {cs.micMessage}
              </Callout>
            </div>
          )}
          {cs.camera === 'denied' && <div data-testid="avatar-camera-denied"><Callout tone="warn" title="The camera is not available" icon={<CameraOff size={17} aria-hidden />}>{cs.cameraMessage}</Callout></div>}
          {cs.camera === 'on' && <p className="av-note av-note--cam"><Camera size={14} aria-hidden /> The avatar can see your camera during this call. Switch off “Let it see you” to stop.</p>}
          {power.state === 'off' && !missing && (
            <p className="av-note">Switching on borrows a GPU and loads the voice and face models (about a minute). It gives the GPU back when you switch it off, or by itself after a quiet while.{power.message ? ` Last time: ${power.message}.` : ''}</p>
          )}
          {on && power.idle_off_in !== null && power.idle_off_in < 120 && <p className="av-note" role="status">It switches itself off in {Math.max(1, Math.round(power.idle_off_in / 60))} min unless you talk to it.</p>}
        </section>

        {settings['transcript'] !== false && (
          <section className="av-card" aria-labelledby="av-transcript-h">
            <div className="av-cardhead">
              <h2 id="av-transcript-h">{interp.on ? 'Captions' : 'Transcript'}</h2>
              <Button size="sm" variant="ghost" icon={<RotateCcw size={14} />} onClick={() => newConversation(!interp.on)} data-testid="avatar-new">{interp.on ? 'Clear' : 'New conversation'}</Button>
            </div>
            {interp.on ? <InterpreterTranscript lines={cs.transcript} from={interp.from} to={interp.to} /> : <Transcript lines={cs.transcript} name={name} />}
          </section>
        )}
      </div>

      <aside className="av__side" aria-label="Avatar settings">
        {interp.on && <SecondsCard timings={cs.timings} options={interpretQ.data ?? null} voice={interp.voice === 'mine' && ownVoice(interp, hasSample).ok ? 'mine' : 'builtin'} llm={stateQ.data.llm.label ?? ''} />}
        <div className="av-card">
          <PresetBar
            presets={presetsQ.data?.presets ?? []}
            active={presetId}
            onPick={(p: AvatarPreset) => {
              replaceWithUndo({ ...schema.defaults, ...p.settings }, p.id, `Now ${p.name}`);
              newConversation(false);
            }}
            onSave={(presetName) => {
              if (incognito) {
                toast.toast({ tone: 'info', title: 'Not available in incognito', description: INCOGNITO_REFUSED });
                return;
              }
              api.studio.avatar.savePreset(presetName, settings).then(
                async (saved) => {
                  await presetsQ.refetch();
                  setPresetId(saved.id);
                  store.set('preset', saved.id);
                  toast.toast({ tone: 'ok', title: 'Character saved' });
                },
                (e: unknown) => toast.toast({ tone: 'danger', title: 'The character could not be saved', description: errorText(e) }),
              );
            }}
            onDelete={async (p) => {
              if (!(await confirm({ title: `Delete the character "${p.name}"?`, description: 'Its saved face, voice and personality go. The settings in use now stay as they are.', confirmLabel: 'Delete', danger: true }))) return;
              api.studio.avatar.deletePreset(p.id).then(() => presetsQ.refetch(), (e: unknown) => toast.toast({ tone: 'danger', title: 'The character could not be deleted', description: errorText(e) }));
            }}
            onReset={() => replaceWithUndo({ ...schema.defaults }, '', 'Settings reset')}
          />
        </div>
        <SettingsPanel
          schema={schema}
          settings={settings}
          looks={looks}
          voices={voicesQ.data ?? null}
          preparing={preparing}
          on={on}
          open={open}
          onToggle={(id, isOpen) => setOpen((current) => {
            if (current[id] === isOpen) return current;
            const next = { ...current, [id]: isOpen };
            store.set('open', next);
            return next;
          })}
          actions={actions}
        />
      </aside>

      <Dialog
        open={cameraAsk}
        onClose={() => { setCameraAsk(false); setValue('see_user', false); }}
        title="Let the avatar see you?"
        width={460}
        footer={
          <>
            <Button variant="ghost" onClick={() => { setCameraAsk(false); setValue('see_user', false); }} data-testid="avatar-camera-no">Not now</Button>
            <Button variant="primary" icon={<Camera size={15} />} onClick={() => { store.set('cameraConsent', true); setCameraConsent(true); setCameraAsk(false); }} data-testid="avatar-camera-yes">Allow the camera</Button>
          </>
        }
      >
        <div className="av-consent">
          <p>While you talk, the page takes a still picture from your camera every second or so and sends a few of them to this server, where the language model looks at them to answer you.</p>
          <ul>
            <li>Pictures are taken only during a call, and only while “Let it see you” is on.</li>
            <li>They go to this Moon-Pie server and nowhere else. The avatar keeps what it noticed as text for the conversation; the avatar does not keep the pictures themselves.</li>
            <li>Your browser will ask for the camera next. You can switch this off at any time under “Seeing and hearing you”.</li>
          </ul>
        </div>
      </Dialog>
    </div>
  );
}

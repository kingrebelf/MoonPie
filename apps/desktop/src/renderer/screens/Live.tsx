/**
 * Live mode in the desktop app (docs/LIVE-MODE.md): the shared `LiveStage` with a backend made of this app's own
 * parts. The worker is a normal local agent session (every desktop tool: files, shell, browser, computer use, MCP,
 * media) in the folder chosen on the Sessions screen, or a temporary folder; the talker, narrator and memory keeper
 * are chat calls on the active server (main/live.ts); memories are this computer's global memory (synced with the
 * server when memory sync is on); speech and hearing go through the server's voice.
 */
import { useEffect, useMemo } from 'react';
import { LiveStage, WORKER_BRIEF, localCallStore, type LiveBackend, type SpeechFetch, type WorkerEvent } from '@moonpie/ui/live';
import type { EnvSpec, Settings } from '../../shared/types';
import { call, onAppEvent } from '../lib/ipc';
import { useApp, useSettings } from '../lib/store';
import { useModels, envLabel } from '../components/common';

export const desktopCalls = localCallStore('moonpie.desktop.live.calls');

const BUSY = new Set(['thinking', 'streaming', 'running_tools', 'waiting_permission', 'waiting_user', 'compacting']);

function desktopLiveBackend(o: { env: EnvSpec | null; settings: Settings; home: string }): LiveBackend & { close(): void; sessionId(): string | null } {
  const listeners = new Set<(e: WorkerEvent) => void>();
  const emit = (e: WorkerEvent): void => listeners.forEach((l) => l(e));
  let session: string | null = null;
  let running = false;
  let voiceModel = '';
  let workerModel = '';
  let lastText = '';
  let seq = 0;

  let off: (() => void) | undefined;
  const listen = () => onAppEvent((ev) => {
    if (!session) return;
    if (ev.type === 'session.event' && ev.sessionId === session) {
      const e = ev.event as unknown as WorkerEvent & { parentAgentId?: string; message?: { content?: unknown } };
      if (e.parentAgentId) return;
      if (e.type === 'message_done' && typeof e.message?.content === 'string' && e.message.content.trim()) lastText = e.message.content;
      emit(e);
    } else if (ev.type === 'session.updated' && ev.session.id === session) {
      const busy = BUSY.has(ev.session.status);
      if (busy && !running) {
        running = true;
        lastText = '';
        emit({ type: 'run_started' });
      } else if (!busy && running) {
        running = false;
        const status = ev.session.status === 'error' ? 'error' : ev.session.status === 'aborted' ? 'aborted' : 'completed';
        emit({ type: 'run_finished', status, final_text: lastText });
      }
    }
  });

  const place = o.env ? `the folder ${envLabel(o.env, o.settings, o.home)} on this computer` : 'a temporary folder on this computer';

  return {
    configureModels(voice, worker) {
      voiceModel = voice;
      workerModel = worker;
    },
    async chat(req) {
      const id = `live${++seq}${Date.now().toString(36)}`;
      const stopDeltas = req.onDelta
        ? onAppEvent((ev) => {
            if (ev.type === 'live.delta' && ev.id === id) req.onDelta?.(ev.delta);
          })
        : () => undefined;
      const cancel = (): void => void call('live.cancel', { id }).catch(() => undefined);
      req.signal.addEventListener('abort', cancel, { once: true });
      try {
        const { text } = await call('live.chat', { id, messages: req.messages, maxTokens: req.maxTokens, temperature: req.temperature, stream: Boolean(req.onDelta), model: req.model || voiceModel || o.settings.defaults.model });
        if (req.signal.aborted) throw new DOMException('aborted', 'AbortError');
        return text;
      } finally {
        stopDeltas();
        req.signal.removeEventListener('abort', cancel);
      }
    },
    worker: {
      async start(brief, prior) {
        const existing = prior && useApp.getState().sessions[prior];
        if (!session && existing && !existing.archived && existing.origin === 'local' &&
          existing.serverId === o.settings.activeServerId && existing.model === (workerModel || o.settings.defaults.model) &&
          existing.permissionMode !== 'bypass' && (o.env ? JSON.stringify(existing.env) === JSON.stringify(o.env) : existing.incognito)) {
          session = existing.id;
        }
        if (!session) {
          const mode = o.settings.defaults.permissionMode === 'bypass' ? 'ask' : o.settings.defaults.permissionMode;
          const created = o.env
            ? await call('sessions.create', { env: o.env, model: workerModel || o.settings.defaults.model, permissionMode: mode, title: `Live: ${brief.slice(0, 60)}` })
            : await call('sessions.create', { incognito: true, scratch: true, model: workerModel || o.settings.defaults.model, permissionMode: mode, title: `Live: ${brief.slice(0, 60)}` });
          session = created.id;
          await call('sessions.send', { sessionId: session, text: `${WORKER_BRIEF}\n\n${brief}` });
          return;
        }
        await call('sessions.send', { sessionId: session, text: brief });
      },
      async add(text) {
        if (!session) return this.start(text);
        await call('sessions.send', { sessionId: session, text: `More details from the user (fold these in, do not start over): ${text}` });
      },
      async stop() {
        if (session) await call('sessions.interrupt', { sessionId: session });
      },
      async answer(requestId, answer) {
        if (session) await call('sessions.answer', { sessionId: session, requestId, answer });
      },
      async permission(requestId, allow, note) {
        if (session) await call('sessions.permission', { sessionId: session, requestId, response: { decision: allow ? 'allow_once' : 'deny', ...(note ? { feedback: note } : {}) } });
      },
      subscribe(listener) {
        off ??= listen();
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
          if (!listeners.size) { off?.(); off = undefined; }
        };
      },
      place: () => place,
      link: () => session,
    },
    memory: {
      async recall() {
        const { items } = await call('memory.list', { scope: 'global' });
        return items
          .filter((m) => m.type === 'user' || m.type === 'feedback')
          .sort((a, b) => String(b.updated ?? '').localeCompare(String(a.updated ?? '')))
          .slice(0, 24)
          .map((m) => m.description)
          .filter(Boolean);
      },
      async save(facts) {
        let n = 0;
        for (const f of facts) {
          try {
            await call('memory.write', { ref: { scope: 'global' }, name: f.name, description: f.fact.slice(0, 500), type: 'user', content: f.fact });
            n += 1;
          } catch {
            /* best effort */
          }
        }
        return n;
      },
    },
    // Calls are kept on this computer, like the desktop app's chats.
    calls: desktopCalls,
    user: async () => null,
    close: () => { off?.(); off = undefined; },
    sessionId: () => session,
  };
}

const desktopSpeech: SpeechFetch = async (text, voice, signal) => {
  const { pcm, rate } = await call('live.speak', { text, voice: voice.voice, speed: voice.speed });
  if (signal.aborted) return null;
  const even = pcm.byteLength - (pcm.byteLength % 2);
  const copy = pcm.slice(0, even);
  return { samples: new Int16Array(copy.buffer, copy.byteOffset, even / 2), rate };
};

async function desktopTranscribe(wav: Blob): Promise<string> {
  const data = new Uint8Array(await wav.arrayBuffer());
  const { text } = await call('voice.transcribe', { audio: { data, mime: 'audio/wav', name: 'live.wav' }, language: /^[A-Za-z]{2,3}/.exec(navigator.language ?? '')?.[0]?.toLowerCase() ?? 'en' });
  return text.trim();
}

export default function LiveScreen({ callId, onSaved }: { callId: string | null; onSaved: (id: string) => void }) {
  const settings = useSettings();
  const env = useApp((s) => s.draftEnv);
  const home = useApp((s) => s.app?.homeDir ?? '');
  const openSession = useApp((s) => s.openSession);
  const backend = useMemo(() => desktopLiveBackend({ env, settings, home }), [env, home]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => backend.close(), [backend]);
  const models = useModels(settings.activeServerId);
  return (
    <section className="chat" data-testid="live-screen">
      <header className="chat__head">
        <strong>Live</strong>
        <span className="truncate">{env ? envLabel(env, settings, home) : 'Temporary folder'}</span>
      </header>
      <LiveStage
        backend={backend}
        callId={callId}
        onSaved={onSaved}
        models={models}
        defaultVoice={settings.defaults.model}
        defaultWorker={settings.defaults.model}
        speech={desktopSpeech}
        transcribe={desktopTranscribe}
        onOpenWork={(id) => void openSession(id)}
        storageKey="moonpie.desktop.live"
        modelKey={`moonpie.desktop.live.${settings.activeServerId ?? 'default'}`}
      />
    </section>
  );
}

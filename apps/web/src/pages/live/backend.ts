/**
 * Live mode on the web: the talker and narrator through `POST /v1/chat/completions` (streamed, thinking off), the
 * worker as an ordinary agent session in the user's "Live mode" project (`/api/projects/*`, `/api/sessions/*`), and
 * memory through `/api/agents/memory` (the same per-user memory every agent session of this user reads). Speech is
 * `POST /v1/audio/speech` as raw PCM; hearing is `POST /v1/audio/transcriptions`.
 */
import { CALL_ID_PREFIX, WORKER_BRIEF, callPersona, localCallStore, pcmFrom, type CallStore, type LiveBackend, type SavedCall, type SpeechFetch, type WorkerEvent } from '@moonpie/ui/live';
import type { AgentStreamEvent } from '@moonpie/shared';
import { api, isAbortError } from '../../api';
import { conversationModel } from './conversation-model';
import { memoryApi } from '../memory/memory-api';
import { historyApi } from '../chat/lib/history-api';
import type { Conversation } from '../chat/lib/model';

const PROJECT_NAME = 'Live mode';

export interface WebLiveBackend extends LiveBackend {
  /** The worker's session, once there is one. */
  sessionId(): string | null;
  close(): void;
}

export function webLiveBackend(opts: { userName: string | null; model?: string; userKey: string }): WebLiveBackend {
  const listeners = new Set<(e: WorkerEvent) => void>();
  const emit = (e: WorkerEvent): void => listeners.forEach((l) => l(e));
  let projectId: string | null = null;
  let session: string | null = null;
  let stream: AbortController | null = null;
  let running = false;
  let closed = false;
  let voiceModel = '';
  let workerModel = '';
  const storeKey = `moonpie.live.project.${opts.userKey}`;
  // Resolve Auto once per thread. Explicit model choices are independent of each other.
  let model: Promise<string> | null = opts.model ? Promise.resolve(opts.model) : null;
  const modelId = (): Promise<string> =>
    (model ??= Promise.all([
      api.models.active().catch(() => null),
      api.models.list().catch(() => []),
    ]).then(([active, list]) => conversationModel(active?.name, list)));

  const project = async (): Promise<string> => {
    if (projectId) return projectId;
    const remembered = localStorage.getItem(storeKey);
    const list = await api.projects.list();
    const found = list.find((p) => p.id === remembered) ?? list.find((p) => p.name === PROJECT_NAME);
    const p = found ?? (await api.projects.create({ name: PROJECT_NAME, description: 'Work started from Live mode conversations.' }));
    projectId = p.id;
    try {
      localStorage.setItem(storeKey, p.id);
    } catch {
      /* optional */
    }
    return p.id;
  };

  const follow = (id: string, cursor = 0): void => {
    if (closed) return;
    stream?.abort();
    const abort = new AbortController();
    stream = abort;
    let after = cursor;
    const loop = async (): Promise<void> => {
      for (let attempt = 0; !abort.signal.aborted && attempt < 30; attempt++) {
        try {
          for await (const ev of api.sessions.events(id, { signal: abort.signal, after })) {
            if (abort.signal.aborted) return;
            // A snapshot gives the high-water mark before earlier events are replayed.
            if (!(ev.kind === 'session' && ev.snapshot)) {
              if (ev.seq <= after) continue;
              after = ev.seq;
            }
            onEvent(ev);
            attempt = 0;
          }
        } catch (e) {
          if (abort.signal.aborted || isAbortError(e)) return;
        }
        await new Promise((r) => setTimeout(r, Math.min(8000, 500 * 2 ** attempt)));
      }
    };
    void loop();
  };

  const onEvent = (ev: AgentStreamEvent): void => {
    if (ev.kind === 'session') {
      const busy = ev.session.state === 'running' || ev.session.state === 'queued' || ev.session.state === 'awaiting_permission' || ev.session.state === 'awaiting_input';
      if (busy && !running) {
        running = true;
        emit({ type: 'run_started' });
      }
      return;
    }
    if (ev.kind === 'run') {
      running = false;
      emit({ type: 'run_finished', status: ev.run.status, final_text: ev.run.final_text });
      return;
    }
    // Only the main agent's own events (a swarm's workers have a parent).
    if (ev.event.parentAgentId) return;
    emit(ev.event as WorkerEvent);
  };

  return {
    configureModels(voice, worker) {
      voiceModel = voice;
      workerModel = worker;
    },
    async chat(req) {
      const body = { model: req.model || voiceModel || await modelId(), messages: req.messages, max_tokens: req.maxTokens, temperature: req.temperature, tool_choice: 'none', chat_template_kwargs: { enable_thinking: false } };
      if (!req.onDelta) {
        const answer = await api.chat.complete(body as never, { signal: req.signal });
        const content = answer.choices?.[0]?.message?.content;
        return typeof content === 'string' ? content : '';
      }
      let all = '';
      for await (const ev of api.chat.stream(body as never, { signal: req.signal })) {
        if (ev.type === 'content') {
          all += ev.delta;
          req.onDelta(ev.delta);
        }
      }
      return all;
    },
    worker: {
      async start(brief, prior) {
        if (!session && prior) {
          const prev = await api.sessions.get(prior).catch((e) => {
            if (e?.status === 404) return null;
            throw e;
          });
          if (prev && !prev.archived && prev.project_id === await project() && (!workerModel || prev.model === workerModel)) {
            session = prev.id;
            follow(prev.id, prev.last_seq);
          }
        }
        if (!session) {
          const pid = await project();
          const s = await api.projects.createSession(pid, { title: `Live: ${brief.slice(0, 60)}`, system_prompt: WORKER_BRIEF, prompt: brief, ...(workerModel ? { model: workerModel } : {}) });
          session = s.id;
          follow(s.id);
          return;
        }
        await api.sessions.postMessage(session, { text: brief });
      },
      async add(text) {
        if (!session) return this.start(text);
        await api.sessions.postMessage(session, { text: `More details from the user (fold these in, do not start over): ${text}` });
      },
      async stop() {
        if (session) await api.sessions.interrupt(session);
      },
      async answer(requestId, answer) {
        if (session) await api.sessions.answerQuestion(session, requestId, { answer });
      },
      async permission(requestId, allow, note) {
        if (session) await api.sessions.answerPermission(session, requestId, { decision: allow ? 'allow_once' : 'deny', ...(note ? { feedback: note } : {}) });
      },
      subscribe(listener) {
        closed = false;
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      place: () => `the "${PROJECT_NAME}" project on this Moon-Pie server`,
      link: () => (session ? `/agents/sessions/${session}` : null),
    },
    memory: {
      async recall() {
        const list = await memoryApi.list();
        const items = [...list.items].sort((a, b) => (a.type === 'user' ? 0 : 1) - (b.type === 'user' ? 0 : 1) || String(b.updated ?? '').localeCompare(String(a.updated ?? '')));
        return items
          .filter((m) => m.type === 'user' || m.type === 'feedback')
          .slice(0, 24)
          .map((m) => (m.content ?? m.description ?? '').replace(/\s+/g, ' ').trim().slice(0, 300))
          .filter(Boolean);
      },
      async save(facts) {
        let n = 0;
        for (const f of facts) {
          try {
            await memoryApi.put({ name: f.name, description: f.fact.slice(0, 200), type: 'user', content: f.fact });
            n += 1;
          } catch {
            /* one refused memory (incognito, a limit) must not stop the rest */
          }
        }
        return n;
      },
    },
    calls: serverCallStore(opts.userKey),
    user: async () => opts.userName,
    sessionId: () => session,
    close: () => { closed = true; stream?.abort(); },
  };
}

/** The server's voice: one piece as raw PCM (24 kHz). The speech job the server keeps is deleted once it arrived. */
export const webSpeech: SpeechFetch = async (text, voice, signal) => {
  const answer = await api.studio.speech({ input: text, voice: voice.voice, speed: voice.speed, response_format: 'pcm', markup: false } as never, { signal });
  if (answer.jobId) void api.jobs.remove(answer.jobId).catch(() => undefined);
  return pcmFrom(await answer.audio.arrayBuffer());
};

/**
 * The language to hear in: the browser's own. Left to guess, the speech-to-text takes a cough or half a word for a
 * word in some other language ("Merci.", "Obrigado.") and the character answers it.
 */
export function hearingLanguage(): string {
  const tag = typeof navigator !== 'undefined' ? navigator.language : '';
  return /^[A-Za-z]{2,3}/.exec(tag ?? '')?.[0]?.toLowerCase() ?? 'en';
}

export async function webTranscribe(wav: Blob, signal: AbortSignal): Promise<string> {
  const { text } = await api.studio.transcribe(wav, { filename: 'live.wav', language: hearingLanguage() }, { signal });
  return text.trim();
}

/**
 * Live calls kept with the user's chat history on the server (ids `live_...`, shown as Live in Chat), so they
 * follow the user to every browser. A server without chat history keeps them in this browser instead.
 */
export function serverCallStore(userKey: string): CallStore {
  const local = localCallStore(`moonpie.live.calls.${userKey}`);
  let off = false;
  const offline = (e: unknown): boolean => {
    const status = (e as { status?: number } | null)?.status;
    if (status === 404 || status === 405) off = true;
    return off;
  };
  return {
    async list() {
      if (off) return local.list();
      try {
        const { conversations } = await historyApi.list();
        return conversations
          .filter((c) => c.id.startsWith(CALL_ID_PREFIX) && !c.deleted)
          .sort((a, b) => b.updated_at - a.updated_at)
          .map((c) => ({ id: c.id, title: c.title, persona: callPersona(c.id) ?? 'rook', createdAt: c.created_at, updatedAt: c.updated_at, lines: c.messages }));
      } catch (e) {
        if (offline(e)) return local.list();
        throw e;
      }
    },
    async load(id) {
      if (off) return local.load(id);
      try {
        const { conversation } = await historyApi.get(id);
        const c = conversation as unknown as { id: string; title: string; createdAt: number; updatedAt: number; messages: SavedCall['lines']; live?: { persona?: string; attitude?: SavedCall['attitude']; sessionId?: string; meeting?: SavedCall['meeting'] } };
        return { ...(c.live?.meeting ? { meeting: c.live.meeting } : {}), ...(c.live?.sessionId && /^[a-zA-Z0-9_-]+$/.test(c.live.sessionId) ? { sessionId: c.live.sessionId } : {}), id: c.id, title: c.title, persona: c.live?.persona ?? callPersona(c.id) ?? 'rook', ...(c.live?.attitude ? { attitude: c.live.attitude } : {}), createdAt: c.createdAt, updatedAt: c.updatedAt, lines: Array.isArray(c.messages) ? c.messages : [] };
      } catch (e) {
        if (offline(e)) return local.load(id);
        if ((e as { status?: number } | null)?.status === 404) return null;
        throw e;
      }
    },
    async save(call) {
      if (off) return local.save(call);
      const body = { id: call.id, title: call.title, createdAt: call.createdAt, updatedAt: call.updatedAt, messages: call.lines, live: { persona: call.persona, attitude: call.attitude, sessionId: call.sessionId, meeting: call.meeting } };
      try {
        await historyApi.put(body as unknown as Conversation, true);
      } catch (e) {
        if (offline(e)) return local.save(call);
        throw e;
      }
    },
    async remove(id) {
      if (off) return local.remove(id);
      try {
        await historyApi.remove([id]);
      } catch (e) {
        if (offline(e)) return local.remove(id);
        throw e;
      }
    },
  };
}


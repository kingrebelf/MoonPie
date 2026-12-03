/**
 * Swarm and orchestrator sessions on the web: the workers around the main conversation, folded from the same event
 * stream as the transcript (`worker_updated`, `worker_event`, `orchestrator_message`, `swarm_*`, `notes_updated`).
 * A port of the desktop app's `shared/team.ts`, with each worker's conversation built by this app's own reducer so a
 * worker tab shows the same messages and tool cards as the main view. Pure: a replay builds the same state.
 */
import type { AgentHarnessEvent, AgentStreamEvent } from '../../../api';
import { applyEvent, emptyTranscript, type Transcript } from './reduce';

type Dict = Record<string, unknown>;
const isDict = (v: unknown): v is Dict => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown, fallback = ''): string => (typeof v === 'string' ? v : fallback);
const num = (v: unknown, fallback = 0): number => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);

/** What the board needs of a harness `WorkerSnapshot` (the rest is ignored). */
export interface WorkerSnap {
  id: string;
  name: string;
  title: string;
  /** `queued`, `running`, `waiting-permission`, `waiting-input`, `done`, `failed`, `cancelled`, `idle`, ... */
  state: string;
  model: string;
  activity: string;
  turns: number;
  toolCalls: number;
  completionTokens: number;
  contextTokens: number;
  contextWindow: number;
  report: string | null;
  error: string | null;
}

export interface TeamWorker {
  snap: WorkerSnap;
  transcript: Transcript;
  /** Synthetic sequence numbers for the worker's own transcript (its events are wrapped, not numbered by the session). */
  seq: number;
  context: { systemPrompt: string; sharedPrefix: string; brief: string } | null;
  /** Messages that reached it since its tab was last looked at. */
  unread: number;
}

export interface TeamMessage {
  from: string;
  to: string;
  kind: string;
  text: string;
  ts: number;
}

export interface TeamState {
  mode: string | null;
  task: string | null;
  decision: { split: boolean; reason: string } | null;
  workers: Record<string, TeamWorker>;
  order: string[];
  messages: TeamMessage[];
  notes: string;
  finished: { status: string; finalText: string; durationMs: number } | null;
  /** Session `seq` of the last envelope folded in, so a reconnect replay is not applied twice. */
  cursor: number;
}

export function emptyTeam(): TeamState {
  return { mode: null, task: null, decision: null, workers: {}, order: [], messages: [], notes: '', finished: null, cursor: 0 };
}

const DONE = new Set(['done', 'failed', 'cancelled', 'idle']);

function snapOf(raw: Dict, fallbackId: string): WorkerSnap {
  const usage = isDict(raw['usage']) ? raw['usage'] : {};
  return {
    id: str(raw['id'], fallbackId),
    name: str(raw['name'], fallbackId),
    title: str(raw['title']),
    state: str(raw['state'], 'queued'),
    model: str(raw['model']),
    activity: str(raw['activity']),
    turns: num(raw['turns']),
    toolCalls: num(raw['toolCalls']),
    completionTokens: num(usage['completionTokens']),
    contextTokens: num(raw['contextTokens']),
    contextWindow: num(raw['contextWindow']),
    report: typeof raw['report'] === 'string' ? raw['report'] : null,
    error: typeof raw['error'] === 'string' ? raw['error'] : isDict(raw['error']) ? str(raw['error']['message']) || null : null,
  };
}

function workerOf(t: TeamState, id: string): TeamWorker {
  return t.workers[id] ?? { snap: snapOf({}, id), transcript: emptyTranscript(), seq: 0, context: null, unread: 0 };
}

function put(t: TeamState, id: string, w: TeamWorker): TeamState {
  return { ...t, workers: { ...t.workers, [id]: w }, order: t.order.includes(id) ? t.order : [...t.order, id] };
}

const TEAM_TYPES = new Set(['swarm_started', 'swarm_decision', 'swarm_finished', 'worker_updated', 'worker_event', 'worker_context', 'orchestrator_message', 'notes_updated']);

/** Fold one harness event of the session into the team. */
export function applyTeamHarnessEvent(t: TeamState, e: AgentHarnessEvent, time = 0): TeamState {
  switch (e.type) {
    case 'swarm_started':
      // A new swarm in the same session starts a fresh board; notes carry over.
      return { ...emptyTeam(), cursor: t.cursor, mode: str(e['mode']) || null, task: str(e['task']) || null, notes: t.notes };
    case 'swarm_decision':
      return { ...t, decision: { split: e['split'] === true, reason: str(e['reason']) } };
    case 'swarm_finished':
      return { ...t, finished: { status: str(e['status']), finalText: str(e['finalText']), durationMs: num(e['durationMs']) } };
    case 'worker_updated': {
      if (!isDict(e['worker'])) return t;
      const snap = snapOf(e['worker'], str(e['worker']['id']));
      if (!snap.id) return t;
      const w = workerOf(t, snap.id);
      return put(t, snap.id, { ...w, snap });
    }
    case 'worker_event': {
      const id = str(e['workerId']);
      const inner = e['event'];
      if (!id || !isDict(inner) || typeof inner['type'] !== 'string') return t;
      const w = workerOf(t, id);
      const seq = w.seq + 1;
      const env: AgentStreamEvent = { kind: 'agent', seq, time: num(inner['ts'], time), session_id: '', event: inner as AgentHarnessEvent };
      return put(t, id, { ...w, seq, transcript: applyEvent(w.transcript, env) });
    }
    case 'worker_context': {
      const id = str(e['workerId']);
      if (!id) return t;
      const w = workerOf(t, id);
      return put(t, id, { ...w, context: { systemPrompt: str(e['systemPrompt']), sharedPrefix: str(e['sharedPrefix']), brief: str(e['brief']) } });
    }
    case 'orchestrator_message': {
      const message: TeamMessage = { from: str(e['from']), to: str(e['to']), kind: str(e['kind'], 'relay'), text: str(e['text']), ts: num(e.ts, time) };
      let next: TeamState = { ...t, messages: [...t.messages.slice(-1999), message] };
      const target = next.workers[message.to];
      if (target) next = put(next, message.to, { ...target, unread: target.unread + 1 });
      return next;
    }
    case 'notes_updated':
      return { ...t, notes: str(e['notes']) };
    default:
      return t;
  }
}

/** Fold one envelope of the session's event stream (anything that is not a team event is ignored). */
export function applyTeamEvent(t: TeamState, ev: AgentStreamEvent): TeamState {
  if (ev.kind !== 'agent' || ev.seq <= t.cursor) return t;
  if (!TEAM_TYPES.has(ev.event.type)) return { ...t, cursor: ev.seq };
  return { ...applyTeamHarnessEvent(t, ev.event, ev.time), cursor: ev.seq };
}

export function markRead(t: TeamState, workerId: string): TeamState {
  const w = t.workers[workerId];
  return w && w.unread ? put(t, workerId, { ...w, unread: 0 }) : t;
}

/** True when the session has (or had) a team worth showing tabs for. */
export function hasTeam(t: TeamState): boolean {
  return t.order.length > 0 || t.messages.length > 0;
}

export function isWorkerDone(state: string): boolean {
  return DONE.has(state);
}

/** The tone of a worker's status dot. */
export function workerTone(state: string): 'ok' | 'warn' | 'danger' | 'busy' | 'idle' {
  if (state === 'failed') return 'danger';
  if (state === 'done') return 'ok';
  if (state.startsWith('waiting')) return 'warn';
  if (state === 'running') return 'busy';
  return 'idle';
}

export function workerName(t: TeamState, id: string): string {
  if (id === 'orchestrator' || id === 'main') return 'coordinator';
  if (id === 'user') return 'you';
  return t.workers[id]?.snap.name || id;
}

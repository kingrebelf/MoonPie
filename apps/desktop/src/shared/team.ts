/**
 * Swarm and orchestrator sessions: the team around the main conversation, reduced from the session's events (pure,
 * like transcript.ts, so the live view and a replay after a restart are the same). docs/SWARM.md.
 */
import type { HarnessEvent, NotesChange, OrchestratorMessage, SwarmPlan, WorkerSnapshot } from '@moonpie/harness';
import { applyEvent, emptyTranscript, settleTranscript, type Transcript } from './transcript.js';

export interface TeamWorker {
  snap: WorkerSnapshot;
  transcript: Transcript;
  /** What it was given (the Context view). */
  context: { systemPrompt: string; sharedPrefix: string; brief: string } | null;
  /** Messages that reached it since its tab was last looked at. */
  unread: number;
}

export interface TeamMessage extends OrchestratorMessage {
  ts: number;
}

export interface TeamState {
  swarmId: string | null;
  mode: string | null;
  task: string | null;
  decision: { split: boolean; reason: string; attempts: number } | null;
  plan: SwarmPlan | null;
  capacity: { concurrency: number; ownerMax: number; serverParallel: number | null; detail: string } | null;
  workers: Record<string, TeamWorker>;
  /** Worker ids in the order they appeared. */
  order: string[];
  messages: TeamMessage[];
  notes: string;
  notesHistory: NotesChange[];
  locks: { path: string; owner: string; action: string; holder?: string; ts: number }[];
  merges: { workerId: string; ok: boolean; files: string[]; conflict?: string; ts: number }[];
  finished: { status: string; finalText: string; durationMs: number; detail?: string; tokens: number } | null;
}

export function emptyTeam(): TeamState {
  return { swarmId: null, mode: null, task: null, decision: null, plan: null, capacity: null, workers: {}, order: [], messages: [], notes: '', notesHistory: [], locks: [], merges: [], finished: null };
}

const TEAM_TYPES = new Set(['swarm_started', 'swarm_decision', 'swarm_capacity', 'swarm_lock', 'swarm_merge', 'swarm_finished', 'worker_updated', 'worker_event', 'worker_context', 'orchestrator_message', 'notes_updated']);

export function isTeamEvent(e: HarnessEvent): boolean {
  return TEAM_TYPES.has(e.type);
}

function worker(t: TeamState, id: string): TeamWorker {
  return (
    t.workers[id] ?? {
      snap: {
        id, name: id, title: '', state: 'queued', model: '', activity: '', turns: 0, toolCalls: 0, toolErrors: 0,
        usage: { promptTokens: 0, completionTokens: 0, cachedTokens: 0, totalTokens: 0, requests: 0 }, contextTokens: 0, contextWindow: 0,
        lastText: '', report: null, summary: null, dependsOn: [], writes: [], worktree: null, sessionId: null, agentId: null,
        pendingPermissions: 0, pendingQuestion: null, runs: 0, startedAt: null, finishedAt: null, error: null,
      },
      transcript: emptyTranscript(),
      context: null,
      unread: 0,
    }
  );
}

function put(t: TeamState, id: string, w: TeamWorker): TeamState {
  return { ...t, workers: { ...t.workers, [id]: w }, order: t.order.includes(id) ? t.order : [...t.order, id] };
}

export function applyTeamEvent(t: TeamState, e: HarnessEvent): TeamState {
  switch (e.type) {
    case 'swarm_started':
      // A new swarm in the same session starts a fresh board; an orchestrator keeps its workers.
      return { ...emptyTeam(), swarmId: e.swarmId, mode: e.mode, task: e.task, notes: t.notes, notesHistory: t.notesHistory };
    case 'swarm_decision':
      return { ...t, swarmId: t.swarmId ?? e.swarmId, decision: { split: e.split, reason: e.reason, attempts: e.attempts }, plan: e.plan ?? t.plan };
    case 'swarm_capacity':
      return { ...t, capacity: { concurrency: e.concurrency, ownerMax: e.ownerMax, serverParallel: e.serverParallel, detail: e.detail } };
    case 'swarm_lock':
      return { ...t, locks: [...t.locks.slice(-199), { path: e.path, owner: e.owner, action: e.action, ...(e.holder ? { holder: e.holder } : {}), ts: e.ts }] };
    case 'swarm_merge':
      return { ...t, merges: [...t.merges, { workerId: e.workerId, ok: e.ok, files: e.files, ...(e.conflict ? { conflict: e.conflict } : {}), ts: e.ts }] };
    case 'swarm_finished':
      return { ...t, finished: { status: e.status, finalText: e.finalText, durationMs: e.durationMs, tokens: e.usage.totalTokens, ...(e.detail ? { detail: e.detail } : {}) } };
    case 'worker_updated': {
      const w = worker(t, e.worker.id);
      const done = ['done', 'failed', 'cancelled', 'idle'].includes(e.worker.state);
      return put(t, e.worker.id, { ...w, snap: e.worker, transcript: done && !['done', 'failed', 'cancelled', 'idle'].includes(w.snap.state) ? settleTranscript(w.transcript) : w.transcript });
    }
    case 'worker_event': {
      const w = worker(t, e.workerId);
      return put(t, e.workerId, { ...w, transcript: applyEvent(w.transcript, e.event) });
    }
    case 'worker_context': {
      const w = worker(t, e.workerId);
      return put(t, e.workerId, { ...w, context: { systemPrompt: e.systemPrompt, sharedPrefix: e.sharedPrefix, brief: e.brief } });
    }
    case 'orchestrator_message': {
      const { type: _t, id: _i, seq: _s, agentId: _a, rootAgentId: _r, parentAgentId: _p, sessionId: _se, ts, ...message } = e;
      let next: TeamState = { ...t, messages: [...t.messages.slice(-1999), { ...message, ts }] };
      if (message.to !== 'orchestrator' && message.to !== 'user' && next.workers[message.to]) {
        const w = next.workers[message.to] as TeamWorker;
        next = put(next, message.to, { ...w, unread: w.unread + 1 });
      }
      return next;
    }
    case 'notes_updated':
      return { ...t, notes: e.notes, notesHistory: [...t.notesHistory, e.change] };
    default:
      return t;
  }
}

export function applyTeamEvents(t: TeamState, events: readonly HarnessEvent[]): TeamState {
  let out = t;
  for (const e of events) if (isTeamEvent(e)) out = applyTeamEvent(out, e);
  return out;
}

export function markRead(t: TeamState, workerId: string): TeamState {
  const w = t.workers[workerId];
  return w && w.unread ? put(t, workerId, { ...w, unread: 0 }) : t;
}

/** Every transcript of a team settled (after a replay of a session that is not running). */
export function settleTeam(t: TeamState): TeamState {
  const workers: Record<string, TeamWorker> = {};
  for (const [id, w] of Object.entries(t.workers)) workers[id] = { ...w, transcript: settleTranscript(w.transcript) };
  return { ...t, workers };
}

/** True when the session has (or had) a team worth showing. */
export function hasTeam(t: TeamState | undefined): t is TeamState {
  return Boolean(t && (t.order.length > 0 || t.decision !== null || t.messages.length > 0));
}

/** Tokens/s of the team over the workers' finished runs (a rough board figure). */
export function teamTokens(t: TeamState): { prompt: number; completion: number } {
  let prompt = 0;
  let completion = 0;
  for (const w of Object.values(t.workers)) {
    prompt += w.snap.usage.promptTokens;
    completion += w.snap.usage.completionTokens;
  }
  return { prompt, completion };
}

import type { HarnessEvent } from '@moonpie/harness';
import { describe, expect, it } from 'vitest';
import { SettingsPatchSchema } from '../src/shared/api';
import { applySettingsPatch, defaultSettings, migrateSettings } from '../src/shared/settings';
import { applyTeamEvent, applyTeamEvents, emptyTeam, hasTeam, isTeamEvent, markRead } from '../src/shared/team';
import { isEphemeral } from '../src/shared/transcript';

let seq = 0;
const ev = (payload: Record<string, unknown>, agentId = 'agt-orch'): HarnessEvent => ({ id: `e${++seq}`, seq, ts: 1000 + seq, agentId, rootAgentId: agentId, ...payload }) as unknown as HarnessEvent;
const snap = (id: string, state: string, extra: Record<string, unknown> = {}) => ({
  id, name: id, title: `part ${id}`, state, model: 'small', activity: state, turns: 1, toolCalls: 0, toolErrors: 0,
  usage: { promptTokens: 10, completionTokens: 5, cachedTokens: 0, totalTokens: 15, requests: 1 }, contextTokens: 0, contextWindow: 32768,
  lastText: '', report: null, summary: null, dependsOn: [], writes: [], worktree: null, sessionId: null, agentId: `wkr-${id}`,
  pendingPermissions: 0, pendingQuestion: null, runs: 1, startedAt: 1, finishedAt: null, error: null, ...extra,
});

const events: HarnessEvent[] = [
  ev({ type: 'swarm_capacity', swarmId: 's', concurrency: 2, ownerMax: 4, serverParallel: 12, planWidth: 2, detail: 'owner limit 4' }),
  ev({ type: 'worker_updated', worker: snap('api', 'queued') }),
  ev({ type: 'orchestrator_message', messageId: 'm1', from: 'orchestrator', to: 'api', kind: 'brief', text: 'write api.ts', tokens: 4 }),
  ev({ type: 'worker_context', workerId: 'api', systemPrompt: 'SYSTEM', sharedPrefix: 'PREFIX', brief: 'write api.ts' }),
  ev({ type: 'worker_event', workerId: 'api', event: ev({ type: 'user_message', messageId: 'u1', text: 'PREFIX write api.ts', imageCount: 0, steered: false }, 'wkr-api') }),
  ev({ type: 'worker_event', workerId: 'api', event: ev({ type: 'text_delta', messageId: 'a1', text: 'done' }, 'wkr-api') }),
  ev({ type: 'worker_event', workerId: 'api', event: ev({ type: 'message_done', messageId: 'a1', message: { role: 'assistant', content: 'api done' }, finishReason: 'stop', interrupted: false }, 'wkr-api') }),
  ev({ type: 'worker_updated', worker: snap('api', 'done', { report: 'api done' }) }),
  ev({ type: 'orchestrator_message', messageId: 'm2', from: 'api', to: 'orchestrator', kind: 'summary', text: 'api [done]', tokens: 3 }),
  ev({ type: 'orchestrator_message', messageId: 'm3', from: 'user', to: 'api', kind: 'user_direct', text: 'add docs', tokens: 2 }),
  ev({ type: 'notes_updated', notes: '[api] uses /v2', change: { version: 1, by: 'api', action: 'append', text: '[api] uses /v2', ts: 5 } }),
];

describe('team reducer', () => {
  it('builds workers with their own transcripts, the message log, notes and context', () => {
    const team = applyTeamEvents(emptyTeam(), events);
    expect(hasTeam(team)).toBe(true);
    expect(team.order).toEqual(['api']);
    const api = team.workers.api!;
    expect(api.snap.state).toBe('done');
    expect(api.transcript.items.map((i) => i.kind)).toEqual(['user', 'assistant']);
    expect(api.context).toEqual({ systemPrompt: 'SYSTEM', sharedPrefix: 'PREFIX', brief: 'write api.ts' });
    expect(team.messages.map((m) => `${m.from}>${m.to}:${m.kind}`)).toEqual(['orchestrator>api:brief', 'api>orchestrator:summary', 'user>api:user_direct']);
    expect(team.messages[2]).toMatchObject({ text: 'add docs', tokens: 2, ts: expect.any(Number) });
    expect(api.unread).toBe(2);
    expect(markRead(team, 'api').workers.api!.unread).toBe(0);
    expect(team.notes).toBe('[api] uses /v2');
    expect(team.notesHistory).toHaveLength(1);
    expect(team.capacity?.concurrency).toBe(2);
  });

  it('replays the persisted log the same way (deltas are not persisted, and are not needed)', () => {
    const persisted = events.filter((e) => !isEphemeral(e));
    expect(persisted.length).toBe(events.length - 1);
    const replayed = applyTeamEvents(emptyTeam(), persisted);
    const live = events.reduce((t, e) => (isTeamEvent(e) ? applyTeamEvent(t, e) : t), emptyTeam());
    expect(replayed.workers.api!.transcript.items.at(-1)).toMatchObject({ kind: 'assistant', text: 'api done' });
    expect(replayed.messages).toEqual(live.messages);
  });

  it('a new swarm in the same session starts a fresh board but keeps the notes', () => {
    const team = applyTeamEvent(applyTeamEvents(emptyTeam(), events), ev({ type: 'swarm_started', swarmId: 's2', task: 't', mode: 'auto', isolation: 'locks', budget: { maxAgents: 4, maxTokens: 1, maxWallMs: 1 } }));
    expect(team.order).toEqual([]);
    expect(team.notes).toBe('[api] uses /v2');
  });
});

describe('swarm settings', () => {
  it('defaults to off with sensible limits, migrates old files and accepts patches', () => {
    expect(defaultSettings().swarm).toMatchObject({ mode: 'off', maxParallel: 0, maxGpus: null, isolation: 'locks' });
    const old = migrateSettings({ version: 4, onboarded: true });
    expect(old.settings.swarm.mode).toBe('off');
    const patch = SettingsPatchSchema.parse({ swarm: { mode: 'auto', maxGpus: 2, budget: { maxAgents: 8 } } });
    const next = applySettingsPatch(defaultSettings(), patch);
    expect(next.swarm).toMatchObject({ mode: 'auto', maxGpus: 2, budget: { maxAgents: 8, maxTokens: 4_000_000 } });
  });
});

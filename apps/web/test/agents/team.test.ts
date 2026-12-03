import { describe, expect, test } from 'vitest';
import type { AgentHarnessEvent, AgentStreamEvent } from '../../src/api';
import { applyTeamEvent, emptyTeam, hasTeam, workerName, workerTone, type TeamState } from '../../src/pages/agents/lib/team';

let seq = 0;
function agent(type: string, fields: Record<string, unknown> = {}): AgentStreamEvent {
  const n = ++seq;
  const event = { type, id: `evt_${n}`, seq: n, ts: 1_795_000_000_000 + n, agentId: 'agt_root', ...fields } as AgentHarnessEvent;
  return { kind: 'agent', seq: n, time: event.ts, session_id: 'ses_x', event };
}
const inner = (type: string, fields: Record<string, unknown> = {}) => ({ type, id: `in_${type}_${Math.random()}`, seq: 1, ts: 1, agentId: 'agt_w1', ...fields });
const fold = (events: AgentStreamEvent[], from: TeamState = emptyTeam()): TeamState => events.reduce(applyTeamEvent, from);

describe('web team reducer (swarm worker tabs)', () => {
  test('a plain session has no team', () => {
    const t = fold([agent('turn_started', { turn: 1 }), agent('message_done', { messageId: 'm1', text: 'hi' })]);
    expect(hasTeam(t)).toBe(false);
    expect(t.cursor).toBe(seq);
  });

  test('workers appear in order, with their own transcript built from wrapped events', () => {
    const events = [
      agent('swarm_started', { swarmId: 's1', task: 'build it', mode: 'auto' }),
      agent('worker_updated', { worker: { id: 'w1', name: 'api', title: 'The API', state: 'running', usage: { completionTokens: 12 } } }),
      agent('worker_updated', { worker: { id: 'w2', name: 'ui', state: 'queued' } }),
      agent('worker_event', { workerId: 'w1', event: inner('message_done', { messageId: 'm1', message: { role: 'assistant', content: 'Done with the API.' } }) }),
      agent('orchestrator_message', { from: 'orchestrator', to: 'w2', kind: 'brief', text: 'Build the UI' }),
    ];
    const t = fold(events);
    expect(hasTeam(t)).toBe(true);
    expect(t.order).toEqual(['w1', 'w2']);
    expect(t.workers['w1']?.snap.completionTokens).toBe(12);
    const items = t.workers['w1']?.transcript.items ?? [];
    expect(items.some((i) => i.kind === 'assistant' && i.text === 'Done with the API.')).toBe(true);
    expect(t.workers['w2']?.unread).toBe(1);
    expect(t.messages).toHaveLength(1);
    expect(workerName(t, 'w1')).toBe('api');
    expect(workerName(t, 'orchestrator')).toBe('coordinator');
  });

  test('a reconnect replay is not applied twice', () => {
    const events = [
      agent('worker_updated', { worker: { id: 'w1', name: 'w1', state: 'running' } }),
      agent('orchestrator_message', { from: 'orchestrator', to: 'w1', kind: 'brief', text: 'go' }),
    ];
    const once = fold(events);
    const twice = fold(events, once);
    expect(twice.messages).toHaveLength(1);
    expect(twice.workers['w1']?.unread).toBe(1);
  });

  test('status tones', () => {
    expect(workerTone('running')).toBe('busy');
    expect(workerTone('waiting-permission')).toBe('warn');
    expect(workerTone('failed')).toBe('danger');
    expect(workerTone('done')).toBe('ok');
  });
});

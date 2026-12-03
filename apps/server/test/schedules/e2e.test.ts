import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AgentSession, Project, Schedule, ScheduleRun } from '@moonpie/shared';
import { isAgentTurn, startFakeLlm, waitFor, type FakeLlm } from '../agents/helpers.js';
import { TestClock, startScheduleServer, type ScheduleServer } from './helpers.js';

/**
 * End to end through the real server, the agents module and a fake LLM: an "every minute" schedule on a simulated
 * runner clock fires twice; each run is a real agent session with a transcript and an in-app notification. Then the
 * server restarts after the schedule fell due three more times, and the missed-run policy runs it once.
 */
describe('scheduled tasks end to end', () => {
  let llm: FakeLlm;
  let server: ScheduleServer;
  let key: string;
  const clock = new TestClock(Date.parse('2026-11-24T10:00:30Z'));
  const api = (path: string, options: Parameters<ScheduleServer['call']>[1] = {}) => server.call(path, { key, ...options });

  beforeAll(async () => {
    llm = await startFakeLlm();
    let count = 0;
    llm.responder = (request) => (isAgentTurn(request) ? { content: `Checked the queue: run ${++count} found nothing to do.`, usage: { prompt_tokens: 30, completion_tokens: 9 } } : { content: 'title' });
    server = await startScheduleServer({ llmUrl: llm.url, test: { clock } });
    key = server.createKey({ name: 'e2e' }).key;
  });

  afterAll(async () => {
    await server.close();
    await llm.close();
  });

  const runsOf = async (id: string): Promise<ScheduleRun[]> => ((await api(`/api/schedules/${id}/runs`)).json.runs as ScheduleRun[]).slice().reverse();

  it('runs an every-minute schedule twice, with sessions and notifications', async () => {
    const project = (await api('/api/projects', { body: { name: 'watcher' } })).json as Project;
    const created = await api('/api/schedules', {
      body: {
        name: 'Queue watcher',
        trigger: { type: 'interval', every: 1, unit: 'minutes' },
        timezone: 'UTC',
        task: { prompt: 'Check the queue and report.', project: { mode: 'existing', project_id: project.id } },
        notify: { on: 'always' },
      },
    });
    expect(created.status).toBe(201);
    const schedule = created.json as Schedule;
    expect(schedule.summary).toBe('Every minute (UTC)');
    expect(schedule.trigger).toMatchObject({ anchor: '2026-11-24T10:01' });
    expect(schedule.next_run_at).toBe(Date.parse('2026-11-24T10:01Z') / 1000);

    clock.advance(30_000);
    await waitFor(async () => (await runsOf(schedule.id)).some((run) => run.status === 'succeeded'), 20_000, 'the first run');
    clock.advance(60_000);
    const runs = await waitFor(async () => {
      const list = await runsOf(schedule.id);
      return list.length === 2 && list.every((run) => run.status === 'succeeded') ? list : null;
    }, 20_000, 'the second run');

    expect(runs.map((run) => new Date((run.scheduled_for as number) * 1000).toISOString())).toEqual(['2026-11-24T10:01:00.000Z', '2026-11-24T10:02:00.000Z']);
    expect(runs.map((run) => run.final_text)).toEqual(['Checked the queue: run 1 found nothing to do.', 'Checked the queue: run 2 found nothing to do.']);
    expect(new Set(runs.map((run) => run.session_id)).size).toBe(2);
    for (const run of runs) {
      const session = (await api(`/api/sessions/${run.session_id}`)).json as AgentSession;
      expect(session).toMatchObject({ state: 'finished', project_id: project.id });
      expect(session.title).toMatch(/^Queue watcher · /);
    }
    const feed = await waitFor(async () => {
      const list = (await api('/api/schedules/notifications')).json;
      return list.notifications.length === 2 ? list : null;
    }, 5000, 'two notifications');
    expect(feed.notifications.map((item: { run_id: string }) => item.run_id).sort()).toEqual(runs.map((run) => run.id).sort());
    // The agent's model calls were queued at the schedule's class (`batch`), like a fleet task.
    const classes = server.app.ctx.db.all<{ class: string }>("SELECT DISTINCT class FROM requests WHERE route LIKE '%chat%' OR kind = 'llm'").map((row) => row.class);
    expect(classes).toEqual(['batch']);
    const after = (await api(`/api/schedules/${schedule.id}`)).json as Schedule;
    expect(after).toMatchObject({ run_count: 2, failure_streak: 0, last_run: { status: 'succeeded' }, next_run_at: Date.parse('2026-11-24T10:03Z') / 1000 });
  });

  it('after a restart, applies the missed-run policy (run once)', async () => {
    const schedule = ((await api('/api/schedules')).json.schedules as Schedule[])[0] as Schedule;
    await server.restart();
    // Down from 10:02:30 until 10:05:40: 10:03, 10:04 and 10:05 were missed.
    clock.t = Date.parse('2026-11-24T10:05:40Z');
    await server.restart();
    const runs = await waitFor(async () => {
      const list = await runsOf(schedule.id);
      return list.length === 3 && list[2]?.status === 'succeeded' ? list : null;
    }, 20_000, 'the missed run');
    expect(runs[2]).toMatchObject({ reason: 'missed', scheduled_for: Date.parse('2026-11-24T10:05Z') / 1000 });
    expect(((await api(`/api/schedules/${schedule.id}`)).json as Schedule).next_run_at).toBe(Date.parse('2026-11-24T10:06Z') / 1000);
  });
});

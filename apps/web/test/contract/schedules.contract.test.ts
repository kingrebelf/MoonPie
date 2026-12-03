/** Every mock route of scheduled agent tasks, checked against the real contract (`packages/shared/src/schedules.ts`). */
import { describe, expect, test } from 'vitest';
import { ScheduleCreateSchema, nextRunTime } from '@moonpie/shared';
import type { Schedule, ScheduleCreate, ScheduleRun, ScheduleStreamEvent } from '@moonpie/shared';
import { conforms, harness } from './harness';
import type { Harness } from './harness';
import { ErrorSchema } from './schemas/agents';
import {
  DeletedSchema, ScheduleListSchema, ScheduleNotificationListSchema, SchedulePreviewOutSchema, ScheduleRunListSchema, ScheduleRunSchema, ScheduleSchema, ScheduleStreamEventSchema,
  SchedulesInfoSchema,
} from './schemas/schedules';

const tick = (h: Harness, seconds: number): void => {
  for (let i = 0; i < seconds; i++) h.world.tick(1);
};

const body = (over: Partial<ScheduleCreate> = {}): ScheduleCreate => ({
  name: 'contract schedule',
  trigger: { type: 'daily', times: ['09:00', '17:30'], weekdays: [1, 2, 3, 4, 5] },
  timezone: 'America/Denver',
  task: { prompt: 'Say hello.', project: { mode: 'existing', project_id: 'prj_inventory' } },
  ...over,
});

describe('schedules contract', () => {
  test('GET /api/schedules/info', async () => {
    const info = conforms(SchedulesInfoSchema, await harness().json('/api/schedules/info'), 'schedules info');
    expect(info.modes).toContain('single');
    expect(info.owned).toBeGreaterThan(0);
  });

  test('list: every seeded schedule conforms, with history and every status', async () => {
    const h = harness();
    const { schedules } = conforms(ScheduleListSchema, await h.json('/api/schedules'), 'schedule list');
    expect(schedules.length).toBeGreaterThanOrEqual(5);
    expect(new Set(schedules.map((s) => s.status))).toEqual(new Set(['active', 'paused']));
    expect(new Set(schedules.map((s) => s.trigger.type))).toEqual(new Set(['daily', 'interval', 'monthly', 'once', 'cron']));
    expect(schedules.some((s) => s.failure_streak > 0)).toBe(true);
    expect(schedules.some((s) => s.notify.webhook?.has_secret)).toBe(true);
    for (const s of schedules) {
      // The next run is what the shared engine says (nothing invented by the mock).
      if (s.status === 'active') {
        expect(s.next_run_at).not.toBeNull();
        const expected = nextRunTime({ trigger: s.trigger, timezone: s.timezone, window: s.window, max_runs: s.max_runs, jitter_s: s.jitter_s }, h.world.now, { runsSoFar: s.run_count, createdAtMs: s.created_at * 1000 });
        expect((s.next_run_at as number) * 1000).toBe(expected);
        expect(s.next_fire_at as number).toBeGreaterThanOrEqual(s.next_run_at as number);
      } else expect(s.next_run_at).toBeNull();
      // The seeded bodies are valid create requests.
      const runs = conforms(ScheduleRunListSchema, await h.json(`/api/schedules/${s.id}/runs`), `runs of ${s.id}`);
      expect(runs.runs.map((r) => r.queued_at)).toEqual([...runs.runs.map((r) => r.queued_at)].sort((a, b) => b - a));
      if (s.last_run) expect(runs.runs.some((r) => r.id === s.last_run?.id)).toBe(true);
    }
    expect(ScheduleCreateSchema.safeParse(body()).success).toBe(true);
  });

  test('create, get, patch (secret semantics), pause, resume, delete', async () => {
    const h = harness();
    const created = conforms(ScheduleSchema, await h.json('/api/schedules', { body: body({ notify: { on: 'always', webhook: { url: 'https://hooks.example.com/x', secret: 'a-long-secret' } } }), status: 201 }), 'created');
    expect(created.summary).toBe('Every weekday at 09:00 and 17:30 (America/Denver)');
    expect(created.notify.webhook).toEqual({ url: 'https://hooks.example.com/x', has_secret: true });
    expect(created.policies.overlap).toBe('skip');
    expect(created.task.permission_mode).toBe('auto');
    conforms(ScheduleSchema, await h.json(`/api/schedules/${created.id}`), 'get');

    // Leaving the secret out keeps it; null removes it.
    let patched = conforms(ScheduleSchema, await h.json(`/api/schedules/${created.id}`, { method: 'PATCH', body: { name: 'renamed', notify: { on: 'failure', webhook: { url: 'https://hooks.example.com/y' } } } }), 'patch');
    expect(patched.name).toBe('renamed');
    expect(patched.notify.webhook).toEqual({ url: 'https://hooks.example.com/y', has_secret: true });
    patched = conforms(ScheduleSchema, await h.json(`/api/schedules/${created.id}`, { method: 'PATCH', body: { notify: { webhook: { url: 'https://hooks.example.com/y', secret: null } } } }), 'patch');
    expect(patched.notify.webhook?.has_secret).toBe(false);
    patched = conforms(ScheduleSchema, await h.json(`/api/schedules/${created.id}`, { method: 'PATCH', body: { trigger: { type: 'interval', every: 2, unit: 'hours' } } }), 'patch trigger');
    expect(patched.trigger).toMatchObject({ type: 'interval', every: 2, unit: 'hours' });
    expect((patched.trigger as { anchor?: string }).anchor).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);

    const paused = conforms(ScheduleSchema, await h.json(`/api/schedules/${created.id}/pause`, { method: 'POST' }), 'paused');
    expect([paused.status, paused.enabled, paused.next_run_at]).toEqual(['paused', false, null]);
    const resumed = conforms(ScheduleSchema, await h.json(`/api/schedules/${created.id}/resume`, { method: 'POST' }), 'resumed');
    expect(resumed.status).toBe('active');

    conforms(DeletedSchema, await h.json(`/api/schedules/${created.id}`, { method: 'DELETE' }), 'delete');
    conforms(ErrorSchema, await h.json(`/api/schedules/${created.id}`, { status: 404 }), 'deleted');
  });

  test('refusals: schema 400, timing 400, permission 403', async () => {
    const h = harness();
    conforms(ErrorSchema, await h.json('/api/schedules', { body: { ...body(), name: '' }, status: 400 }), 'no name');
    conforms(ErrorSchema, await h.json('/api/schedules', { body: body({ trigger: { type: 'cron', expression: '61 * * * *' } }), status: 400 }), 'bad cron');
    const past = conforms(ErrorSchema, await h.json('/api/schedules', { body: body({ trigger: { type: 'once', at: '2020-01-01T09:00' } }), status: 400 }), 'past');
    expect(past.error.message).toContain('past');
    const tight = conforms(ErrorSchema, await h.json('/api/schedules', { body: body({ trigger: { type: 'daily', times: ['09:00', '09:00'] } }), status: 400 }), 'twice');
    expect(tight.error.message).toContain('twice');
    conforms(ErrorSchema, await h.json('/api/schedules', { body: body({ task: { prompt: 'x', project: { mode: 'existing', project_id: 'prj_inventory' }, permission_mode: 'bypass' } }), status: 403 }), 'bypass');
    conforms(ErrorSchema, await h.json('/api/schedules', { body: body({ task: { prompt: 'x', project: { mode: 'fresh' }, session: 'continue' } }), status: 400 }), 'continue fresh');
    conforms(ErrorSchema, await h.json('/api/schedules', { body: body({ task: { prompt: 'x', project: { mode: 'fresh' }, agent_mode: 'orchestrator' } }), status: 400 }), 'mode not offered');
  });

  test('preview: times from the engine, issues instead of 400', async () => {
    const h = harness();
    const preview = conforms(SchedulePreviewOutSchema, await h.json('/api/schedules/preview', { body: { trigger: { type: 'weekly', days: [1, 5], times: ['09:00'] }, timezone: 'UTC', count: 4 } }), 'preview');
    expect(preview.times).toHaveLength(4);
    expect(preview.issues).toEqual([]);
    expect(preview.description).toBe('Every Monday and Friday at 09:00 (UTC)');
    expect(preview.times.every((t) => t.local.endsWith('09:00') && t.at === t.fires_at)).toBe(true);
    const jittered = conforms(SchedulePreviewOutSchema, await h.json('/api/schedules/preview', { body: { trigger: { type: 'interval', every: 1, unit: 'hours' }, timezone: 'UTC', jitter_s: 600, seed: 'sch_x' } }), 'jitter');
    expect(jittered.times.some((t) => t.fires_at > t.at)).toBe(true);
    const fast = conforms(SchedulePreviewOutSchema, await h.json('/api/schedules/preview', { body: { trigger: { type: 'cron', expression: '* * * * *' }, timezone: 'UTC' } }), 'too often');
    expect(fast.issues).toEqual([]);
    const tight = conforms(SchedulePreviewOutSchema, await h.json('/api/schedules/preview', { body: { trigger: { type: 'daily', times: ['09:00', '09:00'] }, timezone: 'UTC' } }), 'twice');
    expect(tight.issues[0]).toContain('twice');
    const window = conforms(SchedulePreviewOutSchema, await h.json('/api/schedules/preview', { body: { trigger: { type: 'daily', times: ['09:00'] }, timezone: 'UTC', window: { start: '2027-01-02', end: '2027-01-01' } } }), 'window');
    expect(window.issues).toContain('the window ends before it starts');
    conforms(ErrorSchema, await h.json('/api/schedules/preview', { body: { trigger: { type: 'daily', times: [] } }, status: 400 }), 'schema error');
  });

  test('runs: run now, live events, finish, notifications, cancel and delete', async () => {
    const h = harness();
    const { schedules } = conforms(ScheduleListSchema, await h.json('/api/schedules'), 'list');
    const digest = schedules.find((s) => s.id === 'sch_digest') as Schedule;

    const stream = h.sse('/api/schedules/events', 3);
    await new Promise((resolve) => setTimeout(resolve, 5));
    const run = conforms(ScheduleRunSchema, await h.json(`/api/schedules/${digest.id}/run`, { method: 'POST', status: 202 }), 'run now');
    expect([run.status, run.reason, run.scheduled_for]).toEqual(['queued', 'manual', null]);
    expect(run.links.run).toBe(`/agents/schedules/${digest.id}?run=${run.id}`);
    const events = (await stream).filter((m) => m.comment === null);
    expect(events.length).toBe(2);
    for (const m of events) {
      const ev = conforms(ScheduleStreamEventSchema, JSON.parse(m.data), `event ${m.event}`) as ScheduleStreamEvent;
      expect(m.event).toBe(ev.kind);
    }

    // Cancel while open; deleting an open run is refused.
    const second = conforms(ScheduleRunSchema, await h.json(`/api/schedules/${digest.id}/run`, { method: 'POST', status: 202 }), 'second');
    conforms(ErrorSchema, await h.json(`/api/schedules/${digest.id}/runs/${second.id}`, { method: 'DELETE', status: 409 }), 'delete open');
    const cancelled = conforms(ScheduleRunSchema, await h.json(`/api/schedules/${digest.id}/runs/${second.id}/cancel`, { method: 'POST' }), 'cancelled');
    expect(cancelled.status).toBe('cancelled');
    conforms(ErrorSchema, await h.json(`/api/schedules/${digest.id}/runs/${second.id}/cancel`, { method: 'POST', status: 409 }), 'cancel twice');
    conforms(DeletedSchema, await h.json(`/api/schedules/${digest.id}/runs/${second.id}`, { method: 'DELETE' }), 'delete run');
    conforms(ErrorSchema, await h.json(`/api/schedules/${digest.id}/runs/${second.id}`, { status: 404 }), 'deleted run');

    tick(h, 60);
    const done = conforms(ScheduleRunSchema, await h.json(`/api/schedules/${digest.id}/runs/${run.id}`), 'finished run');
    expect(['succeeded', 'failed']).toContain(done.status);
    expect(done.session_id).not.toBeNull();
    expect(done.usage?.total_tokens).toBeGreaterThan(0);
    expect(done.finished_at as number).toBeGreaterThan(done.started_at as number);
    // notify on "always": an in-app notification for this run.
    const feed = conforms(ScheduleNotificationListSchema, await h.json('/api/schedules/notifications'), 'notifications');
    expect(feed.notifications.some((n) => n.run_id === run.id)).toBe(true);
    expect(feed.unread).toBeGreaterThan(0);
    const one = feed.notifications.find((n) => n.read_at === null)?.id as string;
    await h.json('/api/schedules/notifications/read', { body: { ids: [one] } });
    const after = conforms(ScheduleNotificationListSchema, await h.json('/api/schedules/notifications'), 'after read');
    expect(after.unread).toBe(feed.unread - 1);
    await h.json('/api/schedules/notifications/read', { body: {} });
    expect(conforms(ScheduleNotificationListSchema, await h.json('/api/schedules/notifications'), 'all read').unread).toBe(0);
  });

  test('runs page through with ?before and a schedule fires on its own time', async () => {
    const h = harness();
    const first = conforms(ScheduleRunListSchema, await h.json('/api/schedules/sch_health/runs?limit=5'), 'page 1');
    expect(first.runs).toHaveLength(5);
    expect(first.next_before).not.toBeNull();
    const second = conforms(ScheduleRunListSchema, await h.json(`/api/schedules/sch_health/runs?limit=5&before=${first.next_before}`), 'page 2');
    expect(second.runs[0]?.queued_at as number).toBeLessThan(first.runs.at(-1)?.queued_at as number);

    const before = conforms(ScheduleSchema, await h.json('/api/schedules/sch_health'), 'health');
    const wait = Math.ceil((before.next_fire_at as number) - h.world.now / 1000) + 2;
    tick(h, wait);
    const after = conforms(ScheduleSchema, await h.json('/api/schedules/sch_health'), 'health after');
    expect(after.run_count).toBe(before.run_count + 1);
    expect(after.next_run_at as number).toBeGreaterThan(before.next_run_at as number);
    const runs = conforms(ScheduleRunListSchema, await h.json('/api/schedules/sch_health/runs?limit=3'), 'runs after');
    const fired = runs.runs.find((r: ScheduleRun) => r.scheduled_for === before.next_run_at);
    expect(fired?.reason).toBe('scheduled');
  });

  test('a viewer may not use schedules; empty mode has none', async () => {
    conforms(ErrorSchema, await harness({ role: 'viewer' }).json('/api/schedules', { status: 403 }), 'viewer');
    expect(conforms(ScheduleListSchema, await harness({ empty: true }).json('/api/schedules'), 'empty').schedules).toEqual([]);
  });
});

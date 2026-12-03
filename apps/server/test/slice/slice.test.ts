import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  capWords, greeting, nextSliceTime, sliceHeadline, sliceLines, sliceMessageText, sliceMessages, sliceScript, speakable,
  type SliceEdition, type SliceFacts, type SliceInfo, type SliceLine,
} from '@moonpie/shared';
import { AgentStore } from '../../src/agents/store.js';
import { channelHooks, type ChannelNotification } from '../../src/channels/hooks.js';
import { ScheduleStore } from '../../src/schedules/store.js';
import { IncidentStore } from '../../src/watchdog/store.js';
import { startWorkflowServer, waitFor, type WorkflowServer } from '../radio/helpers.js';

/** Daily Slice: timing and wording (pure), then facts, editions, the timer and delivery on a real server with fake workers. */

const at = (iso: string): number => Date.parse(iso);

describe('timing (pure)', () => {
  it('finds the next chosen weekday at the chosen local time', () => {
    const weekdays = { time: '07:30', days: [1, 2, 3, 4, 5] };
    // Wednesday 2 December 2026, 06:00 in Chicago (UTC-6): today at 07:30.
    expect(nextSliceTime(weekdays, 'America/Chicago', at('2026-12-02T12:00:00Z'))).toBe(at('2026-12-02T13:30:00Z'));
    // Exactly at the time: the next day, never the same minute twice.
    expect(nextSliceTime(weekdays, 'America/Chicago', at('2026-12-02T13:30:00Z'))).toBe(at('2026-12-03T13:30:00Z'));
    // Friday after the time: Monday.
    expect(nextSliceTime(weekdays, 'America/Chicago', at('2026-12-04T20:00:00Z'))).toBe(at('2026-12-07T13:30:00Z'));
    expect(nextSliceTime({ time: '07:30', days: [0] }, 'UTC', at('2026-12-06T07:31:00Z'))).toBe(at('2026-12-13T07:30:00Z'));
    expect(nextSliceTime({ time: '07:30', days: [] }, 'UTC', 0)).toBeNull();
    expect(nextSliceTime({ time: 'soon', days: [1] }, 'UTC', 0)).toBeNull();
  });

  it('follows the clocks when they change', () => {
    // Europe/Berlin goes from UTC+1 to UTC+2 on 28 March 2027: 07:30 local stays 07:30 local.
    expect(nextSliceTime({ time: '07:30', days: [0, 1, 2, 3, 4, 5, 6] }, 'Europe/Berlin', at('2027-03-27T12:00:00Z'))).toBe(at('2027-03-28T05:30:00Z'));
  });
});

describe('wording (pure)', () => {
  const facts: SliceFacts = {
    agents: { runs_ok: 2, runs_failed: 1, failures: [{ name: 'Backup check', error: 'disk  91% full', link: '/agents/schedules/sch_abc123' }], sessions_finished: 1, sessions_failed: 0 },
    jobs: { done: { image: 9, video: 1 }, failed: 1, active: 2, failures: [{ name: 'Harbour at dawn', kind: 'video' }] },
    results: { total: 10, items: [{ id: 'vid_1', kind: 'video', name: 'Night film', link: '/library' }, { id: 'img_1', kind: 'image', name: 'Bakery', link: '/library' }] },
    health: { incidents_opened: 1, open: [], disk_percent: 91.2, restarted_at: Date.parse('2026-12-02T09:10:00Z') / 1000 },
    schedules: { total: 4, upcoming: [{ name: 'Night shift', at: Date.parse('2026-12-03T05:00:00Z') / 1000 }] },
  };

  it('writes one line per section, with links and a level', () => {
    const lines = sliceLines(facts, 'UTC');
    expect(lines.map((line) => line.section)).toEqual(['agents', 'jobs', 'results', 'health', 'schedules']);
    expect(lines[0]).toEqual({ section: 'agents', text: '3 scheduled runs finished, 1 failed; 1 agent session ended. "Backup check" failed: disk 91% full.', link: '/agents/schedules/sch_abc123', level: 'warn' });
    expect(lines[1]).toMatchObject({ text: '9 pictures and 1 video finished; 1 job failed ("Harbour at dawn"); 2 jobs are still in the queue.', level: 'warn', link: '/library' });
    expect(lines[2]).toMatchObject({ text: 'New in your Library: video "Night film" and picture "Bakery", and 8 more.', level: 'good' });
    expect(lines[3]).toMatchObject({ text: '1 incident opened and closed again; the server restarted at 09:10; the data disk is 91% full.', level: 'warn', link: '/incidents' });
    expect(lines[4]).toMatchObject({ text: 'Today: "Night shift" at 05:00, and 3 more.', level: 'info' });
    expect(sliceHeadline(lines)).toBe(lines[0]!.text);
  });

  it('says so briefly when nothing happened, and leaves out sections that are off', () => {
    const quiet = sliceLines({ agents: { runs_ok: 0, runs_failed: 0, failures: [], sessions_finished: 0, sessions_failed: 0 }, jobs: { done: {}, failed: 0, active: 0, failures: [] }, results: { total: 0, items: [] }, health: { incidents_opened: 0, open: [], disk_percent: 40, restarted_at: null }, schedules: { total: 0, upcoming: [] } }, 'UTC');
    expect(quiet.map((line) => line.text)).toEqual(['No agent runs while you were away.', 'No generation jobs ran.', 'Server healthy, no incidents, disk at 40%.', 'Nothing is scheduled for the next 24 hours.']);
    expect(sliceHeadline(quiet)).toBe('Server healthy, no incidents, disk at 40%.');
    expect(sliceLines({}, 'UTC')).toEqual([]);
    expect(sliceHeadline([])).toBe('A quiet night: nothing to report.');
    expect(sliceLines({ health: { incidents_opened: 2, open: [{ title: 'GPU 2 is hot', severity: 'critical' }], disk_percent: null, restarted_at: null } }, 'UTC')[0]).toMatchObject({ text: '1 incident is open: GPU 2 is hot.', level: 'warn' });
  });

  it('builds the spoken script and the chat text from the same lines', () => {
    const lines = sliceLines(facts, 'UTC');
    const when = at('2026-12-02T07:30:00Z');
    expect(greeting(when, 'UTC')).toEqual({ hello: 'Good morning', date: 'Wednesday the second of December' });
    expect(greeting(at('2026-12-02T19:00:00Z'), 'UTC').hello).toBe('Good evening');
    const script = sliceScript(lines, 'Captain Biscuit', when, 'UTC');
    expect(script.startsWith('Good morning. This is Captain Biscuit with your Daily Slice for Wednesday the second of December.')).toBe(true);
    expect(script).toContain('disk 91 percent full');
    expect(script).not.toContain('"');
    expect(script.endsWith('That is your slice. Have a good one.')).toBe(true);
    expect(sliceScript([], 'Ada', when, 'UTC')).toContain('quiet night');
    expect(sliceScript(lines, 'Ada', when, 'UTC', 30).split(/\s+/).length).toBeLessThanOrEqual(30);
    expect(capWords('One two three. Four five six. Seven eight nine.', 7)).toBe('One two three. Four five six.');
    expect(speakable('a "3D" model at 5%')).toBe('a three D model at 5 percent');
    const text = sliceMessageText(lines, 'https://pie.example/workflows/daily-slice?edition=slc_1');
    expect(text.split('\n').filter((line) => line.startsWith('· '))).toHaveLength(5);
    expect(text.endsWith('Play it and see the details: https://pie.example/workflows/daily-slice?edition=slc_1')).toBe(true);
    const [system, user] = sliceMessages(lines, 'Ada', when, 'UTC', 200);
    expect(system?.content).toMatch(/at most 200 words/);
    expect(system?.content).toMatch(/never invent/);
    expect(user?.content).toContain('- [health] 1 incident opened and closed again');
  });
});

describe('settings, facts, editions and delivery', () => {
  let server: WorkflowServer;
  let key: string;
  let keyId: string;
  let llmKey: string;
  let plain: string;
  let clock = 0;
  const sent: { owner: string; message: ChannelNotification }[] = [];
  const now = (): number => Date.now() / 1000 + clock;
  const api = (path: string, options: { method?: string; body?: unknown; key?: string; headers?: Record<string, string> } = {}) => server.call(path, { key, ...options });
  const editions = async (as = key): Promise<SliceEdition[]> => ((await api('/api/daily-slice/editions', { key: as })).json as { editions: SliceEdition[] }).editions;
  /** `HH:MM` (UTC) of a time `minutes` from the test clock's now. */
  const clockIn = (minutes: number): string => new Date((now() + minutes * 60) * 1000).toISOString().slice(11, 16);
  const everyDay = [0, 1, 2, 3, 4, 5, 6];

  async function settle(as = key): Promise<SliceEdition> {
    return waitFor(async () => {
      const [latest] = await editions(as);
      return latest && latest.status !== 'preparing' ? latest : null;
    }, 20_000, 'the briefing');
  }

  beforeAll(async () => {
    server = await startWorkflowServer({
      workerPortBase: 9380,
      slice: { keep_editions: 4, video_lead_min: 60 },
      sliceTest: { now, tickMs: 3_600_000, llm: async () => 'Good morning. This is the model speaking, with a script that is certainly long enough to be used as the briefing today.' },
    });
    const made = server.createKey({ name: 'owner', scopes: ['images', 'voice', 'avatar', 'agents', 'monitor:read'], daily_job_quota: 200 });
    key = made.key;
    keyId = made.api_key.id;
    llmKey = server.createKey({ name: 'with-llm', scopes: ['images', 'voice', 'llm'] }).key;
    plain = server.createKey({ name: 'plain', scopes: ['images'] }).key;
    channelHooks(server.app.ctx).attach({ notify: async (owner, message) => (sent.push({ owner, message }), 1), services: () => [] });
  }, 60_000);
  afterAll(async () => {
    await server?.close();
  });

  it('starts off, with every section the account may use, and saves settings as a merge', async () => {
    const info = (await api('/api/daily-slice/info')).json as SliceInfo;
    expect(info).toMatchObject({ enabled: true, next_at: null, can_speak: true, can_video: true, video_why_not: null, email_ready: false, sections: { agents: true, jobs: true, results: true, health: true, schedules: true } });
    expect(info.settings).toMatchObject({ enabled: false, time: '07:30', days: [1, 2, 3, 4, 5], format: 'voice', host_name: 'Captain Biscuit', deliver_chat: true, deliver_email: false });
    expect(((await api('/api/daily-slice/info', { key: plain })).json as SliceInfo)).toMatchObject({ can_speak: false, can_video: false, sections: { agents: false, jobs: true, results: true, health: false, schedules: false } });
    expect((await server.call('/api/daily-slice/info')).status).toBe(401);
    const saved = await api('/api/daily-slice/settings', { method: 'PATCH', body: { host_name: 'Ada', sections: { schedules: false }, timezone: 'UTC' } });
    expect(saved.status, saved.text).toBe(200);
    expect(saved.json).toMatchObject({ next_at: null, settings: { host_name: 'Ada', time: '07:30', sections: { agents: true, schedules: false } } });
    expect((await api('/api/daily-slice/settings', { method: 'PATCH', body: { time: '7.30' } })).status).toBe(400);
    expect((await api('/api/daily-slice/settings', { method: 'PATCH', body: { timezone: 'Mars/Olympus' } })).status).toBe(400);
    expect((await api('/api/daily-slice/settings', { method: 'PATCH', body: { enabled: true, days: [] } })).status).toBe(422);
    expect((await api('/api/daily-slice/settings', { method: 'PATCH', body: { format: 'video' } })).json.error.message).toMatch(/Choose the avatar profile/);
    await api('/api/daily-slice/settings', { method: 'PATCH', body: { sections: { schedules: true }, host_name: 'Captain Biscuit' } });
  });

  it('gathers the owner\'s own facts: runs, sessions, jobs, results, health and today\'s schedules, never incognito or other people\'s', async () => {
    const { db } = server.app.ctx;
    const owner = `key:${keyId}`;
    new ScheduleStore(db);
    new IncidentStore(db);
    new AgentStore(db, server.app.ctx.secrets);
    const t = now();
    const schedule = (id: string, who: string, name: string, next: number | null): void => void db.run("INSERT INTO schedules (id, owner, name, timezone, trigger, task, policies, notify, next_run_at, created_at, updated_at) VALUES (?, ?, ?, 'UTC', '{}', '{}', '{}', '{}', ?, ?, ?)", id, who, name, next, t, t);
    schedule('sch_backup1', owner, 'Backup check', t + 3 * 3600);
    schedule('sch_other01', 'key:someone-else', 'Not mine', t + 3600);
    const run = (id: string, scheduleId: string, status: string, error: string | null, session: string | null): void => void db.run('INSERT INTO schedule_runs (id, schedule_id, reason, status, queued_at, finished_at, session_id, error) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', id, scheduleId, 'timer', status, t - 600, t - 500, session, error);
    run('run_ok00001', 'sch_backup1', 'succeeded', null, 'ses_run');
    run('run_bad0001', 'sch_backup1', 'failed', 'the disk is 91% full', null);
    run('run_other01', 'sch_other01', 'failed', 'not yours', null);
    const session = (id: string, who: string, state: string, options: string): void => void db.run("INSERT INTO agent_sessions (id, project_id, owner, state, model, title, permission_mode, options, created_at, updated_at) VALUES (?, 'prj', ?, ?, 'm', 't', 'ask', ?, ?, ?)", id, who, state, options, t - 900, t - 400);
    session('ses_run', owner, 'finished', '{}'); // the scheduled run's own session: counted as the run
    session('ses_done', owner, 'finished', '{}');
    session('ses_fail', owner, 'failed', '{}');
    session('ses_secret', owner, 'finished', '{"incognito":true}');
    session('ses_theirs', 'key:someone-else', 'failed', '{}');
    db.run("INSERT INTO watchdog_incidents (id, alert_id, rule, severity, state, title, message, opened_at) VALUES ('inc_1', 'a', 'gpu_hot', 'critical', 'open', 'GPU 2 is hot', 'm', ?)", t - 300);
    const image = await api('/v1/images/generations', { body: { prompt: 'a bakery at dawn', n: 1, name: 'Bakery' } });
    expect(image.status, image.text).toBe(202);
    const imageId = (image.json.jobs?.[0]?.id ?? image.json.id) as string;
    await waitFor(async () => (await api(`/v1/jobs/${imageId}`)).json.state === 'succeeded', 20_000, 'the picture');
    const theirImage = await api('/v1/images/generations', { key: plain, body: { prompt: 'somebody else\'s picture', n: 1 } });
    const theirId = (theirImage.json.jobs?.[0]?.id ?? theirImage.json.id) as string;
    await waitFor(async () => (await api(`/v1/jobs/${theirId}`, { key: plain })).json.state === 'succeeded', 20_000, 'the other picture');

    const preview = (await api('/api/daily-slice/preview')).json as { lines: SliceLine[]; headline: string; script: string; window_from: number; window_to: number };
    expect(preview.window_to - preview.window_from).toBeGreaterThan(23 * 3600);
    const bySection = Object.fromEntries(preview.lines.map((line) => [line.section, line]));
    expect(bySection.agents).toMatchObject({ text: '2 scheduled runs finished, 1 failed; 2 agent sessions ended, 1 with an error. "Backup check" failed: the disk is 91% full.', level: 'warn', link: '/agents/schedules/sch_backup1' });
    expect(bySection.jobs).toMatchObject({ text: '1 picture finished.', level: 'good' });
    expect(bySection.results).toMatchObject({ text: 'New in your Library: picture "Bakery".' });
    expect(bySection.health!.text).toMatch(/^1 incident is open: GPU 2 is hot; the server restarted at \d\d:\d\d/);
    expect(bySection.schedules!.text).toMatch(/^Today: "Backup check" at \d\d:\d\d\.$/);
    expect(preview.headline).toBe(bySection.agents!.text);
    expect(preview.script).toContain('This is Captain Biscuit with your Daily Slice');
    // A key without the agents and monitor scopes gets only what it may see.
    const theirs = (await api('/api/daily-slice/preview', { key: plain })).json as { lines: SliceLine[] };
    expect(theirs.lines.map((line) => line.section)).toEqual(['jobs', 'results']);
    // A section switched off is left out.
    await api('/api/daily-slice/settings', { method: 'PATCH', body: { sections: { health: false, results: false } } });
    expect(((await api('/api/daily-slice/preview')).json as { lines: SliceLine[] }).lines.map((line) => line.section)).toEqual(['agents', 'jobs', 'schedules']);
    await api('/api/daily-slice/settings', { method: 'PATCH', body: { sections: { health: true, results: true } } });
  });

  it('at the set time makes the briefing, speaks it at batch class and sends a voice note with the text to the linked chats', async () => {
    sent.length = 0;
    const saved = await api('/api/daily-slice/settings', { method: 'PATCH', body: { enabled: true, time: clockIn(2), days: everyDay, timezone: 'UTC', deliver_email: true } });
    expect(saved.status, saved.text).toBe(200);
    const due = saved.json.next_at as number;
    expect(due - now()).toBeGreaterThan(0);
    expect(due - now()).toBeLessThanOrEqual(120);
    await server.slice.service!.tick();
    expect(await editions()).toEqual([]);
    clock += 125;
    await server.slice.service!.tick();
    const edition = await settle();
    expect(edition).toMatchObject({ reason: 'scheduled', status: 'ready', format: 'voice', host_name: 'Captain Biscuit', video_state: 'none', error: null, deliver_at: due });
    expect(edition.lines.map((line) => line.section)).toEqual(['agents', 'jobs', 'results', 'health', 'schedules']);
    expect(edition.script).toContain('Good');
    expect(edition.audio_url).toBe(`/api/daily-slice/editions/${edition.id}/audio`);
    const delivered = await waitFor(async () => {
      await server.slice.service!.tick();
      const [latest] = await editions();
      return latest?.delivered_at ? latest : null;
    }, 10_000, 'the delivery');
    expect(delivered.delivery).toEqual({ chat: 'sent', email: 'skipped: outgoing mail is not set up on this server' });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.owner).toBe(`key:${keyId}`);
    expect(sent[0]!.message.title).toBe(`Daily Slice · ${edition.headline}`);
    expect(sent[0]!.message.text).toContain('· 2 scheduled runs finished, 1 failed');
    expect(sent[0]!.message.text).toContain(`/workflows/daily-slice?edition=${edition.id}`);
    expect(sent[0]!.message.files).toHaveLength(1);
    expect(sent[0]!.message.files![0]).toMatchObject({ kind: 'voice', name: 'daily-slice.mp3', mime: 'audio/mpeg' });
    expect(sent[0]!.message.files![0]!.data.length).toBeGreaterThan(100);
    // The speech job: batch class, hidden from the Voice library, kept with the edition.
    const row = server.app.ctx.db.get<{ audio_job: string }>('SELECT audio_job FROM slice_editions WHERE id = ?', edition.id)!;
    const job = server.generators.jobs!.get(row.audio_job)!;
    expect(job).toMatchObject({ kind: 'voice', cls: 'batch', state: 'succeeded' });
    expect(job.params.meta).toMatchObject({ hidden: true, keep: true, slice: { edition: edition.id } });
    const audio = await api(edition.audio_url!);
    expect(audio.status).toBe(200);
    expect(String(audio.headers['content-type'])).toBe('audio/mpeg');
    expect((await api(edition.audio_url!, { key: plain })).status).toBe(404);
    // The next one is tomorrow at the same time, and a second tick sends nothing twice.
    const info = (await api('/api/daily-slice/info')).json as SliceInfo;
    expect(info.next_at).toBe(due + 86_400);
    await server.slice.service!.tick();
    expect(sent).toHaveLength(1);
    expect(await editions()).toHaveLength(1);
    // The next briefing covers only what happened since this one.
    const next = (await api('/api/daily-slice/preview')).json as { window_from: number; lines: SliceLine[] };
    expect(next.window_from).toBe(edition.window_to);
    expect(next.lines.find((line) => line.section === 'agents')!.text).toBe('No agent runs while you were away.');
  });

  it('skips a briefing the server slept through, and moves on to the next day', async () => {
    sent.length = 0;
    const before = (await api('/api/daily-slice/info')).json as SliceInfo;
    clock += 86_400 + 4 * 3600; // more than the 180 minute grace after tomorrow's slot
    await server.slice.service!.tick();
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(await editions()).toHaveLength(1);
    expect(sent).toEqual([]);
    expect(((await api('/api/daily-slice/info')).json as SliceInfo).next_at).toBe(before.next_at! + 86_400);
    await api('/api/daily-slice/settings', { method: 'PATCH', body: { enabled: false } });
    expect(((await api('/api/daily-slice/info')).json as SliceInfo).next_at).toBeNull();
  });

  it('makes one on demand for the page only, as text when asked, and deletes it with its recording', async () => {
    sent.length = 0;
    const made = await api('/api/daily-slice/run', { body: { send: false } });
    expect(made.status, made.text).toBe(201);
    expect(made.json).toMatchObject({ reason: 'manual', status: 'preparing' });
    expect((await api('/api/daily-slice/run', { body: {} })).status).toBe(409);
    const edition = await settle();
    expect(edition).toMatchObject({ id: made.json.id, status: 'ready', delivered_at: null, delivery: {} });
    await server.slice.service!.tick();
    expect(sent).toEqual([]);
    const audioJob = server.app.ctx.db.get<{ audio_job: string }>('SELECT audio_job FROM slice_editions WHERE id = ?', edition.id)!.audio_job;
    expect((await api(`/api/daily-slice/editions/${edition.id}`, { key: plain })).status).toBe(404);
    expect((await api(`/api/daily-slice/editions/${edition.id}`, { method: 'DELETE' })).json).toEqual({ deleted: true });
    expect(server.generators.jobs!.get(audioJob)).toBeNull();
    expect((await api(`/api/daily-slice/editions/${edition.id}`)).status).toBe(404);

    await api('/api/daily-slice/settings', { method: 'PATCH', body: { format: 'text' } });
    await api('/api/daily-slice/run', { body: {} });
    const text = await waitFor(async () => {
      await server.slice.service!.tick();
      const [latest] = await editions();
      return latest?.delivered_at ? latest : null;
    }, 20_000, 'the text briefing');
    expect(text).toMatchObject({ format: 'text', audio_url: null, status: 'ready' });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.message.files).toEqual([]);
    expect((await api(`/api/daily-slice/editions/${text.id}/audio`)).status).toBe(404);
    await api('/api/daily-slice/settings', { method: 'PATCH', body: { format: 'voice' } });
  });

  it('lets the language model word the script when the account may use it, and keeps only the newest editions', async () => {
    for (let i = 0; i < 5; i += 1) {
      const made = await api('/api/daily-slice/run', { key: llmKey, body: { send: false } });
      expect(made.status, made.text).toBe(201);
      await settle(llmKey);
    }
    const all = await editions(llmKey);
    expect(all[0]!.script).toBe('Good morning. This is the model speaking, with a script that is certainly long enough to be used as the briefing today.');
    await waitFor(async () => (await editions(llmKey)).length === 4, 5000, 'old briefings to be pruned');
  });

  it('renders the video format ahead of time through the Avatar studio at batch class, and sends it at the set time', async () => {
    sent.length = 0;
    const profile = (await api('/v1/avatars/profiles', { body: { name: 'Host', consent: true, framing: 'half_body' } })).json as { id: string };
    const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypisom', 'latin1'), Buffer.alloc(4096, 1)]);
    const clip = await api(`/v1/avatars/profiles/${profile.id}/clips?step=talk&name=take`, { body: mp4, headers: { 'content-type': 'video/mp4' } });
    expect(clip.status, clip.text).toBe(201);
    await waitFor(async () => (await api(`/v1/jobs/${clip.json.analysis.job_id}`)).json.state === 'succeeded', 20_000, 'the clip check');
    expect(((await api('/api/daily-slice/info')).json as SliceInfo).avatar_profiles).toEqual([{ id: profile.id, name: 'Host' }]);
    expect((await api('/api/daily-slice/settings', { method: 'PATCH', body: { format: 'video', avatar_profile: 'nope' } })).status).toBe(404);
    const saved = await api('/api/daily-slice/settings', { method: 'PATCH', body: { enabled: true, format: 'video', avatar_profile: profile.id, time: clockIn(30), days: everyDay } });
    expect(saved.status, saved.text).toBe(200);
    const due = saved.json.next_at as number;
    // 30 minutes before the slot with a lead of 60: it starts now.
    await server.slice.service!.tick();
    const edition = await settle();
    expect(edition).toMatchObject({ reason: 'scheduled', format: 'video', status: 'ready', deliver_at: due, delivered_at: null });
    const row = server.app.ctx.db.get<{ video_job: string; audio_job: string }>('SELECT video_job, audio_job FROM slice_editions WHERE id = ?', edition.id)!;
    const video = server.generators.jobs!.get(row.video_job)!;
    expect(video).toMatchObject({ kind: 'avatar', model: 'avatar-video', cls: 'batch' });
    expect(video.params.meta).toMatchObject({ profile_id: profile.id, speech_job: row.audio_job, slice: { edition: edition.id } });
    await waitFor(() => server.generators.jobs!.get(row.video_job)!.state === 'succeeded', 30_000, 'the video');
    await server.slice.service!.tick();
    expect((await editions())[0]).toMatchObject({ video_state: 'ready', delivered_at: null, video_url: `/api/daily-slice/editions/${edition.id}/video` });
    expect(sent).toEqual([]); // ready early, but not sent before its time
    clock += 31 * 60;
    const delivered = await waitFor(async () => {
      await server.slice.service!.tick();
      const [latest] = await editions();
      return latest?.delivered_at ? latest : null;
    }, 10_000, 'the delivery');
    expect(delivered.delivery.chat).toBe('sent');
    expect(sent[0]!.message.files![0]).toMatchObject({ kind: 'video', name: 'daily-slice.mp4', mime: 'video/mp4' });
    const file = await api(delivered.video_url!);
    expect(file.status).toBe(200);
    expect(String(file.headers['content-type'])).toBe('video/mp4');
    // The briefing's own video is not tomorrow's news.
    const next = (await api('/api/daily-slice/preview')).json as { lines: SliceLine[] };
    expect(next.lines.find((line) => line.section === 'results')).toBeUndefined();
    await api('/api/daily-slice/settings', { method: 'PATCH', body: { enabled: false, format: 'voice' } });
  });

  it('fails the edition, and sends nothing, when its owner\'s key is gone', async () => {
    const gone = server.createKey({ name: 'leaving', scopes: ['images', 'voice'] });
    const set = await api('/api/daily-slice/settings', { key: gone.key, method: 'PATCH', body: { enabled: true, time: clockIn(1), days: everyDay, timezone: 'UTC' } });
    expect(set.status, set.text).toBe(200);
    server.app.ctx.keys.update(gone.api_key.id, { enabled: false });
    sent.length = 0;
    clock += 90;
    await server.slice.service!.tick();
    const row = await waitFor(() => server.app.ctx.db.get<{ status: string; error: string }>("SELECT status, error FROM slice_editions WHERE owner = ? AND status != 'preparing'", `key:${gone.api_key.id}`), 5000, 'the edition to fail');
    expect(row).toMatchObject({ status: 'failed' });
    expect(row.error).toMatch(/gone, disabled or expired/);
    await server.slice.service!.tick();
    expect(sent).toEqual([]);
  });

  it('answers 404 everywhere but info while daily_slice.enabled is off, and makes nothing', async () => {
    const admin = server.createKey({ name: 'admin', scopes: ['admin'] }).key;
    await api('/api/daily-slice/settings', { method: 'PATCH', body: { enabled: true, time: clockIn(1), days: everyDay } });
    const before = (await editions()).length;
    expect((await api('/api/settings', { key: admin, method: 'PATCH', body: { daily_slice: { enabled: false } } })).status).toBe(200);
    expect((await api('/api/daily-slice/editions')).status).toBe(404);
    expect((await api('/api/daily-slice/run', { body: {} })).status).toBe(404);
    expect(((await api('/api/daily-slice/info')).json as SliceInfo).enabled).toBe(false);
    clock += 120;
    await server.slice.service!.tick();
    expect((await api('/api/settings', { key: admin, method: 'PATCH', body: { daily_slice: { enabled: true } } })).status).toBe(200);
    expect(await editions()).toHaveLength(before);
  });
});

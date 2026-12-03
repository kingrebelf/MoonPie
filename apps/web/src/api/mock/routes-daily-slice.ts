/**
 * Mock Daily Slice (`/api/daily-slice/*`, docs/DAILY-SLICE.md): one user's settings, three past briefings and a
 * "make one now" that is ready a few seconds later. Lines, script and timing come from the same shared code the
 * server uses (`@moonpie/shared` daily-slice.ts).
 */
import { SLICE_SECTIONS, SliceSettingsSchema, nextSliceTime, sliceHeadline, sliceLines, sliceScript } from '@moonpie/shared';
import type { SliceEdition, SliceFacts, SliceInfo, SliceLine, SliceSettings } from '@moonpie/shared';
import { synthWav } from './media';
import { binary, err, json, notFound } from './router';
import type { Router } from './router';
import { worldSeconds } from './routes-auth';

const ZONE = 'UTC';

function factsFor(day: number, at: number): SliceFacts {
  const failed = day % 2 === 0;
  return {
    agents: { runs_ok: 2 + (day % 2), runs_failed: failed ? 1 : 0, failures: failed ? [{ name: 'Backup check', error: 'the data disk is 91% full', link: '/agents/schedules' }] : [], sessions_finished: 1, sessions_failed: 0 },
    jobs: { done: { image: 9 + day * 3, video: 1, music: day }, failed: 0, active: day === 0 ? 2 : 0, failures: [] },
    results: { total: 10 + day * 4, items: [{ id: 'vid_slicemock0001', kind: 'video', name: 'Harbour at dawn', link: '/library' }, { id: 'mus_slicemock0001', kind: 'music', name: 'Flour Dust', link: '/library' }, { id: 'img_slicemock0001', kind: 'image', name: 'Bakery window', link: '/library' }] },
    health: { incidents_opened: day === 1 ? 1 : 0, open: [], disk_percent: failed ? 91 : 64, restarted_at: null },
    schedules: { total: 2, upcoming: [{ name: 'Night shift', at: at + 15 * 3600 }, { name: 'Backup check', at: at + 19.5 * 3600 }] },
  };
}

export function registerDailySlice(router: Router, world: unknown): void {
  const now = (): number => worldSeconds(world);
  let settings: SliceSettings = SliceSettingsSchema.parse({ enabled: true, timezone: ZONE });
  let seq = 0;
  interface Row { edition: SliceEdition; readyAt: number; send: boolean }
  const rows: Row[] = [];

  const make = (createdAt: number, day: number, reason: 'scheduled' | 'manual', readyAt: number, send: boolean): Row => {
    const on = Object.fromEntries(Object.entries(factsFor(day, createdAt)).filter(([section]) => settings.sections[section as keyof SliceSettings['sections']])) as SliceFacts;
    const lines: SliceLine[] = sliceLines(on, ZONE);
    const id = `slc_mock${(++seq).toString(36).padStart(8, '0')}`;
    const row: Row = {
      readyAt, send,
      edition: {
        id, created_at: createdAt, deliver_at: createdAt, window_from: createdAt - 86_400, window_to: createdAt, reason, status: 'preparing', format: settings.format, host_name: settings.host_name,
        headline: sliceHeadline(lines), lines, script: sliceScript(lines, settings.host_name, createdAt * 1000, ZONE), audio_url: null, video_url: null, video_state: 'none', delivery: {}, delivered_at: null, error: null,
      },
    };
    rows.unshift(row);
    return row;
  };
  const view = (row: Row): SliceEdition => {
    if (row.edition.status === 'preparing' && now() >= row.readyAt) {
      const voiced = row.edition.format !== 'text';
      row.edition = {
        ...row.edition, status: 'ready', audio_url: voiced ? `/api/daily-slice/editions/${row.edition.id}/audio` : null,
        video_state: row.edition.format === 'video' ? 'ready' : 'none', video_url: null,
        delivery: row.send ? { ...(settings.deliver_chat ? { chat: 'sent' } : {}), ...(settings.deliver_email ? { email: 'skipped: outgoing mail is not set up on this server' } : {}) } : {},
        delivered_at: row.send ? row.readyAt : null,
      };
    }
    return row.edition;
  };
  const nextAt = (): number | null => {
    const next = settings.enabled ? nextSliceTime(settings, ZONE, now() * 1000) : null;
    return next === null ? null : next / 1000;
  };
  // Three mornings of history, newest first.
  const today = Math.floor(now() / 86_400) * 86_400 + 7.5 * 3600;
  for (let day = 3; day >= 1; day -= 1) make((today > now() ? today - 86_400 : today) - (day - 1) * 86_400, day - 1, 'scheduled', 0, true);

  const info = (): SliceInfo => ({
    enabled: true, settings, next_at: nextAt(), sections: Object.fromEntries(SLICE_SECTIONS.map((section) => [section, true])) as SliceInfo['sections'],
    can_speak: true, can_video: true, video_why_not: null, linked_chats: 1, email_ready: false,
    voices: [{ id: 'af_heart', name: 'Heart' }, { id: 'am_michael', name: 'Michael' }, { id: 'bf_emma', name: 'Emma' }, { id: 'bm_george', name: 'George' }],
    avatar_profiles: [{ id: 'avp_mockhost01', name: 'Captain Biscuit' }], server_timezone: ZONE,
  });

  router.get('/api/daily-slice/info', () => json(info()));
  router.patch('/api/daily-slice/settings', (ctx) => {
    const parsed = SliceSettingsSchema.safeParse({ ...settings, ...ctx.body, sections: { ...settings.sections, ...((ctx.body['sections'] as object | undefined) ?? {}) } });
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      return err(400, 'invalid_request', issue ? `${issue.path.join('.')}: ${issue.message}` : 'invalid request');
    }
    if (parsed.data.enabled && parsed.data.days.length === 0) return err(422, 'invalid_request', 'Choose at least one day', undefined, 'days');
    if (parsed.data.format === 'video' && !parsed.data.avatar_profile) return err(422, 'invalid_request', 'Choose the avatar profile that presents the video', undefined, 'avatar_profile');
    settings = { ...parsed.data, days: [...new Set(parsed.data.days)].sort((a, b) => a - b) };
    return json({ settings, next_at: nextAt() });
  });
  router.get('/api/daily-slice/preview', () => {
    const on = Object.fromEntries(Object.entries(factsFor(0, now())).filter(([section]) => settings.sections[section as keyof SliceSettings['sections']])) as SliceFacts;
    const lines = sliceLines(on, ZONE);
    return json({ lines, headline: sliceHeadline(lines), script: sliceScript(lines, settings.host_name, now() * 1000, ZONE), window_from: rows[0]?.edition.window_to ?? now() - 86_400, window_to: now() });
  });
  router.post('/api/daily-slice/run', (ctx) => {
    if (rows.some((row) => view(row).status === 'preparing')) return err(409, 'conflict', 'A briefing is already being made: wait for it');
    return json(make(now(), 0, 'manual', now() + 4, ctx.body['send'] !== false).edition, 201);
  });
  router.get('/api/daily-slice/editions', () => json({ editions: rows.map(view) }));
  router.get('/api/daily-slice/editions/:id', (ctx) => {
    const row = rows.find((candidate) => candidate.edition.id === ctx.params['id']);
    return row ? json(view(row)) : notFound('no such briefing');
  });
  router.delete('/api/daily-slice/editions/:id', (ctx) => {
    const index = rows.findIndex((candidate) => candidate.edition.id === ctx.params['id']);
    if (index < 0) return notFound('no such briefing');
    rows.splice(index, 1);
    return json({ deleted: true });
  });
  router.get('/api/daily-slice/editions/:id/audio', (ctx) => {
    const row = rows.find((candidate) => candidate.edition.id === ctx.params['id']);
    if (!row || !view(row).audio_url) return notFound('this briefing has no recording');
    return binary(synthWav(row.edition.created_at >>> 0, 12, 'speech').bytes, 'audio/wav', { 'Cache-Control': 'private, max-age=3600' });
  });
  router.get('/api/daily-slice/editions/:id/video', () => notFound('this briefing has no video (yet)'));
}

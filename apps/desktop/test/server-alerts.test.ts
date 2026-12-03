import { describe, expect, it } from 'vitest';
import type { WatchdogEvent } from '@moonpie/shared';
import { AlertGate, alertBody, alertKey, backoffMs, canWatch, incidentLine, incidentUrl, parseWatchdogEvent, ServerAlerts, shouldShowAlert, type AlertNotice } from '../src/main/server-alerts';
import { readSse } from '../src/main/server-api';
import { defaultSettings, SettingsSchema } from '../src/shared/settings';
import type { ServerProfile } from '../src/shared/types';

const BODY = 'What: the public address https://mp.example.com/health does not answer\nSince: 12:04 (3 min)\nLikely cause: cloudflared lost its edge connections\nWhat to do: restart cloudflared from Settings → Tunnel\nLog: see the incident';

function event(over: Partial<WatchdogEvent> = {}): WatchdogEvent {
  return { event: 'firing', time: 1, host: 'srv', severity: 'critical', title: 'Public address down', body: BODY, incident: null, link: '/incidents?id=inc_1', desktop: true, ...over };
}

function stream(chunks: string[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(c) {
      for (const ch of chunks) c.enqueue(new TextEncoder().encode(ch));
      c.close();
    },
  });
}

function profile(over: Partial<ServerProfile> = {}): ServerProfile {
  return { id: 's1', name: 'Home', url: 'https://mp.example.com', keyTail: 'abcd', hasKey: true, scopes: ['monitor:read'], lastOkAt: 1, updateUrl: null, ...over };
}

describe('server alerts: the watchdog stream', () => {
  it('reads the watchdog stream: retry, heartbeats, ids, multi-line data, frames split anywhere', async () => {
    const a = JSON.stringify(event({ id: 'e1' }));
    const raw = `retry: 5000\n\n: hb\n\nid: e1\nevent: notification\ndata: ${a}\n\n: hb\n\nid: e2\nevent: notification\ndata: {"event":"test",\ndata: "title":"Hi"}\r\n\r\n`;
    // Every split point, including inside "\r\n" and inside the JSON.
    for (let i = 1; i < raw.length; i += 7) {
      const got = [];
      for await (const f of readSse(stream([raw.slice(0, i), raw.slice(i)]))) got.push(f);
      expect(got).toEqual([
        { id: 'e1', event: 'notification', data: a },
        { id: 'e2', event: 'notification', data: '{"event":"test",\n"title":"Hi"}' },
      ]);
    }
  });

  it('parses events and refuses what is not one', () => {
    expect(parseWatchdogEvent(JSON.stringify(event()))).toMatchObject({ event: 'firing', severity: 'critical', title: 'Public address down' });
    expect(parseWatchdogEvent(JSON.stringify({ event: 'test', title: 'Test', severity: 'loud' }))).toMatchObject({ severity: 'info', body: '', link: '' });
    expect(parseWatchdogEvent('not json')).toBeNull();
    expect(parseWatchdogEvent('null')).toBeNull();
    expect(parseWatchdogEvent(JSON.stringify({ event: 'firing', title: ' ' }))).toBeNull();
    expect(parseWatchdogEvent(JSON.stringify({ title: 'x' }))).toBeNull();
  });

  it('shows only what the server marks for desktops', () => {
    for (const e of ['firing', 'reminder', 'resolved', 'test', 'held', 'digest'] as const) expect(shouldShowAlert(event({ event: e }))).toBe(true);
    expect(shouldShowAlert(event({ desktop: false }))).toBe(false);
    expect(shouldShowAlert(event({ desktop: undefined }))).toBe(false);
    expect(shouldShowAlert(event({ event: 'other' as never }))).toBe(false);
  });

  it('keys events by stream id, then event id, then content', () => {
    expect(alertKey(event({ id: 'x' }), 's9')).toBe('s9');
    expect(alertKey(event({ id: 'x' }), null)).toBe('x');
    expect(alertKey(event(), null)).toBe('firing:Public address down:1');
  });

  it('keeps the what, cause and action lines, shortened to fit', () => {
    expect(alertBody(BODY)).toBe('What: the public address https://mp.example.com/health does not answer\nLikely cause: cloudflared lost its edge connections\nWhat to do: restart cloudflared from Settings → Tunnel');
    expect(alertBody('Disk is fine again.\n\nSince: 3 min')).toBe('Disk is fine again.\nSince: 3 min');
    const long = alertBody(`What: ${'x'.repeat(300)}\nLikely cause: ${'y'.repeat(300)}\nWhat to do: ${'z'.repeat(300)}`);
    expect(long.length).toBeLessThanOrEqual(240);
    expect(long.split('\n')).toHaveLength(2);
    expect(long.split('\n')[0]!.endsWith('…')).toBe(true);
    expect(alertBody('')).toBe('');
  });
});

describe('server alerts: de-duplication and rate', () => {
  it('shows an id once', () => {
    const g = new AlertGate();
    expect(g.offer('a', 0)).toBe('show');
    expect(g.offer('a', 10)).toBe('duplicate');
    expect(g.offer('a', 10 * 60_000)).toBe('duplicate');
  });

  it('shows five a minute and sums up the rest once a slot is free', () => {
    const g = new AlertGate(5, 60_000);
    for (let i = 0; i < 5; i++) expect(g.offer(`e${i}`, i * 1000)).toBe('show');
    expect(g.summaryDelay(5000)).toBeNull();
    expect(g.offer('e5', 5000)).toBe('held');
    expect(g.offer('e6', 6000)).toBe('held');
    expect(g.offer('e5', 7000)).toBe('duplicate');
    // The first slot frees at 60 s.
    expect(g.summaryDelay(10_000)).toBe(50_000);
    expect(g.takeSummary(30_000)).toBe(0);
    expect(g.takeSummary(60_000)).toBe(2);
    expect(g.summaryDelay(60_000)).toBeNull();
    // The summary took the free slot.
    expect(g.offer('e7', 60_500)).toBe('held');
    expect(g.offer('e8', 61_500)).toBe('show');
  });

  it('forgets the oldest ids beyond its memory', () => {
    const g = new AlertGate(1000, 60_000, 3);
    for (const id of ['a', 'b', 'c', 'd']) g.offer(id, 0);
    expect(g.offer('a', 1)).toBe('show');
    expect(g.offer('d', 1)).toBe('duplicate');
  });

  it('backs off from 2 s to 60 s', () => {
    expect([1, 2, 3, 4, 5, 6, 7, 20].map(backoffMs)).toEqual([2000, 4000, 8000, 16000, 32000, 60000, 60000, 60000]);
  });
});

describe('server alerts: where a click goes', () => {
  it('opens web paths of the same server only', () => {
    expect(incidentUrl('https://mp.example.com', '/incidents?id=inc_1')).toBe('https://mp.example.com/incidents?id=inc_1');
    expect(incidentUrl('http://192.168.1.5:8080', '/incidents?id=a%20b')).toBe('http://192.168.1.5:8080/incidents?id=a%20b');
    expect(incidentUrl('https://mp.example.com/moonpie', '/incidents?id=inc_1')).toBe('https://mp.example.com/moonpie/incidents?id=inc_1');
    for (const bad of [
      'https://evil.example/incidents',
      '//evil.example/incidents',
      '/\\evil.example',
      'javascript:alert(1)',
      'incidents',
      '/inc idents',
      '/x\n',
      '',
      null,
      42,
      '/@evil.example',
    ]) {
      const url = incidentUrl('https://mp.example.com', bad);
      if (url !== null) expect(new URL(url).origin).toBe('https://mp.example.com');
      else expect(url).toBeNull();
    }
    expect(incidentUrl('https://mp.example.com', 'https://evil.example/incidents')).toBeNull();
    expect(incidentUrl('https://mp.example.com', '//evil.example/x')).toBeNull();
    expect(incidentUrl('https://mp.example.com', 'javascript:alert(1)')).toBeNull();
    expect(incidentUrl('https://mp.example.com/moonpie', '/../admin')).toBeNull();
    expect(incidentUrl('file:///etc/passwd', '/incidents')).toBeNull();
    expect(incidentUrl('https://user:pw@mp.example.com', '/incidents')).toBeNull();
    expect(incidentUrl('not a url', '/incidents')).toBeNull();
  });

  it('follows keys that may read the monitor', () => {
    expect(canWatch(profile())).toBe(true);
    expect(canWatch(profile({ scopes: ['admin'] }))).toBe(true);
    expect(canWatch(profile({ scopes: [] }))).toBe(true);
    expect(canWatch(profile({ scopes: ['llm', 'agents'] }))).toBe(false);
    expect(canWatch(profile({ hasKey: false }))).toBe(false);
  });

  it('says how many incidents are open for the tray', () => {
    expect(incidentLine([])).toBeNull();
    expect(incidentLine([{ serverId: 'a', serverName: 'Home', count: 0, url: '' }])).toBeNull();
    expect(incidentLine([{ serverId: 'a', serverName: 'Home', count: 1, url: '' }])).toBe('1 open incident on Home');
    expect(incidentLine([{ serverId: 'a', serverName: 'Home', count: 2, url: '' }, { serverId: 'b', serverName: 'Lab', count: 1, url: '' }])).toBe('3 open incidents on 2 servers');
  });

  it('has a setting, on by default, that old settings files get', () => {
    expect(defaultSettings().notifications.serverAlerts).toBe(true);
    const old = SettingsSchema.parse({ ...defaultSettings(), notifications: { approval: false, finished: true, chats: true } });
    expect(old.notifications).toEqual({ approval: false, finished: true, chats: true, serverAlerts: true });
  });
});

describe('server alerts: the service', () => {
  function harness(opts: { responses: (call: number, url: string) => Response; profiles?: ServerProfile[]; enabled?: boolean }) {
    const notices: AlertNotice[] = [];
    const logs: string[] = [];
    const calls: { url: string; auth: string | null; lastId: string | null }[] = [];
    let profiles = opts.profiles ?? [profile()];
    let enabled = opts.enabled ?? true;
    let n = 0;
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const h = new Headers(init?.headers);
      const url = String(input);
      if (url.endsWith('/api/watchdog/status')) return Response.json({ open_incidents: 1 });
      calls.push({ url, auth: h.get('authorization'), lastId: h.get('last-event-id') });
      return opts.responses(++n, url);
    }) as typeof fetch;
    const counts: unknown[] = [];
    const alerts = new ServerAlerts({
      servers: () => profiles,
      auth: (id) => {
        const p = profiles.find((x) => x.id === id);
        if (!p) throw new Error('gone');
        return { url: p.url, apiKey: `mp_${id}` };
      },
      enabled: () => enabled,
      notify: (x) => notices.push(x),
      onIncidents: (c) => counts.push(c),
      log: (_level, message) => logs.push(message),
      fetch: fetchImpl,
    });
    return { alerts, notices, logs, calls, counts, setProfiles: (p: ServerProfile[]) => (profiles = p), setEnabled: (v: boolean) => (enabled = v) };
  }

  const sse = (...events: { id?: string; data: unknown; event?: string }[]) =>
    new Response(['retry: 5000\n\n', ...events.map((e) => `${e.id ? `id: ${e.id}\n` : ''}event: ${e.event ?? 'notification'}\ndata: ${JSON.stringify(e.data)}\n\n: hb\n\n`)].join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } });

  const until = async (cond: () => boolean, ms = 5000) => {
    for (let t = 0; t < ms && !cond(); t += 10) await new Promise((r) => setTimeout(r, 10));
  };

  it('shows desktop events once, reconnects with the last id and stops on 403', async () => {
    const h = harness({
      responses: (call) =>
        call === 1
          ? sse(
              { id: 'e1', data: event() },
              { id: 'e1', data: event() },
              { id: 'e2', data: event({ desktop: false, title: 'Not for desktops' }) },
              { id: 'e3', data: event({ event: 'resolved', severity: 'warning', title: 'Public address back', link: 'https://evil.example/' }) },
              { id: 'e4', event: 'other', data: event({ title: 'Other event type' }) },
            )
          : call === 2
            ? sse({ id: 'e1', data: event() }, { id: 'e5', data: event({ event: 'test', severity: 'info', title: 'Test alert' }) })
            : new Response('', { status: 403 }),
    });
    h.alerts.sync();
    expect(h.alerts.watching()).toEqual(['s1']);
    await until(() => h.calls.length >= 3, 15_000);
    await until(() => h.logs.some((l) => l.includes('HTTP 403')));
    expect(h.calls[0]).toEqual({ url: 'https://mp.example.com/api/watchdog/events', auth: 'Bearer mp_s1', lastId: null });
    expect(h.calls[1]!.lastId).toBe('e4');
    expect(h.notices.map((x) => x.title)).toEqual(['Public address down', 'Public address back', 'Test alert']);
    expect(h.notices[0]).toMatchObject({ severity: 'critical', silent: false, url: 'https://mp.example.com/incidents?id=inc_1' });
    expect(h.notices[0]!.body.startsWith('What: the public address')).toBe(true);
    // A link to another host falls back to the server's own Incidents page.
    expect(h.notices[1]).toMatchObject({ silent: true, url: 'https://mp.example.com/incidents' });
    expect(h.logs.filter((l) => l.includes('HTTP 403'))).toHaveLength(1);
    // No more attempts after the 403.
    await new Promise((r) => setTimeout(r, 300));
    expect(h.calls).toHaveLength(3);
    expect(h.counts.at(-1)).toEqual([{ serverId: 's1', serverName: 'Home', count: 1, url: 'https://mp.example.com/incidents' }]);
    h.alerts.stop();
  }, 20_000);

  it('holds a burst back and sums it up', async () => {
    const h = harness({ responses: (call) => (call === 1 ? sse(...Array.from({ length: 8 }, (_, i) => ({ id: `b${i}`, data: event({ title: `Alert ${i}` }) }))) : new Response('', { status: 404 })) });
    h.alerts.sync();
    await until(() => h.notices.length >= 5);
    await new Promise((r) => setTimeout(r, 100));
    expect(h.notices).toHaveLength(5);
    h.alerts.stop();
  });

  it('closes streams when the setting is turned off or the profile goes, and skips keys that cannot read', async () => {
    const h = harness({
      profiles: [profile(), profile({ id: 's2', name: 'Lab', url: 'https://lab.example.com', scopes: ['llm'] })],
      responses: () => new Response(new ReadableStream({ start() {} }), { status: 200 }),
    });
    h.alerts.sync();
    expect(h.alerts.watching()).toEqual(['s1']);
    await until(() => h.calls.length === 1);
    h.setEnabled(false);
    h.alerts.sync();
    expect(h.alerts.watching()).toEqual([]);
    h.setEnabled(true);
    h.alerts.sync();
    expect(h.alerts.watching()).toEqual(['s1']);
    h.setProfiles([]);
    h.alerts.sync();
    expect(h.alerts.watching()).toEqual([]);
    h.alerts.stop();
    h.alerts.sync();
    expect(h.alerts.watching()).toEqual([]);
  });
});

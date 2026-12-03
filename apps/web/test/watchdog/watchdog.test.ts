/**
 * The health watchdog in the web UI: the mock routes through the real client (checks, incidents and paging, ack,
 * mutes, tests, the push topic, the download guard, the `watchdog` settings section), who may call what, the pure
 * helpers, and the Incidents page and Settings → Notifications rendered to HTML.
 */
import { createElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { WatchdogIncident } from '@moonpie/shared';
import { api } from '../../src/api/client';
import { installMock, routeNeed } from '../../src/api/mock';
import { seedIncidents } from '../../src/api/mock/routes-watchdog';
import { mockState } from '../../src/api/mock/state';
import { stopWorld } from '../../src/api/mock/world';
import { navFor, settingsSectionsFor } from '../../src/app/nav';
import { sectionOf } from '../../src/pages/settings/draft';
import { LocalForm } from '../../src/pages/settings/SchemaForm';
import type { SchemaNode } from '../../src/pages/settings/schema';
import { NotificationsView, type NotificationsViewProps } from '../../src/pages/settings/sections/NotificationsSection';
import { ChecksGrid, IncidentDetail, IncidentRow, ProbesView } from '../../src/pages/incidents/IncidentsPage';
import {
  alertKind, checkTone, incidentLink, instanceOf, isDesktopApp, mbps, muteFor, muteUntilText, parseBody, readBrowserAlerts, spanText, timeText,
} from '../../src/pages/incidents/logic';

const inRouter = (el: ReactElement): string => renderToStaticMarkup(createElement(MemoryRouter, null, el));
const noop = (): void => undefined;

describe('the watchdog mock routes', () => {
  beforeAll(() => installMock());
  afterAll(() => stopWorld());

  it('answers the status with checks, channels and probes', async () => {
    const s = await api.watchdog.status();
    expect(s.enabled).toBe(true);
    expect(s.open_incidents).toBe(1);
    expect(s.checks.find((c) => c.rule === 'model_load_failed')).toMatchObject({ state: 'firing', severity: 'warning' });
    expect(s.checks.find((c) => c.rule === 'public_down')?.state).toBe('ok');
    expect(s.channels.find((c) => c.channel === 'email')).toMatchObject({ enabled: true, ready: false, problems: ['outgoing mail is not set up'] });
    expect(s.probes.network?.top.some((p) => p.moonpie)).toBe(true);
    expect(s.probes.tunnel?.ha_connections).toBe(4);
  });

  it('lists incidents newest first, filters, and pages with before', async () => {
    const all = await api.watchdog.incidents();
    expect(all.incidents.map((i) => i.rule)).toEqual(['model_load_failed', 'public_down', 'cert_expiry']);
    expect(all.incidents.every((i) => !('excerpts' in i))).toBe(true);
    expect(all.next_before).toBeNull();
    const open = await api.watchdog.incidents({ state: 'open' });
    expect(open.incidents.map((i) => i.state)).toEqual(['open']);
    const first = await api.watchdog.incidents({ limit: 1 });
    expect(first.next_before).toBe(first.incidents[0]?.opened_at);
    const second = await api.watchdog.incidents({ limit: 1, before: first.next_before as number });
    expect(second.incidents[0]?.rule).toBe('public_down');
    await expect(api.watchdog.incidents({ state: 'nope' as 'open' })).rejects.toMatchObject({ status: 400 });
  });

  it('gives one incident with excerpts and deliveries, and acknowledges it', async () => {
    const outage = await api.watchdog.incident('inc_mock0001public');
    expect(outage.cause).toMatch(/python3 hf download \(pid 41822, 66 connections\)/);
    expect(outage.excerpts.map((x) => x.source)).toEqual(['cloudflared.log', 'server.log']);
    expect(outage.deliveries.length).toBeGreaterThan(0);
    const load = await api.watchdog.incident('inc_mock0002load');
    expect(load.excerpts[0]?.lines.some((l) => l.includes('cudaMalloc failed: out of memory'))).toBe(true);
    expect(load.acknowledged_at).toBeNull();
    const acked = await api.watchdog.ack('inc_mock0002load');
    expect(acked.acknowledged_by).toBeTruthy();
    await expect(api.watchdog.incident('inc_nope')).rejects.toMatchObject({ status: 404 });
  });

  it('mutes and unmutes a check', async () => {
    const { mutes } = await api.watchdog.mute('model_load_failed', 60);
    expect(mutes.map((m) => m.id)).toEqual(['model_load_failed']);
    expect((await api.watchdog.status()).checks.find((c) => c.rule === 'model_load_failed')?.state).toBe('muted');
    await api.watchdog.mute('line_saturated', null);
    expect((await api.watchdog.mutes()).mutes.find((m) => m.id === 'line_saturated')?.until).toBeNull();
    await api.watchdog.unmute('model_load_failed');
    await api.watchdog.unmute('line_saturated');
    expect((await api.watchdog.status()).checks.find((c) => c.rule === 'model_load_failed')?.state).toBe('firing');
    await expect(api.watchdog.unmute('model_load_failed')).rejects.toMatchObject({ status: 404 });
  });

  it('sends tests, shows the push topic, and reports the download guard from settings', async () => {
    expect((await api.watchdog.test('email')).results).toEqual({ email: 'failed: outgoing mail is not set up' });
    expect((await api.watchdog.test('web')).results).toEqual({ web: 'sent' });
    const push = await api.watchdog.push();
    expect(push.url).toBe(`${push.server}/${push.topic}`);
    const rotated = await api.watchdog.rotatePush();
    expect(rotated.topic).not.toBe(push.topic);
    expect((await api.watchdog.bandwidth()).limit_bps).toBe(5e6);
    await api.settings.patch({ settings: { models: { download_max_mb_s: 3, download_max_connections: 1 } } });
    expect(await api.watchdog.bandwidth()).toMatchObject({ limit_bps: 3e6, max_connections: 1 });
  });

  it('keeps the watchdog section in the settings, validated by its schema', async () => {
    const before = await api.settings.get();
    expect((before.config as Record<string, unknown>)['watchdog']).toMatchObject({ enabled: true, notify: { min_severity: 'warning' } });
    const schema = (await api.settings.schema()).schema as SchemaNode;
    expect(Object.keys(schema.properties?.['watchdog']?.properties ?? {})).toEqual(expect.arrayContaining(['network', 'public', 'notify']));
    const after = await api.settings.patch({ watchdog: { network: { line_down_mb_s: 40 }, notify: { webhooks: [{ url: 'https://hooks.example.com/x', format: 'slack' }] } } });
    expect((after.config as unknown as { watchdog: { network: { line_down_mb_s: number }; notify: { webhooks: { min_severity: string }[] } } }).watchdog).toMatchObject({ network: { line_down_mb_s: 40 }, notify: { webhooks: [{ min_severity: 'warning' }] } });
    await expect(api.settings.patch({ watchdog: { notify: { min_severity: 'loud' } } })).rejects.toMatchObject({ status: 400 });
    expect(sectionOf('watchdog.notify.email.enabled')).toBe('notifications');
  });

  it('lets monitor readers look and only the owner act', () => {
    expect(routeNeed('GET', '/api/watchdog/status')).toBe('monitor:read');
    expect(routeNeed('GET', '/api/watchdog/incidents')).toBe('monitor:read');
    expect(routeNeed('GET', '/api/watchdog/incidents/inc_x')).toBe('monitor:read');
    expect(routeNeed('GET', '/api/watchdog/events')).toBe('monitor:read');
    expect(routeNeed('POST', '/api/watchdog/run')).toBe('admin');
    expect(routeNeed('POST', '/api/watchdog/incidents/inc_x/ack')).toBe('admin');
    expect(routeNeed('POST', '/api/watchdog/mutes')).toBe('admin');
    expect(routeNeed('POST', '/api/watchdog/test')).toBe('admin');
    expect(routeNeed('GET', '/api/watchdog/bandwidth')).toBe('admin');
    expect(routeNeed('GET', '/api/watchdog/push')).toBe('session');
    for (const role of ['owner', 'operator', 'viewer'] as const) expect(navFor(role).some((n) => n.to === '/incidents')).toBe(true);
    expect(settingsSectionsFor('owner').some((s) => s.id === 'notifications')).toBe(true);
    expect(settingsSectionsFor('operator').some((s) => s.id === 'notifications')).toBe(false);
    expect(mockState.user?.role).toBe('owner');
  });
});

describe('watchdog words', () => {
  it('says spans and times plainly', () => {
    expect(spanText(42)).toBe('42 s');
    expect(spanText(21 * 60 + 5)).toBe('21 min');
    expect(spanText(3 * 3600 + 5 * 60)).toBe('3 h 5 min');
    expect(spanText(2 * 86400 + 4 * 3600)).toBe('2 d 4 h');
    const opened = new Date(2026, 10, 29, 19, 57).getTime() / 1000;
    expect(timeText({ rule: 'r', alert_id: 'r', state: 'open', opened_at: opened, resolved_at: null }, opened + 21 * 60)).toBe('since 19:57, 21 min');
    expect(timeText({ rule: 'r', alert_id: 'r', state: 'resolved', opened_at: opened, resolved_at: opened + 21 * 60 }, opened + 3600)).toBe('lasted 21 min');
    expect(mbps(19_700_000)).toBe('20 MB/s');
    expect(mbps(2_340_000)).toBe('2.3 MB/s');
    expect(mbps(null)).toBe('–');
    expect(mbps(3e6)).toBe('3 MB/s');
    expect(mbps(0)).toBe('0 MB/s');
  });

  it('reads the instance, the tone and the mute of a check', () => {
    expect(instanceOf({ rule: 'public_down', alert_id: 'public_down:strata.example.com' })).toBe('strata.example.com');
    expect(instanceOf({ rule: 'db_slow', alert_id: 'db_slow' })).toBeNull();
    expect(checkTone({ state: 'firing', severity: 'critical' })).toBe('danger');
    expect(checkTone({ state: 'firing', severity: 'warning' })).toBe('warn');
    expect(checkTone({ state: 'ok', severity: 'critical' })).toBe('ok');
    expect(checkTone({ state: 'muted', severity: 'critical' })).toBe('neutral');
    const mutes = [{ id: 'disk_low:/mnt/models', until: 1000 + 3600, by: 'owner', created_at: 1000 }];
    expect(muteFor('disk_low', mutes)?.id).toBe('disk_low:/mnt/models');
    expect(muteFor('db_slow', mutes)).toBeNull();
    expect(muteUntilText(mutes[0] as (typeof mutes)[number], 1000)).toBe('for 1 h more');
    expect(muteUntilText({ until: null }, 0)).toBe('until unmuted');
  });

  it('splits a notification body and decides what the shell shows', () => {
    const body = 'What: https://x/health failed 3 times\nSince: 19:57 (21 min ago)\nLikely cause: the line was saturated\nWhat to do: stop the download\nServer: x';
    expect(parseBody(body)).toEqual({ what: 'https://x/health failed 3 times', since: '19:57 (21 min ago)', cause: 'the line was saturated', action: 'stop the download' });
    expect(parseBody('Resolved: back up\nIt lasted 21 min.').what).toBe('back up');
    expect(alertKind({ event: 'firing', severity: 'critical' })).toBe('alert');
    expect(alertKind({ event: 'reminder', severity: 'warning' })).toBe('alert');
    expect(alertKind({ event: 'firing', severity: 'info' })).toBeNull();
    expect(alertKind({ event: 'resolved', severity: 'critical' })).toBe('resolved');
    expect(alertKind({ event: 'digest', severity: 'info' })).toBeNull();
    expect(incidentLink({ link: '/incidents?id=inc_1', incident: null })).toBe('/incidents?id=inc_1');
    expect(incidentLink({ link: 'https://evil.example/x', incident: null })).toBe('/incidents');
    expect(incidentLink({ link: '//evil.example/x', incident: null })).toBe('/incidents');
  });

  it('is safe without a browser: no storage, no Notification, no desktop bridge', () => {
    expect(readBrowserAlerts()).toBe(false);
    expect(isDesktopApp()).toBe(false);
  });
});

describe('the Incidents page', () => {
  const now = 2_000_000_000;
  const [load, outage] = seedIncidents(now) as [WatchdogIncident, WatchdogIncident, WatchdogIncident];

  it('shows the detail: what, since, likely cause, what to do, request ids, excerpts and deliveries', () => {
    const html = inRouter(createElement(IncidentDetail, { incident: outage, now, adminOnly: false, canReadLogs: true, busy: false, onAck: noop }));
    expect(html).toContain('data-testid="incident-detail"');
    expect(html).toContain('Public address not reachable');
    expect(html).toContain('(strata.example.com)');
    expect(html).toContain('data-fact="Likely cause"');
    expect(html).toContain('python3 hf download (pid 41822, 66 connections)');
    expect(html).toContain('data-fact="What to do"');
    expect(html).toContain('hf download --max-workers 2');
    expect(html).toContain('lasted 21 min');
    expect(html).toContain('href="/logs?q=req_4b1e0c7a9f21"');
    expect(html).toContain('data-source="cloudflared.log"');
    expect(html).toContain('data-source="server.log"');
    expect(html).toContain('connIndex=3');
    expect(html).toMatch(/data-channel="push"[\s\S]*skipped: push is off/);
    expect(html).toContain('data-testid="incident-acked"');
    expect(html).not.toContain('data-testid="incident-ack"');
    expect(html).not.toMatch(/—/);
  });

  it('offers Acknowledge on an open incident, disabled for a role that may not', () => {
    const html = inRouter(createElement(IncidentDetail, { incident: load, now, adminOnly: false, canReadLogs: false, busy: false, onAck: noop }));
    expect(html).toContain('cudaMalloc failed: out of memory');
    expect(html).toMatch(/<button[^>]*data-testid="incident-ack"/);
    expect(html).not.toContain('href="/logs');
    expect(html).toContain('req_8f2c1a9d4e7b');
    const ro = inRouter(createElement(IncidentDetail, { incident: load, now, adminOnly: 'Only the owner can change this.', canReadLogs: false, busy: false, onAck: noop }));
    expect(ro).toMatch(/<button[^>]*disabled=""[^>]*data-testid="incident-ack"|<button[^>]*data-testid="incident-ack"[^>]*disabled=""/);
  });

  it('draws a timeline row with severity, instance and time', () => {
    const html = inRouter(createElement('ul', null, createElement(IncidentRow, { incident: load, now: load.opened_at + 25 * 60, selected: true, onSelect: noop })));
    expect(html).toContain('data-state="open"');
    expect(html).toContain('aria-current="true"');
    expect(html).toContain('(deepseek-v4.1-flash)');
    expect(html).toMatch(/since \d\d:\d\d, 25 min/);
  });

  describe('with the mock', () => {
    beforeAll(() => installMock());
    afterAll(() => stopWorld());

    it('draws the checks with mute buttons, and an unmute for a muted one', async () => {
      const s = await api.watchdog.status();
      const html = inRouter(createElement(ChecksGrid, { checks: s.checks, mutes: [{ id: 'public_down', until: null, by: 'owner', created_at: now }], now, adminOnly: false, busy: null, onMute: noop, onUnmute: noop }));
      expect(html).toMatch(/data-testid="check-model_load_failed"[^>]*data-state="firing"/);
      expect(html).toContain('data-testid="mute-model_load_failed-60"');
      expect(html).toContain('data-testid="mute-model_load_failed-1440"');
      expect(html).toContain('data-testid="mute-model_load_failed-forever"');
      expect(html).toContain('data-testid="unmute-public_down"');
      expect(html).not.toContain('data-testid="mute-gpu_xid-60"');
    });

    it('draws the probes: public URL, tunnel, network with the Moon-Pie tag, certificates and the download guard', async () => {
      const s = await api.watchdog.status();
      const bw = await api.watchdog.bandwidth();
      const html = inRouter(createElement(ProbesView, { status: s, bandwidth: bw, now, canSeeDownloads: true }));
      for (const id of ['probe-public', 'probe-tunnel', 'probe-network', 'probe-certs', 'probe-db', 'probe-bandwidth']) expect(html).toContain(`data-testid="${id}"`);
      expect(html).toContain('data-testid="network-top"');
      expect(html).toContain('python3 hf download');
      expect(html).toContain('Moon-Pie</span>');
      expect(html).toMatch(/% of the \d+ MB\/s line/);
      const noDl = inRouter(createElement(ProbesView, { status: s, bandwidth: undefined, now, canSeeDownloads: false }));
      expect(noDl).not.toContain('probe-bandwidth');
    });

    it('renders Settings → Notifications from the settings schema: fields, channel problems, tests and the phone setup', async () => {
      const schema = (await api.settings.schema()).schema as SchemaNode;
      const config = (await api.settings.get()).config as unknown as Record<string, unknown>;
      const status = await api.watchdog.status();
      const props: NotificationsViewProps = {
        status, bandwidth: await api.watchdog.bandwidth(), adminOnly: false, results: { email: 'failed: outgoing mail is not set up' }, testing: null, onTest: noop,
        push: { enabled: false, topic: 'mp-topic', server: 'https://strata.example.com/ntfy', url: 'https://strata.example.com/ntfy/mp-topic' }, pushError: null, pushBusy: false, onShowPush: noop, onRotatePush: noop,
      };
      const html = inRouter(createElement(LocalForm, { schema, value: config, onChange: noop, original: config, children: createElement(NotificationsView, props) }));
      expect(html).toContain('data-testid="notifications-section"');
      for (const path of [
        'watchdog.enabled', 'watchdog.notify.min_severity', 'watchdog.notify.send_resolved', 'watchdog.notify.repeat_min', 'watchdog.notify.quiet_hours.start', 'watchdog.notify.quiet_hours.critical',
        'watchdog.notify.digest.hour', 'watchdog.notify.email.to', 'watchdog.notify.email.min_severity', 'watchdog.notify.webhooks', 'watchdog.notify.chat.enabled', 'watchdog.notify.desktop.min_severity',
        'watchdog.notify.push.enabled', 'watchdog.network.line_down_mb_s', 'watchdog.network.saturation_pct', 'watchdog.network.for_s', 'watchdog.public.failures', 'watchdog.tunnel.min_connections',
        'watchdog.jobs.failure_streak', 'watchdog.expiry.warn_days',
      ]) expect(html, path).toContain(`data-testid="field-${path}"`);
      expect(html).toContain('data-testid="channel-problems-email"');
      expect(html).toContain('Outgoing mail is not set up.');
      expect(html).toContain('href="/settings/mail"');
      for (const c of ['web', 'email', 'webhook', 'chat', 'desktop', 'push']) expect(html).toContain(`data-testid="test-${c}"`);
      expect(html).toContain('data-testid="test-result-email"');
      expect(html).toContain('data-testid="push-setup"');
      expect(html).toContain('https://strata.example.com/ntfy');
      expect(html).toContain('Use another server');
      expect(html).toContain('data-testid="push-off"');
      expect(html).toContain('data-testid="bandwidth-now"');
      expect(html).toContain('href="/settings/models?tab=installed&amp;setting=settings.models.download_max_mb_s"');
      // Each threshold is drawn once: in Thresholds, not again in More check settings.
      expect(html.split('data-testid="field-watchdog.network.line_down_mb_s"').length).toBe(2);
      expect(html).not.toMatch(/—/);
      expect(html).not.toContain('data-testid="save-first-note"');
    });

    it('with unsaved notification edits, the tests wait for a save (they would use the saved settings)', async () => {
      const schema = (await api.settings.schema()).schema as SchemaNode;
      const config = (await api.settings.get()).config as unknown as Record<string, unknown>;
      const props: NotificationsViewProps = {
        status: await api.watchdog.status(), bandwidth: undefined, adminOnly: false, results: {}, testing: null, onTest: noop,
        push: null, pushError: null, pushBusy: false, onShowPush: noop, onRotatePush: noop, unsaved: true,
      };
      const html = inRouter(createElement(LocalForm, { schema, value: config, onChange: noop, original: config, children: createElement(NotificationsView, props) }));
      expect(html).toContain('data-testid="save-first-note"');
      expect(html).toContain('Save the changes above first');
      for (const c of ['web', 'email', 'webhook', 'chat', 'desktop', 'push']) expect(html).toMatch(new RegExp(`<button[^>]*disabled=""[^>]*data-testid="test-${c}"|<button[^>]*data-testid="test-${c}"[^>]*disabled=""`));
    });
  });
});

import { useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { BellRing, Gauge, HardDriveDownload, Mail, MessageCircle, MonitorSmartphone, Moon, Send, Siren, SlidersHorizontal, Smartphone, Webhook, Globe, RefreshCw } from 'lucide-react';
import { Badge, Button, Callout, Skeleton, StatusPill, useConfirm, type ConfirmFn } from '@moonpie/ui';
import { ApiError, api, invalidateQueries, useQuery } from '../../../api';
import type { BandwidthStatus, WatchdogChannelStatus, WatchdogPushInfo, WatchdogStatus, WatchdogTestChannel } from '../../../api';
import { BrowserAlertsSwitch } from '../../incidents/BrowserAlerts';
import { mbps, spanText } from '../../incidents/logic';
import { SchemaFields } from '../SchemaForm';
import { useSettingsDraft } from '../draft';
import { ConfigGate, CopyChip, SaveFirstNote, SetCard } from '../shared';

const said = (e: unknown, fallback: string): string => (e instanceof ApiError && e.isNetwork ? 'The server did not answer.' : e instanceof Error && e.message ? e.message.replace(/^./, (c) => c.toUpperCase()) : fallback);
const cap = (s: string): string => s.replace(/^./, (c) => c.toUpperCase());

/** The fields of each check that are drawn in "Thresholds"; the rest go to "More check settings". */
export const THRESHOLDS: readonly [group: string, keys: readonly string[], title: string][] = [
  ['network', ['line_down_mb_s', 'saturation_pct', 'for_s'], 'Internet line'],
  ['public', ['failures'], 'Public address'],
  ['tunnel', ['min_connections'], 'Tunnel'],
  ['jobs', ['failure_streak'], 'Generator jobs'],
  ['expiry', ['warn_days'], 'Certificates'],
];
const MORE_GROUPS: readonly [group: string, title: string][] = [['public', 'Public address'], ['tunnel', 'Tunnel'], ['network', 'Internet line'], ['jobs', 'Generator jobs'], ['gpu', 'GPU errors'], ['db', 'Database'], ['expiry', 'Certificates']];

/** "Ready", "Off" or "Not ready" for one channel, its problems, and how its last message went. */
export function ChannelState({ channel, extra }: { channel: WatchdogChannelStatus | undefined; extra?: ReactNode }) {
  if (!channel) return null;
  return (
    <div className="set-stack" style={{ gap: 8 }} data-testid={`channel-${channel.channel}`} data-ready={channel.ready ? 'yes' : 'no'}>
      <div className="mp-row" style={{ gap: 8, flexWrap: 'wrap' }}>
        <StatusPill status={!channel.enabled ? 'off' : channel.ready ? 'enabled' : 'error'} label={!channel.enabled ? 'Off' : channel.ready ? 'Ready' : 'Not ready'} />
        {channel.last && <Badge size="sm" tone={channel.last.result.startsWith('sent') ? 'ok' : channel.last.result.startsWith('failed') ? 'danger' : 'neutral'}>Last: {channel.last.result}</Badge>}
      </div>
      {channel.enabled && channel.problems.length > 0 && (
        <Callout tone="warn" title="Why it cannot send">
          <ul style={{ margin: 0, paddingLeft: 18 }} data-testid={`channel-problems-${channel.channel}`}>{channel.problems.map((p) => <li key={p}>{cap(p)}.</li>)}</ul>
          {extra}
        </Callout>
      )}
    </div>
  );
}

/** "Send test" for one channel, and what the server said. */
export function TestButton({ channel, adminOnly, result, busy, onTest, unsaved = false }: { channel: WatchdogTestChannel; adminOnly: string | false; result: string | undefined; busy: boolean; onTest: (c: WatchdogTestChannel) => void; unsaved?: boolean }) {
  return (
    <span className="mp-row" style={{ gap: 8, flexWrap: 'wrap' }}>
      <Button size="sm" icon={<Send size={13} />} loading={busy} disabled={!!adminOnly || unsaved} title={adminOnly || (unsaved ? 'Save the changes first: the test uses the saved settings.' : undefined)} data-testid={`test-${channel}`} onClick={() => onTest(channel)}>Send test</Button>
      {result !== undefined && <Badge size="sm" tone={result.startsWith('sent') ? 'ok' : result.startsWith('failed') ? 'danger' : 'neutral'} data-testid={`test-result-${channel}`}>{result}</Badge>}
    </span>
  );
}

/** The phone setup for push: the server URL and the topic, both copyable, and a new topic. */
export function PushSetupView({ info, busy, onRotate }: { info: WatchdogPushInfo; busy: boolean; onRotate: () => void }) {
  return (
    <div className="set-stack" style={{ gap: 10 }} data-testid="push-setup">
      <ol className="set-steps">
        <li>Install the ntfy app on your phone (Android or iPhone).</li>
        <li>Tap Subscribe to topic, then Use another server, and paste the server URL.</li>
        <li>Paste the topic as the topic name. Alerts arrive as push messages; nothing goes through ntfy.sh.</li>
      </ol>
      {info.server ? (
        <div className="mp-row" style={{ gap: 8, flexWrap: 'wrap' }}>
          <span className="set-note">Server URL</span> <CopyChip text={info.server} label="the server URL" />
        </div>
      ) : (
        <Callout tone="warn" title="No public address yet">The phone needs this server's address. Set the base URL in <Link className="set-link" to="/settings/mail">Mail</Link> (or put Moon-Pie online with a tunnel) first.</Callout>
      )}
      <div className="mp-row" style={{ gap: 8, flexWrap: 'wrap' }}>
        <span className="set-note">Topic</span> <CopyChip text={info.topic} label="the topic" />
        <Button size="sm" variant="ghost" icon={<RefreshCw size={13} />} loading={busy} data-testid="push-rotate" onClick={onRotate}>New topic</Button>
      </div>
      <p className="set-note">The topic name is the secret: anyone who knows it can read your alerts. A new topic stops the old one; subscribe again on the phone.</p>
      {!info.enabled && <p className="set-note" data-testid="push-off">Push is off: turn it on above and save, or the phone gets nothing.</p>}
    </div>
  );
}

export interface NotificationsViewProps {
  status: WatchdogStatus | undefined;
  bandwidth: BandwidthStatus | undefined;
  adminOnly: string | false;
  /** Results of "Send test", by channel. */
  results: Partial<Record<WatchdogTestChannel, string>>;
  testing: WatchdogTestChannel | null;
  onTest: (c: WatchdogTestChannel) => void;
  push: WatchdogPushInfo | null;
  pushError: string | null;
  pushBusy: boolean;
  onShowPush: () => void;
  onRotatePush: () => void;
  /** The notifications settings have unsaved edits: a test would use the saved ones, so the tests wait. */
  unsaved?: boolean;
}

/** The section's cards, drawn from the settings draft (or any form context) and the watchdog status. */
export function NotificationsView({ status, bandwidth, adminOnly, results, testing, onTest, push, pushError, pushBusy, onShowPush, onRotatePush, unsaved = false }: NotificationsViewProps) {
  const ch = (c: WatchdogChannelStatus['channel']) => status?.channels.find((x) => x.channel === c);
  const test = (c: WatchdogTestChannel) => <TestButton channel={c} adminOnly={adminOnly} result={results[c]} busy={testing === c} onTest={onTest} unsaved={unsaved} />;
  return (
    <div className="set-stack" data-testid="notifications-section">
      <SetCard
        icon={<Siren size={18} />} title="Health watchdog"
        description={<>Checks the public address, the tunnel, the internet line, model loads, jobs, the database and certificates on a schedule, and opens an incident when one fails. See them on <Link className="set-link" to="/incidents">Incidents</Link>.</>}
        actions={status && <Badge tone={status.open_incidents > 0 ? 'danger' : 'ok'} data-testid="notifications-open">{status.open_incidents === 1 ? '1 open incident' : `${status.open_incidents} open incidents`}</Badge>}
      >
        <SchemaFields path={['watchdog']} only={['enabled', 'interval_s', 'excerpt_lines']} />
      </SetCard>

      <SetCard icon={<BellRing size={18} />} title="When to notify" description="Which alerts leave the web UI, follow-ups and reminders. Each channel below can ask for more severe alerts only.">
        <SchemaFields path={['watchdog', 'notify']} only={['min_severity', 'send_resolved', 'repeat_min', 'max_per_hour']} />
      </SetCard>

      <SetCard icon={<Moon size={18} />} title="Quiet hours and daily digest" description={status?.quiet_now ? 'Quiet hours are on now: notifications are held and go out together when they end.' : 'Hold notifications at night, and get one summary a day.'}>
        <SchemaFields path={['watchdog', 'notify', 'quiet_hours']} />
        <SchemaFields path={['watchdog', 'notify', 'digest']} />
      </SetCard>

      {unsaved && <SaveFirstNote what="Send test" />}

      <SetCard icon={<Globe size={18} />} title="This browser" description="Every page of Moon-Pie shows a toast when an alert fires. These notifications also reach you while the tab is in the background." actions={test('web')}>
        <BrowserAlertsSwitch />
      </SetCard>

      <SetCard icon={<Mail size={18} />} title="Email" description={<>Sent through outgoing mail (<Link className="set-link" to="/settings/mail">Mail</Link>). With no address listed, every owner's verified recovery email gets it.</>} actions={test('email')}>
        <ChannelState channel={ch('email')} extra={<p style={{ margin: '6px 0 0' }}>Set it up in <Link className="set-link" data-testid="email-mail-link" to="/settings/mail">Mail</Link>, then send a test.</p>} />
        <SchemaFields path={['watchdog', 'notify', 'email']} />
      </SetCard>

      <SetCard icon={<Webhook size={18} />} title="Webhooks" description="POST each alert to a URL: Moon-Pie's own JSON, Slack or Discord incoming webhooks, or an ntfy topic URL." actions={test('webhook')}>
        <ChannelState channel={ch('webhook')} />
        <SchemaFields path={['watchdog', 'notify']} only={['webhooks']} />
      </SetCard>

      <SetCard icon={<MessageCircle size={18} />} title="Chats" description={<>Owners' linked chats (Telegram, Discord, Slack, Matrix) that have notifications on. Link a chat in <Link className="set-link" to="/settings/channels">Channels</Link>.</>} actions={test('chat')}>
        <ChannelState channel={ch('chat')} />
        <SchemaFields path={['watchdog', 'notify', 'chat']} />
      </SetCard>

      <SetCard icon={<MonitorSmartphone size={18} />} title="Desktop app" description="Moon-Pie desktop apps connected to this server show alerts as system notifications." actions={test('desktop')}>
        <ChannelState channel={ch('desktop')} />
        <SchemaFields path={['watchdog', 'notify', 'desktop']} />
      </SetCard>

      <SetCard icon={<Smartphone size={18} />} title="Phone push" description="A private push topic this server serves itself, for the free ntfy app. No account anywhere." actions={test('push')}>
        <ChannelState channel={ch('push')} />
        <SchemaFields path={['watchdog', 'notify', 'push']} />
        {push ? <PushSetupView info={push} busy={pushBusy} onRotate={onRotatePush} /> : (
          <span><Button size="sm" icon={<Smartphone size={13} />} loading={pushBusy} disabled={!!adminOnly} data-testid="push-show" onClick={onShowPush}>Show phone setup</Button></span>
        )}
        {pushError && <Callout tone="danger" title="The phone setup did not load">{pushError}</Callout>}
      </SetCard>

      <SetCard icon={<Gauge size={18} />} title="Thresholds" description="When a check counts as failing. The rest of each check's settings are in the next card.">
        {THRESHOLDS.map(([group, keys, title]) => (
          <div key={group} className="set-stack" style={{ gap: 6 }} data-testid={`thresholds-${group}`}>
            <h4 className="set-note"><strong>{title}</strong></h4>
            <SchemaFields path={['watchdog', group]} only={keys} />
          </div>
        ))}
      </SetCard>

      <SetCard icon={<SlidersHorizontal size={18} />} title="More check settings" description="Per-check severity, permanent mutes, and the rest of each probe.">
        <SchemaFields path={['watchdog', 'notify']} only={['severity', 'muted']} />
        {MORE_GROUPS.map(([group, title]) => (
          <div key={group} className="set-stack" style={{ gap: 6 }}>
            <h4 className="set-note"><strong>{title}</strong></h4>
            <SchemaFields path={['watchdog', group]} omit={THRESHOLDS.find(([g]) => g === group)?.[1] ?? []} />
          </div>
        ))}
      </SetCard>

      <SetCard
        icon={<HardDriveDownload size={18} />} title="Download guard" id="notifications-download-guard"
        description="Moon-Pie's own model downloads share one speed cap, so they never fill the line and cut off the tunnel. Other programs on the machine are not limited; the Network check names them when the line is full."
        actions={<Link className="mp-btn mp-btn--sm" data-testid="download-guard-link" to="/settings/models?tab=installed&setting=settings.models.download_max_mb_s">Change the cap</Link>}
      >
        {bandwidth ? (
          <p className="set-note" data-testid="bandwidth-now">
            {bandwidth.limit_bps > 0 ? <>Cap <strong>{mbps(bandwidth.limit_bps)}</strong></> : <strong>No cap</strong>}, at most <strong>{bandwidth.max_connections}</strong> {bandwidth.max_connections === 1 ? 'connection' : 'connections'}. Now: {mbps(bandwidth.current_bps)} over {bandwidth.active} {bandwidth.active === 1 ? 'download' : 'downloads'}.
          </p>
        ) : <Skeleton height={20} radius={8} />}
      </SetCard>

      {status?.last_run_at != null && <p className="set-note">Last checked {spanText(Date.now() / 1000 - status.last_run_at)} ago.</p>}
    </div>
  );
}

/** "New topic" for phone push: asks first, since every subscribed phone stops getting alerts. True when rotated. */
export async function rotatePush(confirm: ConfirmFn, rotate: () => Promise<void>): Promise<boolean> {
  const yes = await confirm({ title: 'Make a new push topic?', description: 'The old topic stops at once: every phone subscribed to it gets no more alerts until it subscribes to the new one.', confirmLabel: 'New topic', danger: true });
  if (yes) await rotate();
  return yes;
}

function Inner() {
  const status = useQuery('watchdog-status', (signal) => api.watchdog.status({ signal }), { refreshMs: 30_000 });
  const bandwidth = useQuery('watchdog-bandwidth', (signal) => api.watchdog.bandwidth({ signal }), { refreshMs: 10_000 });
  const [results, setResults] = useState<Partial<Record<WatchdogTestChannel, string>>>({});
  const [testing, setTesting] = useState<WatchdogTestChannel | null>(null);
  const [push, setPush] = useState<WatchdogPushInfo | null>(null);
  const [pushError, setPushError] = useState<string | null>(null);
  const [pushBusy, setPushBusy] = useState(false);
  const { dirtySections } = useSettingsDraft();
  const confirm = useConfirm();

  const onTest = async (c: WatchdogTestChannel): Promise<void> => {
    setTesting(c);
    try {
      const r = await api.watchdog.test(c);
      setResults((cur) => ({ ...cur, [c]: r.results[c] ?? Object.values(r.results)[0] ?? 'nothing was sent' }));
      invalidateQueries((k) => k === 'watchdog-status');
    } catch (e) {
      setResults((cur) => ({ ...cur, [c]: `failed: ${said(e, 'the test did not run')}` }));
    } finally {
      setTesting(null);
    }
  };
  const loadPush = async (rotate: boolean): Promise<void> => {
    setPushBusy(true);
    setPushError(null);
    try {
      setPush(rotate ? await api.watchdog.rotatePush() : await api.watchdog.push());
    } catch (e) {
      setPushError(said(e, 'Try again.'));
    } finally {
      setPushBusy(false);
    }
  };

  return (
    <NotificationsView
      status={status.data} bandwidth={bandwidth.data} adminOnly={false} results={results} testing={testing} onTest={(c) => void onTest(c)}
      push={push} pushError={pushError} pushBusy={pushBusy} onShowPush={() => void loadPush(false)} onRotatePush={() => void rotatePush(confirm, () => loadPush(true))}
      unsaved={dirtySections.has('notifications')}
    />
  );
}

/** Settings → Notifications: the `watchdog` section of config.json. Owner only, like the config itself. */
export default function NotificationsSection() {
  return <ConfigGate><Inner /></ConfigGate>;
}

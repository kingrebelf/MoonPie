import { useState, type ReactNode } from 'react';
import { motion } from 'motion/react';
import { Cloud, ExternalLink, FileKey2, Info, Play, Power, Square, Zap } from 'lucide-react';
import { Badge, Button, Callout, Checkbox, ConfirmDialog, EmptyState, ErrorCrumbs, IconTunnel, Skeleton, StatusPill, TunnelWormhole, formatRelativeTime, useToast } from '@moonpie/ui';
import { ApiError, api, setQueryData, useQuery, type TunnelStatus } from '../../../api';
import { SchemaFields } from '../SchemaForm';
import { ConfigGate, CopyChip, SetCard } from '../shared';
import { LOCKOUT_TEXT, viaTunnel } from '../tunnel-lockout';
import { SettingTip } from '../../../components/SettingHelp';
import { SettingsLink } from '../../../components/SettingsLink';

type View = 'off' | 'no-token' | 'quick' | 'starting' | 'online' | 'trouble';

function viewOf(t: TunnelStatus): View {
  const s = t.service;
  if (!s || s.state === 'stopped') return t.quick ? 'quick' : t.token_present ? 'off' : 'no-token';
  if (s.state === 'running' && s.healthy) return 'online';
  if (s.state === 'starting' || (s.state === 'running' && !s.healthy)) return 'starting';
  return 'trouble';
}

const TEXT: Record<View, { title: string; body: ReactNode }> = {
  off: { title: 'The tunnel is off', body: 'This server can only be reached on its own machine and network. Start the tunnel to serve it through Cloudflare.' },
  'no-token': { title: 'No tunnel is set up', body: 'This server can only be reached on its own machine and network. That is a fine way to run it. To reach it from elsewhere, add a Cloudflare tunnel token.' },
  quick: { title: 'A quick tunnel is up', body: 'People outside your network reach this server at the trycloudflare.com address below. It changes every time the quick tunnel restarts.' },
  starting: { title: 'Opening the tunnel…', body: 'cloudflared is connecting to the Cloudflare edge.' },
  online: { title: 'The tunnel is up', body: 'Public hostnames are served through Cloudflare.' },
  trouble: { title: 'The tunnel has a problem', body: <>cloudflared stopped or cannot connect. It is restarted automatically; <SettingsLink section="services" /> has its log file.</> },
};

export default function TunnelSection() {
  const toast = useToast();
  const [confirmStop, setConfirmStop] = useState(false);
  const [understood, setUnderstood] = useState(false);
  const [busy, setBusy] = useState(false);
  const q = useQuery('tunnel', (signal) => api.tunnel.status({ signal }), { refreshMs: 4000 });
  const t = q.data;
  const up = !!t && viewOf(t) === 'online';
  const quick = t?.quick ?? null;
  const routes = useQuery('tunnel-routes', (signal) => api.tunnel.routes({ signal }), { enabled: up, refreshMs: 15_000 });

  if (q.error && !t) return <EmptyState illustration={<ErrorCrumbs />} title="The tunnel status did not load" description={q.error.message} action={<Button onClick={() => void q.refetch()}>Try again</Button>} />;
  if (!t) return <div className="set-stack"><Skeleton height={260} radius={24} /><Skeleton height={240} radius={20} /></div>;

  const run = async (what: 'start' | 'stop') => {
    setBusy(true);
    try {
      setQueryData('tunnel', await api.tunnel[what]());
      toast.ok(what === 'start' ? 'Tunnel starting' : 'Tunnel stopped');
    } catch (e) {
      toast.error(what === 'start' ? 'The tunnel did not start' : 'The tunnel did not stop', e instanceof ApiError ? e.message : undefined);
    } finally {
      setBusy(false);
    }
  };
  const view = viewOf(t);
  const text = TEXT[view];
  const running = view === 'online' || view === 'starting' || view === 'trouble';
  const ingress = up ? (routes.data?.ingress ?? []) : [];
  const throughTunnel = viaTunnel(ingress);

  return (
    <div className="set-stack">
      <section className="set-tunnel" data-state={view === 'online' || view === 'quick' ? 'online' : view === 'starting' ? 'starting' : view === 'trouble' ? 'error' : 'off'} data-testid="tunnel-state" data-view={view} aria-live="polite">
        <div className="set-tunnel__art">
          <TunnelWormhole animated={view === 'online' || view === 'quick' || view === 'starting'} />
          {view === 'starting' && <span className="set-tunnel__scan" aria-hidden />}
        </div>
        <div className="set-tunnel__body">
          <div className="mp-row mp-row--wrap">
            <StatusPill status={view === 'online' || view === 'quick' ? 'online' : view === 'starting' ? 'starting' : view === 'trouble' ? 'failed' : 'off'} label={view === 'online' ? 'Online' : view === 'quick' ? 'Quick tunnel' : view === 'starting' ? 'Starting' : view === 'trouble' ? (t.service?.state ?? 'Problem') : 'Off'} />
            {view === 'online' && <Badge tone="ok" outline icon={<Cloud size={12} />}>{t.connections === null ? 'Edge connections: —' : `${t.connections} edge connection${t.connections === 1 ? '' : 's'}`}</Badge>}
            {view === 'online' && t.service?.started_at && <span className="mp-muted set-tunnel__since">Up since {formatRelativeTime(t.service.started_at * 1000)}</span>}
            {t.service && t.service.restarts > 0 && <Badge tone="warn">{t.service.restarts} restart{t.service.restarts === 1 ? '' : 's'}</Badge>}
          </div>
          <motion.h3 key={view} className="set-tunnel__title" initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }}>{text.title}</motion.h3>
          <p className="set-tunnel__msg">{text.body}</p>
          {!(view === 'quick' && !t.token_present) && <div className="mp-row mp-row--wrap set-tunnel__actions">
            <span className="set-tunnel__help">
              <SettingTip path={running ? 'ui.tunnel.stop' : 'ui.tunnel.start'} label={running ? 'Stop tunnel' : 'Start tunnel'} />
              <span className="mp-muted">Token</span><SettingTip path="ui.tunnel.token" label="Tunnel token" />
            </span>
            {running ? (
              <Button variant="danger" size="lg" data-testid="tunnel-stop" icon={<Square size={15} />} loading={busy} onClick={() => setConfirmStop(true)}>Stop tunnel</Button>
            ) : (
              <Button variant="primary" size="lg" data-testid="tunnel-start" icon={<Play size={16} />} loading={busy} disabled={!t.token_present} title={t.token_present ? undefined : 'Add the tunnel token first (see below).'} onClick={() => void run('start')}>Start tunnel</Button>
            )}
          </div>}
        </div>
      </section>

      {quick && (
        <SetCard icon={<Zap size={18} />} title={<>Quick tunnel address<SettingTip path="ui.tunnel.quick" label="Quick tunnel address" /></>} description="A Cloudflare quick tunnel runs beside this server. Give people this address to reach it from anywhere.">
          <div className="mp-row mp-row--wrap" data-testid="tunnel-quick">
            <CopyChip text={quick.url} label="the public address" />
            <Button size="sm" variant="ghost" icon={<ExternalLink size={14} />} onClick={() => window.open(quick.url, '_blank', 'noopener,noreferrer')}>Open</Button>
            <Badge tone="ok" outline icon={<Cloud size={12} />}>{quick.connections === null ? 'Edge connections: —' : `${quick.connections} edge connection${quick.connections === 1 ? '' : 's'}`}</Badge>
          </div>
          <p className="mp-muted" style={{ margin: '12px 0 0' }}>
            It forwards to <code>{quick.target ?? '—'}</code> on this machine. The address is new every time the quick tunnel or the machine restarts, so check here and share it again after a restart. For an address that never changes, use a tunnel with your own domain, or Tailscale (see <SettingsLink section="network" />).
          </p>
        </SetCard>
      )}

      {!t.token_present && !quick && (
        <SetCard icon={<FileKey2 size={18} />} title="How to set one up" description="The token is a secret, so it is put on the server by hand, never through this page.">
          <ol className="set-steps">
            <li>In the Cloudflare Zero Trust dashboard, create a tunnel and copy its token.</li>
            <li>On the server, save the token as a file named <code>tunnel-token</code> in the <code>secrets</code> folder of the data directory, readable only by the Moon-Pie user:<CopyChip text="install -m 600 /dev/stdin ~/moonpie-data/secrets/tunnel-token" label="the command" /></li>
            <li>In the Cloudflare dashboard, point each public hostname at a local listener (see Listeners). Use a <code>public-api</code> listener for anything on the open internet.</li>
            <li>Come back here and start the tunnel.</li>
          </ol>
        </SetCard>
      )}

      <SetCard icon={<IconTunnel size={18} />} title={<>Public hostnames<SettingTip path="ui.tunnel.routes" label="Public hostnames" /></>} description="The ingress rules cloudflared reports: each hostname and the local address it reaches.">
        {!up ? <p className="set-note" data-testid="tunnel-routes-empty">Shown while the tunnel is up. cloudflared reports them; they are not stored on this server.</p>
          : routes.error && !routes.data ? <p className="set-note">{routes.error.message}</p>
          : !routes.data ? <Skeleton height={60} radius={12} />
          : !routes.data.available ? <p className="set-note">cloudflared has not reported its routes yet. Its metrics port may still be starting.</p>
          : ingress.length === 0 ? <p className="set-note">This tunnel has no public hostname yet. Add one in the Cloudflare dashboard.</p> : (
            <ul className="set-routes">
              {ingress.map((r, i) => (
                <li key={`${r.hostname ?? 'catch-all'}-${i}`} className="set-route" data-up={r.hostname ? true : undefined}>
                  <div className="set-route__host">{r.hostname ? <CopyChip text={`https://${r.hostname}${r.path ?? ''}`} /> : <span className="mp-muted">Everything else</span>}</div>
                  <span className="set-route__flow" aria-hidden><i /><i /><i /></span>
                  <div className="set-route__target"><span className="mp-mono">{r.service ?? '—'}</span></div>
                </li>
              ))}
            </ul>
          )}
        <Callout tone="info" icon={<Info size={17} aria-hidden />} title="Routing lives in your Cloudflare account">
          Which hostname goes to which local port is set in the Cloudflare Zero Trust dashboard (the tunnel is token-managed), not on this machine. Moon-Pie starts and stops the connector and binds the ports those routes point at.
        </Callout>
      </SetCard>

      <ConfigGate>
        <SetCard icon={<Power size={18} />} title="Start-up" description="What happens to the tunnel when the server starts, and where cloudflared is.">
          <SchemaFields path={['settings', 'tunnel']} help={{ enabled: 'Start the tunnel with the server. Off: it stays down after a restart until someone starts it here.', binary: 'The cloudflared program: a name on the PATH or a full path.' }} />
        </SetCard>
      </ConfigGate>

      <ConfirmDialog
        open={confirmStop} onClose={() => { setConfirmStop(false); setUnderstood(false); }} danger title="Stop the tunnel?" confirmLabel="Stop tunnel"
        description="Every public hostname goes dark at once. Clients outside your network lose their connection, including running streams."
        confirmDisabled={throughTunnel && !understood}
        onConfirm={async () => { await run('stop'); setUnderstood(false); }}
      >
        {throughTunnel && (
          <div className="set-stack" style={{ gap: 10 }} data-testid="tunnel-lockout">
            <Callout tone="danger" title="This page goes too">{LOCKOUT_TEXT}</Callout>
            <Checkbox checked={understood} onChange={setUnderstood} label="I can reach the server another way" />
          </div>
        )}
      </ConfirmDialog>
    </div>
  );
}

import { useMemo, useState, type ReactNode } from 'react';
import { AlertTriangle, CheckCircle2, CircleSlash, Fingerprint, Globe, Lock, RefreshCw, Router, Stethoscope, XCircle } from 'lucide-react';
import { Badge, Button, Callout, Skeleton, Tabs } from '@moonpie/ui';
import { CodeBlock } from '@moonpie/ui/markdown';
import { caddyConfig, cloudflaredConfig, ingressRoutes, nginxConfig, proxyDnsSteps, tailscaleCommands, type NetworkCheck } from '@moonpie/shared';
import { api, useQuery } from '../../../api';
import { AddressQr } from '../../../components/AddressQr';
import { SchemaFields } from '../SchemaForm';
import { ConfigGate, CopyChip, SetCard } from '../shared';
import { useSettingsDraft } from '../draft';
import SetupBriefCard from './SetupBriefCard';
import { useAuth } from '../../../app/auth';
import type { WhoAmI } from '@moonpie/shared';

/**
 * How the server sees this browser: the address that per-address limits, key allow-lists and the audit log use, and
 * whether it came from a trusted proxy's header. Behind a tunnel or proxy it should be your public address, not
 * 127.0.0.1; if it is, `settings.network.trusted_proxies` does not list the proxy.
 */
export function SeenAsCard({ client }: { client: NonNullable<WhoAmI['client']> }) {
  const local = client.ip === '127.0.0.1' || client.ip === '::1';
  return (
    <div className="set-seen-as" data-testid="network-seen-as">
      <span className="set-seen-as__icon" aria-hidden><Fingerprint size={22} /></span>
      <div>
        <div className="set-seen-as__ip"><code>{client.ip}</code>
          {client.forwarded ? <Badge size="sm" tone="ok" icon={<CheckCircle2 size={11} />}>via a trusted proxy</Badge> : <Badge size="sm" tone="neutral">direct connection</Badge>}
          {client.https && <Badge size="sm" tone="ok" icon={<Lock size={11} />}>HTTPS</Badge>}
        </div>
        <p className="set-note">
          {client.forwarded
            ? 'The tunnel or proxy told the server your address, and the server trusts it. Limits, key IP allow-lists and the audit log use this address.'
            : local
              ? 'You are on this machine, or a proxy here forwards without being trusted. If you came through a tunnel or proxy, every visitor looks like this: add the proxy to Trusted proxies below.'
              : 'You reach the server directly; no proxy is involved.'}
        </p>
      </div>
    </div>
  );
}

const MODE_TEXT: Record<string, string> = {
  local: 'This machine and your local network only.',
  cloudflare: 'A Cloudflare Tunnel managed on this machine (made by moonpie-setup network).',
  'cloudflare-token': 'A Cloudflare Tunnel run with a token; its routes are in the Cloudflare dashboard.',
  tailscale: 'Tailscale serve (your devices) or funnel (public).',
  'reverse-proxy': 'Your own Caddy or nginx with a Let\'s Encrypt certificate.',
};

const ICON: Record<NetworkCheck['status'], ReactNode> = {
  ok: <CheckCircle2 size={16} color="var(--mp-ok)" aria-label="ok" />,
  warn: <AlertTriangle size={16} color="var(--mp-warn)" aria-label="warning" />,
  fail: <XCircle size={16} color="var(--mp-danger)" aria-label="problem" />,
  skip: <CircleSlash size={16} aria-label="skipped" />,
};

/** Settings → Network: where Moon-Pie can be reached, the checks that say what is wrong, and ready configs. */
export default function NetworkSection() {
  const draft = useSettingsDraft();
  const [run, setRun] = useState(0);
  const q = useQuery(`system-network-${run}`, (signal) => api.system.network({ signal }));
  const report = q.data;
  const config = draft.server;
  const listeners = config?.listeners ?? [];
  const main = listeners.find((l) => l.profile === 'full') ?? listeners[0];
  const port = main?.port ?? 7700;
  const firstUrl = report?.public_urls[0] ?? config?.settings.network?.public_urls[0] ?? 'https://ai.example.com';
  const host = useMemo(() => { try { return new URL(firstUrl).hostname; } catch { return 'ai.example.com'; } }, [firstUrl]);
  const [tab, setTab] = useState('cloudflared');
  const lan = report?.local_urls.slice(1) ?? [];
  const configs: Record<string, { code: string; lang: string; note: string }> = {
    cloudflared: { code: cloudflaredConfig({ tunnel: '<tunnel id>', credentialsFile: '<data>/cloudflared/<tunnel id>.json', routes: ingressRoutes(host, listeners) }), lang: 'yaml', note: '`moonpie-setup network` writes this for you, creates the tunnel and the DNS records. For a token-run tunnel, enter the same rows as Public Hostnames in the dashboard.' },
    caddy: { code: caddyConfig([{ hostname: host, port }]), lang: 'text', note: 'sudo apt install caddy, put this in /etc/caddy/Caddyfile, sudo systemctl reload caddy. Caddy gets the certificate by itself.' },
    nginx: { code: nginxConfig(host, port), lang: 'nginx', note: 'With certbot for the Let\'s Encrypt certificate.' },
    tailscale: { code: [...tailscaleCommands(port, false), '# or, public on the internet:', ...tailscaleCommands(port, true)].join('\n'), lang: 'bash', note: 'Needs HTTPS certificates turned on for the tailnet (Tailscale admin console → DNS).' },
  };
  const current = configs[tab] ?? configs.cloudflared!;
  const seenAs = useAuth().whoami?.client;

  return (
    <div className="set-stack" data-testid="network-section">
      {seenAs && (
        <SetCard icon={<Fingerprint size={18} />} title="How the server sees you" description="The address your requests count under.">
          <SeenAsCard client={seenAs} />
        </SetCard>
      )}
      <SetCard icon={<Router size={18} />} title="Reach it now" description="These work without DNS or a tunnel.">
        {!report ? <Skeleton height={60} radius={12} /> : (
          <div className="mp-row mp-row--wrap" style={{ gap: 24, alignItems: 'flex-start' }}>
            <div className="set-stack" style={{ gap: 8 }}>
              {report.local_urls.map((url) => <CopyChip key={url} text={url} />)}
              {lan.length === 0 && <p className="set-note">Only this machine can connect. To use it from other computers at home, set the main listener's host to 0.0.0.0 (Listeners, or <code>moonpie-setup network</code>) and allow the port in the firewall.</p>}
              {lan.length > 0 && <p className="set-note">Firewall: <code>sudo ufw allow from 192.168.0.0/16 to any port {port} proto tcp</code></p>}
            </div>
            {lan[0] && <div><AddressQr text={lan[0]} label={`QR code for ${lan[0]}`} testId="network-lan-qr" /><p className="set-note" style={{ textAlign: 'center' }}>Open on a phone</p></div>}
          </div>
        )}
      </SetCard>

      <SetCard
        icon={<Stethoscope size={18} />}
        title="Checks"
        description="DNS of every public address, the public IP, the tunnel, TLS, and Moon-Pie's /health through each address."
        actions={<Button size="sm" variant="ghost" icon={<RefreshCw size={14} />} loading={q.loading} onClick={() => setRun((n) => n + 1)} data-testid="network-recheck">Check again</Button>}
      >
        {q.error && !report ? <Callout tone="danger" title="The checks did not run">{q.error.message}</Callout>
          : !report ? <Skeleton height={160} radius={12} /> : (
            <>
              <div data-testid="network-summary"><Callout tone={report.ok ? 'ok' : 'warn'} title={report.ok ? 'All good' : 'Something needs attention'}>{report.summary}</Callout></div>
              <ul className="set-stack" style={{ listStyle: 'none', padding: 0, gap: 10 }} data-testid="network-checks">
                {report.checks.map((check, i) => (
                  <li key={`${check.id}-${check.target ?? ''}-${i}`} data-status={check.status} style={{ display: 'grid', gridTemplateColumns: '20px 1fr', gap: 8 }}>
                    <span style={{ paddingTop: 2 }}>{ICON[check.status]}</span>
                    <div>
                      <b>{check.title}</b> <span className="mp-muted">{check.detail}</span>
                      {check.status !== 'ok' && check.fix && <p className="set-note" style={{ margin: '4px 0 0' }}>→ {check.fix}</p>}
                    </div>
                  </li>
                ))}
              </ul>
              <p className="set-note">Mode: <Badge size="sm">{report.mode}</Badge> {MODE_TEXT[report.mode]}{report.public_ip ? ` Public address: ${report.public_ip}.` : ''}</p>
            </>
          )}
      </SetCard>

      <ConfigGate>
        <SetCard icon={<Globe size={18} />} title="How it is published" description="Tell the checks which way you chose and which addresses people use. Saving changes nothing else.">
          <SchemaFields path={['settings', 'network']} help={{ mode: 'local, cloudflare (made by moonpie-setup network), cloudflare-token, tailscale or reverse-proxy.', public_urls: 'For example https://ai.example.com.', trusted_proxies: 'tunnel = our own cloudflared; add 127.0.0.1 and ::1 for Caddy, nginx or tailscale serve on this machine.' }} />
        </SetCard>
      </ConfigGate>

      <SetCard icon={<Globe size={18} />} title="Make it reachable from the internet" description={<>The easiest way is on the server: <code>moonpie-setup network</code>. It installs what is needed, logs in to Cloudflare, writes the files below and runs these checks. docs/NETWORK.md explains every option.</>}>
        <Tabs aria-label="Config" value={tab} onChange={setTab} tabs={[{ id: 'cloudflared', label: 'Cloudflare Tunnel' }, { id: 'tailscale', label: 'Tailscale' }, { id: 'caddy', label: 'Caddy' }, { id: 'nginx', label: 'nginx' }]} />
        <p className="set-note">{current.note}</p>
        <CodeBlock code={current.code} language={current.lang} wrap />
        {(tab === 'caddy' || tab === 'nginx') && (
          <ul className="set-steps">{proxyDnsSteps(host, report?.public_ip ?? null, report?.local_urls[1] ? new URL(report.local_urls[1]).hostname : null).map((line) => <li key={line}>{line}</li>)}</ul>
        )}
      </SetCard>

      <SetupBriefCard />
    </div>
  );
}

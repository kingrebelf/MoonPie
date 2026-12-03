import { BookOpen, Download, HardDrive, Link2, RefreshCw, Scale, Server } from 'lucide-react';
import { Link } from 'react-router';
import { Badge, Button, DescriptionList, EmptyState, ErrorCrumbs, HeroOrbit, Logo, LogoArt, Skeleton, StatusPill, Wordmark, formatDateTime, formatSeconds } from '@moonpie/ui';
import { api, useQuery } from '../../../api';
import { useAuth } from '../../../app/auth';
import { CopyChip, SetCard } from '../shared';

/** `GET /api/system` (`monitor:read`) and, for the owner, `GET /api/system/update-check` (`admin`). */
export default function AboutSection() {
  const { has } = useAuth();
  const admin = has('admin');
  const q = useQuery('system', (signal) => api.system.info({ signal }), { refreshMs: 30_000 });
  const upd = useQuery('system-update', (signal) => api.system.updateCheck({ signal }), { enabled: admin });
  const s = q.data;
  if (q.error && !s) return <EmptyState illustration={<ErrorCrumbs />} title="System information did not load" description={q.error.message} action={<Button onClick={() => void q.refetch()}>Try again</Button>} />;
  if (!s) return <div className="set-stack"><Skeleton height={230} radius={24} /><Skeleton height={260} radius={20} /></div>;

  const origin = window.location.origin;
  const api_ = s.listeners.filter((l) => l.profile === 'public-api');
  return (
    <div className="set-stack">
      <section className="set-brand">
        <div className="set-brand__art" aria-hidden><HeroOrbit /></div>
        <div className="set-brand__body">
          <div className="set-brand__mark"><LogoArt size={96} /></div>
          <Wordmark size={34} withMark={false} tagline="Your own slice of AI, baked at home." />
          <div className="mp-row mp-row--wrap set-brand__chips">
            <Badge tone="gold" data-testid="about-version">Version {s.version}</Badge>
            {s.build && <Badge className="mp-mono" data-testid="about-build" title={`Built from commit ${s.build.commit}`}>{s.build.commit}</Badge>}
            <Badge className="mp-mono">Node {s.node.replace(/^v/, '')}</Badge>
            <Badge tone="ok" dot pulse>Up {formatSeconds(s.uptime_s)}</Badge>
          </div>
          <div className="mp-row mp-row--wrap">
            <Link to="/docs" className="mp-btn mp-btn--sm"><BookOpen size={14} /> API docs</Link>
            <Link to="/downloads" className="mp-btn mp-btn--sm"><Download size={14} /> Desktop app</Link>
          </div>
        </div>
      </section>

      <div className="grid grid--2">
        <SetCard icon={<Server size={18} />} title="This server" description="What the running process reports about itself.">
          <DescriptionList
            items={[
              ['Version', s.version],
              ...(s.build ? [['Build', `${s.build.commit} · ${formatDateTime(s.build.committed_at * 1000)}`] as [string, string]] : []),
              ['Started', `${formatDateTime(s.started_at * 1000)} (up ${formatSeconds(s.uptime_s)})`],
              ['Runtime', `Node ${s.node.replace(/^v/, '')}`],
              ['Database schema', `version ${s.schema_version}`],
              ['First-run setup', s.setup_complete ? 'Complete' : 'Not finished'],
              ['Data directory', <CopyChip key="d" text={s.home} />],
            ]}
          />
          <p className="set-note"><HardDrive size={13} aria-hidden /> The data directory holds config.json, the database, logs and the secrets folder. GPUs, CPU, memory and disks are on the <Link className="set-link" to="/monitor">monitor</Link>.</p>
        </SetCard>

        <SetCard icon={<RefreshCw size={18} />} title="Updates" description="Moon-Pie never updates itself and never phones home.">
          <div className="set-update">
            <Logo size={54} />
            <div className="set-update__text">
              <div className="set-update__ver">Running <strong>{upd.data?.current ?? s.version}</strong></div>
              <div className="set-update__state" data-testid="update-state">
                {!admin ? <span className="mp-muted">Update information is for the owner.</span>
                  : upd.error ? <span className="set-bad">{upd.error.message}</span>
                  : !upd.data ? <span className="mp-muted">Asking the server…</span>
                  : upd.data.checked && upd.data.latest ? (upd.data.latest === upd.data.current ? <span>This is the newest version the installer knows of.</span> : <Badge tone="gold">Version {upd.data.latest} is available</Badge>)
                  : <span className="mp-muted">Latest version: unknown. The server does not call out to check; the installer does the check and the update when you run it.</span>}
              </div>
            </div>
          </div>
        </SetCard>
      </div>

      <SetCard icon={<Link2 size={18} />} title="Where clients connect" description="The addresses this server is bound to. The API keys page has ready-made snippets." actions={has('keys:manage') ? <Link to="/keys" className="mp-btn mp-btn--sm">API keys</Link> : undefined}>
        <div className="set-endpoints">
          <div className="set-endpoint"><span>This page <Badge size="sm" className="mp-mono">full</Badge></span><CopyChip text={`${origin}/v1`} /></div>
          {s.listeners.map((l) => (
            <div key={`${l.host}:${l.port}`} className="set-endpoint">
              <span>{l.name} <Badge size="sm" className="mp-mono">{l.profile}</Badge> <StatusPill size="sm" status="live" label="Bound" /></span>
              <CopyChip text={`http://${l.host}:${l.port}${l.profile === 'full' || l.profile === 'public-api' ? '/v1' : ''}`} />
            </div>
          ))}
        </div>
        {api_.length === 0 && <p className="set-note">No <code>public-api</code> listener is bound. Add one under Listeners before putting this server on the internet: it serves only /v1 and /health.</p>}
      </SetCard>

      <SetCard icon={<Scale size={18} />} title="Model licences" description="Each model keeps its own licence. Moon-Pie does not change them; check the upstream text before commercial use." actions={<Link to="/docs" className="mp-btn mp-btn--sm">Open the docs</Link>}>
        <p className="set-note">The server has no record of licences, so they are not listed here. The API docs carry a table with the licence and source of every model Moon-Pie ships workers for.</p>
      </SetCard>
    </div>
  );
}

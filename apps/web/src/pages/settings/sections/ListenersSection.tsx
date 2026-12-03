import { AlertTriangle, FolderOpen, Link2, Radio } from 'lucide-react';
import { Badge, Callout, StatusPill } from '@moonpie/ui';
import { api, useQuery, type Config } from '../../../api';
import { useSettingsDraft } from '../draft';
import { RestartBadge, SchemaField, SchemaFields } from '../SchemaForm';
import { ConfigGate, SetCard } from '../shared';
import { SettingTip } from '../../../components/SettingHelp';

const PROFILES: { name: string; tone: 'accent' | 'info' | 'gold'; serves: string }[] = [
  { name: 'full', tone: 'accent', serves: 'Web UI, admin API and every /v1 API. Keep it on loopback or your own network.' },
  { name: 'public-ui', tone: 'accent', serves: 'The web UI for your users without admin pages (no settings, users, backups, logs or model files). For a public UI hostname.' },
  { name: 'public-api', tone: 'info', serves: 'Only /v1/* and /health. No UI, no admin. The one to put on the internet.' },
  { name: 'studio:<kind>', tone: 'gold', serves: 'One studio page at / with its docs and the legacy routes of that service (images, 3d, sound or video).' },
];
const isWide = (host: string) => host === '0.0.0.0' || host === '::' || host === '[::]' || host === '*';

function Inner() {
  const { draft } = useSettingsDraft();
  const sys = useQuery('system', (signal) => api.system.info({ signal }));
  if (!draft) return null;
  const listeners: Config['listeners'] = draft.listeners;
  const wide = listeners.filter((l) => isWide(l.host));
  const bound = sys.data?.listeners ?? [];
  return (
    <div className="set-stack">
      {wide.length > 0 && (
        <Callout tone="danger" icon={<AlertTriangle size={17} aria-hidden />} title={`${wide.length === 1 ? 'A listener is' : `${wide.length} listeners are`} open to every network`}>
          {wide.map((l) => `${l.name} (${l.host}:${l.port}, ${l.profile})`).join(', ')}. Anyone who can reach this machine can connect. Bind 127.0.0.1 and use the tunnel, or put a firewall in front of it.
        </Callout>
      )}

      <SetCard icon={<Radio size={18} />} title="Listeners" description="One server process, several sockets. Each has a profile that decides what it serves." actions={<RestartBadge section="listeners" />}>
        <SchemaField path={['listeners']} label="Sockets to bind" />
        <div className="set-bound">
          <span className="mp-eyebrow">Bound right now</span>
          {sys.error && !sys.data ? <p className="set-note">{sys.error.message}</p> : bound.length === 0 ? <p className="set-note">{sys.data ? 'The server reports no listeners.' : 'Asking the server…'}</p> : (
            <ul className="set-bound__list" data-testid="bound-listeners">
              {bound.map((l) => {
                const wanted = listeners.some((x) => x.name === l.name && x.host === l.host && x.port === l.port && x.profile === l.profile);
                return (
                  <li key={`${l.host}:${l.port}`}>
                    <StatusPill size="sm" status="live" label={l.name} />
                    <span className="mp-mono">{l.host}:{l.port}</span>
                    <Badge size="sm" className="mp-mono">{l.profile}</Badge>
                    {!wanted && <Badge size="sm" tone="warn">differs from the saved list until a restart</Badge>}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
        <div className="set-legend">
          {PROFILES.map((p) => (
            <div key={p.name} className="set-legend__item">
              <Badge tone={p.tone} className="mp-mono">{p.name}</Badge>
              <span>{p.serves}<SettingTip path={`ui.listeners.profiles.${p.name.startsWith('studio') ? 'studio' : p.name}`} label={`The ${p.name} profile`} /></span>
            </div>
          ))}
        </div>
      </SetCard>

      <SetCard icon={<Link2 size={18} />} title="Host names" description="What a Host header maps to. Useful when one listener sits behind several public names." actions={<RestartBadge section="hosts" />}>
        <SchemaField path={['hosts']} label="Host name to profile" />
      </SetCard>

      <SetCard icon={<FolderOpen size={18} />} title="Web folder" description="Where the server finds this web UI and the desktop app builds it publishes on the Desktop app page." actions={<RestartBadge section="web" />}>
        <SchemaFields path={['web']} help={{ dir: 'Folder of the built web UI, served on `full` listeners. Not set = no UI is served.' }} />
      </SetCard>
    </div>
  );
}

export default function ListenersSection() {
  return <ConfigGate><Inner /></ConfigGate>;
}

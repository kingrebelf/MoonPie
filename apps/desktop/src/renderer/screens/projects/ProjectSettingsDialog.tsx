/**
 * Project settings: name, description, the network its agent commands get, the API keys it is shared with, and
 * the MCP servers its server sessions start. Secret values (MCP env and headers) read back as `***`; sending
 * `***` back keeps the stored value, so they can be left as they are.
 */
import { useEffect, useState } from 'react';
import { Globe, Lock, Plug, Plus, Server, Share2, Trash2, Wifi, WifiOff } from 'lucide-react';
import { Badge, Button, Callout, ChipInput, Dialog, Field, IconButton, Input, Segmented, Select, Spinner, Switch, Textarea } from '@moonpie/ui';
import { draftsToServers, fromDraft, toDraft, type McpDraft } from '../../../shared/mcp-draft';
import type { ProjectPatch, ServerProjectDetail } from '../../../shared/server-projects-api';
import type { ProjectsResult } from '../../../shared/types';
import { call, errorMessage } from '../../lib/ipc';
import { useApp } from '../../lib/store';
import { useAsync } from '../../components/common';

type Net = 'none' | 'egress' | 'host';
export const NETWORK_INFO: Record<Net, { label: string; hint: string }> = {
  none: { label: 'No network', hint: 'Commands run by agents cannot reach any network.' },
  egress: { label: 'Outbound web only', hint: 'Public web addresses through the server’s guarded proxy. Nothing on the server or your local network.' },
  host: { label: 'Host network', hint: 'The server’s own network, services on the server included. Only when the owner allows it.' },
};
export const NETWORK_ICON: Record<Net, typeof Globe> = { none: WifiOff, egress: Globe, host: Wifi };
const KEY_ID = /^[A-Za-z0-9_-]{1,64}$/;

export function ProjectSettingsDialog({ serverId, projectId, info, onClose, onSaved }: { serverId: string; projectId: string | null; info: ProjectsResult['info'] | undefined; onClose: () => void; onSaved: (p: ServerProjectDetail) => void }) {
  const toast = useApp((s) => s.toast);
  const detail = useAsync(async () => (projectId ? call('projects.get', { serverId, projectId }) : null), [serverId, projectId]);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [network, setNetwork] = useState<Net>('egress');
  const [shared, setShared] = useState<string[]>([]);
  const [mcp, setMcp] = useState<McpDraft[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const p = detail.data;

  useEffect(() => {
    if (!p) return;
    setName(p.name);
    setDescription(p.description);
    setNetwork(p.network);
    setShared(p.shared_with);
    setMcp(p.mcp_servers.map(toDraft));
    setError(null);
  }, [p]);

  const modes = (info?.networkModes?.length ? info.networkModes : (['none', 'egress'] as Net[])).slice();
  if (!modes.includes(network)) modes.unshift(network);

  const save = async () => {
    if (!p || !projectId) return;
    const parsed = draftsToServers(mcp);
    if ('error' in parsed) return setError(parsed.error);
    const servers = parsed.servers;
    const patch: ProjectPatch = {
      name: name.trim(),
      description: description.trim(),
      ...(network !== p.network ? { network } : {}),
      ...(shared.join(',') !== p.shared_with.join(',') ? { shared_with: shared } : {}),
      ...(JSON.stringify(servers) !== JSON.stringify(p.mcp_servers.map((s) => fromDraft(toDraft(s))).map((r) => ('server' in r ? r.server : null))) ? { mcp_servers: servers } : {}),
    };
    setBusy(true);
    setError(null);
    try {
      const saved = await call('projects.update', { serverId, projectId, patch });
      toast('ok', 'Project settings saved', saved.name);
      onSaved(saved);
      onClose();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const setDraft = (i: number, patch: Partial<McpDraft>) => setMcp(mcp.map((d, j) => (j === i ? { ...d, ...patch } : d)));

  return (
    <Dialog
      open={projectId !== null}
      onClose={onClose}
      title="Project settings"
      description="Only the project's owner (or an admin) can change these."
      width={680}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" loading={busy} disabled={!p || !name.trim()} onClick={() => void save()} data-testid="project-settings-save">
            Save
          </Button>
        </>
      }
    >
      {!p ? (
        detail.error ? (
          <Callout tone="danger" title="Could not load the project">{detail.error}</Callout>
        ) : (
          <div className="center" style={{ height: 160 }}><Spinner size={22} /></div>
        )
      ) : (
        <div className="stack" data-testid="project-settings">
          <div className="hostform__grid">
            <Field label="Name">
              <Input value={name} onChange={(e) => setName(e.target.value)} maxLength={120} />
            </Field>
            <Field label="Owner">
              <Input value={p.owner || 'unknown'} readOnly className="mono" prefix={<Lock size={14} />} />
            </Field>
          </div>
          <Field label="Description" optional>
            <Textarea rows={2} value={description} onChange={(e) => setDescription(e.target.value)} maxLength={2000} />
          </Field>
          <Field label="Network for agent commands" hint={`${NETWORK_INFO[network].hint} Applies to commands started after you save.`}>
            <Segmented<Net>
              aria-label="Network"
              value={network}
              onChange={setNetwork}
              options={modes.map((m) => {
                const Icon = NETWORK_ICON[m];
                return { value: m, label: NETWORK_INFO[m].label, icon: <Icon size={14} /> };
              })}
            />
          </Field>
          <Field label={<span className="row" style={{ gap: 6 }}><Share2 size={14} /> Shared with API keys</span>} optional hint="Key ids (the short id of a key, as on the server's Keys page) that may use this project besides its owner.">
            <ChipInput value={shared} onChange={setShared} placeholder="Key id, then Enter" validate={(v) => KEY_ID.test(v)} aria-label="Key ids this project is shared with" />
          </Field>

          <div className="row" style={{ gap: 8 }}>
            <Plug size={15} />
            <strong className="grow">MCP servers</strong>
            <Button
              size="sm"
              icon={<Plus size={14} />}
              disabled={mcp.length >= 32}
              onClick={() => setMcp([...mcp, { name: `server${mcp.length + 1}`, transport: 'http', command: '', args: '', url: '', pairs: '', enabled: true }])}
              data-testid="project-mcp-add"
            >
              Add server
            </Button>
          </div>
          <p className="muted small">Extra tools for server sessions in this project. stdio servers run inside the project's sandbox; http servers are reached from the server. Secret values show as *** and stay as they are unless you replace them.</p>
          {mcp.length === 0 && <p className="muted small">No MCP servers.</p>}
          {mcp.map((d, i) => (
            <div key={i} className="mcpcard" data-testid="project-mcp-row">
              <div className="row" style={{ gap: 8 }}>
                <Server size={15} />
                <Input size="sm" className="mono grow" value={d.name} onChange={(e) => setDraft(i, { name: e.target.value })} aria-label="MCP server name" />
                <Segmented<'stdio' | 'http'> size="sm" aria-label="Transport" value={d.transport} onChange={(t) => setDraft(i, { transport: t })} options={[{ value: 'http', label: 'http' }, { value: 'stdio', label: 'stdio' }]} />
                <Switch checked={d.enabled} onChange={(on) => setDraft(i, { enabled: on })} aria-label="Enabled" />
                <IconButton size="sm" label={`Remove ${d.name}`} onClick={() => setMcp(mcp.filter((_, j) => j !== i))}>
                  <Trash2 size={14} />
                </IconButton>
              </div>
              {d.transport === 'stdio' ? (
                <div className="hostform__grid">
                  <Field label="Command">
                    <Input size="sm" className="mono" value={d.command} onChange={(e) => setDraft(i, { command: e.target.value })} placeholder="npx" />
                  </Field>
                  <Field label="Arguments" hint="One per line.">
                    <Textarea rows={2} className="mono" value={d.args} onChange={(e) => setDraft(i, { args: e.target.value })} placeholder={'-y\n@modelcontextprotocol/server-memory'} />
                  </Field>
                </div>
              ) : (
                <Field label="URL">
                  <Input size="sm" className="mono" value={d.url} onChange={(e) => setDraft(i, { url: e.target.value })} placeholder="https://mcp.example.com/mcp" />
                </Field>
              )}
              <Field label={d.transport === 'stdio' ? 'Environment' : 'Headers'} optional hint="NAME=value, one per line.">
                <Textarea rows={2} className="mono" value={d.pairs} onChange={(e) => setDraft(i, { pairs: e.target.value })} placeholder={d.transport === 'stdio' ? 'API_TOKEN=...' : 'Authorization=Bearer ...'} />
              </Field>
              {!d.enabled && <Badge size="sm">off</Badge>}
            </div>
          ))}
          {error && (
            <Callout tone="danger" title="Not saved">
              {error}
            </Callout>
          )}
        </div>
      )}
    </Dialog>
  );
}

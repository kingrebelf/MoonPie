import { useEffect, useState } from 'react';
import { ArrowUp, ChevronRight, Cloud, Container, CornerDownRight, File, Folder, FolderOpen, Laptop, RefreshCw, Server } from 'lucide-react';
import { Button, Callout, Dialog, EmptyProjects, EmptyState, IconButton, Input, Spinner, Tabs } from '@moonpie/ui';
import type { DirListing, EnvSpec } from '../../shared/types';
import { call, errorMessage } from '../lib/ipc';
import { useApp, useSettings } from '../lib/store';
import { LoadError, PathField, StatusDot, useAsync } from './common';
import { ContainerEnvForm } from './ContainerEnv';
import './envpicker.css';

type BrowseTarget = { kind: 'local' } | { kind: 'ssh'; hostId: string } | { kind: 'project'; serverId: string; projectId: string };

/** Directory browser for this computer, an SSH host or a server project. */
export function FolderBrowser({ target, path, onPath, showFiles = false, height = 260 }: { target: BrowseTarget; path: string; onPath: (path: string) => void; showFiles?: boolean; height?: number }) {
  const [listing, setListing] = useState<DirListing | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [tick, setTick] = useState(0);
  const key = JSON.stringify(target);

  useEffect(() => {
    let live = true;
    setLoading(true);
    setError(null);
    call('env.browse', { target, path }).then(
      (res) => {
        if (!live) return;
        setListing(res);
        setLoading(false);
        if (res.path !== path) onPath(res.path);
      },
      (err) => {
        if (!live) return;
        setError(errorMessage(err));
        setLoading(false);
      },
    );
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, path, tick]);

  const entries = (listing?.entries ?? []).filter((e) => showFiles || e.type === 'dir');
  return (
    <div className="browser" style={{ height }}>
      <div className="browser__bar">
        <IconButton label="Up one folder" size="sm" disabled={!listing?.parent} onClick={() => listing?.parent && onPath(listing.parent)}>
          <ArrowUp size={15} />
        </IconButton>
        <span className="browser__path mono truncate" title={listing?.path ?? path}>
          {listing?.path ?? (path || '…')}
        </span>
        {loading && <Spinner size={14} />}
        <IconButton label="Reload" size="sm" onClick={() => setTick((t) => t + 1)}>
          <RefreshCw size={14} />
        </IconButton>
      </div>
      <div className="browser__list">
        {error ? (
          <div className="browser__error">
            <Callout tone="danger" title="Cannot open this folder">
              {error}
            </Callout>
          </div>
        ) : entries.length === 0 && !loading ? (
          <div className="browser__empty muted small">No {showFiles ? 'entries' : 'folders'} here.</div>
        ) : (
          entries.map((e) => (
            <button
              key={e.name}
              type="button"
              className="browser__row"
              disabled={e.type !== 'dir'}
              onClick={() => listing && onPath(`${listing.path.replace(/[\\/]+$/, '')}${listing.path.includes('\\') && !listing.path.includes('/') ? '\\' : '/'}${e.name}`)}
            >
              {e.type === 'dir' ? <Folder size={15} /> : <File size={15} />}
              <span className="truncate">{e.name}</span>
              {e.type === 'dir' && <ChevronRight size={14} className="browser__chev" />}
            </button>
          ))
        )}
        {listing?.truncated && <div className="browser__empty muted tiny">Only the first 3,000 entries are shown.</div>}
      </div>
    </div>
  );
}

function isAbsolute(p: string): boolean {
  return p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p) || p.startsWith('\\\\');
}

/** Choose where an agent works: a folder on this computer, a folder in a container, a folder on an SSH host, or a server project. */
export function EnvPicker({ open, onClose, value, onPick, title = 'Choose where the agent works' }: { open: boolean; onClose: () => void; value: EnvSpec | null; onPick: (env: EnvSpec) => void; title?: string }) {
  const settings = useSettings();
  const go = useApp((s) => s.go);
  const home = useApp((s) => s.app?.homeDir ?? '');
  const sshStatus = useApp((s) => s.sshStatus);
  const [tab, setTab] = useState<EnvSpec['kind']>(value?.kind ?? 'local');
  const [localPath, setLocalPath] = useState(value?.kind === 'local' ? value.cwd : (settings.recentFolders[0] ?? home));
  const [hostId, setHostId] = useState<string | null>(value?.kind === 'ssh' ? value.hostId : (settings.ssh.hosts[0]?.id ?? null));
  const [remotePath, setRemotePath] = useState(value?.kind === 'ssh' ? value.cwd : '');
  const [browseHost, setBrowseHost] = useState<string | null>(null);
  const serverId = settings.activeServerId;
  const projects = useAsync(async () => (open && tab === 'project' && serverId ? call('projects.list', { serverId }) : null), [open, tab, serverId]);

  useEffect(() => {
    if (!open) return;
    setTab(value?.kind ?? 'local');
    if (value?.kind === 'local') setLocalPath(value.cwd);
    if (value?.kind === 'ssh') {
      setHostId(value.hostId);
      setRemotePath(value.cwd);
    }
    setBrowseHost(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const host = settings.ssh.hosts.find((h) => h.id === hostId) ?? null;
  const pick = (env: EnvSpec) => {
    onPick(env);
    onClose();
  };

  return (
    <Dialog open={open} onClose={onClose} title={title} width={680}>
      <div className="stack envpicker">
        <Tabs
          value={tab}
          onChange={setTab}
          tabs={[
            { id: 'local', label: 'This computer', icon: <Laptop size={15} /> },
            { id: 'container', label: 'Container', icon: <Container size={15} /> },
            { id: 'ssh', label: 'SSH host', icon: <Server size={15} /> },
            { id: 'project', label: 'Server project', icon: <Cloud size={15} /> },
          ]}
        />

        {tab === 'local' && (
          <div className="stack">
            <PathField value={localPath} onChange={setLocalPath} placeholder="/path/to/folder" title="Choose a working folder" testId="env-local-path" />
            {settings.recentFolders.length > 0 && (
              <div className="stack stack--tight">
                <div className="mp-eyebrow">Recent folders</div>
                <div className="envpicker__recent">
                  {settings.recentFolders.map((p) => (
                    <button key={p} type="button" className="listrow" data-active={p === localPath} onClick={() => setLocalPath(p)} onDoubleClick={() => pick({ kind: 'local', cwd: p })}>
                      <FolderOpen size={16} className="muted" />
                      <span className="mono truncate grow">{p.startsWith(`${home}/`) ? `~${p.slice(home.length)}` : p}</span>
                    </button>
                  ))}
                </div>
              </div>
            )}
            <div className="row row--end">
              <Button onClick={onClose}>Cancel</Button>
              <Button variant="primary" disabled={!isAbsolute(localPath.trim())} onClick={() => pick({ kind: 'local', cwd: localPath.trim().replace(/(.)[\\/]+$/, '$1') })} data-testid="env-local-use">
                Work in this folder
              </Button>
            </div>
          </div>
        )}

        {tab === 'container' && <ContainerEnvForm value={value} onPick={pick} onCancel={onClose} />}

        {tab === 'ssh' &&
          (settings.ssh.hosts.length === 0 ? (
            <EmptyState
              compact
              title="No SSH hosts yet"
              description="Add a host once, then run agents on it like on this computer."
              action={
                <Button
                  variant="primary"
                  onClick={() => {
                    onClose();
                    go('environments', 'ssh');
                  }}
                >
                  Add an SSH host
                </Button>
              }
            />
          ) : (
            <div className="stack">
              <div className="envpicker__hosts">
                {settings.ssh.hosts.map((h) => {
                  const st = sshStatus[h.id]?.state ?? 'idle';
                  return (
                    <button
                      key={h.id}
                      type="button"
                      className="listrow"
                      data-active={h.id === hostId}
                      onClick={() => {
                        setHostId(h.id);
                        setRemotePath(h.defaultCwd ?? '');
                        setBrowseHost(null);
                      }}
                      data-testid={`env-host-${h.name}`}
                    >
                      <StatusDot tone={st === 'connected' ? 'ok' : st === 'error' ? 'danger' : st === 'connecting' || st === 'reconnecting' ? 'warn' : 'neutral'} pulse={st === 'connecting'} />
                      <span className="grow truncate">
                        <span className="listrow__title">{h.name}</span>
                        <span className="listrow__sub mono">
                          {' '}
                          {h.username}@{h.host}
                          {h.port !== 22 ? `:${h.port}` : ''}
                        </span>
                      </span>
                    </button>
                  );
                })}
              </div>
              {host && (
                <>
                  <div className="row">
                    <Input className="mono grow" value={remotePath} onChange={(e) => setRemotePath(e.target.value)} placeholder="Remote folder, e.g. /srv/app (empty = home folder)" spellCheck={false} data-testid="env-ssh-path" />
                    <Button icon={<CornerDownRight size={15} />} onClick={() => setBrowseHost(host.id)} data-testid="env-ssh-browse">
                      Browse host
                    </Button>
                  </div>
                  {browseHost === host.id && <FolderBrowser target={{ kind: 'ssh', hostId: host.id }} path={remotePath} onPath={setRemotePath} />}
                </>
              )}
              <div className="row row--between">
                <Button
                  variant="ghost"
                  onClick={() => {
                    onClose();
                    go('environments', 'ssh');
                  }}
                >
                  Manage hosts
                </Button>
                <div className="row">
                  <Button onClick={onClose}>Cancel</Button>
                  <Button variant="primary" disabled={!host} onClick={() => host && pick({ kind: 'ssh', hostId: host.id, cwd: remotePath.trim() || '~' })} data-testid="env-ssh-use">
                    Work on this host
                  </Button>
                </div>
              </div>
            </div>
          ))}

        {tab === 'project' && (
          <div className="stack">
            {!serverId ? (
              <Callout tone="warn" title="No server">
                Add a Moon-Pie server in Settings first.
              </Callout>
            ) : projects.loading ? (
              <div className="center" style={{ height: 160 }}>
                <Spinner />
              </div>
            ) : projects.error && !projects.data ? (
              <LoadError title="Could not load projects" error={projects.error} onRetry={projects.reload} />
            ) : projects.data && !projects.data.supported ? (
              <EmptyState compact illustration={<EmptyProjects />} artWidth={150} title="This server does not offer projects yet" description="Server projects appear here once the server has the agents and projects API. Agents can still work on this computer or over SSH." />
            ) : projects.data?.forbidden ? (
              <Callout tone="warn" title="This API key may not use projects">
                Ask the server owner for a key with the projects scope.
              </Callout>
            ) : projects.data?.error ? (
              <Callout tone="danger" title="Could not load projects">
                {projects.data.error}
              </Callout>
            ) : (projects.data?.projects.length ?? 0) === 0 ? (
              <EmptyState
                compact
                illustration={<EmptyProjects />}
                artWidth={150}
                title="No projects on the server"
                action={
                  <Button
                    variant="primary"
                    onClick={() => {
                      onClose();
                      go('environments', 'projects');
                    }}
                  >
                    Create a project
                  </Button>
                }
              />
            ) : (
              <div className="envpicker__hosts">
                {projects.data!.projects.map((p) => (
                  <button key={p.id} type="button" className="listrow" onClick={() => pick({ kind: 'project', serverId, projectId: p.id, projectName: p.name })}>
                    <span className="listrow__icon">
                      <Cloud size={16} />
                    </span>
                    <span className="grow truncate">
                      <span className="listrow__title">{p.name}</span>
                      <span className="listrow__sub"> {p.description}</span>
                    </span>
                    <ChevronRight size={15} className="muted" />
                  </button>
                ))}
              </div>
            )}
            <p className="muted small">The agent loop runs on this computer; its tools read, write and run commands inside the project's folder on the server.</p>
          </div>
        )}
      </div>
    </Dialog>
  );
}

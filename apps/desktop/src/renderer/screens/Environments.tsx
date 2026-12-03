import { useEffect, useMemo, useState, type ReactNode } from 'react';
import {
  ArchiveRestore,
  ArrowRight,
  Cloud,
  Container,
  CloudUpload,
  Download,
  FileKey,
  FolderOpen,
  FolderTree,
  GitBranch,
  KeyRound,
  Laptop,
  LayoutTemplate,
  MessagesSquare,
  Pencil,
  PlugZap,
  Plus,
  RefreshCw,
  Server,
  Settings2,
  ShieldCheck,
  TerminalSquare,
  Trash2,
  Unplug,
  Waypoints,
} from 'lucide-react';
import { Badge, Button, Callout, Checkbox, ConfirmDialog, Dialog, EmptyProjects, EmptyState, Field, IconButton, Input, Segmented, Select, Spinner, Tooltip } from '@moonpie/ui';
import { formatRelativeTime } from '@moonpie/ui/format';
import type { SshHostInput } from '../../shared/api';
import { type EnvSpec, type ServerProject, type SshAuth, type SshHost, type SshImportCandidate, type SshState, type SshTestResult } from '../../shared/types';
import { call, errorMessage, platform } from '../lib/ipc';
import { activeServer, useApp, useSettings } from '../lib/store';
import { LoadError, PageHeader, PathField, Section, StatusDot, useAsync } from '../components/common';
import { FolderBrowser } from '../components/EnvPicker';
import { ContainersTab } from '../components/ContainerEnv';
import { ProjectBadges } from './projects/ProjectBadges';
import { ProjectFiles } from './projects/ProjectFiles';
import { ProjectSettingsDialog } from './projects/ProjectSettingsDialog';
import { ProjectTrashDialog } from './projects/ProjectTrashDialog';
import { ServerSessionDialog } from './projects/ServerSessionDialog';
import { ServerSessionsPanel } from './projects/ServerSessionsPanel';
import './environments.css';
import './projects/projects.css';

type Tab = 'local' | 'containers' | 'ssh' | 'projects';
const TABS: Tab[] = ['local', 'containers', 'ssh', 'projects'];

function useStartSession() {
  const setDraftEnv = useApp((s) => s.setDraftEnv);
  const openSession = useApp((s) => s.openSession);
  return (env: EnvSpec) => {
    setDraftEnv(env);
    void openSession(null);
  };
}

function tilde(p: string, home: string): string {
  return p === home ? '~' : p.startsWith(`${home}/`) || p.startsWith(`${home}\\`) ? `~${p.slice(home.length)}` : p;
}

/* ------------------------------------------------------------ this computer */

function LocalTab() {
  const settings = useSettings();
  const app = useApp((s) => s.app)!;
  const sessions = useApp((s) => s.sessions);
  const go = useApp((s) => s.go);
  const start = useStartSession();
  const [path, setPath] = useState(settings.recentFolders[0] ?? app.homeDir);
  const abs = path.startsWith('/') || /^[A-Za-z]:[\\/]/.test(path);
  const counts = useMemo(() => {
    const m = new Map<string, number>();
    for (const s of Object.values(sessions)) if (s.env.kind === 'local') m.set(s.env.cwd, (m.get(s.env.cwd) ?? 0) + 1);
    return m;
  }, [sessions]);
  const shell = settings.shell.path ?? (platform === 'win32' ? 'PowerShell (system default)' : 'bash (system default)');

  return (
    <div className="stack stack--loose">
      <div className="grid grid--2 places__top">
        <Section title="Work in a folder" description="The agent reads, edits and runs commands inside the folder you choose.">
          <div className="pcard stack">
            <PathField value={path} onChange={setPath} placeholder="/path/to/folder" title="Choose a working folder" testId="local-path" />
            <FolderBrowser target={{ kind: 'local' }} path={path} onPath={setPath} height={250} />
            <div className="row row--between">
              <span className="muted small row">
                <TerminalSquare size={14} /> Shell: <span className="mono">{shell}</span>
                <button type="button" className="linklike" onClick={() => go('settings', 'tools')}>
                  change
                </button>
              </span>
              <Button variant="primary" iconRight={<ArrowRight size={16} />} disabled={!abs} onClick={() => start({ kind: 'local', cwd: path.trim().replace(/(.)[\\/]+$/, '$1') })} data-testid="local-session-here">
                New session here
              </Button>
            </div>
          </div>
        </Section>
        <Section title="Recent folders" description="Folders agents worked in lately.">
          {settings.recentFolders.length === 0 ? (
            <div className="pcard">
              <EmptyState compact title="No folders yet" description="Pick a folder on the left to start your first session there." />
            </div>
          ) : (
            <div className="stack stack--tight" data-testid="recent-folders">
              {settings.recentFolders.map((p) => (
                <div key={p} className="listrow" data-active={p === path} data-testid="recent-folder">
                  <button type="button" className="places__rowmain" onClick={() => setPath(p)} title={p}>
                    <span className="listrow__icon">
                      <FolderOpen size={16} />
                    </span>
                    <span className="grow truncate">
                      <span className="listrow__title mono truncate">{tilde(p, app.homeDir)}</span>
                      <span className="listrow__sub" style={{ display: 'block' }}>
                        {counts.get(p) ? `${counts.get(p)} session${counts.get(p) === 1 ? '' : 's'}` : 'No sessions kept'}
                      </span>
                    </span>
                  </button>
                  <Tooltip content="Show in the file manager">
                    <IconButton label="Open folder" size="sm" onClick={() => void call('app.openFolder', { path: p }).catch(() => {})}>
                      <FolderTree size={15} />
                    </IconButton>
                  </Tooltip>
                  <Button size="sm" onClick={() => start({ kind: 'local', cwd: p })}>
                    New session
                  </Button>
                </div>
              ))}
            </div>
          )}
        </Section>
      </div>
    </div>
  );
}

/* ---------------------------------------------------------------------- ssh */

const STATE_TEXT: Record<SshState, string> = { idle: 'Not connected', connecting: 'Connecting', connected: 'Connected', reconnecting: 'Reconnecting', disconnected: 'Disconnected', closed: 'Closed', error: 'Failed' };
const stateTone = (s: SshState) => (s === 'connected' ? 'ok' : s === 'error' ? 'danger' : s === 'connecting' || s === 'reconnecting' ? 'warn' : 'neutral') as 'ok' | 'danger' | 'warn' | 'neutral';

interface HostForm {
  id?: string;
  name: string;
  host: string;
  port: string;
  username: string;
  auth: SshAuth;
  keyPath: string;
  jumpHostId: string;
  keepalive: string;
  cwd: string;
  secret: string;
  /** What to do with a secret that is already stored. */
  stored: 'none' | 'keep' | 'replace' | 'clear';
}

function formOf(h: SshHost | null): HostForm {
  return {
    id: h?.id,
    name: h?.name ?? '',
    host: h?.host ?? '',
    port: String(h?.port ?? 22),
    username: h?.username ?? '',
    auth: h?.auth ?? 'key',
    keyPath: h?.keyPath ?? '',
    jumpHostId: h?.jumpHostId ?? '',
    keepalive: String(h?.keepaliveSec ?? 15),
    cwd: h?.defaultCwd ?? '',
    secret: '',
    stored: h?.hasSecret ? 'keep' : 'none',
  };
}

function HostDialog({ host, open, onClose, onSaved }: { host: SshHost | null; open: boolean; onClose: () => void; onSaved: (h: SshHost) => void }) {
  const settings = useSettings();
  const [f, setF] = useState<HostForm>(() => formOf(host));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (open) {
      setF(formOf(host));
      setError(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, host?.id]);
  const set = <K extends keyof HostForm>(k: K, v: HostForm[K]) => setF((cur) => ({ ...cur, [k]: v }));
  const port = Number(f.port);
  const keepalive = Number(f.keepalive);
  const authChanged = !!host && host.auth !== f.auth;
  const secretLabel = f.auth === 'password' ? 'Password' : 'Key passphrase';
  const showStored = f.stored !== 'none' && f.stored !== 'replace' && !authChanged;
  const valid = f.name.trim() && f.host.trim() && f.username.trim() && Number.isInteger(port) && port > 0 && port < 65536 && Number.isInteger(keepalive) && keepalive >= 0 && (f.auth !== 'key' || f.keyPath.trim()) && (f.auth !== 'password' || showStored || f.secret !== '' || f.stored === 'keep');

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      let secret: string | null | undefined;
      if (f.auth === 'agent') secret = null;
      else if (f.secret !== '') secret = f.secret;
      else if (f.stored === 'clear' || authChanged) secret = null;
      else secret = undefined;
      const input: SshHostInput = {
        ...(f.id ? { id: f.id } : {}),
        name: f.name.trim(),
        host: f.host.trim(),
        port,
        username: f.username.trim(),
        auth: f.auth,
        keyPath: f.auth === 'key' ? f.keyPath.trim() : null,
        jumpHostId: f.jumpHostId || null,
        keepaliveSec: keepalive,
        defaultCwd: f.cwd.trim() || null,
        secret,
      };
      onSaved(await call('ssh.save', input));
      onClose();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const jumpOptions = [{ value: '', label: 'None (connect directly)' }, ...settings.ssh.hosts.filter((h) => h.id !== f.id).map((h) => ({ value: h.id, label: `${h.name} (${h.username}@${h.host})` }))];

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={host ? `Edit ${host.name}` : 'Add an SSH host'}
      width={640}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" loading={busy} disabled={!valid} onClick={() => void save()} data-testid="ssh-save">
            {host ? 'Save' : 'Add host'}
          </Button>
        </>
      }
    >
      <div className="stack" data-testid="ssh-form">
        <div className="hostform__grid">
          <Field label="Name" htmlFor="ssh-name" hint="How the host appears in Moon-Pie.">
            <Input id="ssh-name" value={f.name} onChange={(e) => set('name', e.target.value)} placeholder="build-box" autoFocus data-testid="ssh-form-name" />
          </Field>
          <Field label="User" htmlFor="ssh-user">
            <Input id="ssh-user" value={f.username} onChange={(e) => set('username', e.target.value)} placeholder="dev" spellCheck={false} data-testid="ssh-form-user" />
          </Field>
          <Field label="Host name or address" htmlFor="ssh-host">
            <Input id="ssh-host" className="mono" value={f.host} onChange={(e) => set('host', e.target.value)} placeholder="build.example.com" spellCheck={false} data-testid="ssh-form-host" />
          </Field>
          <Field label="Port" htmlFor="ssh-port" error={f.port && !(Number.isInteger(port) && port > 0 && port < 65536) ? 'A number from 1 to 65535' : undefined}>
            <Input id="ssh-port" className="mono" value={f.port} onChange={(e) => set('port', e.target.value)} inputMode="numeric" data-testid="ssh-form-port" />
          </Field>
        </div>

        <Field label="How to sign in">
          <Segmented<SshAuth>
            value={f.auth}
            onChange={(v) => setF((cur) => ({ ...cur, auth: v, secret: '' }))}
            aria-label="Authentication"
            data-testid="ssh-form-auth"
            options={[
              { value: 'key', label: 'Key file', icon: <FileKey size={14} /> },
              { value: 'agent', label: 'SSH agent', icon: <Waypoints size={14} /> },
              { value: 'password', label: 'Password', icon: <KeyRound size={14} /> },
            ]}
          />
        </Field>
        {f.auth === 'key' && (
          <Field label="Private key file" hint="The file stays where it is; Moon-Pie only reads it when connecting.">
            <PathField kind="file" value={f.keyPath} onChange={(v) => set('keyPath', v)} placeholder="~/.ssh/id_ed25519" title="Choose a private key" testId="ssh-form-key" />
          </Field>
        )}
        {f.auth === 'agent' && (
          <Callout tone="info" title="Uses your running SSH agent">
            Keys loaded in the agent ({platform === 'win32' ? 'the Windows OpenSSH agent service' : 'SSH_AUTH_SOCK'}) are offered to the host. Nothing is stored in Moon-Pie.
          </Callout>
        )}
        {f.auth !== 'agent' && (
          <Field label={secretLabel} optional={f.auth === 'key'} hint="Kept in your system keychain. It is never shown again after saving.">
            {showStored ? (
              <div className="row secretrow" data-testid="ssh-secret-stored">
                <Badge tone={f.stored === 'clear' ? 'warn' : 'ok'} dot>
                  {f.stored === 'clear' ? 'Will be removed when you save' : 'Stored in the keychain'}
                </Badge>
                <span className="grow" />
                <Button size="sm" onClick={() => set('stored', 'replace')} data-testid="ssh-secret-replace">
                  Replace
                </Button>
                {f.stored === 'keep' ? (
                  <Button size="sm" variant="ghost" onClick={() => set('stored', 'clear')} data-testid="ssh-secret-clear">
                    Clear
                  </Button>
                ) : (
                  <Button size="sm" variant="ghost" onClick={() => set('stored', 'keep')}>
                    Keep it
                  </Button>
                )}
              </div>
            ) : (
              <Input type="password" value={f.secret} onChange={(e) => set('secret', e.target.value)} placeholder={f.auth === 'key' ? 'Leave empty if the key has none' : 'Password'} autoComplete="off" data-testid="ssh-form-secret" />
            )}
          </Field>
        )}

        <div className="hostform__grid">
          <Field label="Jump host" hint="Connect through another saved host first (ProxyJump).">
            <Select value={f.jumpHostId} onChange={(v) => set('jumpHostId', v)} options={jumpOptions} data-testid="ssh-form-jump" />
          </Field>
          <Field label="Keepalive (seconds)" hint="0 turns keepalives off." error={f.keepalive && !(Number.isInteger(keepalive) && keepalive >= 0) ? 'A whole number, 0 or more' : undefined}>
            <Input className="mono" value={f.keepalive} onChange={(e) => set('keepalive', e.target.value)} inputMode="numeric" data-testid="ssh-form-keepalive" />
          </Field>
        </div>
        <Field label="Default folder" optional hint="Where sessions on this host start. Empty means the home folder.">
          <Input className="mono" value={f.cwd} onChange={(e) => set('cwd', e.target.value)} placeholder="/srv/app" spellCheck={false} data-testid="ssh-form-cwd" />
        </Field>
        {error && (
          <Callout tone="danger" title="Could not save the host">
            {error}
          </Callout>
        )}
      </div>
    </Dialog>
  );
}

function ImportDialog({ open, onClose, onImported }: { open: boolean; onClose: () => void; onImported: (n: number) => void }) {
  const [path, setPath] = useState('');
  const [scanPath, setScanPath] = useState<string | undefined>(undefined);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const scan = useAsync(async () => (open ? call('ssh.importScan', scanPath ? { path: scanPath } : {}) : null), [open, scanPath]);
  useEffect(() => {
    if (!open) return;
    setPath('');
    setScanPath(undefined);
    setError(null);
  }, [open]);
  useEffect(() => {
    setPicked(new Set((scan.data?.candidates ?? []).filter((c) => !c.exists).map((c) => c.alias)));
  }, [scan.data]);
  const candidates: SshImportCandidate[] = scan.data?.candidates ?? [];
  const toggle = (alias: string, on: boolean) =>
    setPicked((cur) => {
      const next = new Set(cur);
      if (on) next.add(alias);
      else next.delete(alias);
      return next;
    });
  const apply = async () => {
    setBusy(true);
    setError(null);
    try {
      const created = await call('ssh.importApply', { ...(scanPath ? { path: scanPath } : {}), aliases: [...picked] });
      onImported(created.length);
      onClose();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="Import hosts from an SSH config"
      width={700}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" loading={busy} disabled={picked.size === 0} onClick={() => void apply()} data-testid="ssh-import-apply">
            Import {picked.size || ''} host{picked.size === 1 ? '' : 's'}
          </Button>
        </>
      }
    >
      <div className="stack">
        <p className="dim">
          Reading <span className="mono">{scan.data?.path ?? '~/.ssh/config'}</span>. Hosts, users, ports, key files, jump hosts and keepalives are copied; the file is never changed. Passphrases are not in it: add them per host afterwards.
        </p>
        <div className="row">
          <div className="grow">
            <PathField kind="file" value={path} onChange={setPath} placeholder="Another config file (optional)" title="Choose an SSH config file" testId="ssh-import-path" />
          </div>
          <Button icon={<RefreshCw size={15} />} disabled={!path.trim()} onClick={() => setScanPath(path.trim())} data-testid="ssh-import-scan">
            Read it
          </Button>
        </div>
        {scan.loading ? (
          <div className="center" style={{ height: 140 }}>
            <Spinner />
          </div>
        ) : scan.error || scan.data?.error ? (
          <Callout tone="warn" title="Nothing to import">
            {scan.error ?? scan.data?.error}
          </Callout>
        ) : candidates.length === 0 ? (
          <Callout tone="info" title="No hosts in that file">
            Only named hosts are imported; wildcard blocks such as <span className="mono">Host *</span> supply defaults.
          </Callout>
        ) : (
          <div className="importlist" data-testid="ssh-import-list">
            {candidates.map((c) => (
              <label key={c.alias} className="importrow" data-exists={c.exists || undefined} data-testid="ssh-import-row" data-alias={c.alias}>
                <Checkbox checked={picked.has(c.alias)} disabled={c.exists} onChange={(v) => toggle(c.alias, v)} />
                <span className="grow truncate">
                  <strong>{c.alias}</strong>
                  <span className="mono muted small">
                    {' '}
                    {c.username ? `${c.username}@` : ''}
                    {c.host}
                    {c.port !== 22 ? `:${c.port}` : ''}
                  </span>
                </span>
                {c.keyPath && (
                  <Badge size="sm" icon={<FileKey size={11} />}>
                    key file
                  </Badge>
                )}
                {c.proxyJump && (
                  <Badge size="sm" icon={<Waypoints size={11} />}>
                    via {c.proxyJump}
                  </Badge>
                )}
                {c.exists && (
                  <Badge size="sm" tone="ok">
                    already added
                  </Badge>
                )}
              </label>
            ))}
          </div>
        )}
        {error && (
          <Callout tone="danger" title="Import failed">
            {error}
          </Callout>
        )}
      </div>
    </Dialog>
  );
}

function SshTab() {
  const settings = useSettings();
  const sshStatus = useApp((s) => s.sshStatus);
  const toast = useApp((s) => s.toast);
  const fail = useApp((s) => s.fail);
  const start = useStartSession();
  const hosts = settings.ssh.hosts;
  const [selected, setSelected] = useState<string | null>(hosts[0]?.id ?? null);
  const [editing, setEditing] = useState<{ host: SshHost | null } | null>(null);
  const [importing, setImporting] = useState(false);
  const [deleting, setDeleting] = useState<SshHost | null>(null);
  const [testing, setTesting] = useState<string | null>(null);
  const [results, setResults] = useState<Record<string, SshTestResult>>({});
  const [browse, setBrowse] = useState<string | null>(null);
  const [remotePath, setRemotePath] = useState('');
  const known = useAsync(() => call('ssh.knownHosts'), [hosts.length, Object.values(sshStatus).map((s) => s.state).join()]);

  const host = hosts.find((h) => h.id === selected) ?? hosts[0] ?? null;
  useEffect(() => {
    setBrowse(null);
    setRemotePath(host?.defaultCwd ?? '');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [host?.id]);

  const test = async (h: SshHost) => {
    setTesting(h.id);
    try {
      const res = await call('ssh.test', { hostId: h.id });
      setResults((r) => ({ ...r, [h.id]: res }));
    } catch (err) {
      setResults((r) => ({ ...r, [h.id]: { ok: false, latencyMs: 0, error: errorMessage(err) } }));
    } finally {
      setTesting(null);
      known.reload();
    }
  };

  const toolbar = (
    <>
      <Button icon={<Download size={15} />} onClick={() => setImporting(true)} data-testid="ssh-import">
        Import from SSH config
      </Button>
      <Button variant="primary" icon={<Plus size={16} />} onClick={() => setEditing({ host: null })} data-testid="ssh-add">
        Add host
      </Button>
    </>
  );

  const st = host ? (sshStatus[host.id] ?? { hostId: host.id, state: 'idle' as SshState, connections: 0 }) : null;
  const result = host ? results[host.id] : undefined;
  const jump = host?.jumpHostId ? hosts.find((h) => h.id === host.jumpHostId) : null;

  return (
    <div className="stack stack--loose">
      <Section title="SSH hosts" description="Agents run their tools on these machines over SSH: commands through the remote shell, files over SFTP." actions={toolbar}>
        {hosts.length === 0 ? (
          <div className="pcard">
            <EmptyState
              illustration={<EmptyProjects />}
              artWidth={170}
              title="No SSH hosts yet"
              description="Add a host, or import the ones you already have in ~/.ssh/config. The first connection shows the host's key fingerprint and asks whether to trust it."
              action={<div className="row">{toolbar}</div>}
            />
          </div>
        ) : (
          <div className="sshgrid">
            <div className="stack stack--tight" data-testid="ssh-list">
              {hosts.map((h) => {
                const s = sshStatus[h.id]?.state ?? 'idle';
                return (
                  <button key={h.id} type="button" className="listrow" data-active={h.id === host?.id} onClick={() => setSelected(h.id)} data-testid="ssh-row" data-host-name={h.name} data-state={s}>
                    <span className="listrow__icon">
                      <Server size={16} />
                    </span>
                    <span className="grow truncate">
                      <span className="listrow__title truncate" style={{ display: 'block' }}>
                        {h.name}
                      </span>
                      <span className="listrow__sub mono truncate" style={{ display: 'block' }}>
                        {h.username}@{h.host}
                        {h.port !== 22 ? `:${h.port}` : ''}
                      </span>
                    </span>
                    <Tooltip content={`${STATE_TEXT[s]}${sshStatus[h.id]?.detail ? `: ${sshStatus[h.id]!.detail}` : ''}`}>
                      <span className="row">
                        <StatusDot tone={stateTone(s)} pulse={s === 'connecting' || s === 'reconnecting'} />
                      </span>
                    </Tooltip>
                  </button>
                );
              })}
            </div>

            {host && st && (
              <div className="pcard stack" data-testid="ssh-detail">
                <div className="row row--top">
                  <div className="grow" style={{ minWidth: 0 }}>
                    <h3 className="truncate">{host.name}</h3>
                    <div className="row small" style={{ marginTop: 4 }}>
                      <Badge tone={stateTone(st.state)} dot pulse={st.state === 'connecting' || st.state === 'reconnecting'} data-testid="ssh-status">
                        {STATE_TEXT[st.state]}
                      </Badge>
                      {st.connections > 0 && (
                        <span className="muted">
                          {st.connections} session{st.connections === 1 ? '' : 's'} using it
                        </span>
                      )}
                    </div>
                  </div>
                  <div className="row">
                    <Button icon={<PlugZap size={15} />} loading={testing === host.id} onClick={() => void test(host)} data-testid="ssh-test">
                      Test
                    </Button>
                    <Tooltip content="Edit">
                      <IconButton label="Edit host" onClick={() => setEditing({ host })} data-testid="ssh-edit">
                        <Pencil size={16} />
                      </IconButton>
                    </Tooltip>
                    <Tooltip content="Close the connection">
                      <IconButton label="Disconnect" disabled={st.state !== 'connected' && st.state !== 'reconnecting'} onClick={() => void call('ssh.disconnect', { hostId: host.id }).catch(fail)} data-testid="ssh-disconnect">
                        <Unplug size={16} />
                      </IconButton>
                    </Tooltip>
                    <Tooltip content="Remove">
                      <IconButton label="Remove host" onClick={() => setDeleting(host)} data-testid="ssh-delete">
                        <Trash2 size={16} />
                      </IconButton>
                    </Tooltip>
                  </div>
                </div>

                {st.state === 'error' && st.detail && !result && (
                  <Callout tone="danger" title="The last connection failed">
                    {st.detail}
                  </Callout>
                )}
                {result && (
                  <div data-testid="ssh-test-result" data-ok={result.ok}>
                    {result.ok ? (
                      <Callout tone="ok" title={`Connected in ${result.latencyMs} ms`}>
                        <span className="mono small">
                          {result.user}@{result.hostname} · {result.os} · {result.shell} · home {result.home}
                        </span>
                      </Callout>
                    ) : (
                      <Callout tone="danger" title="Could not connect">
                        <span className="selectable">{result.error}</span>
                      </Callout>
                    )}
                  </div>
                )}

                <dl className="kv">
                  <dt>Address</dt>
                  <dd className="mono selectable">
                    {host.username}@{host.host}:{host.port}
                  </dd>
                  <dt>Sign-in</dt>
                  <dd>
                    {host.auth === 'key' ? (
                      <>
                        Key file <span className="mono">{host.keyPath}</span>
                        {host.hasSecret ? ' · passphrase stored' : ''}
                      </>
                    ) : host.auth === 'agent' ? (
                      'SSH agent'
                    ) : (
                      <>Password{host.hasSecret ? ' · stored in the keychain' : ' · not stored'}</>
                    )}
                  </dd>
                  <dt>Jump host</dt>
                  <dd>{jump ? `${jump.name} (${jump.username}@${jump.host})` : 'None'}</dd>
                  <dt>Keepalive</dt>
                  <dd>{host.keepaliveSec ? `every ${host.keepaliveSec} s` : 'Off'}</dd>
                  <dt>Default folder</dt>
                  <dd className="mono">{host.defaultCwd ?? '~'}</dd>
                </dl>

                <hr className="hr" />
                <div className="row">
                  <Input className="mono grow" value={remotePath} onChange={(e) => setRemotePath(e.target.value)} placeholder="Remote folder (empty = home folder)" spellCheck={false} data-testid="ssh-path" />
                  <Button icon={<FolderTree size={15} />} onClick={() => setBrowse(host.id)} data-testid="ssh-browse">
                    Browse
                  </Button>
                  <Button variant="primary" iconRight={<ArrowRight size={16} />} onClick={() => start({ kind: 'ssh', hostId: host.id, cwd: remotePath.trim() || '~' })} data-testid="ssh-session-here">
                    New session here
                  </Button>
                </div>
                {browse === host.id && <FolderBrowser target={{ kind: 'ssh', hostId: host.id }} path={remotePath} onPath={setRemotePath} height={240} />}
              </div>
            )}
          </div>
        )}
      </Section>

      <Section
        title="Trusted host keys"
        description="Keys you accepted in Moon-Pie. Keys in your own ~/.ssh/known_hosts are honoured too and never changed."
        actions={
          <IconButton label="Reload" size="sm" onClick={known.reload}>
            <RefreshCw size={14} />
          </IconButton>
        }
      >
        {known.error && !known.data ? (
          <LoadError title="Could not read the known hosts" error={known.error} onRetry={known.reload} />
        ) : (known.data?.entries.length ?? 0) === 0 ? (
          <p className="muted small">None yet. The first time you connect to a host, Moon-Pie shows its fingerprint and asks.</p>
        ) : (
          <div className="stack stack--tight">
            {known.data!.entries.map((e, i) => (
              <div key={`${e.host}-${i}`} className="listrow" data-testid="known-host-row" data-host={e.host}>
                <span className="listrow__icon">
                  <ShieldCheck size={16} />
                </span>
                <span className="grow truncate">
                  <span className="listrow__title mono">{e.host}</span>
                  <span className="listrow__sub mono truncate" style={{ display: 'block' }}>
                    {e.keyType} · {e.fingerprint}
                  </span>
                </span>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() =>
                    void call('ssh.forgetHostKey', { host: e.host }).then(
                      () => (toast('ok', 'Host key forgotten', 'The next connection asks again.'), known.reload()),
                      fail,
                    )
                  }
                  data-testid="known-host-forget"
                >
                  Forget
                </Button>
              </div>
            ))}
          </div>
        )}
      </Section>

      <HostDialog
        open={editing !== null}
        host={editing?.host ?? null}
        onClose={() => setEditing(null)}
        onSaved={(h) => {
          setSelected(h.id);
          setResults((r) => {
            const next = { ...r };
            delete next[h.id];
            return next;
          });
          toast('ok', `${h.name} saved`);
        }}
      />
      <ImportDialog open={importing} onClose={() => setImporting(false)} onImported={(n) => toast('ok', n ? `${n} host${n === 1 ? '' : 's'} imported` : 'Nothing new to import')} />
      <ConfirmDialog
        open={deleting !== null}
        onClose={() => setDeleting(null)}
        title={`Remove ${deleting?.name ?? ''}?`}
        description="The host and its stored password or passphrase are removed from Moon-Pie. Sessions that used it keep their transcript but can no longer run. Nothing changes on the host."
        confirmLabel="Remove"
        danger
        onConfirm={() => {
          const h = deleting!;
          setDeleting(null);
          void call('ssh.remove', { hostId: h.id }).catch(fail);
        }}
      />
    </div>
  );
}

/* ----------------------------------------------------------------- projects */

type Origin = 'empty' | 'template' | 'git';

function ProjectsTab() {
  const settings = useSettings();
  const server = activeServer(settings);
  const go = useApp((s) => s.go);
  const fail = useApp((s) => s.fail);
  const toast = useApp((s) => s.toast);
  const start = useStartSession();
  const serverId = server?.id ?? null;
  const list = useAsync(async () => (serverId ? call('projects.list', { serverId }) : null), [serverId]);
  const [selected, setSelected] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [deleting, setDeleting] = useState<ServerProject | null>(null);
  const [remote, setRemote] = useState<ServerProject | null>(null);
  const [settingsFor, setSettingsFor] = useState<string | null>(null);
  const [trashOpen, setTrashOpen] = useState(false);
  const [view, setView] = useState<'files' | 'sessions'>('files');
  // create form
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [origin, setOrigin] = useState<Origin>('empty');
  const [source, setSource] = useState('');
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const projects = list.data?.projects ?? [];
  const project = projects.find((p) => p.id === selected) ?? projects[0] ?? null;

  if (!server || !serverId) {
    return (
      <Callout tone="warn" title="No server" action={<Button onClick={() => go('settings', 'servers')}>Open Settings</Button>}>
        Add a Moon-Pie server first.
      </Callout>
    );
  }

  const create = async () => {
    setBusy(true);
    setFormError(null);
    try {
      const o = origin === 'empty' ? { type: 'empty' as const } : origin === 'template' ? { type: 'template' as const, template: source.trim() } : { type: 'git' as const, url: source.trim() };
      const p = await call('projects.create', { serverId, name: name.trim(), description: description.trim(), origin: o });
      setCreating(false);
      setSelected(p.id);
      list.reload();
      toast('ok', `Project "${p.name}" created`);
    } catch (err) {
      setFormError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const head = (
    <>
      <IconButton label="Reload" onClick={list.reload}>
        <RefreshCw size={15} />
      </IconButton>
      <Tooltip content="Deleted projects stay in the server's trash for a few days">
        <Button icon={<ArchiveRestore size={15} />} disabled={!list.data?.supported || list.data.forbidden} onClick={() => setTrashOpen(true)} data-testid="projects-trash">
          Trash
        </Button>
      </Tooltip>
      <Button
        variant="primary"
        icon={<Plus size={16} />}
        disabled={!list.data?.supported || list.data.forbidden}
        onClick={() => {
          setName('');
          setDescription('');
          setOrigin('empty');
          setSource('');
          setFormError(null);
          setCreating(true);
        }}
        data-testid="projects-create"
      >
        New project
      </Button>
    </>
  );

  return (
    <Section title={`Projects on ${server.name}`} description="A project is a folder on the Moon-Pie server. Work on it from here, or let the server run the whole session." actions={head}>
      {list.loading && !list.data ? (
        <div className="pcard center" style={{ height: 220 }}>
          <Spinner size={24} />
        </div>
      ) : list.error ? (
        <Callout tone="danger" title="Could not ask the server">
          {list.error}
        </Callout>
      ) : list.data && !list.data.supported ? (
        <div className="pcard" data-testid="projects-unsupported">
          <EmptyState
            illustration={<EmptyProjects />}
            artWidth={190}
            title="This server does not offer projects yet"
            description={`${server.name} answered that it has no projects API. Once the server is updated, its projects show up here. Until then agents can work on this computer or on an SSH host.`}
            action={
              <Button icon={<RefreshCw size={15} />} onClick={list.reload}>
                Check again
              </Button>
            }
          />
        </div>
      ) : list.data?.forbidden ? (
        <Callout tone="warn" title="This API key may not use projects" data-testid="projects-forbidden">
          The key for {server.name} lacks the <span className="mono">projects</span> scope. Ask the server owner for a key that has it.
        </Callout>
      ) : list.data?.error ? (
        <Callout tone="danger" title="Could not load projects">
          {list.data.error}
        </Callout>
      ) : null}
      {list.data?.supported && !list.data.forbidden && list.data.info && !list.data.info.sandbox.execAvailable && (
        <Callout tone="warn" title="No shell tools on this server" data-testid="projects-sandbox">
          {list.data.info.sandbox.detail || 'The server cannot run commands for agents, so only file tools work in server projects.'}
        </Callout>
      )}
      {list.data?.supported && !list.data.forbidden && list.data.info && list.data.info.sandbox.execAvailable && !list.data.info.sandbox.secure && (
        <Callout tone="danger" title="Commands on this server are not sandboxed">
          {list.data.info.sandbox.detail || 'Agent commands run as the server user, confined only by the project folder and the permission rules.'}
        </Callout>
      )}
      {!list.data || !list.data.supported || list.data.forbidden || list.data.error ? null : projects.length === 0 ? (
        <div className="pcard">
          <EmptyState illustration={<EmptyProjects />} artWidth={190} title="No projects yet" description="Create an empty project, start from a template, or clone a git repository onto the server." action={head} />
        </div>
      ) : (
        <div className="sshgrid">
          <div className="stack stack--tight" data-testid="project-list">
            {projects.map((p) => (
              <button key={p.id} type="button" className="listrow" data-active={p.id === project?.id} onClick={() => setSelected(p.id)} data-testid="project-row" data-project-name={p.name}>
                <span className="listrow__icon">{p.origin.type === 'git' ? <GitBranch size={16} /> : <Cloud size={16} />}</span>
                <span className="grow truncate">
                  <span className="listrow__title truncate" style={{ display: 'block' }}>
                    {p.name}
                  </span>
                  <span className="listrow__sub truncate" style={{ display: 'block' }}>
                    {p.description || (p.origin.type === 'git' ? p.origin.url : p.origin.type === 'template' ? `from ${p.origin.template}` : 'Empty project')}
                  </span>
                </span>
              </button>
            ))}
          </div>
          {project && (
            <div className="pcard stack" data-testid="project-detail">
              <div className="prjhead">
                <span className="prjhead__art">{project.origin.type === 'git' ? <GitBranch size={24} /> : project.origin.type === 'template' ? <LayoutTemplate size={24} /> : <Cloud size={24} />}</span>
                <div className="grow" style={{ minWidth: 0 }}>
                  <h3 className="truncate">{project.name}</h3>
                  <p className="muted small">
                    {project.description || 'No description'} · updated {formatRelativeTime(project.updated_at > 1e12 ? project.updated_at : project.updated_at * 1000)}
                  </p>
                  <ProjectBadges project={project} />
                </div>
                <Tooltip content="Network, sharing and MCP servers">
                  <IconButton label="Project settings" onClick={() => setSettingsFor(project.id)} data-testid="project-settings">
                    <Settings2 size={16} />
                  </IconButton>
                </Tooltip>
                <Tooltip content="Move the project to the server's trash">
                  <IconButton label="Delete project" onClick={() => setDeleting(project)} data-testid="project-delete">
                    <Trash2 size={16} />
                  </IconButton>
                </Tooltip>
              </div>
              <div className="grid grid--2">
                <button type="button" className="tile" onClick={() => start({ kind: 'project', serverId, projectId: project.id, projectName: project.name })} data-testid="project-run-local">
                  <span className="tile__icon">
                    <Laptop size={19} />
                  </span>
                  <span className="tile__title">Run the agent here</span>
                  <span className="tile__desc">The agent loop runs in this app; its tools read, write and run commands in the project on the server. You approve each step here.</span>
                </button>
                <button
                  type="button"
                  className="tile"
                  data-tone="gold"
                  onClick={() => setRemote(project)}
                  data-testid="project-run-server"
                >
                  <span className="tile__icon">
                    <CloudUpload size={19} />
                  </span>
                  <span className="tile__title">Start a session on the server</span>
                  <span className="tile__desc">The server runs the whole session and keeps going when this app is closed. This app follows along and answers approvals.</span>
                </button>
              </div>
              <div className="prjtabs">
                <Segmented<'files' | 'sessions'>
                  size="sm"
                  aria-label="Show"
                  value={view}
                  onChange={setView}
                  options={[
                    { value: 'files', label: 'Files', icon: <FolderTree size={13} /> },
                    { value: 'sessions', label: 'Server sessions', icon: <MessagesSquare size={13} /> },
                  ]}
                />
              </div>
              {view === 'files' ? (
                <ProjectFiles serverId={serverId} projectId={project.id} projectName={project.name} writable={!project.over_quota} />
              ) : (
                <ServerSessionsPanel serverId={serverId} projectId={project.id} projectName={project.name} />
              )}
            </div>
          )}
        </div>
      )}

      <Dialog
        open={creating}
        onClose={() => setCreating(false)}
        title="New server project"
        width={560}
        footer={
          <>
            <Button onClick={() => setCreating(false)}>Cancel</Button>
            <Button variant="primary" loading={busy} disabled={!name.trim() || (origin !== 'empty' && !source.trim())} onClick={() => void create()} data-testid="project-create-save">
              Create project
            </Button>
          </>
        }
      >
        <div className="stack">
          <Field label="Name">
            <Input autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="docs-site" data-testid="project-form-name" />
          </Field>
          <Field label="Description" optional>
            <Input value={description} onChange={(e) => setDescription(e.target.value)} placeholder="What this project is for" />
          </Field>
          <Field label="Start from">
            <Segmented<Origin>
              value={origin}
              onChange={(o) => (setOrigin(o), setSource(''))}
              aria-label="Origin"
              options={[
                { value: 'empty', label: 'Empty folder' },
                { value: 'template', label: 'Template' },
                { value: 'git', label: 'Git repository', icon: <GitBranch size={14} /> },
              ]}
            />
          </Field>
          {origin === 'template' && (
            <Field label="Template" hint={list.data?.info?.templates.find((t) => t.id === source)?.description ?? 'A template the server offers.'}>
              {list.data?.info?.templates.length ? (
                <Select value={list.data.info.templates.some((t) => t.id === source) ? source : ''} onChange={setSource} options={[{ value: '', label: 'Choose a template' }, ...list.data.info.templates.map((t) => ({ value: t.id, label: t.name }))]} />
              ) : (
                <Input className="mono" value={source} onChange={(e) => setSource(e.target.value)} placeholder="blank" spellCheck={false} />
              )}
            </Field>
          )}
          {origin === 'git' && (
            <Field label="Repository URL" hint="The server clones it; it needs access to the repository.">
              <Input className="mono" value={source} onChange={(e) => setSource(e.target.value)} placeholder="https://github.com/owner/repo.git" spellCheck={false} />
            </Field>
          )}
          {formError && (
            <Callout tone="danger" title="The server refused">
              {formError}
            </Callout>
          )}
        </div>
      </Dialog>

      <ServerSessionDialog serverId={serverId} project={remote} info={list.data?.info} onClose={() => setRemote(null)} />
      <ProjectSettingsDialog serverId={serverId} projectId={settingsFor} info={list.data?.info} onClose={() => setSettingsFor(null)} onSaved={() => list.reload()} />
      <ProjectTrashDialog serverId={serverId} open={trashOpen} onClose={() => setTrashOpen(false)} onRestored={(p) => (setSelected(p.id), list.reload())} />
      <ConfirmDialog
        open={deleting !== null}
        onClose={() => setDeleting(null)}
        title={`Move project "${deleting?.name ?? ''}" to the trash?`}
        description="Its running sessions stop. The folder and its sessions stay in the server's trash for a few days and can be restored with the Trash button; after that they are removed for good."
        confirmLabel="Move to trash"
        danger
        onConfirm={() => {
          const p = deleting!;
          setDeleting(null);
          void call('projects.remove', { serverId, projectId: p.id }).then(() => (toast('ok', `Project "${p.name}" moved to the trash`), list.reload()), fail);
        }}
      />
    </Section>
  );
}

/* ------------------------------------------------------------------- screen */

export default function EnvironmentsScreen() {
  const routeArg = useApp((s) => s.routeArg);
  const hostCount = useApp((s) => s.settings?.ssh.hosts.length ?? 0);
  const start = useStartSession();
  const [tab, setTab] = useState<Tab>(TABS.includes(routeArg as Tab) ? (routeArg as Tab) : 'local');
  useEffect(() => {
    if (TABS.includes(routeArg as Tab)) setTab(routeArg as Tab);
  }, [routeArg]);
  return (
    <div className="page" data-testid="places-screen">
      <div className="page__inner">
        <PageHeader icon={<Server size={22} />} title="Environments" description="Where agents work. The agent loop always runs in this app; its tools act on this computer, inside a Docker or Podman container, on an SSH host, or inside a project on your Moon-Pie server." />
        <div className="placetabs">
          {(
            [
              { id: 'local', label: 'This computer', icon: <Laptop size={15} /> },
              { id: 'containers', label: 'Containers', icon: <Container size={15} /> },
              { id: 'ssh', label: 'SSH hosts', icon: <Server size={15} />, count: hostCount },
              { id: 'projects', label: 'Server projects', icon: <Cloud size={15} /> },
            ] as { id: Tab; label: string; icon: ReactNode; count?: number }[]
          ).map((t) => (
            <button key={t.id} type="button" role="tab" aria-selected={tab === t.id} className="placetab" onClick={() => setTab(t.id)} data-testid={`places-tab-${t.id}`}>
              {t.icon}
              {t.label}
              {t.count ? <span className="placetab__count">{t.count}</span> : null}
            </button>
          ))}
        </div>
        {tab === 'local' && <LocalTab />}
        {tab === 'containers' && <ContainersTab onStart={start} />}
        {tab === 'ssh' && <SshTab />}
        {tab === 'projects' && <ProjectsTab />}
      </div>
    </div>
  );
}

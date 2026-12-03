import { useEffect, useMemo, useRef, useState } from 'react';
import { Eye, Globe, KeyRound, Pencil, Plug, Plus, RefreshCw, ScrollText, TerminalSquare, Trash2, Wrench, X } from 'lucide-react';
import { Badge, Button, Callout, ConfirmDialog, Dialog, EmptyState, Field, IconButton, Input, Segmented, Spinner, StatusPill, Switch, Tabs, Tooltip, TunnelWormhole } from '@moonpie/ui';
import { formatClock } from '@moonpie/ui/format';
import type { McpServerInput } from '../../shared/api';
import type { McpLogLine, McpServerView } from '../../shared/types';
import { call, errorMessage } from '../lib/ipc';
import { useApp } from '../lib/store';
import { LoadError, PathField, useAsync } from '../components/common';
import './mcp.css';

/** Split a command line into arguments: spaces separate, quotes group, a backslash escapes the next character. */
export function splitArgs(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  let started = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (quote) {
      if (c === quote) quote = null;
      else if (c === '\\' && quote === '"' && i + 1 < line.length && /["\\]/.test(line[i + 1]!)) cur += line[++i];
      else cur += c;
    } else if (c === '"' || c === "'") {
      quote = c;
      started = true;
    } else if (c === '\\' && i + 1 < line.length && /[\s"'\\]/.test(line[i + 1]!)) {
      cur += line[++i];
      started = true;
    } else if (/\s/.test(c)) {
      if (started) out.push(cur);
      cur = '';
      started = false;
    } else {
      cur += c;
      started = true;
    }
  }
  if (started) out.push(cur);
  return out;
}

export function joinArgs(args: string[]): string {
  return args.map((a) => (a === '' ? '""' : /[\s"'\\]/.test(a) ? `"${a.replace(/(["\\])/g, '\\$1')}"` : a)).join(' ');
}

interface KvRow {
  name: string;
  value: string;
  /** A value for this name is already in the keychain. */
  stored: boolean;
}

const STATE_LABEL: Record<string, string> = { connected: 'Connected', connecting: 'Connecting', reconnecting: 'Reconnecting', failed: 'Failed', disabled: 'Disabled', closed: 'Closed' };
const stateTone = (s: string) => (s === 'connected' ? 'ok' : s === 'failed' ? 'danger' : s === 'connecting' || s === 'reconnecting' ? 'warn' : 'neutral') as 'ok' | 'danger' | 'warn' | 'neutral';

function KvEditor({ rows, onChange, namePattern, nameHint, addLabel, testId }: { rows: KvRow[]; onChange: (rows: KvRow[]) => void; namePattern: RegExp; nameHint: string; addLabel: string; testId: string }) {
  const set = (i: number, patch: Partial<KvRow>) => onChange(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  return (
    <div className="kvrows">
      {rows.map((r, i) => (
        <div key={i} className="kvrow" data-testid={`${testId}-row`}>
          <Input size="sm" className="mono" value={r.name} onChange={(e) => set(i, { name: e.target.value, stored: false })} placeholder={nameHint} spellCheck={false} invalid={!!r.name && !namePattern.test(r.name)} aria-label="Name" data-testid={`${testId}-name`} />
          <Input size="sm" className="mono" type="password" value={r.value} onChange={(e) => set(i, { value: e.target.value })} placeholder={r.stored ? 'Stored · type to replace' : 'Value'} autoComplete="off" spellCheck={false} aria-label="Value" prefix={r.stored && !r.value ? <KeyRound size={13} /> : undefined} data-testid={`${testId}-value`} />
          <IconButton label="Remove" size="sm" onClick={() => onChange(rows.filter((_, j) => j !== i))}>
            <X size={14} />
          </IconButton>
        </div>
      ))}
      <div>
        <Button size="sm" variant="ghost" icon={<Plus size={14} />} onClick={() => onChange([...rows, { name: '', value: '', stored: false }])} data-testid={`${testId}-add`}>
          {addLabel}
        </Button>
      </div>
    </div>
  );
}

function EditDialog({ open, onClose, server, names, onSaved }: { open: boolean; onClose: () => void; server: McpServerView | null; names: string[]; onSaved: (name: string) => void }) {
  const [name, setName] = useState('');
  const [transport, setTransport] = useState<'stdio' | 'http'>('stdio');
  const [command, setCommand] = useState('');
  const [args, setArgs] = useState('');
  const [cwd, setCwd] = useState('');
  const [url, setUrl] = useState('');
  const [env, setEnv] = useState<KvRow[]>([]);
  const [headers, setHeaders] = useState<KvRow[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) {
      // Typed secrets must not linger in the page after the dialog closes.
      setEnv([]);
      setHeaders([]);
      return;
    }
    setName(server?.name ?? '');
    setTransport(server?.transport ?? 'stdio');
    setCommand(server?.command ?? '');
    setArgs(joinArgs(server?.args ?? []));
    setCwd(server?.cwd ?? '');
    setUrl(server?.url ?? '');
    setEnv((server?.envKeys ?? []).map((k) => ({ name: k, value: '', stored: true })));
    setHeaders((server?.headerKeys ?? []).map((k) => ({ name: k, value: '', stored: true })));
    setError(null);
  }, [open, server]);

  const envRe = /^[A-Za-z_][A-Za-z0-9_]*$/;
  const headerRe = /^[A-Za-z0-9-]+$/;
  const nameError = !name ? null : !/^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$/.test(name) ? 'Letters, digits, dash and underscore; at most 48 characters.' : name.includes('__') ? 'Two underscores in a row are not allowed.' : names.includes(name) && name !== server?.name ? 'Another server already has this name.' : null;
  const parsedArgs = useMemo(() => splitArgs(args), [args]);
  const rows = transport === 'stdio' ? env : headers;
  const rowsOk = rows.every((r) => !r.name || ((transport === 'stdio' ? envRe : headerRe).test(r.name) && (r.stored || r.value !== '')));
  const urlOk = /^https?:\/\/\S+$/i.test(url.trim());
  const valid = !!name && !nameError && rowsOk && (transport === 'stdio' ? !!command.trim() : urlOk);

  const save = async () => {
    setBusy(true);
    setError(null);
    const used = rows.filter((r) => r.name);
    const fresh = Object.fromEntries(used.filter((r) => r.value !== '').map((r) => [r.name, r.value]));
    const kept = used.filter((r) => r.stored && r.value === '').map((r) => r.name);
    const input: McpServerInput = {
      ...(server ? { originalName: server.name } : {}),
      name,
      transport,
      command: transport === 'stdio' ? command.trim() : null,
      args: transport === 'stdio' ? parsedArgs : [],
      cwd: transport === 'stdio' && cwd.trim() ? cwd.trim() : null,
      url: transport === 'http' ? url.trim() : null,
      enabled: server?.enabled ?? true,
      envKeys: transport === 'stdio' ? kept : [],
      headerKeys: transport === 'http' ? kept : [],
      ...(transport === 'stdio' ? { env: fresh } : { headers: fresh }),
    };
    try {
      await call('mcp.save', input);
      onSaved(name);
      onClose();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const preset = (p: 'fs' | 'http') => {
    if (p === 'fs') {
      setTransport('stdio');
      if (!name) setName('files');
      setCommand('npx');
      setArgs('-y @modelcontextprotocol/server-filesystem /path/to/share');
    } else {
      setTransport('http');
      if (!name) setName('tracker');
      setUrl('https://mcp.example.com/mcp');
      setHeaders([{ name: 'Authorization', value: '', stored: false }]);
    }
  };

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={server ? `Edit ${server.name}` : 'Add an MCP server'}
      description="MCP servers give agents extra tools: a database, a tracker, a browser. A stdio server is a program started on this computer; an HTTP server is reached over the network."
      width={640}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" loading={busy} disabled={!valid} onClick={() => void save()} data-testid="mcp-save">
            {server ? 'Save and reconnect' : 'Add and connect'}
          </Button>
        </>
      }
    >
      <div className="stack">
        {!server && (
          <div className="stack stack--tight">
            <div className="mcp__presets">
              <Button size="sm" icon={<TerminalSquare size={14} />} onClick={() => preset('fs')} data-testid="mcp-preset-fs">
                Example: filesystem server (npx)
              </Button>
              <Button size="sm" icon={<Globe size={14} />} onClick={() => preset('http')} data-testid="mcp-preset-http">
                Example: HTTP server
              </Button>
            </div>
            <span className="muted tiny">Examples only fill in the form. A stdio server runs a program on this computer with your user's rights: add only servers you trust.</span>
          </div>
        )}
        <div className="row row--top">
          <Field label="Name" htmlFor="mcp-name" error={nameError} className="grow" hint="Tools appear to the agent as mcp__name__tool">
            <Input id="mcp-name" className="mono" value={name} onChange={(e) => setName(e.target.value)} placeholder="files" spellCheck={false} invalid={!!nameError} data-testid="mcp-form-name" />
          </Field>
          <Field label="Transport">
            <span data-testid="mcp-form-transport">
              <Segmented
                value={transport}
                onChange={setTransport}
                aria-label="Transport"
                options={[
                  { value: 'stdio', label: 'stdio', icon: <TerminalSquare size={14} />, title: 'A program on this computer' },
                  { value: 'http', label: 'HTTP', icon: <Globe size={14} />, title: 'A streamable HTTP endpoint' },
                ]}
              />
            </span>
          </Field>
        </div>
        {transport === 'stdio' ? (
          <>
            <Field label="Command" htmlFor="mcp-command" hint="The program to start, e.g. npx, node, python3, uvx or a full path">
              <Input id="mcp-command" className="mono" value={command} onChange={(e) => setCommand(e.target.value)} placeholder="npx" spellCheck={false} data-testid="mcp-form-command" />
            </Field>
            <Field label="Arguments" htmlFor="mcp-args" optional hint={parsedArgs.length ? `${parsedArgs.length} argument${parsedArgs.length === 1 ? '' : 's'}: ${parsedArgs.map((a) => `[${a}]`).join(' ')}` : 'Separated by spaces; quote an argument that contains spaces. No shell is involved.'}>
              <Input id="mcp-args" className="mono" value={args} onChange={(e) => setArgs(e.target.value)} placeholder='-y @scope/server "/path with spaces"' spellCheck={false} data-testid="mcp-form-args" />
            </Field>
            <Field label="Working folder" optional>
              <PathField value={cwd} onChange={setCwd} placeholder="Default: the app's folder" testId="mcp-form-cwd" />
            </Field>
            <Field label="Environment variables" optional hint="Values are stored in your system keychain and are never shown again.">
              <KvEditor rows={env} onChange={setEnv} namePattern={envRe} nameHint="API_TOKEN" addLabel="Add a variable" testId="mcp-env" />
            </Field>
          </>
        ) : (
          <>
            <Field label="URL" htmlFor="mcp-url" error={url && !urlOk ? 'An http:// or https:// address.' : null}>
              <Input id="mcp-url" className="mono" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://mcp.example.com/mcp" spellCheck={false} data-testid="mcp-form-url" />
            </Field>
            <Field label="Headers" optional hint="For example Authorization. Values are stored in your system keychain and are never shown again.">
              <KvEditor rows={headers} onChange={setHeaders} namePattern={headerRe} nameHint="Authorization" addLabel="Add a header" testId="mcp-header" />
            </Field>
          </>
        )}
        {error && (
          <Callout tone="danger" title="Could not save">
            {error}
          </Callout>
        )}
      </div>
    </Dialog>
  );
}

function Logs({ name }: { name: string }) {
  const live = useApp((s) => s.mcpLog.length);
  const logs = useAsync(() => call('mcp.logs', { name }), [name, live]);
  const lines: McpLogLine[] = logs.data?.lines ?? [];
  const ref = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  useEffect(() => {
    const el = ref.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [lines.length]);
  return (
    <div ref={ref} className="mcplogs" data-testid="mcp-logs" onScroll={(e) => (stick.current = e.currentTarget.scrollHeight - e.currentTarget.scrollTop - e.currentTarget.clientHeight < 40)}>
      {lines.length === 0 && logs.error ? (
        <LoadError title="Could not read the log" error={logs.error} onRetry={logs.reload} />
      ) : lines.length === 0 ? (
        <span style={{ color: 'var(--mp-ink-4)' }}>Nothing logged yet. Connections, failures and tool calls show up here.</span>
      ) : (
        lines.map((l, i) => (
          <div key={`${l.ts}-${i}`} className="mcplog" data-level={l.level} data-testid="mcp-log-line">
            <time>{formatClock(l.ts, { seconds: true })}</time>
            <b>{l.level}</b>
            <span>{l.text}</span>
          </div>
        ))
      )}
    </div>
  );
}

export default function McpScreen() {
  const tick = useApp((s) => s.mcpTick);
  const fail = useApp((s) => s.fail);
  const toast = useApp((s) => s.toast);
  const list = useAsync(() => call('mcp.list'), [tick]);
  const servers = list.data?.servers ?? [];
  const [selected, setSelected] = useState<string | null>(null);
  const [tab, setTab] = useState<'tools' | 'logs'>('tools');
  const [editing, setEditing] = useState<McpServerView | 'new' | null>(null);
  const [removing, setRemoving] = useState<McpServerView | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const current = servers.find((s) => s.name === selected) ?? null;

  useEffect(() => {
    if (!current && servers.length) setSelected(servers[0]!.name);
  }, [current, servers]);

  // While a server is connecting, poll: tools arrive a moment after the status flips.
  const pending = servers.some((s) => s.state === 'connecting' || s.state === 'reconnecting');
  useEffect(() => {
    if (!pending) return;
    const t = setInterval(() => list.reload(), 1200);
    return () => clearInterval(t);
  }, [pending, list.reload]);

  const act = async (mark: string, fn: () => Promise<unknown>) => {
    setBusy(mark);
    try {
      await fn();
      list.reload();
    } catch (err) {
      fail(err);
    } finally {
      setBusy(null);
    }
  };

  const enabledTools = current?.tools.filter((t) => t.enabled).length ?? 0;

  return (
    <div className="mcp" data-testid="mcp-screen">
      <aside className="mcp__side">
        <div className="mcp__top">
          <div className="row row--between">
            <h2>
              <Plug size={20} /> MCP servers
            </h2>
            <Button size="sm" variant="primary" icon={<Plus size={15} />} onClick={() => setEditing('new')} data-testid="mcp-add">
              Add
            </Button>
          </div>
          <p className="muted small">Tool servers every agent in this app can use.</p>
        </div>
        <div className="mcp__list">
          {list.loading && !list.data ? (
            <div className="center" style={{ height: 160 }}>
              <Spinner />
            </div>
          ) : list.error ? (
            <Callout tone="danger" title="Could not list servers">
              {list.error}
            </Callout>
          ) : (
            servers.map((s) => (
              <div key={s.name} className="mcprow" data-active={s.name === selected} data-testid="mcp-row" data-name={s.name} data-state={s.state}>
                <button type="button" className="mcprow__main" onClick={() => setSelected(s.name)}>
                  <span className="mcprow__icon">{s.state === 'connecting' || s.state === 'reconnecting' ? <RefreshCw size={17} className="spin" /> : s.transport === 'stdio' ? <TerminalSquare size={17} /> : <Globe size={17} />}</span>
                  <span className="grow" style={{ minWidth: 0 }}>
                    <span className="mcprow__name mono truncate" style={{ display: 'block' }}>
                      {s.name}
                    </span>
                    <span className="mcprow__sub truncate" style={{ display: 'block' }}>
                      {STATE_LABEL[s.state] ?? s.state}
                      {s.state === 'connected' ? ` · ${s.toolCount} tool${s.toolCount === 1 ? '' : 's'}` : ''} · {s.transport}
                    </span>
                  </span>
                </button>
                <span data-testid="mcp-toggle" title={s.enabled ? 'Enabled' : 'Disabled'}>
                  <Switch checked={s.enabled} onChange={(v) => void act(`toggle:${s.name}`, () => call('mcp.setEnabled', { name: s.name, enabled: v }))} aria-label={`${s.enabled ? 'Disable' : 'Enable'} ${s.name}`} />
                </span>
              </div>
            ))
          )}
        </div>
      </aside>

      <section className="mcp__main">
        {servers.length === 0 && !list.loading ? (
          <div className="center">
            <EmptyState
              illustration={<TunnelWormhole />}
              artWidth={220}
              title="No MCP servers yet"
              description="The Model Context Protocol lets agents use tools from other programs: a filesystem share, a database, an issue tracker. Add a server and its tools join the agent's toolbox."
              action={
                <Button variant="primary" icon={<Plus size={16} />} onClick={() => setEditing('new')}>
                  Add an MCP server
                </Button>
              }
            />
          </div>
        ) : current ? (
          <div className="mcpdoc">
            <header className="mcpdoc__head">
              <span className="pagehead__icon" aria-hidden>
                {current.transport === 'stdio' ? <TerminalSquare size={22} /> : <Globe size={22} />}
              </span>
              <div className="grow" style={{ minWidth: 0 }}>
                <h1 className="mono">{current.name}</h1>
                <div className="row row--wrap" style={{ marginTop: 8 }}>
                  <span data-testid="mcp-state" data-state={current.state}>
                    <StatusPill status={current.state} label={STATE_LABEL[current.state] ?? current.state} tone={stateTone(current.state)} />
                  </span>
                  <Badge>{current.transport === 'stdio' ? 'stdio · runs on this computer' : 'HTTP'}</Badge>
                  {current.state === 'connected' && (
                    <Badge tone="accent" icon={<Wrench size={12} />}>
                      {enabledTools} of {current.toolCount} tools on
                    </Badge>
                  )}
                </div>
              </div>
              <div className="row">
                <Tooltip content="Restart the connection">
                  <Button icon={<RefreshCw size={15} />} loading={busy === 'reconnect'} disabled={!current.enabled} onClick={() => void act('reconnect', () => call('mcp.reconnect', { name: current.name }))} data-testid="mcp-reconnect">
                    Reconnect
                  </Button>
                </Tooltip>
                <Button icon={<Pencil size={15} />} onClick={() => setEditing(current)} data-testid="mcp-edit">
                  Edit
                </Button>
                <IconButton label="Remove" onClick={() => setRemoving(current)} data-testid="mcp-remove">
                  <Trash2 size={16} />
                </IconButton>
              </div>
            </header>

            <div className="mcpdoc__cmd" data-testid="mcp-command-line">
              {current.transport === 'stdio' ? (
                <>
                  <b>$</b> {current.command} {joinArgs(current.args)}
                  {current.cwd ? <span className="muted">{`   (in ${current.cwd})`}</span> : null}
                </>
              ) : (
                current.url
              )}
            </div>
            {(current.envKeys.length > 0 || current.headerKeys.length > 0) && (
              <div className="row row--wrap tiny muted" data-testid="mcp-secrets">
                <KeyRound size={13} /> {current.transport === 'stdio' ? 'Environment' : 'Headers'} in the keychain:
                {[...current.envKeys, ...current.headerKeys].map((k) => (
                  <Badge key={k} size="sm" className="mono">
                    {k} = ••••
                  </Badge>
                ))}
              </div>
            )}
            {current.error && (
              <Callout tone={current.state === 'failed' ? 'danger' : 'warn'} title={current.state === 'failed' ? 'The server could not be reached' : 'Last problem'}>
                <span className="selectable" data-testid="mcp-error">
                  {current.error}
                </span>
              </Callout>
            )}

            <Tabs
              value={tab}
              onChange={setTab}
              tabs={[
                { id: 'tools', label: 'Tools', icon: <Wrench size={15} />, count: current.tools.length },
                { id: 'logs', label: 'Log', icon: <ScrollText size={15} /> },
              ]}
            />
            {tab === 'tools' ? (
              current.tools.length === 0 ? (
                <p className="muted">{current.state === 'connected' ? 'This server offers no tools.' : current.enabled ? 'Tools are listed once the server is connected.' : 'The server is disabled. Switch it on to see its tools.'}</p>
              ) : (
                <>
                  <div className="mcptools">
                    {current.tools.map((t) => (
                      <div key={t.fullName} className="mcptool" data-testid="mcp-tool" data-tool={t.name} data-enabled={t.enabled}>
                        <div className="mcptool__text">
                          <div className="mcptool__name">
                            {t.name}
                            {t.readOnly ? (
                              <Badge size="sm" tone="ok" icon={<Eye size={11} />}>
                                read only
                              </Badge>
                            ) : (
                              <Badge size="sm" tone="warn">
                                asks first
                              </Badge>
                            )}
                          </div>
                          <div className="mcptool__desc">{t.description.replace(/\s*\(MCP server: [^)]+\)\s*$/, '') || 'No description.'}</div>
                        </div>
                        <span data-testid="mcp-tool-toggle">
                          <Switch checked={t.enabled} onChange={(v) => void act(`tool:${t.fullName}`, () => call('mcp.setToolEnabled', { fullName: t.fullName, enabled: v }))} aria-label={`${t.enabled ? 'Disable' : 'Enable'} ${t.name}`} />
                        </span>
                      </div>
                    ))}
                  </div>
                  <p className="muted small">
                    Tools a server marks as read only run without asking. Every other tool asks first in Ask and Auto mode, unless a rule such as <span className="mono">mcp__{current.name}__*</span> allows it. A tool that is switched off is hidden from agents; this applies from an agent's next message.
                  </p>
                </>
              )
            ) : (
              <Logs name={current.name} />
            )}
          </div>
        ) : null}
      </section>

      <EditDialog
        open={editing !== null}
        onClose={() => setEditing(null)}
        server={editing === 'new' ? null : editing}
        names={servers.map((s) => s.name)}
        onSaved={(name) => {
          setSelected(name);
          list.reload();
          toast('ok', `Saved ${name}`);
        }}
      />
      <ConfirmDialog
        open={removing !== null}
        onClose={() => setRemoving(null)}
        title="Remove this MCP server?"
        description={removing ? `"${removing.name}" is disconnected and its stored credentials are deleted. Agents lose its tools.` : ''}
        confirmLabel="Remove"
        danger
        onConfirm={() => {
          const s = removing;
          setRemoving(null);
          if (s) void act('remove', () => call('mcp.remove', { name: s.name })).then(() => setSelected(null));
        }}
      />
    </div>
  );
}

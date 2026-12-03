import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import { motion } from 'motion/react';
import { Archive, ArrowLeft, ChevronRight, Download, Files, GitBranch, HardDrive, MessagesSquare, MoreHorizontal, Network, Pencil, Plus, Repeat, Share2, Trash2, Upload, Webhook, Wrench } from 'lucide-react';
import {
  Badge, Button, Callout, Dialog, EmptyScene, EmptyState, IconAgent, IconButton, IconFleet, IconTokens, Menu, NotFoundCrater, Skeleton, Switch, Tabs, Tooltip,
  formatBytes, formatRelativeTime, formatTokens, useToast, useConfirm,
} from '@moonpie/ui';
import { CopyButton } from '@moonpie/ui/markdown';
import { ApiError, api, invalidateQueries, useQuery } from '../../api';
import type { AgentSession, FileNode, LlmModelInfo, Project } from '../../api';
import { useAuth } from '../../app/auth';
import { Page } from '../../components/Page';
import { FileTree, defaultFile } from './FileTree';
import { FileViewer, saveBlob } from './FileViewer';
import { NewSessionDialog } from './NewSessionDialog';
import { DeleteProjectDialog, EditProjectDialog } from './ProjectDialogs';
import { ProjectHooksDialog } from './ProjectHooksDialog';
import { AgentsGate, ProjectTile, SandboxNotice, SessionStatePill, modelLabel, originMeta, ownerLabel, shortGit, useAgentsInfo, useLlmModels, useNarrow } from './shared';
import { isBusy } from './lib/reduce';
import './agents.css';

export default function ProjectPage() {
  return <AgentsGate><ProjectView /></AgentsGate>;
}

const NETWORK_SHORT = { none: 'no network', egress: 'outbound web only', host: 'host network' } as const;
/** Session data the server keeps inside the project folder; not something to browse. */
const HIDDEN = new Set(['.moonpie']);

/** The tree two levels deep, plus the folders opened below that, merged into one tree. */
function useProjectTree(projectId: string) {
  const root = useQuery(['agents:files', projectId], (signal) => api.projects.tree(projectId, { depth: 2 }, { signal }), { refreshMs: 15_000 });
  const [extra, setExtra] = useState<Map<string, FileNode[]>>(() => new Map());
  const [loading, setLoading] = useState<Set<string>>(() => new Set());
  // Folders whose contents could not be read, with why: shown as "Could not load" with a retry, not as empty.
  const [failed, setFailed] = useState<Map<string, string>>(() => new Map());
  const asked = useRef(new Set<string>());
  useEffect(() => {
    setExtra(new Map());
    setLoading(new Set());
    setFailed(new Map());
    asked.current = new Set();
  }, [projectId]);
  const fetchDir = useCallback(async (path: string): Promise<void> => {
    try {
      const node = await api.projects.tree(projectId, { path, depth: 2 });
      setExtra((cur) => new Map(cur).set(path, node.children ?? []));
      setFailed((cur) => {
        if (!cur.has(path)) return cur;
        const next = new Map(cur);
        next.delete(path);
        return next;
      });
    } catch (e) {
      setFailed((cur) => new Map(cur).set(path, e instanceof Error ? e.message : String(e)));
    } finally {
      setLoading((cur) => {
        const next = new Set(cur);
        next.delete(path);
        return next;
      });
    }
  }, [projectId]);
  const load = useCallback((path: string) => {
    if (asked.current.has(path)) return;
    asked.current.add(path);
    setLoading((cur) => new Set(cur).add(path));
    void fetchDir(path);
  }, [fetchDir]);
  const retry = useCallback((path: string) => {
    asked.current.delete(path);
    load(path);
  }, [load]);
  // Folders loaded on demand go stale with the rest of the tree: refresh them when the root refreshes.
  const stamp = root.updatedAt;
  useEffect(() => {
    for (const path of asked.current) void fetchDir(path);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stamp]);
  const nodes = useMemo(() => {
    if (!root.data) return undefined;
    const merge = (list: readonly FileNode[]): FileNode[] =>
      list.map((n) => {
        if (n.type !== 'dir') return n;
        const children = n.children ?? extra.get(n.path);
        return children ? { ...n, children: merge(children) } : n;
      });
    return merge((root.data.children ?? []).filter((n) => !HIDDEN.has(n.name)));
  }, [root.data, extra]);
  return { nodes, error: root.error, refetch: root.refetch, load, loading, failed, retry, truncated: root.data?.truncated === true };
}

function ProjectView() {
  const { projectId = '' } = useParams();
  const navigate = useNavigate();
  const toast = useToast();
  const { user, has } = useAuth();
  const [params, setParams] = useSearchParams();
  const project = useQuery(['agents:project', projectId], (signal) => api.projects.get(projectId, { signal }), { refreshMs: 8000 });
  const [archived, setArchived] = useState(false);
  const sessionsQ = useQuery(['agents:sessions', projectId, archived], (signal) => api.projects.sessions(projectId, archived ? undefined : { archived: false }, { signal }), { refreshMs: 4000 });
  const tree = useProjectTree(projectId);
  const info = useAgentsInfo();
  const { models } = useLlmModels();
  const stacked = useNarrow(1180);
  const phone = useNarrow(760);
  const [tab, setTab] = useState<'files' | 'sessions'>('files');
  const [newSession, setNewSession] = useState(false);
  const [editing, setEditing] = useState<Project | null>(null);
  const [hooksFor, setHooksFor] = useState<Project | null>(null);
  const [deleting, setDeleting] = useState<Project | null>(null);
  const [working, setWorking] = useState<'upload' | 'archive' | null>(null);
  const uploadRef = useRef<HTMLInputElement>(null);

  const fileParam = params.get('file');
  const [picked, setPicked] = useState<string | null>(fileParam);
  // On wide screens open something useful at once; on a phone the tree comes first.
  const auto = !phone && !picked && tree.nodes ? defaultFile(tree.nodes) : null;
  const selected = picked ?? auto;
  // The open file has unsaved edits (FileViewer reports it): picking another file or closing it asks first.
  const fileDirty = useRef(false);
  const confirm = useConfirm();
  const pickedRef = useRef(picked);
  pickedRef.current = picked;
  // A link to another file (a file chip in a session, the browser's back button) changes `?file=`: with unsaved edits
  // it asks too, and "Keep editing" puts the open file back into the address.
  useEffect(() => {
    if (fileParam === pickedRef.current) return;
    if (!fileDirty.current) {
      setPicked(fileParam);
      return;
    }
    let live = true;
    void confirm({ title: 'Discard your edits?', description: `The changes to ${pickedRef.current ?? 'this file'} are not saved.`, confirmLabel: 'Discard', cancelLabel: 'Keep editing', danger: true }).then((ok) => {
      if (!live) return;
      if (ok) {
        fileDirty.current = false;
        setPicked(fileParam);
        return;
      }
      setParams((cur) => {
        const next = new URLSearchParams(cur);
        if (pickedRef.current) next.set('file', pickedRef.current);
        else next.delete('file');
        return next;
      }, { replace: true });
    });
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fileParam, projectId]);
  const select = (path: string | null): void => {
    void (async () => {
      if (path !== selected && fileDirty.current && !(await confirm({ title: 'Discard your edits?', description: `The changes to ${selected ?? 'this file'} are not saved.`, confirmLabel: 'Discard', cancelLabel: 'Keep editing', danger: true }))) return;
      fileDirty.current = false;
      apply(path);
    })();
  };
  const apply = (path: string | null): void => {
    setPicked(path);
    const next = new URLSearchParams(params);
    if (path) next.set('file', path);
    else next.delete('file');
    setParams(next, { replace: true });
  };

  const p = project.data;
  if (project.error && !p) {
    const missing = project.error instanceof ApiError && project.error.status === 404;
    return (
      <Page title="Project" eyebrow={<Crumb />}>
        <EmptyState
          illustration={<NotFoundCrater />}
          artWidth={280}
          title={missing ? 'No such project' : 'Could not load this project'}
          description={missing ? 'It may be in the trash, belong to someone else, or the link is old.' : project.error.message}
          action={missing ? <Button onClick={() => navigate('/agents')}>Back to projects</Button> : <Button onClick={() => void project.refetch()}>Retry</Button>}
        />
      </Page>
    );
  }

  const sessions = sessionsQ.data ?? [];
  const live = sessions.filter((s) => isBusy(s.state)).length;
  const origin = p ? originMeta(p.origin, info.data?.templates) : null;
  const writable = !!p && p.deleted_at === null;
  const fill = p ? Math.max(p.size_bytes / p.quota.max_bytes, p.file_count / p.quota.max_files) : 0;

  const upload = async (file: File | undefined): Promise<void> => {
    if (!file || !p) return;
    const max = info.data?.policy.project_max_bytes;
    if (max && file.size > max) {
      toast.error('That archive is too large', `A project may hold ${formatBytes(max)}.`);
      return;
    }
    setWorking('upload');
    try {
      const res = await api.projects.upload(p.id, file);
      void tree.refetch();
      void project.refetch();
      toast.ok(`${res.files} ${res.files === 1 ? 'file' : 'files'} unpacked`, res.skipped.length > 0 ? `${res.skipped.length} skipped: ${res.skipped.slice(0, 3).map((x) => `${x.path} (${x.reason})`).join(', ')}${res.skipped.length > 3 ? '…' : ''}` : formatBytes(res.bytes));
    } catch (e) {
      toast.error('Could not unpack the archive', e instanceof Error ? e.message : undefined);
    } finally {
      setWorking(null);
    }
  };
  const download = async (): Promise<void> => {
    if (!p) return;
    setWorking('archive');
    try {
      saveBlob(await api.projects.archiveBlob(p.id), `${p.name.replace(/[^\w.-]+/g, '-') || p.id}.zip`);
    } catch (e) {
      toast.error('Could not download the project', e instanceof Error ? e.message : undefined);
    } finally {
      setWorking(null);
    }
  };

  const treePane = tree.nodes ? (
    <FileTree nodes={tree.nodes} selected={selected} onSelect={select} onLoad={tree.load} loading={tree.loading} failed={tree.failed} onRetry={tree.retry} />
  ) : tree.error ? (
    <Callout tone="danger" title="Could not list the files" action={<Button size="sm" onClick={() => void tree.refetch()}>Retry</Button>}>{tree.error.message}</Callout>
  ) : (
    <div className="ag-tree ag-tree--loading">{[60, 80, 50, 70, 45, 65, 75, 40].map((w, i) => <Skeleton key={i} style={{ width: `${w}%`, height: 14 }} />)}</div>
  );
  const onFileChanged = (deleted: boolean): void => {
    void tree.refetch();
    if (deleted) select(null);
  };
  const sessionsPane = (
    <SessionsPane sessions={sessions} loading={sessionsQ.loading} error={sessionsQ.error} models={models} me={user?.id} archived={archived} onArchived={setArchived} onNew={() => setNewSession(true)} />
  );

  return (
    <Page
      width="wide"
      fill={!stacked}
      className="ag-project"
      eyebrow={<Crumb />}
      icon={p ? <ProjectTile project={p} size={40} /> : undefined}
      title={p?.name ?? <Skeleton style={{ width: 220, height: 30 }} />}
      docTitle={p?.name ?? 'Project'}
      description={
        p ? (
          <span className="ag-project__desc">
            {p.description || <span className="mp-muted">No description yet.</span>}
            <IconButton size="sm" label="Project settings" className="ag-project__edit" onClick={() => setEditing(p)}><Pencil size={13} /></IconButton>
          </span>
        ) : undefined
      }
      actions={
        p ? (
          <>
            <Button variant="primary" icon={<Plus size={16} />} onClick={() => setNewSession(true)}>New session</Button>
            <Menu
              label="Project actions"
              trigger={<IconButton label="Project actions" variant="outline" loading={working !== null}><MoreHorizontal size={17} /></IconButton>}
              items={[
                { id: 'edit', label: 'Settings', icon: <Pencil size={15} />, onSelect: () => setEditing(p) },
                { id: 'hooks', label: 'Hooks', icon: <Webhook size={15} />, hint: 'commands around agent actions', onSelect: () => setHooksFor(p) },
                { id: 'fleet', label: 'Start a fleet here', icon: <IconFleet size={15} />, onSelect: () => navigate(`/agents/fleets?new=${p.id}`) },
                { separator: true },
                { id: 'upload', label: 'Upload a zip', icon: <Upload size={15} />, hint: 'unpacked into the folder', onSelect: () => uploadRef.current?.click() },
                { id: 'download', label: 'Download as zip', icon: <Download size={15} />, onSelect: () => void download() },
                { separator: true },
                { id: 'delete', label: 'Move to trash', icon: <Trash2 size={15} />, danger: true, onSelect: () => setDeleting(p) },
              ]}
            />
            <input ref={uploadRef} type="file" accept=".zip,application/zip" hidden onChange={(e) => { void upload(e.target.files?.[0]); e.target.value = ''; }} />
          </>
        ) : undefined
      }
      toolbar={
        p && origin ? (
          <div className="ag-project__meta">
            <Badge icon={origin.icon}>{origin.label}</Badge>
            {p.origin.type === 'git' && (
              <span className="ag-project__git">
                <GitBranch size={13} aria-hidden />
                <span className="mp-mono mp-truncate" title={p.origin.url}>{shortGit(p.origin.url)}</span>
                <CopyButton className="ag-iconcopy" text={p.origin.url} label="Copy git URL" />
              </span>
            )}
            <span className="ag-project__fact mp-num"><Files size={13} aria-hidden /> {p.file_count} {p.file_count === 1 ? 'file' : 'files'}</span>
            <Tooltip content={`${formatBytes(p.size_bytes)} of ${formatBytes(p.quota.max_bytes)} and ${p.file_count.toLocaleString('en-US')} of ${p.quota.max_files.toLocaleString('en-US')} files, as last measured.`}>
              <span className="ag-project__fact mp-num"><HardDrive size={13} aria-hidden /> {formatBytes(p.size_bytes)}{fill > 0.5 ? ` · ${Math.round(fill * 100)}% of quota` : ''}</span>
            </Tooltip>
            <span className="ag-project__fact mp-num"><MessagesSquare size={13} aria-hidden /> {p.session_count} {p.session_count === 1 ? 'session' : 'sessions'}</span>
            <Tooltip content="What commands run by agents in this project can reach."><span className="ag-project__fact"><Network size={13} aria-hidden /> {NETWORK_SHORT[p.network]}</span></Tooltip>
            {p.shared_with.length > 0 && <Badge icon={<Share2 size={12} />} title={p.shared_with.join(', ')}>Shared with {p.shared_with.length} {p.shared_with.length === 1 ? 'key' : 'keys'}</Badge>}
            {p.mcp_servers.length > 0 && <Badge title={p.mcp_servers.map((m) => m.name).join(', ')}>{p.mcp_servers.length} MCP {p.mcp_servers.length === 1 ? 'server' : 'servers'}</Badge>}
            {user && p.owner !== `user:${user.id}` && <Badge>Owner: {ownerLabel(p.owner, user.id)}</Badge>}
            {live > 0 && <Badge tone="accent" dot pulse>{live} active now</Badge>}
            <span className="ag-project__fact mp-muted">updated {formatRelativeTime(p.updated_at * 1000)}</span>
          </div>
        ) : undefined
      }
    >
      {p?.over_quota && (
        <Callout tone="danger" title="This project is over its quota">
          It holds {formatBytes(p.size_bytes)} in {p.file_count.toLocaleString('en-US')} files; the limit is {formatBytes(p.quota.max_bytes)} and {p.quota.max_files.toLocaleString('en-US')} files. Commands and writes are refused until files are removed.
        </Callout>
      )}
      <SandboxNotice info={info.data} />
      {stacked ? (
        <>
          <Tabs
            aria-label="Project sections"
            value={tab}
            onChange={setTab}
            tabs={[
              { id: 'files', label: 'Files', icon: <Files size={15} />, ...(p ? { count: p.file_count } : {}) },
              { id: 'sessions', label: 'Sessions', icon: <IconAgent size={15} />, ...(sessionsQ.data ? { count: sessions.length } : {}) },
            ]}
          />
          {tab === 'files' ? (
            phone ? (
              <div className="ag-pane ag-pane--tree ag-pane--flow">{treePane}</div>
            ) : (
              <div className="ag-panes ag-panes--two">
                <div className="ag-pane ag-pane--tree">{treePane}</div>
                <div className="ag-pane ag-pane--viewer"><FileViewer projectId={projectId} path={selected} writable={writable} onChanged={onFileChanged} onDirtyChange={(d) => { fileDirty.current = d; }} /></div>
              </div>
            )
          ) : (
            sessionsPane
          )}
          <Dialog open={phone && !!picked} onClose={() => select(null)} full dismissable={false} className="ag-viewer-dialog">
            <FileViewer projectId={projectId} path={picked} writable={writable} onClose={() => select(null)} onChanged={onFileChanged} onDirtyChange={(d) => { fileDirty.current = d; }} />
          </Dialog>
        </>
      ) : (
        <div className="ag-panes">
          <motion.div className="ag-pane ag-pane--tree" initial={{ opacity: 0, x: -12 }} animate={{ opacity: 1, x: 0 }} transition={{ duration: 0.35 }}>{treePane}</motion.div>
          <motion.div className="ag-pane ag-pane--viewer" initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.35, delay: 0.05 }}>
            <FileViewer projectId={projectId} path={selected} writable={writable} onChanged={onFileChanged} onDirtyChange={(d) => { fileDirty.current = d; }} />
          </motion.div>
          <motion.div className="ag-pane ag-pane--sessions" initial={{ opacity: 0, x: 12 }} animate={{ opacity: 1, x: 0 }} transition={{ duration: 0.35, delay: 0.1 }}>{sessionsPane}</motion.div>
        </div>
      )}
      {p && <NewSessionDialog project={p} open={newSession} onClose={() => setNewSession(false)} />}
      <EditProjectDialog project={editing} onClose={() => setEditing(null)} info={info.data} />
      <ProjectHooksDialog project={hooksFor} canManage={!!hooksFor && (has('admin') || (!!user && hooksFor.owner === `user:${user.id}`))} onClose={() => setHooksFor(null)} />
      <DeleteProjectDialog project={deleting} onClose={() => setDeleting(null)} onDeleted={() => navigate('/agents')} />
    </Page>
  );
}

function Crumb() {
  return (
    <Link to="/agents" className="ag-crumb">
      <ArrowLeft size={12} aria-hidden /> Projects
    </Link>
  );
}

interface SessionsPaneProps {
  sessions: AgentSession[];
  loading: boolean;
  error: Error | null;
  models: readonly LlmModelInfo[];
  me: string | undefined;
  archived: boolean;
  onArchived: (v: boolean) => void;
  onNew: () => void;
}

function SessionsPane({ sessions, loading, error, models, me, archived, onArchived, onNew }: SessionsPaneProps) {
  const ordered = useMemo(() => [...sessions].sort((a, b) => Number(isBusy(b.state)) - Number(isBusy(a.state)) || b.updated_at - a.updated_at), [sessions]);
  return (
    <div className="ag-sessions">
      <div className="ag-sessions__head">
        <h2 className="ag-pane__title"><IconAgent size={17} /> Sessions</h2>
        <span className="mp-muted mp-num">{loading ? '' : sessions.length}</span>
        <span className="mp-grow" />
        <Switch checked={archived} onChange={onArchived} label="Archived" className="ag-sessions__archived" />
        <Button size="sm" icon={<Plus size={14} />} onClick={onNew}>New</Button>
      </div>
      <div className="ag-sessions__list">
        {loading && [0, 1, 2].map((i) => <Skeleton key={i} style={{ height: 92, borderRadius: 14 }} />)}
        {error && sessions.length === 0 && !loading && <Callout tone="danger" title="Could not load the sessions">{error.message}</Callout>}
        {!loading && !error && sessions.length === 0 && (
          <EmptyState
            compact
            illustration={<EmptyScene name="no-sessions" />}
            artWidth={170}
            title="No sessions yet"
            description="Start one and an agent gets to work in this folder."
            action={<Button variant="primary" size="sm" icon={<Plus size={14} />} onClick={onNew}>New session</Button>}
          />
        )}
        {ordered.map((s, i) => (
          <motion.div key={s.id} layout initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} transition={{ type: 'spring', stiffness: 380, damping: 32, delay: Math.min(i, 6) * 0.04 }}>
            <SessionRow session={s} model={modelLabel(models, s.model)} me={me} />
          </motion.div>
        ))}
      </div>
    </div>
  );
}

const SessionRow = memo(function SessionRow({ session: s, model, me }: { session: AgentSession; model: string; me: string | undefined }) {
  const active = isBusy(s.state);
  const mine = !me || s.owner === `user:${me}`;
  return (
    <Link to={`/agents/sessions/${s.id}`} className={`ag-srow ag-srow--${s.state}`}>
      <div className="ag-srow__top">
        <SessionStatePill state={s.state} size="sm" />
        {s.fleet_id && <Badge size="sm" icon={<IconFleet size={12} />}>Fleet</Badge>}
        {s.archived && <Badge size="sm" icon={<Archive size={11} />}>Archived</Badge>}
        {!mine && <Badge size="sm">{ownerLabel(s.owner, me)}</Badge>}
        <span className="mp-grow" />
        <span className="ag-srow__when mp-num">{formatRelativeTime(s.updated_at * 1000)}</span>
      </div>
      <div className="ag-srow__title">{s.title}</div>
      {(s.state === 'failed' || s.state === 'interrupted') && s.error && <div className="ag-srow__prompt">{s.error}</div>}
      {s.state === 'awaiting_permission' && s.pending_permissions[0] && <div className="ag-srow__prompt mp-mono">{s.pending_permissions[0].summary}</div>}
      {s.state === 'awaiting_input' && s.pending_questions[0] && <div className="ag-srow__prompt">{s.pending_questions[0].question}</div>}
      <div className="ag-srow__meta mp-num">
        <span className="ag-srow__model">{model}</span>
        <Tooltip content="Tokens in / out"><span><IconTokens size={13} /> {formatTokens(s.usage.prompt_tokens)} / {formatTokens(s.usage.completion_tokens)}</span></Tooltip>
        <Tooltip content="Tool calls"><span><Wrench size={12} aria-hidden /> {s.tool_calls}</span></Tooltip>
        <Tooltip content="Model turns in the last run"><span><Repeat size={12} aria-hidden /> {s.turns}</span></Tooltip>
        <ChevronRight size={15} className="ag-srow__go" aria-hidden />
      </div>
      {active && <span className="ag-srow__beam" aria-hidden />}
    </Link>
  );
});

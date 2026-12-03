/**
 * Files of a server project through the project file API (`/tree`, `/files/*`, `/upload`, `/archive`): a tree with
 * a filter box and tick boxes for deleting many files at once, a viewer (code, markdown, images), zip upload into
 * a folder and a download of the whole project as a zip.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  CheckSquare, ChevronRight, Code2, Download, Eye, File, FileArchive, FileCode2, FileImage, FileJson, FileText, Folder, FolderOpen,
  RefreshCw, Search, Square, Trash2, Upload, X,
} from 'lucide-react';
import { Badge, Button, Callout, Checkbox, ConfirmDialog, EmptyState, IconButton, Input, Segmented, Skeleton, Spinner, Tooltip, formatBytes, formatRelativeTime } from '@moonpie/ui';
import { CodeBlock, Markdown } from '@moonpie/ui/markdown';
import type { FileContent, FileNode } from '@moonpie/shared';
import { call, errorMessage } from '../../lib/ipc';
import { useApp } from '../../lib/store';

const IMG: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', avif: 'image/avif' };
const ext = (p: string) => (/\.([^./]+)$/.exec(p)?.[1] ?? '').toLowerCase();

export function FileIcon({ name, dir, open, size = 15 }: { name: string; dir?: boolean; open?: boolean; size?: number }) {
  if (dir) return open ? <FolderOpen size={size} className="pfiles__ico pfiles__ico--dir" /> : <Folder size={size} className="pfiles__ico pfiles__ico--dir" />;
  const e = ext(name);
  if (IMG[e]) return <FileImage size={size} className="pfiles__ico pfiles__ico--img" />;
  if (e === 'json' || e === 'yaml' || e === 'yml' || e === 'toml') return <FileJson size={size} className="pfiles__ico pfiles__ico--data" />;
  if (e === 'md' || e === 'txt' || e === 'rst') return <FileText size={size} className="pfiles__ico pfiles__ico--doc" />;
  if (e === 'zip' || e === 'gz' || e === 'tar' || e === 'tgz') return <FileArchive size={size} className="pfiles__ico" />;
  if (/^(ts|tsx|js|jsx|mjs|cjs|py|rs|go|java|c|cc|cpp|h|hpp|rb|php|sh|css|html|vue|svelte|kt|swift|cs|sql)$/.test(e)) return <FileCode2 size={size} className="pfiles__ico pfiles__ico--code" />;
  return <File size={size} className="pfiles__ico" />;
}

/** Replace the children of `path` inside `root` (immutable). */
export function graft(root: FileNode, path: string, children: FileNode[]): FileNode {
  if (root.path === path) return { ...root, children };
  if (!root.children) return root;
  return { ...root, children: root.children.map((c) => (c.type === 'dir' && (path === c.path || path.startsWith(`${c.path}/`)) ? graft(c, path, children) : c)) };
}

/** Files whose path contains `q`, with the folders leading to them. */
export function filterNodes(nodes: readonly FileNode[], q: string): FileNode[] {
  const out: FileNode[] = [];
  for (const n of nodes) {
    if (n.type === 'dir') {
      const kids = filterNodes(n.children ?? [], q);
      if (kids.length || n.name.toLowerCase().includes(q)) out.push({ ...n, children: kids });
    } else if (n.path.toLowerCase().includes(q)) out.push(n);
  }
  return out;
}

/** Drop paths inside a folder that is itself in the list: deleting the folder takes them along. */
export function topmost(paths: readonly string[]): string[] {
  const set = new Set(paths);
  return [...set].filter((p) => !p.split('/').slice(0, -1).some((_, i, parts) => set.has(parts.slice(0, i + 1).join('/'))));
}

interface Row {
  node: FileNode;
  depth: number;
  open: boolean;
}

export function ProjectFiles({ serverId, projectId, projectName, writable = true }: { serverId: string; projectId: string; projectName: string; writable?: boolean }) {
  const toast = useApp((s) => s.toast);
  const fail = useApp((s) => s.fail);
  const [root, setRoot] = useState<FileNode | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(new Set<string>());
  const [expanded, setExpanded] = useState(new Set<string>());
  const [selected, setSelected] = useState<string | null>(null);
  const [checked, setChecked] = useState(new Set<string>());
  const [query, setQuery] = useState('');
  const [confirmDelete, setConfirmDelete] = useState<string[] | null>(null);
  const [busy, setBusy] = useState<'upload' | 'archive' | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      setRoot(await call('projects.tree', { serverId, projectId, path: '', depth: 2 }));
    } catch (err) {
      setError(errorMessage(err));
    }
  }, [serverId, projectId]);

  useEffect(() => {
    setRoot(null);
    setSelected(null);
    setChecked(new Set());
    setExpanded(new Set());
    void load();
  }, [load]);

  const openDir = async (node: FileNode) => {
    const next = new Set(expanded);
    if (next.has(node.path)) next.delete(node.path);
    else next.add(node.path);
    setExpanded(next);
    if (!node.children && !loading.has(node.path)) {
      setLoading((l) => new Set(l).add(node.path));
      try {
        const sub = await call('projects.tree', { serverId, projectId, path: node.path, depth: 1 });
        setRoot((r) => (r ? graft(r, node.path, sub.children ?? []) : r));
      } catch (err) {
        fail(err, 'Could not open the folder');
      } finally {
        setLoading((l) => {
          const n = new Set(l);
          n.delete(node.path);
          return n;
        });
      }
    }
  };

  const q = query.trim().toLowerCase();
  const rows = useMemo(() => {
    const out: Row[] = [];
    const walk = (list: readonly FileNode[], depth: number) => {
      for (const node of [...list].sort((a, b) => Number(b.type === 'dir') - Number(a.type === 'dir') || a.name.localeCompare(b.name))) {
        const open = node.type === 'dir' && (q !== '' || expanded.has(node.path));
        out.push({ node, depth, open });
        if (open && node.children) walk(node.children, depth + 1);
      }
    };
    const top = root?.children ?? [];
    walk(q ? filterNodes(top, q) : top, 0);
    return out;
  }, [root, expanded, q]);

  // The folder zips go into: the open folder of the selected file, else the root.
  const targetDir = selected && selected.includes('/') ? selected.slice(0, selected.lastIndexOf('/')) : '';
  const toggleCheck = (path: string, on: boolean) => {
    const n = new Set(checked);
    if (on) n.add(path);
    else n.delete(path);
    setChecked(n);
  };
  const visiblePaths = rows.map((r) => r.node.path);
  const allChecked = visiblePaths.length > 0 && visiblePaths.every((p) => checked.has(p));

  const upload = async () => {
    setBusy('upload');
    try {
      const res = await call('projects.uploadZip', { serverId, projectId, path: targetDir });
      if (res) {
        toast('ok', `Uploaded ${res.files} files (${formatBytes(res.bytes)})`, res.skipped.length ? `${res.skipped.length} skipped, for example ${res.skipped[0]!.path}: ${res.skipped[0]!.reason}` : targetDir ? `Into ${targetDir}/` : undefined);
        void load();
      }
    } catch (err) {
      fail(err, 'Could not upload the zip');
    } finally {
      setBusy(null);
    }
  };
  const archive = async () => {
    setBusy('archive');
    try {
      const res = await call('projects.downloadArchive', { serverId, projectId, name: projectName });
      if (res) toast('ok', `Saved ${formatBytes(res.bytes)}`, res.path);
    } catch (err) {
      fail(err, 'Could not download the project');
    } finally {
      setBusy(null);
    }
  };
  const removeChecked = async (paths: string[]) => {
    try {
      const res = await call('projects.removeFiles', { serverId, projectId, paths });
      if (res.done.length) toast('ok', `Deleted ${res.done.length} ${res.done.length === 1 ? 'item' : 'items'}`);
      if (res.failed.length) toast('danger', `${res.failed.length} could not be deleted`, `${res.failed[0]!.id}: ${res.failed[0]!.error}`);
      setChecked(new Set());
      if (selected && res.done.some((p) => selected === p || selected.startsWith(`${p}/`))) setSelected(null);
      void load();
    } catch (err) {
      fail(err, 'Could not delete');
    }
  };

  return (
    <div className="pfiles" data-testid="project-files">
      <div className="pfiles__bar">
        <Input size="sm" type="search" className="grow" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Find a file" aria-label="Find a file" prefix={<Search size={14} />} />
        <Tooltip content="Reload the file list">
          <IconButton size="sm" label="Reload files" onClick={() => void load()}>
            <RefreshCw size={14} />
          </IconButton>
        </Tooltip>
        <Tooltip content={writable ? `Extract a .zip from this computer into ${targetDir ? `${targetDir}/` : 'the project root'}` : 'This project does not accept changes right now'}>
          <Button size="sm" icon={<Upload size={14} />} loading={busy === 'upload'} disabled={!writable} onClick={() => void upload()} data-testid="project-upload">
            Upload zip
          </Button>
        </Tooltip>
        <Tooltip content="Save the whole project as a .zip on this computer">
          <Button size="sm" icon={<Download size={14} />} loading={busy === 'archive'} onClick={() => void archive()} data-testid="project-archive">
            Download
          </Button>
        </Tooltip>
      </div>
      {checked.size > 0 && (
        <div className="pfiles__bulk" data-testid="project-files-bulk">
          <CheckSquare size={15} />
          <span className="grow">{checked.size} selected</span>
          <Button size="sm" variant="ghost" icon={<X size={14} />} onClick={() => setChecked(new Set())}>
            Clear
          </Button>
          <Button size="sm" variant="danger" icon={<Trash2 size={14} />} disabled={!writable} onClick={() => setConfirmDelete(topmost([...checked]))} data-testid="project-files-delete">
            Delete selected
          </Button>
        </div>
      )}
      <div className="pfiles__split">
        <div className="pfiles__tree" role="tree" aria-label="Project files">
          {error ? (
            <Callout tone="danger" title="Could not list the files">{error}</Callout>
          ) : !root ? (
            <div className="stack stack--tight" style={{ padding: 8 }}>
              {[70, 50, 82, 64, 44].map((w, i) => <Skeleton key={i} style={{ width: `${w}%`, height: 12 }} />)}
            </div>
          ) : rows.length === 0 ? (
            <p className="muted small" style={{ padding: 10 }}>{q ? `Nothing matches "${query}" in the folders loaded so far.` : 'No files yet. Upload a zip, or let an agent write some.'}</p>
          ) : (
            <>
              <button type="button" className="pfiles__selall" onClick={() => setChecked(allChecked ? new Set() : new Set(visiblePaths))}>
                {allChecked ? <CheckSquare size={13} /> : <Square size={13} />} {allChecked ? 'Select none' : 'Select all shown'}
              </button>
              {rows.map(({ node, depth, open }) => {
                const dir = node.type === 'dir';
                return (
                  <div key={node.path} role="treeitem" aria-level={depth + 1} aria-expanded={dir ? open : undefined} aria-selected={node.path === selected} className="pfiles__row" data-selected={node.path === selected || undefined} style={{ paddingLeft: 4 + depth * 14 }} title={node.path}>
                    <Checkbox checked={checked.has(node.path)} onChange={(on) => toggleCheck(node.path, on)} aria-label={`Select ${node.path}`} />
                    <button type="button" className="pfiles__name" onClick={() => (dir ? void openDir(node) : node.type === 'file' && setSelected(node.path))}>
                      <ChevronRight size={12} className="pfiles__chev" data-open={open || undefined} style={{ visibility: dir ? 'visible' : 'hidden' }} />
                      <FileIcon name={node.name} dir={dir} open={open} />
                      <span className="truncate grow">{node.name}</span>
                      <span className="pfiles__size">{dir ? (loading.has(node.path) ? <Spinner size={10} /> : node.children ? `${node.children.length}${node.truncated ? '+' : ''}` : '') : node.type === 'symlink' ? 'link' : formatBytes(node.size, 0)}</span>
                    </button>
                  </div>
                );
              })}
            </>
          )}
        </div>
        <FileView serverId={serverId} projectId={projectId} path={selected} writable={writable} onClose={() => setSelected(null)} onDelete={(p) => setConfirmDelete([p])} />
      </div>
      <ConfirmDialog
        open={confirmDelete !== null}
        onClose={() => setConfirmDelete(null)}
        danger
        confirmLabel={confirmDelete && confirmDelete.length > 1 ? `Delete ${confirmDelete.length} items` : 'Delete'}
        title={confirmDelete && confirmDelete.length > 1 ? `Delete ${confirmDelete.length} files and folders?` : `Delete ${confirmDelete?.[0] ?? ''}?`}
        description="They are removed from the project folder on the server, folders with everything in them. This cannot be undone."
        onConfirm={() => {
          const paths = confirmDelete ?? [];
          setConfirmDelete(null);
          void removeChecked(paths);
        }}
      >
        {confirmDelete && confirmDelete.length > 1 && (
          <ul className="pfiles__dellist mono small">
            {confirmDelete.slice(0, 12).map((p) => <li key={p}>{p}</li>)}
            {confirmDelete.length > 12 && <li>and {confirmDelete.length - 12} more</li>}
          </ul>
        )}
      </ConfirmDialog>
    </div>
  );
}

function imageSrc(f: FileContent): string {
  const mime = IMG[ext(f.path)] ?? 'application/octet-stream';
  return f.encoding === 'base64' ? `data:${mime};base64,${f.content}` : `data:${mime};charset=utf-8,${encodeURIComponent(f.content)}`;
}

function FileView({ serverId, projectId, path, writable, onClose, onDelete }: { serverId: string; projectId: string; path: string | null; writable: boolean; onClose: () => void; onDelete: (path: string) => void }) {
  const fail = useApp((s) => s.fail);
  const toast = useApp((s) => s.toast);
  const [file, setFile] = useState<FileContent | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [raw, setRaw] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setFile(null);
    setError(null);
    setRaw(false);
    if (!path) return;
    let live = true;
    call('projects.file', { serverId, projectId, path }).then(
      (f) => live && setFile(f),
      (err) => live && setError(errorMessage(err)),
    );
    return () => {
      live = false;
    };
  }, [serverId, projectId, path]);

  if (!path) {
    return (
      <div className="pfiles__view pfiles__view--empty">
        <EmptyState compact illustration={<Eye size={40} strokeWidth={1.2} className="muted" />} title="Pick a file" description="Choose a file on the left to read it here. Tick boxes to delete several at once." />
      </div>
    );
  }
  const name = path.split('/').pop() ?? path;
  const e = ext(path);
  const isImg = !!IMG[e];
  const isMd = e === 'md';
  const text = !!file && !file.binary && file.encoding === 'utf8';
  const download = async () => {
    setSaving(true);
    try {
      const res = await call('projects.downloadFile', { serverId, projectId, path });
      if (res) toast('ok', 'Saved', res.path);
    } catch (err) {
      fail(err, 'Could not download the file');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="pfiles__view" data-testid="project-file-view">
      <div className="pfiles__viewhead">
        <FileIcon name={name} size={16} />
        <span className="mono truncate grow" title={path}>{path}</span>
        {file && <span className="muted small">{formatBytes(file.size)} · {formatRelativeTime(file.modified_at * 1000)}</span>}
        {(isMd || isImg) && text && (
          <Segmented<'view' | 'raw'> size="sm" aria-label="View" value={raw ? 'raw' : 'view'} onChange={(v) => setRaw(v === 'raw')} options={[{ value: 'view', label: 'Preview', icon: <Eye size={13} /> }, { value: 'raw', label: 'Source', icon: <Code2 size={13} /> }]} />
        )}
        <IconButton size="sm" label="Download file" loading={saving} onClick={() => void download()}>
          <Download size={14} />
        </IconButton>
        <IconButton size="sm" label={writable ? 'Delete file' : 'This project does not accept changes right now'} disabled={!writable} onClick={() => onDelete(path)}>
          <Trash2 size={14} />
        </IconButton>
        <IconButton size="sm" label="Close file" onClick={onClose}>
          <X size={14} />
        </IconButton>
      </div>
      <div className="pfiles__viewbody">
        {error ? (
          <Callout tone="danger" title="Could not open this file">{error}</Callout>
        ) : !file ? (
          <div className="stack stack--tight">{[72, 48, 86, 60, 40].map((w, i) => <Skeleton key={i} style={{ width: `${w}%`, height: 12 }} />)}</div>
        ) : (
          <>
            {file.truncated && <Callout tone="warn" title="Only the start is shown">This file is large. Download it to see all of it.</Callout>}
            {isImg && !raw ? (
              <div className="pfiles__img">
                <img src={imageSrc(file)} alt={name} />
                <Badge size="sm">{e.toUpperCase()}</Badge>
              </div>
            ) : isMd && !raw && text ? (
              <Markdown source={file.content} />
            ) : !text ? (
              <EmptyState compact title="Binary file" description="This file is not text. Download it to open it on this computer." action={<Button icon={<Download size={15} />} loading={saving} onClick={() => void download()}>Download</Button>} />
            ) : file.content === '' ? (
              <EmptyState compact title="Empty file" description="There is nothing in this file yet." />
            ) : (
              <CodeBlock code={file.content} language={file.language} filename={name} showLineNumbers maxHeight={460} />
            )}
          </>
        )}
      </div>
    </div>
  );
}

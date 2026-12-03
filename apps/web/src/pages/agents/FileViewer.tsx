/** One project file: code with line numbers, rendered markdown or an image preview; edit, download and delete. */
import { useEffect, useMemo, useState } from 'react';
import { Code2, Download, Eye, FileLock2, FileSearch, FileX2, Pencil, Save, Trash2, X } from 'lucide-react';
import { Badge, Button, Callout, ConfirmDialog, EmptyState, IconButton, Segmented, Skeleton, copyText, formatBytes, formatDateTime, formatRelativeTime, useToast, useUnsavedGuard } from '@moonpie/ui';
import { CodeBlock, CopyButton, Markdown } from '@moonpie/ui/markdown';
import { ApiError, api, invalidateQueries, useQuery } from '../../api';
import type { FileContent } from '../../api';
import { FileGlyph, extOf, isImagePath } from './shared';

const MIME: Record<string, string> = { svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif' };

function imageSrc(f: FileContent): string {
  const mime = MIME[extOf(f.path)] ?? 'application/octet-stream';
  return f.encoding === 'base64' ? `data:${mime};base64,${f.content}` : `data:${mime};charset=utf-8,${encodeURIComponent(f.content)}`;
}

export function saveBlob(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** "This file changed on the server": the save was refused because an agent (or someone) wrote the file meanwhile. */
export function FileConflict({ deleted, busy, onReload, onOverwrite }: { deleted: boolean; busy: boolean; onReload: () => void; onOverwrite: () => void }) {
  return (
    <div data-testid="file-conflict">
      <Callout
        tone="warn" className="ag-viewer__note" title={deleted ? 'This file was deleted on the server' : 'This file changed on the server'}
        action={(
          <span className="mp-row" style={{ gap: 6 }}>
            <Button size="sm" disabled={busy} onClick={onReload} data-testid="file-conflict-reload">{deleted ? 'Close' : 'Reload'}</Button>
            <Button size="sm" variant="primary" loading={busy} onClick={onOverwrite} data-testid="file-conflict-overwrite">{deleted ? 'Save it again' : 'Overwrite'}</Button>
          </span>
        )}
      >
        {deleted
          ? 'It was removed since you opened it, perhaps by an agent. Save it again to bring it back with your version, or close the editor (your version goes to the clipboard).'
          : 'Someone (perhaps an agent) wrote it since you opened it. Nothing was saved. Reload shows their version and puts yours on the clipboard; Overwrite replaces theirs with yours.'}
      </Callout>
    </div>
  );
}

export interface FileViewerProps {
  projectId: string;
  path: string | null;
  /** The project accepts writes (not in the trash, not over quota). */
  writable?: boolean;
  onClose?: () => void;
  /** After a save or a delete, so the tree can refresh. `deleted` clears the selection. */
  onChanged?: (deleted: boolean) => void;
  /** Whether the open file has unsaved edits, so the parent can ask before showing another file. */
  onDirtyChange?: (dirty: boolean) => void;
}

export function FileViewer({ projectId, path, writable = true, onClose, onChanged, onDirtyChange }: FileViewerProps) {
  const toast = useToast();
  const file = useQuery(['agents:file', projectId, path ?? ''], (signal) => api.projects.file(projectId, path ?? '', { signal }), { enabled: !!path });
  const [raw, setRaw] = useState(false);
  const [draft, setDraft] = useState<string | null>(null);
  /** `modified_at` of the copy the edit started from: the save is refused (409) when the file changed since. */
  const [editedFrom, setEditedFrom] = useState<number | null>(null);
  /** The last save was refused because the file changed on the server (an agent wrote it, or it was deleted). */
  const [conflict, setConflict] = useState<{ deleted: boolean } | null>(null);
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [downloading, setDownloading] = useState(false);
  useEffect(() => {
    setDraft(null);
    setConflict(null);
  }, [projectId, path]);
  const f = path && file.data?.path === path ? file.data : undefined;
  const isMd = !!path && extOf(path) === 'md';
  const isImg = !!path && isImagePath(path);
  const text = f && !f.binary && f.encoding === 'utf8';
  const dirty = draft !== null && !!f && draft !== f.content;
  useUnsavedGuard(dirty);
  useEffect(() => onDirtyChange?.(dirty), [dirty, onDirtyChange]);
  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);
  const lines = useMemo(() => (f && text ? f.content.split('\n').length - (f.content.endsWith('\n') ? 1 : 0) : 0), [f, text]);

  if (!path) {
    return (
      <div className="ag-viewer ag-viewer--empty">
        <EmptyState compact icon={FileSearch} tone="ice" title="Pick a file" description="Choose a file in the tree to read it here. Arrow keys work too." />
      </div>
    );
  }
  const parts = path.split('/');
  const name = parts[parts.length - 1] ?? path;
  const showRendered = (isMd || isImg) && !raw && draft === null;
  const editable = !!f && !!text && !f.truncated && writable;

  const download = async (): Promise<void> => {
    setDownloading(true);
    try {
      saveBlob(await api.projects.fileBlob(projectId, path), name);
    } catch (e) {
      toast.error('Could not download the file', e instanceof Error ? e.message : undefined);
    } finally {
      setDownloading(false);
    }
  };
  const edit = (from: FileContent): void => {
    setDraft(from.content);
    setEditedFrom(from.modified_at);
    setConflict(null);
  };
  const cancel = (): void => {
    setDraft(null);
    setConflict(null);
  };
  /** `force`: write even though the file changed since the edit started (the "Overwrite" of the conflict). */
  const save = async (force = false): Promise<void> => {
    if (draft === null) return;
    setSaving(true);
    try {
      await api.projects.writeFile(projectId, path, draft, 'utf8', force || editedFrom === null ? undefined : editedFrom);
      setDraft(null);
      setConflict(null);
      await file.refetch();
      invalidateQueries('agents:project');
      onChanged?.(false);
      toast.ok('Saved', path);
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) {
        setConflict({ deleted: /deleted/i.test(e.message) });
        return;
      }
      toast.error(e instanceof ApiError && e.status === 413 ? 'The file is too large' : 'Could not save the file', e instanceof Error ? e.message : undefined);
    } finally {
      setSaving(false);
    }
  };
  /** Show the server's copy; the edits go to the clipboard so nothing typed is lost. */
  const reload = async (): Promise<void> => {
    const mine = draft;
    const copied = mine !== null && (await copyText(mine));
    setDraft(null);
    setConflict(null);
    await file.refetch();
    if (mine !== null) {
      if (copied) toast.ok('Reloaded', 'Your version is on the clipboard.');
      else toast.error('Reloaded, but your version could not be copied', 'The clipboard is not available here.');
    }
  };

  return (
    <div className="ag-viewer">
      <header className="ag-viewer__head">
        <FileGlyph name={name} size={17} />
        <div className="ag-viewer__path mp-mono mp-truncate" title={path}>
          {parts.slice(0, -1).map((p, i) => (
            <span key={i} className="ag-viewer__crumb">{p}/</span>
          ))}
          <strong>{name}</strong>
        </div>
        <div className="ag-viewer__meta mp-num">
          {f && (
            <>
              <span>{formatBytes(f.size)}</span>
              {lines > 0 && <span>{lines}{f.truncated ? '+' : ''} {lines === 1 && !f.truncated ? 'line' : 'lines'}</span>}
              <span title={formatDateTime(f.modified_at * 1000)}>edited {formatRelativeTime(f.modified_at * 1000)}</span>
            </>
          )}
        </div>
        <div className="ag-viewer__actions">
          {draft !== null ? (
            <>
              <Button size="sm" variant="primary" icon={<Save size={14} />} loading={saving} disabled={draft === f?.content || !!conflict} onClick={() => void save()}>Save</Button>
              <Button size="sm" variant="ghost" disabled={saving} onClick={cancel}>Cancel</Button>
            </>
          ) : (
            <>
              {(isMd || isImg) && text && (
                <Segmented<'view' | 'raw'>
                  size="sm"
                  aria-label="View mode"
                  value={raw ? 'raw' : 'view'}
                  onChange={(v) => setRaw(v === 'raw')}
                  options={[{ value: 'view', label: 'Preview', icon: <Eye size={13} /> }, { value: 'raw', label: 'Source', icon: <Code2 size={13} /> }]}
                />
              )}
              {text && f && <CopyButton className="ag-iconcopy" text={f.content} label="Copy file" />}
              {f && (
                <IconButton
                  size="sm"
                  label={editable ? 'Edit file' : !writable ? 'This project does not accept changes right now' : f.truncated ? 'Too large to edit here' : 'Binary files cannot be edited here'}
                  disabled={!editable}
                  onClick={() => edit(f)}
                >
                  <Pencil size={14} />
                </IconButton>
              )}
              {f && <IconButton size="sm" label="Download file" loading={downloading} onClick={() => void download()}><Download size={15} /></IconButton>}
              {f && <IconButton size="sm" label={writable ? 'Delete file' : 'This project does not accept changes right now'} disabled={!writable} onClick={() => setDeleting(true)}><Trash2 size={14} /></IconButton>}
            </>
          )}
          {onClose && <IconButton size="sm" label="Close file" onClick={onClose}><X size={16} /></IconButton>}
        </div>
      </header>
      <div className="ag-viewer__body">
        {file.error && !f ? (
          <Callout tone="danger" title={file.error instanceof ApiError && file.error.status === 404 ? 'This file is gone' : 'Could not open this file'} action={<Button size="sm" onClick={() => void file.refetch()}>Retry</Button>}>
            {file.error instanceof ApiError && file.error.status === 404 ? 'It was deleted or moved, perhaps by an agent. Pick another file in the tree.' : file.error.message}
          </Callout>
        ) : !f ? (
          <div className="ag-viewer__loading">
            {[72, 48, 86, 60, 40, 78, 55, 66].map((w, i) => <Skeleton key={i} style={{ width: `${w}%`, height: 12 }} />)}
          </div>
        ) : draft !== null ? (
          <>
            {conflict && <FileConflict deleted={conflict.deleted} busy={saving} onReload={() => void reload()} onOverwrite={() => void save(true)} />}
            <textarea className="ag-viewer__editor mp-mono" value={draft} onChange={(e) => setDraft(e.target.value)} spellCheck={false} aria-label={`Contents of ${path}`} autoFocus />
          </>
        ) : (
          <>
            {f.truncated && <Callout tone="warn" className="ag-viewer__note">This file is large; only the beginning is shown. Download it to see the rest.</Callout>}
            {showRendered && isImg ? (
              <div className="ag-viewer__image">
                <img src={imageSrc(f)} alt={name} />
                <Badge size="sm">{(extOf(path) || 'image').toUpperCase()}</Badge>
              </div>
            ) : showRendered && isMd && text ? (
              <div className="ag-viewer__md"><Markdown source={f.content} /></div>
            ) : !text ? (
              <EmptyState compact icon={FileLock2} tone="neutral" title="Binary file" description="This file is not text. Download it to open it on your machine." action={<Button icon={<Download size={15} />} loading={downloading} onClick={() => void download()}>Download</Button>} />
            ) : f.content === '' ? (
              <EmptyState compact icon={FileX2} tone="neutral" title="Empty file" description="There is nothing in this file yet." />
            ) : (
              <CodeBlock className="ag-viewer__code" code={f.content} language={f.language} filename={name} showLineNumbers />
            )}
          </>
        )}
      </div>
      <ConfirmDialog
        open={deleting}
        onClose={() => setDeleting(false)}
        danger
        confirmLabel="Delete file"
        title={`Delete ${name}?`}
        description="The file is removed from the project folder. This cannot be undone."
        onConfirm={async () => {
          try {
            await api.projects.removeFile(projectId, path);
            invalidateQueries('agents:project');
            toast.ok('File deleted', path);
            onChanged?.(true);
          } catch (e) {
            toast.error('Could not delete the file', e instanceof Error ? e.message : undefined);
          }
        }}
      />
    </div>
  );
}

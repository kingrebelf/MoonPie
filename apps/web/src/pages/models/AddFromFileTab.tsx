/** Add from file: a GGUF already on the server (folder browser and scan), or one uploaded from this computer. */
import { useMemo, useRef, useState, type DragEvent } from 'react';
import clsx from 'clsx';
import { ChevronRight, CircleAlert, CloudUpload, File as FileIcon, Folder, FolderSearch, HardDrive, Link2, Pause, Play, PackagePlus, ScanSearch, Server, Trash2, Upload } from 'lucide-react';
import { Badge, Button, Callout, Card, EmptyState, Meter, Skeleton, formatBytes, useConfirm, useToast, type ConfirmFn } from '@moonpie/ui';
import { api, invalidateQueries, useQuery, type LocalEntry, type LocalGroup, type ModelUpload, type RegisterModelRequest } from '../../api';
import { FitBadge, RegisterDialog, gb, said, type RegisterDefaults } from './parts';
import { readNotes } from './upload';
import { uploadStore, useUploads, type ActiveUpload } from './upload-store';

type Adding = { source: RegisterModelRequest['source']; defaults: RegisterDefaults } | null;

/* ---------------- from the server ---------------- */

const short = (path: string): string => {
  const parts = path.split('/').filter(Boolean);
  return parts.length > 2 ? `…/${parts.slice(-2).join('/')}` : path;
};

function ServerFiles({ onAdd, modelsDir }: { onAdd: (a: Adding) => void; modelsDir: string | null }) {
  const [dir, setDir] = useState<string | null>(null);
  const listing = useQuery(['model-local-browse', dir], (signal) => api.library.local.browse(dir, { signal }));
  const [scan, setScan] = useState<{ groups: LocalGroup[]; truncated: boolean; dirs: number } | null>(null);
  const [scanning, setScanning] = useState(false);
  const toast = useToast();
  const outside = (path: string): boolean => !!modelsDir && !path.startsWith(`${modelsDir}/llm/`);
  const addFile = (path: string, label?: string, mmproj?: string | null, draft?: string | null) =>
    onAdd({ source: { kind: 'path', path }, defaults: { label, outside: outside(path), ...(mmproj !== undefined ? { mmproj } : {}), ...(draft !== undefined ? { draft } : {}) } });

  const runScan = async () => {
    setScanning(true);
    try {
      const result = await api.library.local.scan();
      setScan({ groups: result.groups, truncated: result.truncated, dirs: result.scanned_dirs });
    } catch (e) {
      toast.error('The scan did not run', said(e, 'Try again.'));
    } finally {
      setScanning(false);
    }
  };
  const data = listing.data;
  const crumbs = useMemo(() => {
    if (!data?.path || !data.root) return [];
    const rest = data.path.slice(data.root.length).split('/').filter(Boolean);
    return [{ label: short(data.root), path: data.root }, ...rest.map((part, i) => ({ label: part, path: `${data.root}/${rest.slice(0, i + 1).join('/')}` }))];
  }, [data?.path, data?.root]);

  return (
    <Card className="ml-files" data-testid="server-files">
      <header className="ml-files__head">
        <span className="set-card__icon" aria-hidden><Server size={18} /></span>
        <div className="mp-grow">
          <h3 className="set-card__title">From the server</h3>
          <p className="set-card__desc">GGUF files in the folders the library may read (<span title={data?.roots.join('\n')}>{data ? data.roots.map(short).join(', ') : '…'}</span>; Settings → Model library → Download rules, <code>local_roots</code>).</p>
        </div>
        <Button size="sm" icon={<ScanSearch size={14} />} loading={scanning} onClick={() => void runScan()} data-testid="local-scan">Scan all folders</Button>
      </header>
      <nav className="ml-crumbs" aria-label="Folder">
        <button type="button" className="ml-crumb" onClick={() => setDir(null)} data-testid="crumb-roots"><HardDrive size={13} aria-hidden /> Roots</button>
        {crumbs.map((c) => (
          <span key={c.path} className="ml-crumb-wrap"><ChevronRight size={13} aria-hidden /><button type="button" className="ml-crumb" title={c.path} onClick={() => setDir(c.path)}><span className="mp-truncate">{c.label}</span></button></span>
        ))}
      </nav>
      {listing.error && !data ? <Callout tone="danger" title="This folder cannot be read">{listing.error.message}</Callout> : !data ? <Skeleton height={160} radius={12} /> : data.entries.length === 0 ? (
        <EmptyState compact title="No folders or GGUF files here" description="Only folders and .gguf files are shown; hidden ones never are." />
      ) : (
        <ul className="ml-filelist" data-testid="local-entries">
          {data.parent && (
            <li><button type="button" className="ml-file ml-file--dir" onClick={() => setDir(data.parent)}><Folder size={16} aria-hidden /> <span>..</span></button></li>
          )}
          {data.entries.map((e: LocalEntry) => e.type === 'dir' ? (
            <li key={e.path}>
              <button type="button" className="ml-file ml-file--dir" onClick={() => setDir(e.path)} data-testid={`local-dir-${e.name}`}>
                <Folder size={16} aria-hidden /> <span className="mp-truncate" title={e.path}>{data.path ? e.name : short(e.name)}</span>{e.link && <Link2 size={12} aria-label="link" />}
              </button>
            </li>
          ) : (
            <li key={e.path} className="ml-file ml-file--gguf" data-testid={`local-file-${e.name}`}>
              <FileIcon size={16} aria-hidden />
              <span className="ml-file__main">
                <span className="mp-truncate">{e.name}</span>
                <span className="mp-dim mp-truncate">
                  {gb(e.size)}{e.quant ? ` · ${e.quant}` : ''}{e.meta?.architecture ? ` · ${e.meta.architecture}` : ''}{e.meta?.block_count ? `, ${e.meta.block_count} layers` : ''}
                  {e.meta?.template_has_tools === false ? ' · no tool template' : ''}
                </span>
                {e.error && <span className="set-bad">{e.error}</span>}
              </span>
              {e.role !== 'model' ? <Badge size="sm" outline>{e.role}</Badge> : e.registered_as ? <Badge size="sm" tone="ok">Added as {e.registered_as}</Badge> : (
                <Button size="sm" icon={<PackagePlus size={14} />} disabled={!!e.error} onClick={() => addFile(e.path, e.meta?.name ?? undefined)} data-testid={`local-add-${e.name}`}>Add</Button>
              )}
            </li>
          ))}
        </ul>
      )}
      {scan && (
        <div className="ml-scan" data-testid="scan-results">
          <h4 className="ml-section-title"><FolderSearch size={15} aria-hidden /> {scan.groups.length} model{scan.groups.length === 1 ? '' : 's'} in {scan.dirs} folders{scan.truncated ? ' (the scan stopped early: narrow the roots)' : ''}</h4>
          <ul className="ml-scan__list">
            {scan.groups.map((g) => (
              <li key={g.id} className="ml-scan__row" data-testid={`scan-${g.label}`}>
                <div className="ml-file__main">
                  <strong className="mp-truncate">{g.label}</strong>
                  <span className="mp-dim mp-truncate">{g.dir} · {gb(g.size)}{g.split ? ` in ${g.files.length} parts` : ''}{g.mmproj.length ? ` · ${g.mmproj.length} projector` : ''}{g.drafts.length ? ` · ${g.drafts.length} draft` : ''}</span>
                </div>
                <FitBadge fit={g.fit} />
                {g.registered_as ? <Badge size="sm" tone="ok">Added as {g.registered_as}</Badge> : (
                  <Button size="sm" icon={<PackagePlus size={14} />} disabled={!!g.error} onClick={() => addFile(g.files[0]?.path ?? g.id, g.meta?.name ?? g.label)} data-testid={`scan-add-${g.label}`}>Add</Button>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
    </Card>
  );
}

/* ---------------- from this computer ---------------- */

function UploadRow({ item, onAdd }: { item: ActiveUpload; onAdd: (a: Adding) => void }) {
  const { view, runner } = item;
  const pct = view.size ? view.sent / view.size : 0;
  const done = view.state === 'complete' && view.upload;
  return (
    <li className={clsx('ml-upload', `ml-upload--${view.state}`)} data-testid={`upload-${runner.file.name}`} data-state={view.state}>
      <div className="ml-upload__top">
        <FileIcon size={16} aria-hidden />
        <strong className="mp-truncate mp-grow">{runner.file.name}</strong>
        <span className="mp-num mp-dim" data-testid={`upload-progress-${runner.file.name}`}>{formatBytes(view.sent)} of {formatBytes(view.size)}{view.speed > 0 ? ` · ${formatBytes(view.speed)}/s` : ''}</span>
      </div>
      <Meter value={pct} label={`${runner.file.name}: ${Math.round(pct * 100)} %`} />
      <div className="ml-upload__foot">
        <span className="mp-dim">
          {view.state === 'complete' ? `Checked: GGUF${view.upload?.meta?.architecture ? `, ${view.upload.meta.architecture}` : ''}. sha256 ${view.upload?.sha256?.slice(0, 12)}…`
            : view.state === 'failed' ? <span className="set-bad">{view.error}</span>
            : view.state === 'paused' ? `Paused${view.resumed ? ' (resumed from an earlier visit)' : ''}`
            : view.state === 'finishing' ? 'Checking the file…'
            : view.state === 'cancelled' ? 'Cancelled; nothing stays on the server'
            : view.resumed ? 'Going on from where it stopped' : 'Sending…'}
        </span>
        <span className="ml-upload__actions">
          {(view.state === 'sending' || view.state === 'starting') && <Button size="sm" icon={<Pause size={13} />} onClick={() => runner.pause()} data-testid={`upload-pause-${runner.file.name}`}>Pause</Button>}
          {(view.state === 'paused' || view.state === 'failed') && view.upload?.state !== 'failed' && <Button size="sm" icon={<Play size={13} />} onClick={() => runner.resume()} data-testid={`upload-resume-${runner.file.name}`}>Resume</Button>}
          {view.state !== 'complete' && view.state !== 'cancelled' && <Button size="sm" variant="ghost" icon={<Trash2 size={13} />} onClick={() => void runner.cancel()}>Cancel</Button>}
          {done && !view.upload?.registered && <Button size="sm" variant="primary" icon={<PackagePlus size={14} />} onClick={() => onAdd({ source: { kind: 'upload', id: view.upload?.id ?? '' }, defaults: {} })} data-testid={`upload-add-${runner.file.name}`}>Add as a model</Button>}
        </span>
      </div>
    </li>
  );
}

function ComputerUpload({ onAdd }: { onAdd: (a: Adding) => void }) {
  const list = useQuery('model-uploads', (signal) => api.library.uploads.list({ signal }), { refreshMs: 10_000 });
  // Kept in a module store: uploads go on while another tab is open, and this list re-attaches to them (UI-18).
  const active = useUploads();
  const [drag, setDrag] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const toast = useToast();
  const confirm = useConfirm();

  const add = (files: FileList | File[]) => {
    for (const file of Array.from(files)) {
      if (!file.name.toLowerCase().endsWith('.gguf')) {
        toast.error('Not a GGUF file', `${file.name}: only .gguf files can be added.`);
        continue;
      }
      if (list.data && file.size > list.data.max_bytes) {
        toast.error('Too large', `${file.name} is ${formatBytes(file.size)}; this server takes at most ${formatBytes(list.data.max_bytes)} (settings.models.upload_max_bytes).`);
        continue;
      }
      const { runner, started } = uploadStore.start(file);
      if (!started) {
        // Already being sent (or paused): go on with that one instead of a second runner on the same upload.
        if (runner.current.state === 'paused') runner.resume();
        continue;
      }
      void runner.start().then(() => invalidateQueries('model-uploads'));
    }
  };
  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setDrag(false);
    if (e.dataTransfer.files.length) add(e.dataTransfer.files);
  };
  const notes = readNotes();
  // Uploads the server holds that no row here is sending: unfinished ones (pick the file again to go on) and finished ones not added yet.
  const leftover = (list.data?.uploads ?? []).filter((u) => !active.some((a) => a.view.upload?.id === u.id) && (u.state === 'receiving' || (u.state === 'complete' && !u.registered)));

  return (
    <Card className="ml-files" data-testid="computer-upload">
      <header className="ml-files__head">
        <span className="set-card__icon" aria-hidden><CloudUpload size={18} /></span>
        <div className="mp-grow">
          <h3 className="set-card__title">From this computer</h3>
          <p className="set-card__desc">Sent in chunks of {list.data ? formatBytes(list.data.chunk_bytes) : '64 MiB'} (under Cloudflare's 100 MB per request), so a dropped connection, a reload or a server restart only costs the chunk in flight.</p>
        </div>
      </header>
      <div
        className={clsx('ml-drop', drag && 'ml-drop--over')} onDragOver={(e) => { e.preventDefault(); setDrag(true); }} onDragLeave={() => setDrag(false)} onDrop={onDrop}
        data-testid="upload-drop"
      >
        <Upload size={26} aria-hidden />
        <p><b>Drop a .gguf file here</b> or</p>
        <Button size="sm" onClick={() => input.current?.click()} data-testid="upload-pick">Choose a file</Button>
        <input ref={input} type="file" accept=".gguf" multiple hidden data-testid="upload-input" onChange={(e) => { if (e.target.files) add(e.target.files); e.target.value = ''; }} />
        {list.data && <span className="mp-dim">At most {formatBytes(list.data.max_bytes)} per file.</span>}
      </div>
      {active.length > 0 && <ul className="ml-uploads">{active.map((a) => <UploadRow key={a.key} item={a} onAdd={onAdd} />)}</ul>}
      {leftover.length > 0 && (
        <ul className="ml-uploads ml-uploads--left" data-testid="upload-leftover">
          {leftover.map((u: ModelUpload) => {
            const note = notes.find((n) => n.id === u.id);
            return (
              <li key={u.id} className="ml-upload ml-upload--paused">
                <div className="ml-upload__top"><FileIcon size={16} aria-hidden /><strong className="mp-truncate mp-grow">{u.filename}</strong><span className="mp-num mp-dim">{formatBytes(u.received)} of {formatBytes(u.size)}</span></div>
                <Meter value={u.size ? u.received / u.size : 0} label={`${u.filename}: ${Math.round((u.received / Math.max(1, u.size)) * 100)} %`} />
                <div className="ml-upload__foot">
                  {u.state === 'complete' ? <span className="mp-dim">Uploaded; not added yet.</span> : <span className="mp-dim"><CircleAlert size={12} aria-hidden /> Unfinished{note ? `: choose ${note.name} again to go on` : ': choose the same file again to go on'}.</span>}
                  <span className="ml-upload__actions">
                    {u.state === 'complete' ? <Button size="sm" variant="primary" icon={<PackagePlus size={14} />} onClick={() => onAdd({ source: { kind: 'upload', id: u.id }, defaults: {} })}>Add as a model</Button> : <Button size="sm" icon={<Upload size={13} />} onClick={() => input.current?.click()}>Choose it again</Button>}
                    <Button size="sm" variant="ghost" icon={<Trash2 size={13} />} onClick={() => void dropLeftover(u, { confirm, cancel: (id) => api.library.uploads.cancel(id) }).then((gone) => { if (gone) void list.refetch(); }, (e: unknown) => toast.error('The upload could not be deleted', said(e, 'Try again.')))}>{u.state === 'complete' ? 'Forget' : 'Cancel'}</Button>
                  </span>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </Card>
  );
}

/**
 * "Cancel" / "Forget" on an upload left from an earlier visit: asks first (it deletes what was sent, which can be
 * many GB), then deletes it on the server. True when it was deleted; a failure rejects.
 */
export async function dropLeftover(u: Pick<ModelUpload, 'id' | 'filename' | 'received' | 'state'>, deps: { confirm: ConfirmFn; cancel: (id: string) => Promise<unknown> }): Promise<boolean> {
  const complete = u.state === 'complete';
  const yes = await deps.confirm({
    title: complete ? `Forget ${u.filename}?` : `Cancel the upload of ${u.filename}?`,
    description: `The ${formatBytes(u.received)} already on the server are deleted. To use the file later it has to be sent again.`,
    confirmLabel: complete ? 'Forget' : 'Cancel the upload',
    cancelLabel: 'Keep it',
    danger: true,
  });
  if (!yes) return false;
  await deps.cancel(u.id);
  return true;
}

export function AddFromFileTab({ modelsDir }: { modelsDir: string | null }) {
  const [adding, setAdding] = useState<Adding>(null);
  return (
    <div className="ml-addfile">
      <ServerFiles onAdd={setAdding} modelsDir={modelsDir} />
      <ComputerUpload onAdd={setAdding} />
      <RegisterDialog open={!!adding} onClose={() => setAdding(null)} source={adding?.source ?? null} defaults={adding?.defaults} onDone={() => invalidateQueries((k) => k === 'model-uploads' || k.startsWith('["model-local'))} />
    </div>
  );
}

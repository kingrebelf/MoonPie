/** Add: a model from a download link, a GGUF already on the server (folder browser and scan), or one uploaded from this computer. */
import { useEffect, useState, type DragEvent } from 'react';
import clsx from 'clsx';
import { ChevronRight, CloudDownload, CloudUpload, File as FileIcon, Folder, FolderSearch, HardDrive, Link2, PackagePlus, Pause, Play, ScanSearch, Server, Trash2, Upload, X } from 'lucide-react';
import { Badge, Button, Callout, Checkbox, EmptyState, Field, Input, Meter, Skeleton, useConfirm } from '@moonpie/ui';
import { filenameFromUrl, gb, type LocalBrowse, type LocalScan, type LocalUploadView, type ModelUploadList } from '../../../shared/models-api';
import type { RegisterModelRequest } from '@moonpie/shared';
import { call } from '../../lib/ipc';
import { useApp } from '../../lib/store';
import { useAsync, useInterval } from '../../components/common';
import { BulkBar, FitBadge, RegisterDialog, useBulkToast, useSelection, type RegisterDefaults } from './parts';

type Adding = { source: RegisterModelRequest['source']; defaults: RegisterDefaults } | null;

const short = (p: string): string => {
  const parts = p.split('/').filter(Boolean);
  return parts.length > 2 ? `…/${parts.slice(-2).join('/')}` : p;
};

/* ---------------- from a link ---------------- */

function FromLink({ serverId, onStarted }: { serverId: string; onStarted: () => void }) {
  const toast = useApp((s) => s.toast);
  const fail = useApp((s) => s.fail);
  const [url, setUrl] = useState('');
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const guessed = filenameFromUrl(url.trim());
  const valid = /^https:\/\//i.test(url.trim()) && !!(name.trim() || guessed);
  const start = async () => {
    setBusy(true);
    try {
      const filename = name.trim() || guessed || undefined;
      const res = await call('models.downloads.start', { serverId, items: [{ url: url.trim(), ...(filename ? { filename } : {}) }] });
      if (res.failed.length) toast('danger', 'The download did not start', res.failed[0]!.error);
      else {
        toast('ok', 'Download started', `${res.started[0]?.filename}: follow it under Downloads.`);
        setUrl('');
        setName('');
        onStarted();
      }
    } catch (err) {
      fail(err, 'The download did not start');
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="scard" data-testid="models-add-link">
      <div className="scard__head">
        <span className="scard__icon">
          <Link2 size={17} />
        </span>
        <div className="grow">
          <h3>From a link</h3>
          <p className="muted small">A Hugging Face download link of a .gguf file (huggingface.co/…/resolve/main/…). The server downloads it into models/llm; only hosts the owner allowed are accepted.</p>
        </div>
      </div>
      <div className="mm-linkform">
        <Field label="Link">
          <Input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://huggingface.co/owner/repo/resolve/main/model-Q4_K_M.gguf" className="mono" data-testid="models-link-url" />
        </Field>
        <Field label="Save as" optional hint={guessed ? `Default: ${guessed}` : 'Needed when the link does not end in .gguf.'}>
          <Input value={name} onChange={(e) => setName(e.target.value)} placeholder={guessed ?? 'model.gguf'} className="mono" />
        </Field>
        <Button variant="primary" icon={<CloudDownload size={14} />} disabled={!valid} loading={busy} onClick={() => void start()} data-testid="models-link-start">
          Download to the server
        </Button>
      </div>
    </div>
  );
}

/* ---------------- from the server ---------------- */

function FromServer({ serverId, modelsDir, onAdd }: { serverId: string; modelsDir: string | null; onAdd: (a: Adding) => void }) {
  const fail = useApp((s) => s.fail);
  const [dir, setDir] = useState<string | null>(null);
  const listing = useAsync<LocalBrowse>(() => call('models.local.browse', { serverId, path: dir }), [serverId, dir]);
  const [scan, setScan] = useState<LocalScan | null>(null);
  const [scanning, setScanning] = useState(false);
  const outside = (p: string): boolean => !!modelsDir && !p.startsWith(`${modelsDir}/llm/`);
  const addFile = (p: string, label?: string) => onAdd({ source: { kind: 'path', path: p }, defaults: { label, outside: outside(p) } });
  const data = listing.data;
  const crumbs = (() => {
    if (!data?.path || !data.root) return [];
    const rest = data.path.slice(data.root.length).split('/').filter(Boolean);
    return [{ label: short(data.root), path: data.root }, ...rest.map((part, i) => ({ label: part, path: `${data.root}/${rest.slice(0, i + 1).join('/')}` }))];
  })();
  const runScan = async () => {
    setScanning(true);
    try {
      setScan(await call('models.local.scan', { serverId }));
    } catch (err) {
      fail(err, 'The scan did not run');
    } finally {
      setScanning(false);
    }
  };

  return (
    <div className="scard" data-testid="models-add-server">
      <div className="scard__head">
        <span className="scard__icon">
          <Server size={17} />
        </span>
        <div className="grow">
          <h3>From the server</h3>
          <p className="muted small">GGUF files already in the folders the library may read ({data ? data.roots.map(short).join(', ') : '…'}).</p>
        </div>
        <Button size="sm" icon={<ScanSearch size={14} />} loading={scanning} onClick={() => void runScan()}>
          Scan all folders
        </Button>
      </div>
      <nav className="mm-crumbs" aria-label="Folder">
        <button type="button" className="mm-crumb" onClick={() => setDir(null)}>
          <HardDrive size={13} aria-hidden /> Roots
        </button>
        {crumbs.map((c) => (
          <span key={c.path} className="row" style={{ gap: 2 }}>
            <ChevronRight size={13} aria-hidden />
            <button type="button" className="mm-crumb" title={c.path} onClick={() => setDir(c.path)}>
              {c.label}
            </button>
          </span>
        ))}
      </nav>
      {listing.error && !data ? (
        <Callout tone="danger" title="This folder cannot be read">
          {listing.error}
        </Callout>
      ) : !data ? (
        <Skeleton height={140} radius={12} />
      ) : data.entries.length === 0 ? (
        <EmptyState compact title="No folders or GGUF files here" description="Only folders and .gguf files are shown." />
      ) : (
        <ul className="mm-files">
          {data.parent && (
            <li>
              <button type="button" className="mm-file mm-file--dir" onClick={() => setDir(data.parent)}>
                <Folder size={16} aria-hidden /> ..
              </button>
            </li>
          )}
          {data.entries.map((e) =>
            e.type === 'dir' ? (
              <li key={e.path}>
                <button type="button" className="mm-file mm-file--dir" onClick={() => setDir(e.path)}>
                  <Folder size={16} aria-hidden /> <span className="mp-truncate">{data.path ? e.name : short(e.name)}</span>
                  {e.link && <Link2 size={12} aria-label="link" />}
                </button>
              </li>
            ) : (
              <li key={e.path} className="mm-file">
                <FileIcon size={16} aria-hidden />
                <span className="mm-file__main">
                  <span className="mp-truncate">{e.name}</span>
                  <span className="muted tiny mp-truncate">
                    {gb(e.size)}
                    {e.quant ? ` · ${e.quant}` : ''}
                    {e.meta?.architecture ? ` · ${e.meta.architecture}` : ''}
                  </span>
                  {e.error && <span className="mm-bad tiny">{e.error}</span>}
                </span>
                {e.role !== 'model' ? (
                  <Badge size="sm" outline>
                    {e.role}
                  </Badge>
                ) : e.registered_as ? (
                  <Badge size="sm" tone="ok">
                    Added as {e.registered_as}
                  </Badge>
                ) : (
                  <Button size="sm" icon={<PackagePlus size={14} />} disabled={!!e.error} onClick={() => addFile(e.path, e.meta?.name ?? undefined)}>
                    Add
                  </Button>
                )}
              </li>
            ),
          )}
        </ul>
      )}
      {scan && (
        <div className="stack">
          <h4 className="mm-section-title">
            <FolderSearch size={15} aria-hidden /> {scan.groups.length} model{scan.groups.length === 1 ? '' : 's'} in {scan.scanned_dirs} folders{scan.truncated ? ' (stopped early)' : ''}
          </h4>
          {scan.groups.map((g) => (
            <div key={g.id} className="listrow">
              <span className="grow stack stack--tight" style={{ gap: 0, minWidth: 0 }}>
                <strong className="mp-truncate">{g.label}</strong>
                <span className="muted tiny mp-truncate">
                  {g.dir} · {gb(g.size)}
                  {g.split ? ` in ${g.files.length} parts` : ''}
                </span>
              </span>
              <FitBadge fit={g.fit} />
              {g.registered_as ? (
                <Badge size="sm" tone="ok">
                  Added as {g.registered_as}
                </Badge>
              ) : (
                <Button size="sm" icon={<PackagePlus size={14} />} disabled={!!g.error} onClick={() => addFile(g.files[0]?.path ?? g.id, g.meta?.name ?? g.label)}>
                  Add
                </Button>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/* ---------------- from this computer ---------------- */

const UPLOAD_TEXT: Record<LocalUploadView['state'], string> = {
  checking: 'Checking with the server…',
  sending: 'Sending…',
  paused: 'Paused',
  finishing: 'Checking the file…',
  complete: 'Uploaded and checked',
  failed: 'Failed',
  cancelled: 'Cancelled; nothing stays on the server',
};

function FromComputer({ serverId, onAdd }: { serverId: string; onAdd: (a: Adding) => void }) {
  const confirm = useConfirm();
  const fail = useApp((s) => s.fail);
  const bulkToast = useBulkToast();
  const [local, setLocal] = useState<LocalUploadView[]>([]);
  const [drag, setDrag] = useState(false);
  const remote = useAsync<ModelUploadList>(() => call('models.uploads.list', { serverId }), [serverId]);
  const refresh = async () => setLocal(await call('models.uploads.local', { serverId }));
  useEffect(() => {
    void refresh().catch(() => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [serverId]);
  const moving = local.some((u) => u.state === 'checking' || u.state === 'sending' || u.state === 'finishing');
  useInterval(() => void refresh().catch(() => undefined), moving ? 800 : 5000);
  const leftover = (remote.data?.uploads ?? []).filter((u) => !local.some((l) => l.upload?.id === u.id) && (u.state === 'receiving' || (u.state === 'complete' && !u.registered)));
  const sel = useSelection(leftover.map((u) => u.id));

  const start = async (paths?: string[]) => {
    try {
      const res = await call('models.uploads.start', { serverId, ...(paths?.length ? { paths } : {}) });
      if (res) await refresh();
    } catch (err) {
      fail(err, 'The upload did not start');
    }
  };
  const control = async (key: string, action: 'pause' | 'resume' | 'cancel' | 'dismiss') => {
    await call('models.uploads.control', { key, action }).catch(fail);
    await refresh();
    if (action === 'cancel') remote.reload();
  };
  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setDrag(false);
    const paths = Array.from(e.dataTransfer.files)
      .map((f) => window.moonpie.pathForFile(f))
      .filter((p) => !!p);
    if (paths.length) void start(paths);
  };
  const forget = async (ids: string[]) => {
    const n = ids.length;
    if (!(await confirm({ title: n === 1 ? 'Delete this upload from the server?' : `Delete ${n} uploads from the server?`, description: 'What was sent is deleted. To use a file later it has to be uploaded again.', confirmLabel: 'Delete', danger: true }))) return;
    try {
      bulkToast('Deleted', 'upload', await call('models.uploads.forget', { serverId, ids }));
    } catch (err) {
      fail(err);
    }
    sel.clear();
    remote.reload();
  };

  return (
    <div className="scard" data-testid="models-add-computer">
      <div className="scard__head">
        <span className="scard__icon">
          <CloudUpload size={17} />
        </span>
        <div className="grow">
          <h3>From this computer</h3>
          <p className="muted small">Sent in chunks of {remote.data ? gb(remote.data.chunk_bytes) : '64 MB'}, so a dropped connection or a server restart only costs the chunk in flight. Pick the same file again to go on with an unfinished upload.</p>
        </div>
      </div>
      <div
        className={clsx('mm-drop', drag && 'mm-drop--over')}
        onDragOver={(e) => {
          e.preventDefault();
          setDrag(true);
        }}
        onDragLeave={() => setDrag(false)}
        onDrop={onDrop}
        data-testid="models-upload-drop"
      >
        <Upload size={28} aria-hidden />
        <p>
          <b>Drop .gguf files here</b> or
        </p>
        <Button size="sm" icon={<FileIcon size={14} />} onClick={() => void start()} data-testid="models-upload-pick">
          Choose files
        </Button>
        {remote.data && <span className="muted tiny">At most {gb(remote.data.max_bytes)} per file.</span>}
      </div>
      {local.length > 0 && (
        <ul className="mm-uploads">
          {local.map((u) => (
            <li key={u.key} className={clsx('mm-upload', `mm-upload--${u.state}`)} data-state={u.state} data-testid={`models-upload-${u.name}`}>
              <div className="row row--between">
                <span className="row" style={{ minWidth: 0 }}>
                  <FileIcon size={15} aria-hidden />
                  <strong className="mp-truncate">{u.name}</strong>
                </span>
                <span className="mp-num muted tiny">
                  {gb(u.sent)} of {gb(u.size)}
                  {u.speed > 0 ? ` · ${gb(u.speed)}/s` : ''}
                </span>
              </div>
              <Meter value={u.size ? u.sent / u.size : 0} label={`${u.name}: ${Math.round((u.sent / Math.max(1, u.size)) * 100)} %`} />
              <div className="row row--between">
                <span className={u.state === 'failed' ? 'mm-bad tiny' : 'muted tiny'}>{u.state === 'failed' ? u.error : `${UPLOAD_TEXT[u.state]}${u.resumed && u.state === 'sending' ? ' (going on from where it stopped)' : ''}`}</span>
                <span className="row">
                  {(u.state === 'sending' || u.state === 'checking') && (
                    <Button size="sm" icon={<Pause size={13} />} onClick={() => void control(u.key, 'pause')}>
                      Pause
                    </Button>
                  )}
                  {(u.state === 'paused' || u.state === 'failed') && (
                    <Button size="sm" icon={<Play size={13} />} onClick={() => void (u.state === 'failed' ? start([u.path]) : control(u.key, 'resume'))}>
                      {u.state === 'failed' ? 'Try again' : 'Resume'}
                    </Button>
                  )}
                  {u.state === 'complete' && u.upload && !u.upload.registered && (
                    <Button size="sm" variant="primary" icon={<PackagePlus size={13} />} onClick={() => onAdd({ source: { kind: 'upload', id: u.upload!.id }, defaults: {} })}>
                      Add as a model
                    </Button>
                  )}
                  {u.state !== 'complete' && u.state !== 'cancelled' && (
                    <Button size="sm" variant="ghost" icon={<Trash2 size={13} />} onClick={() => void control(u.key, 'cancel')}>
                      Cancel
                    </Button>
                  )}
                  {(u.state === 'complete' || u.state === 'cancelled' || u.state === 'failed') && (
                    <Button size="sm" variant="ghost" icon={<X size={13} />} aria-label="Hide" onClick={() => void control(u.key, 'dismiss')} />
                  )}
                </span>
              </div>
            </li>
          ))}
        </ul>
      )}
      {leftover.length > 0 && (
        <div className="stack">
          <div className="row row--between">
            <h4 className="mm-section-title">On the server, not added yet</h4>
            <Checkbox checked={sel.all} onChange={(on) => (on ? sel.set(leftover.map((u) => u.id)) : sel.clear())} label={<span className="muted small">Select all</span>} />
          </div>
          <BulkBar count={sel.picked.size} noun="upload" onClear={sel.clear}>
            <Button size="sm" variant="danger" icon={<Trash2 size={13} />} onClick={() => void forget([...sel.picked])} data-testid="models-uploads-forget">
              Delete from the server
            </Button>
          </BulkBar>
          {leftover.map((u) => (
            <div key={u.id} className="listrow">
              <Checkbox checked={sel.has(u.id)} onChange={(on) => sel.toggle(u.id, on)} aria-label={`Select ${u.filename}`} />
              <FileIcon size={15} aria-hidden />
              <span className="grow mp-truncate">{u.filename}</span>
              <span className="mp-num muted tiny">{u.state === 'complete' ? gb(u.size) : `${gb(u.received)} of ${gb(u.size)}`}</span>
              {u.state === 'complete' ? (
                <Button size="sm" variant="primary" icon={<PackagePlus size={13} />} onClick={() => onAdd({ source: { kind: 'upload', id: u.id }, defaults: {} })}>
                  Add as a model
                </Button>
              ) : (
                <Badge size="sm" tone="warn">
                  unfinished
                </Badge>
              )}
            </div>
          ))}
        </div>
      )}
      {remote.error && <p className="mm-bad small">{remote.error}</p>}
    </div>
  );
}

export function AddTab({ serverId, modelsDir, onChanged }: { serverId: string; modelsDir: string | null; onChanged: (tab?: 'downloads') => void }) {
  const [adding, setAdding] = useState<Adding>(null);
  return (
    <div className="stack stack--loose" data-testid="models-add">
      <FromLink serverId={serverId} onStarted={() => onChanged('downloads')} />
      <div className="mm-addgrid">
        <FromComputer serverId={serverId} onAdd={setAdding} />
        <FromServer serverId={serverId} modelsDir={modelsDir} onAdd={setAdding} />
      </div>
      <RegisterDialog serverId={serverId} open={!!adding} onClose={() => setAdding(null)} source={adding?.source ?? null} defaults={adding?.defaults} onDone={() => onChanged()} />
    </div>
  );
}

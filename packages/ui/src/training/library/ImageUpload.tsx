/** Add images: drop files, folders (walked with their relative paths) or zips; or pick files / a folder. Sent in batches. */
import { useRef, useState, type DragEvent } from 'react';
import clsx from 'clsx';
import { FolderUp, ImagePlus, Upload, X } from 'lucide-react';
import type { Dataset } from '@moonpie/shared';
import { Button, Callout, Meter } from '../../components/core';
import { formatBytes } from '../../lib/format';
import { IconTile } from '../../visual/IconTile';
import type { LibCtx } from './common';
import { IMAGE_ACCEPT, batchFiles, errText, filesFromDrop, filesFromInput, sortUploads } from './lib';

type Picked = { file: File; path?: string; name: string; size: number };
export interface UploadSummary { added: number; corrupt: number; captions: number; skipped: { name: string; error: string }[] }

export function ImageUpload({ ds, ctx, onDone }: { ds: Dataset; ctx: LibCtx; onDone: () => void }) {
  const [over, setOver] = useState(false);
  const [queue, setQueue] = useState<Picked[]>([]);
  const [ignored, setIgnored] = useState<string[]>([]);
  const [progress, setProgress] = useState<{ sent: number; total: number; batch: number; batches: number } | null>(null);
  const [summary, setSummary] = useState<UploadSummary | null>(null);
  const [reading, setReading] = useState(false);
  const stop = useRef(false);
  const files = useRef<HTMLInputElement>(null);
  const folder = useRef<HTMLInputElement>(null);

  const add = (list: { file: File; path?: string }[]) => {
    const picked = list.map((x) => ({ ...x, name: x.file.name, size: x.file.size }));
    const { send, skipped } = sortUploads(picked);
    setQueue((q) => {
      const seen = new Set(q.map((x) => x.path ?? x.name));
      return [...q, ...send.filter((x) => !seen.has(x.path ?? x.name))];
    });
    setIgnored((s) => [...s, ...skipped.map((x) => x.path ?? x.name)].slice(-200));
    setSummary(null);
  };
  const drop = async (e: DragEvent) => {
    e.preventDefault();
    setOver(false);
    setReading(true);
    try {
      add(await filesFromDrop(e.dataTransfer));
    } catch (err) {
      ctx.onError(errText(err));
    } finally {
      setReading(false);
    }
  };
  const upload = async () => {
    if (!ctx.lib || !queue.length) return;
    const batches = batchFiles(queue);
    const total = queue.reduce((n, f) => n + f.size, 0);
    const sum: UploadSummary = { added: 0, corrupt: 0, captions: 0, skipped: [] };
    let sent = 0;
    stop.current = false;
    setProgress({ sent: 0, total, batch: 0, batches: batches.length });
    try {
      for (let b = 0; b < batches.length; b++) {
        if (stop.current) break;
        const batch = batches[b]!;
        const base = sent;
        const r = await ctx.lib.addImages(ds.id, batch.map((f) => (f.path ? { file: f.file, path: f.path } : { file: f.file })), (s) => setProgress({ sent: base + s, total, batch: b + 1, batches: batches.length }));
        sent = base + batch.reduce((n, f) => n + f.size, 0);
        sum.added += r.added;
        sum.corrupt += r.corrupt;
        sum.captions += r.captions;
        sum.skipped.push(...r.skipped);
        setProgress({ sent, total, batch: b + 1, batches: batches.length });
        setQueue((q) => q.filter((f) => !batch.includes(f)));
        ctx.onChanged(r.dataset);
      }
    } catch (e) {
      ctx.onError(errText(e));
    } finally {
      setSummary(sum);
      setProgress(null);
      onDone();
    }
  };
  const bytes = queue.reduce((n, f) => n + f.size, 0);
  const pictures = queue.filter((f) => !/\.(txt|caption|json|zip)$/i.test(f.name)).length;
  const zips = queue.filter((f) => /\.zip$/i.test(f.name)).length;
  const captions = queue.length - pictures - zips;

  return (
    <section className="tr-card" data-testid="ds-image-upload">
      <div
        className={clsx('tr-drop', 'tr-lib-drop', over && 'is-over')}
        onDragOver={(e) => { e.preventDefault(); setOver(true); }}
        onDragLeave={() => setOver(false)}
        onDrop={(e) => void drop(e)}
        role="group"
        aria-label="Drop images, folders or zips here"
        data-testid="ds-image-drop"
      >
        <IconTile icon={ImagePlus} tone="orchid" size="xl" />
        <span><b>Drop pictures, folders or zips here</b></span>
        <span className="tr-muted">PNG, JPEG, WebP, GIF, BMP, TIFF, and zips of them. A .txt beside a picture (same name) becomes its caption. Folders keep their sub-folder names.</span>
        <div className="tr-row">
          <Button size="sm" icon={<Upload size={14} />} onClick={() => files.current?.click()}>Choose files</Button>
          <Button size="sm" icon={<FolderUp size={14} />} onClick={() => folder.current?.click()}>Choose a folder</Button>
        </div>
        <input ref={files} type="file" multiple hidden accept={IMAGE_ACCEPT} onChange={(e) => { add(filesFromInput(e.target.files)); e.target.value = ''; }} />
        <input ref={folder} type="file" multiple hidden {...({ webkitdirectory: '', directory: '' } as Record<string, string>)} onChange={(e) => { add(filesFromInput(e.target.files)); e.target.value = ''; }} />
      </div>
      {reading && <p className="tr-muted">Reading the folder…</p>}
      {queue.length > 0 && (
        <div className="tr-row">
          <span><b>{pictures.toLocaleString('en-US')}</b> pictures{captions ? `, ${captions} caption files` : ''}{zips ? `, ${zips} zip${zips === 1 ? '' : 's'}` : ''} · {formatBytes(bytes)}</span>
          <span className="tr-grow" />
          <Button size="sm" variant="ghost" icon={<X size={14} />} disabled={progress != null} onClick={() => { setQueue([]); setIgnored([]); }}>Clear</Button>
          <Button size="sm" variant="primary" icon={<Upload size={14} />} disabled={!ctx.lib || progress != null} onClick={() => void upload()} data-testid="ds-image-upload-go">
            Upload {queue.length.toLocaleString('en-US')} file{queue.length === 1 ? '' : 's'}
          </Button>
        </div>
      )}
      {progress && (
        <div className="tr-lib-progress">
          <Meter value={progress.total ? progress.sent / progress.total : 0} label="Upload" size="lg" />
          <div className="tr-row">
            <span className="tr-muted">Batch {Math.max(1, progress.batch)} of {progress.batches} · {formatBytes(progress.sent)} of {formatBytes(progress.total)}</span>
            <span className="tr-grow" />
            <Button size="sm" variant="ghost" onClick={() => { stop.current = true; }}>Stop after this batch</Button>
          </div>
        </div>
      )}
      {ignored.length > 0 && !progress && <p className="tr-muted">Left out {ignored.length} file{ignored.length === 1 ? '' : 's'} that are not pictures, captions or zips (e.g. {ignored.slice(0, 3).join(', ')}).</p>}
      {summary && <UploadResult summary={summary} />}
    </section>
  );
}

export function UploadResult({ summary }: { summary: UploadSummary }) {
  return (
    <Callout tone={summary.skipped.length || summary.corrupt ? 'warn' : 'ok'} title={`${summary.added.toLocaleString('en-US')} image${summary.added === 1 ? '' : 's'} added`}>
      <span data-testid="ds-upload-summary">
        {summary.captions.toLocaleString('en-US')} caption{summary.captions === 1 ? '' : 's'} paired
        {summary.corrupt ? ` · ${summary.corrupt} corrupt (kept, flagged)` : ''}
        {summary.skipped.length ? ` · ${summary.skipped.length} skipped` : ''}
      </span>
      {summary.skipped.length > 0 && (
        <details>
          <summary>Skipped files</summary>
          <ul className="tr-plain">{summary.skipped.slice(0, 100).map((s, i) => <li key={i}><span className="tr-mono">{s.name}</span>: {s.error}</li>)}</ul>
        </details>
      )}
    </Callout>
  );
}

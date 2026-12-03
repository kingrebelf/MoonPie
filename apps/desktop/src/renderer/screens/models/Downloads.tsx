/** Downloads: the server's transfers with live progress, mass cancel / resume / forget, and the step that adds a finished file as a model. */
import { useMemo, useState } from 'react';
import clsx from 'clsx';
import { CheckCheck, CircleAlert, CloudDownload, Eraser, Gauge, Hourglass, PackagePlus, Play, RotateCcw, Square, Trash2 } from 'lucide-react';
import { Badge, Button, Checkbox, ConfirmDialog, EmptyState, IconButton, Meter, StatTile, Tooltip, DownloadRocket } from '@moonpie/ui';
import { formatDuration } from '@moonpie/ui/format';
import { downloadSummary, gb, isActiveDownload, readyToAdd, selectDownloads, type ModelDownload, type ModelDownloadList, type ModelLibrary } from '../../../shared/models-api';
import { call } from '../../lib/ipc';
import { useApp } from '../../lib/store';
import { BulkBar, RegisterDialog, useBulkToast, useSelection } from './parts';

const STATE_TONE: Record<ModelDownload['state'], 'ok' | 'info' | 'warn' | 'danger' | 'neutral' | 'accent'> = {
  queued: 'neutral',
  downloading: 'accent',
  verifying: 'info',
  done: 'ok',
  failed: 'danger',
  cancelled: 'neutral',
  interrupted: 'warn',
};

type Pending = { action: 'cancel' | 'forget'; ids: string[] } | null;

export function DownloadsTab({ serverId, list, lib, onChanged }: { serverId: string; list: ModelDownloadList | null; lib: ModelLibrary | null; onChanged: () => void }) {
  const bulkToast = useBulkToast();
  const fail = useApp((s) => s.fail);
  const [pending, setPending] = useState<Pending>(null);
  const [keepPart, setKeepPart] = useState(true);
  const [adding, setAdding] = useState<ModelDownload | null>(null);
  const downloads = useMemo(() => [...(list?.downloads ?? [])].sort((a, b) => Number(isActiveDownload(b)) - Number(isActiveDownload(a)) || b.created_at - a.created_at), [list]);
  const sel = useSelection(downloads.map((d) => d.id));
  const sum = downloadSummary(downloads);
  const registered = useMemo(() => new Set((lib?.llm ?? []).flatMap((m) => (m.model.type === 'llama-server' ? [m.model.gguf] : []))), [lib]);
  const ready = useMemo(() => readyToAdd(downloads, registered), [downloads, registered]);
  const picked = downloads.filter((d) => sel.has(d.id));

  const resume = async (ids: string[]) => {
    const res = await call('models.downloads.resume', { serverId, ids }).catch((err) => (fail(err), null));
    if (res) bulkToast('Resumed', 'download', res);
    onChanged();
  };

  if (!list) return <Meter />;
  return (
    <div className="stack stack--loose" data-testid="models-downloads">
      <div className="mm-stats">
        <StatTile icon={CloudDownload} tone="ice" label="Running" value={String(sum.active)} sub={sum.active ? `${gb(sum.bytes)} of ${gb(sum.total)}` : 'nothing moving'} />
        <StatTile icon={Gauge} tone="violet" label="Speed" value={sum.speed ? `${gb(sum.speed)}/s` : '–'} />
        <StatTile icon={CheckCheck} tone="ok" label="Finished" value={String(sum.done)} sub={ready.length ? `${ready.length} ready to add` : undefined} />
        <StatTile icon={CircleAlert} tone={sum.stopped ? 'warn' : 'neutral'} label="Stopped" value={String(sum.stopped)} sub="failed, cancelled or interrupted" />
      </div>

      {ready.length > 0 && (
        <div className="scard mm-ready" data-testid="models-ready">
          <div className="scard__head">
            <span className="scard__icon" data-tone="gold">
              <PackagePlus size={17} />
            </span>
            <div className="grow">
              <h3>Ready to add</h3>
              <p className="muted small">Finished model files that are not language models yet. Adding one reads its header and fills in context, slots and memory.</p>
            </div>
          </div>
          {ready.map((d) => (
            <div key={d.id} className="listrow">
              <PackagePlus size={15} aria-hidden />
              <span className="grow mp-truncate">{d.filename}</span>
              <span className="mp-num muted small">{gb(d.total ?? d.bytes)}</span>
              <Button size="sm" variant="primary" icon={<PackagePlus size={13} />} onClick={() => setAdding(d)} data-testid={`models-ready-add-${d.filename}`}>
                Add as a model
              </Button>
            </div>
          ))}
        </div>
      )}

      <div className="mm-toolbar">
        <Checkbox checked={sel.all} onChange={(on) => (on ? sel.set(downloads.map((d) => d.id)) : sel.clear())} aria-label="Select every download" label={<span className="muted small">Select all</span>} />
        <span className="grow" />
        <Tooltip content="Tick every finished download (forgetting it keeps the file)">
          <Button size="sm" variant="ghost" icon={<CheckCheck size={13} />} onClick={() => sel.set(selectDownloads(downloads, 'finished'))} disabled={!sum.done}>
            Finished
          </Button>
        </Tooltip>
        <Tooltip content="Tick every failed, cancelled or interrupted download">
          <Button size="sm" variant="ghost" icon={<CircleAlert size={13} />} onClick={() => sel.set(selectDownloads(downloads, 'failed'))} disabled={!sum.stopped}>
            Stopped
          </Button>
        </Tooltip>
        <Tooltip content="Remove every finished, failed and cancelled entry from this list. Finished files stay on the server.">
          <Button size="sm" icon={<Eraser size={13} />} onClick={() => setPending({ action: 'forget', ids: downloads.filter((d) => !isActiveDownload(d)).map((d) => d.id) })} disabled={sum.done + sum.stopped === 0} data-testid="models-downloads-clear">
            Clear the list
          </Button>
        </Tooltip>
      </div>

      <BulkBar count={sel.picked.size} noun="download" onClear={sel.clear}>
        {picked.some((d) => d.resumable) && (
          <Button size="sm" icon={<RotateCcw size={13} />} onClick={() => void resume(picked.filter((d) => d.resumable).map((d) => d.id))}>
            Resume
          </Button>
        )}
        {picked.some(isActiveDownload) && (
          <Button size="sm" variant="danger" icon={<Square size={13} />} onClick={() => setPending({ action: 'cancel', ids: picked.filter(isActiveDownload).map((d) => d.id) })}>
            Cancel
          </Button>
        )}
        {picked.some((d) => !isActiveDownload(d)) && (
          <Button size="sm" icon={<Trash2 size={13} />} onClick={() => setPending({ action: 'forget', ids: picked.filter((d) => !isActiveDownload(d)).map((d) => d.id) })} data-testid="models-bulk-forget">
            Forget
          </Button>
        )}
      </BulkBar>

      {downloads.length === 0 ? (
        <EmptyState illustration={<DownloadRocket />} artWidth={180} title="No downloads" description="Start one from Discover, or paste a Hugging Face link under Add." />
      ) : (
        <ul className="mm-dl">
          {downloads.map((d) => {
            const pct = d.total ? d.bytes / d.total : undefined;
            const active = isActiveDownload(d);
            return (
              <li key={d.id} className={clsx('mm-dl__row', `mm-dl__row--${d.state}`, sel.has(d.id) && 'mm-dl__row--picked')} data-testid={`models-dl-${d.filename}`} data-state={d.state}>
                <Checkbox checked={sel.has(d.id)} onChange={(on) => sel.toggle(d.id, on)} aria-label={`Select ${d.filename}`} />
                <span className={clsx('mm-dl__icon', `mm-dl__icon--${STATE_TONE[d.state]}`)} aria-hidden>
                  {d.state === 'done' ? <CheckCheck size={16} /> : d.state === 'queued' ? <Hourglass size={16} /> : active ? <CloudDownload size={16} /> : <CircleAlert size={16} />}
                </span>
                <div className="mm-dl__main">
                  <div className="row row--between">
                    <strong className="mp-truncate" title={d.path}>
                      {d.filename}
                    </strong>
                    <Badge size="sm" tone={STATE_TONE[d.state]} dot pulse={d.state === 'downloading' || d.state === 'verifying'}>
                      {d.state}
                      {d.state === 'queued' && d.queue_position ? ` #${d.queue_position}` : ''}
                    </Badge>
                  </div>
                  {(active || d.state === 'interrupted' || d.state === 'failed') && <Meter value={d.state === 'queued' ? 0 : pct} label={`${d.filename}: ${pct !== undefined ? Math.round(pct * 100) : '?'} %`} />}
                  <span className="muted tiny mp-num">
                    {gb(d.bytes)}
                    {d.total ? ` of ${gb(d.total)}` : ''}
                    {d.speed_bps > 0 ? ` · ${gb(d.speed_bps)}/s` : ''}
                    {d.eta_s ? ` · ${formatDuration(d.eta_s * 1000)} left` : ''}
                    {d.registered ? ` · added as ${d.registered}` : ''}
                    {!active && d.partial_bytes > 0 ? ` · ${gb(d.partial_bytes)} kept to resume` : ''}
                  </span>
                  {d.error && <span className="mm-bad small">{d.error}</span>}
                </div>
                <span className="mm-dl__actions">
                  {d.resumable && (
                    <IconButton label="Resume" size="sm" onClick={() => void resume([d.id])}>
                      <Play size={14} />
                    </IconButton>
                  )}
                  {active ? (
                    <IconButton label="Cancel" size="sm" onClick={() => setPending({ action: 'cancel', ids: [d.id] })}>
                      <Square size={14} />
                    </IconButton>
                  ) : (
                    <IconButton label="Forget" size="sm" onClick={() => setPending({ action: 'forget', ids: [d.id] })}>
                      <Trash2 size={14} />
                    </IconButton>
                  )}
                </span>
              </li>
            );
          })}
        </ul>
      )}
      {list.hf_token_configured ? null : <p className="muted tiny">No Hugging Face token is set on the server, so gated repositories cannot be downloaded.</p>}

      <ConfirmDialog
        open={pending !== null}
        onClose={() => setPending(null)}
        title={pending?.action === 'cancel' ? `Cancel ${pending.ids.length} download${pending.ids.length === 1 ? '' : 's'}?` : `Forget ${pending?.ids.length ?? 0} download${pending?.ids.length === 1 ? '' : 's'}?`}
        description={pending?.action === 'cancel' ? 'The transfer stops now.' : 'They leave this list. Finished files stay on the server; a partial file of a stopped one is deleted.'}
        confirmLabel={pending?.action === 'cancel' ? 'Cancel downloads' : 'Forget'}
        danger={pending?.action === 'cancel'}
        onConfirm={async () => {
          const p = pending!;
          setPending(null);
          const res = await call('models.downloads.cancel', { serverId, ids: p.ids, keepPart: p.action === 'cancel' && keepPart }).catch((err) => (fail(err), null));
          if (res) bulkToast(p.action === 'cancel' ? 'Cancelled' : 'Forgot', 'download', res);
          sel.clear();
          onChanged();
        }}
      >
        {pending?.action === 'cancel' && <Checkbox checked={keepPart} onChange={setKeepPart} label="Keep what has arrived, to resume later" />}
      </ConfirmDialog>
      <RegisterDialog serverId={serverId} open={adding !== null} onClose={() => setAdding(null)} source={adding ? { kind: 'download', id: adding.id } : null} onDone={onChanged} />
    </div>
  );
}

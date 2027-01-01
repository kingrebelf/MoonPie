/**
 * Monitor → "Storage": every drive and file system of the machine, and what fills them (`GET /api/monitor/storage`).
 * Space and drive activity are live; folders, kinds of files and the largest files come from the last folder scan,
 * whose age is always on the page. Folder names and file paths are only sent to admins.
 */
import { useEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent } from 'react';
import clsx from 'clsx';
import { AlertTriangle, ChevronRight, HardDrive, RefreshCw, TrendingUp } from 'lucide-react';
import { Badge, Button, Meter, Segmented, Skeleton, formatNumber, formatRelativeTime, formatTemp, useToast } from '@moonpie/ui';
import { ChartTooltip, StackedBar, TimeSeries, useHoverTip } from '@moonpie/ui/charts';
import { STORAGE_KINDS, api, invalidateQueries, useQuery, type MonitorStorage, type StorageDrive, type StorageFilesystem, type StorageNode } from '../../api';
import { useAuth } from '../../app/auth';
import { Kv, Panel, PanelState, Quiet } from './Panel';
import { orDash, useLive } from './store';
import { KIND_META, TYPE_LABEL, fullness, segmentsOf, size, surplus, tilesOf, trendText, unseen, walkTo, type Tile } from './storage-logic';
import './storage-panel.css';

const KEY = 'monitor-storage';
const rate = (v: number): string => `${size(v)}/s`;
const pctFmt = (v: number): string => `${Math.round(v)}%`;
const titleOf = (fs: StorageFilesystem): string => fs.label ?? (fs.mount === '/' ? 'System' : (fs.mount.split('/').filter(Boolean).at(-1) ?? fs.mount));

// ------------------------------------------------------------------ one file system as a card

function FsCard({ fs, drives, selected, onSelect }: { fs: StorageFilesystem; drives: StorageDrive[]; selected: boolean; onSelect: () => void }) {
  const state = fullness(fs.used_pct);
  const model = drives.length === 1 ? drives[0]?.model : null;
  const kind = `${fs.raid ? `${fs.raid.level.toUpperCase()} of ${drives.length} × ` : ''}${TYPE_LABEL[fs.type]}`;
  return (
    <button type="button" className={clsx('mon-st__card', `mon-st__card--${state}`)} aria-pressed={selected} onClick={onSelect} data-testid="storage-card">
      <span className="mon-st__cardhead">
        <HardDrive size={22} aria-hidden />
        <span className="mon-st__names">
          <b className="mp-truncate">{titleOf(fs)}</b>
          <span className="mp-truncate mp-mono">{fs.mount}</span>
        </span>
        {fs.raid?.degraded ? <Badge size="sm" tone="danger" icon={<AlertTriangle size={11} />}>RAID degraded</Badge>
          : state !== 'ok' ? <Badge size="sm" tone={state === 'full' ? 'danger' : 'warn'} icon={<AlertTriangle size={11} />}>{state === 'full' ? 'Almost full' : 'Filling up'}</Badge>
            : fs.read_only ? <Badge size="sm" tone="neutral">Read-only</Badge> : null}
      </span>
      <StackedBar segments={segmentsOf(fs)} total={fs.total_bytes} height={16} legend={false} format={size} ariaLabel={`${titleOf(fs)}, space`} />
      <span className="mon-st__cardfoot">
        <span><b className="mp-num">{size(fs.free_bytes)}</b> free of <span className="mp-num">{size(fs.total_bytes)}</span></span>
        <span className="mp-num">{Math.round(fs.used_pct)}% used</span>
      </span>
      <span className="mon-st__model mp-truncate" title={model ?? undefined}>{kind}{model ? ` · ${model}` : ''}</span>
    </button>
  );
}

// ------------------------------------------------------------------ folder map

function FolderMap({ root, height }: { root: StorageNode; height: number }) {
  const [want, setWant] = useState<string[]>([]);
  const { node, path } = walkTo(root, want);
  const { tip, show, hide, containerRef } = useHoverTip<Tile>();
  const [width, setWidth] = useState(0);
  const box = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    setWidth(el.clientWidth);
    return () => ro.disconnect();
  }, []);
  const tiles = useMemo(() => tilesOf(node, { x: 0, y: 0, w: width, h: height }), [node, width, height]);
  const go = (to: string[]): void => {
    hide();
    setWant(to);
  };
  const t = tip?.data;
  return (
    <div className="mon-st__map">
      <nav className="mon-st__crumbs" aria-label="Folder">
        {[root.name, ...path].map((name, i, all) => (
          <span key={i}>
            {i > 0 && <ChevronRight size={13} aria-hidden />}
            {i === all.length - 1 ? <b className="mp-mono" aria-current="location">{name}</b> : <button type="button" className="mp-mono" onClick={() => go(path.slice(0, i))}>{name}</button>}
          </span>
        ))}
        <span className="mon-st__crumbsize mp-num">{size(node.bytes)} · {formatNumber(node.files, 0)} files</span>
      </nav>
      <div className="mp-ch-root mon-st__tiles" ref={(el) => { box.current = el; containerRef.current = el; }} style={{ height }} onMouseLeave={hide} data-testid="storage-map">
        {tiles.map((tile) => {
          const { rect, node: n } = tile;
          if (rect.w < 2 || rect.h < 2) return null;
          const open = !!n?.children?.length;
          const label = `${tile.name}, ${size(tile.bytes)}`;
          const props = {
            className: clsx('mon-st__tile', tile.frame && 'mon-st__tile--frame', !n && 'mon-st__tile--rest'),
            style: { left: rect.x, top: rect.y, width: rect.w, height: rect.h, '--_k': KIND_META[n?.kind ?? 'other'].color } as CSSProperties,
            onMouseMove: (e: MouseEvent) => show(e, tile),
          };
          const text = (tile.frame || (rect.w > 58 && rect.h > 22)) && (
            <span className="mon-st__tiletext">
              <span className="mp-truncate">{tile.name}</span>
              {(tile.frame ? rect.w > 190 : rect.h > 40) && <span className="mp-num">{size(tile.bytes)}</span>}
            </span>
          );
          const key = `${tile.level}/${tile.path.join('/')}${n ? '' : '/*'}`;
          return open ? <button key={key} type="button" aria-label={`Open ${label}`} onClick={() => go([...path, ...tile.path])} {...props}>{text}</button> : <div key={key} role="img" aria-label={label} {...props}>{text}</div>;
        })}
        <ChartTooltip
          x={tip?.x ?? 0} y={tip?.y ?? 0} visible={!!tip} containerWidth={tip?.width}
          title={t?.name}
          rows={t ? [
            { label: 'Size', value: size(t.bytes) },
            { label: `Share of ${node.name}`, value: `${((t.bytes / Math.max(1, node.bytes)) * 100).toFixed(1)}%` },
            ...(t.node && !t.node.file ? [{ label: 'Files', value: formatNumber(t.node.files, 0) }] : []),
            ...(t.node ? [{ label: 'Mostly', value: KIND_META[t.node.kind].label, color: KIND_META[t.node.kind].color }] : []),
          ] : []}
        />
      </div>
      <p className="mon-small mp-muted">Click a folder to go in. The bigger the tile, the more space it takes; the colour is the kind of file that fills most of it.</p>
    </div>
  );
}

// ------------------------------------------------------------------ the other views

function Bars({ rows, total }: { rows: { id: string; label: string; hint?: string; bytes: number; files?: number; color: string }[]; total: number }) {
  const max = Math.max(1, ...rows.map((r) => r.bytes));
  return (
    <ul className="mon-st__bars">
      {rows.map((r) => (
        <li key={r.id}>
          <span className="mon-dot" style={{ background: r.color }} aria-hidden />
          <span className="mon-st__barname"><b>{r.label}</b>{r.hint && <small>{r.hint}</small>}</span>
          <span className="mon-st__bar" aria-hidden><i style={{ width: `${Math.max(0.5, (r.bytes / max) * 100)}%`, background: r.color }} /></span>
          <span className="mp-num mon-st__barval"><b>{size(r.bytes)}</b><small>{((r.bytes / Math.max(1, total)) * 100).toFixed(1)}%{r.files != null ? ` · ${formatNumber(r.files, 0)} files` : ''}</small></span>
        </li>
      ))}
    </ul>
  );
}

function History({ mount, height }: { mount: string; height: number }) {
  const q = useQuery('monitor-storage-history', (signal) => api.monitor.series({ metric: 'host.disk_used_pct', from: '-30d', step: 6 * 3600 }, { signal }), { refreshMs: 15 * 60_000 });
  const line = q.data?.series.find((s) => s.labels['mount'] === mount);
  const times = useMemo(() => (q.data?.times ?? []).map((t) => t * 1000), [q.data]);
  const data = useMemo(() => (line?.avg ?? []).map((v) => v ?? NaN), [line]);
  const first = data.findIndex((v) => Number.isFinite(v));
  if (q.loading) return <Skeleton height={height} radius={12} />;
  if (!line || data.filter((v) => Number.isFinite(v)).length < 2) return <p className="mon-small mp-muted">The history starts now: a line appears here after a few hours.</p>;
  return <TimeSeries series={[{ id: 'used', label: 'Used', color: 'var(--mp-series-3)', data: data.slice(first) }]} times={times.slice(first)} mode="area" yMin={0} yMax={100} yFormat={pctFmt} height={height} legend={false} ariaLabel={`Share of ${mount} in use, last 30 days`} />;
}

type View = 'folders' | 'kinds' | 'largest' | 'moonpie';
const VIEWS: { value: View; label: string }[] = [{ value: 'folders', label: 'Folders' }, { value: 'kinds', label: 'File types' }, { value: 'largest', label: 'Largest files' }, { value: 'moonpie', label: 'Moon-Pie' }];

function Breakdown({ fs, scanning, expanded }: { fs: StorageFilesystem; scanning: boolean; expanded: boolean }) {
  const [view, setView] = useState<View>('folders');
  const u = fs.usage;
  if (fs.network) return <Quiet icon={<HardDrive size={16} />} title="Network drives are not scanned">Only their free space is shown.</Quiet>;
  if (!u) return <Quiet icon={<HardDrive size={16} />} title={scanning ? 'Looking through the folders' : 'No folder scan yet'}>{scanning ? 'What fills this drive appears here when its scan is done. It runs slowly on purpose, so the server stays quick.' : 'Press "Scan now" to see what fills this drive.'}</Quiet>;
  const views = u.tree ? VIEWS : VIEWS.filter((v) => v.value === 'kinds' || v.value === 'moonpie');
  const shown = views.some((v) => v.value === view) ? view : 'kinds';
  const gap = unseen(fs);
  const extra = surplus(fs);
  return (
    <div className="mon-stack mon-stack--tight">
      <Segmented size="sm" aria-label="What to show" value={shown} onChange={setView} options={views} />
      {shown === 'folders' && u.tree && <FolderMap key={fs.mount} root={u.tree} height={expanded ? 560 : 380} />}
      {shown === 'kinds' && (
        <Bars
          total={fs.used_bytes}
          rows={[
            ...u.kinds.map((k) => ({ id: k.kind, label: KIND_META[k.kind].label, hint: KIND_META[k.kind].hint, bytes: k.bytes, files: k.files, color: KIND_META[k.kind].color })).sort((a, b) => b.bytes - a.bytes),
            ...(gap > fs.used_bytes * 0.001 ? [{ id: 'unseen', label: 'Not scanned', hint: 'Folders Moon-Pie may not open, or changed since the scan', bytes: gap, color: 'var(--mp-ink-4)' }] : []),
          ]}
        />
      )}
      {shown === 'largest' && (
        <ol className="mon-st__files">
          {(u.largest ?? []).slice(0, expanded ? 25 : 12).map((f) => (
            <li key={f.path}>
              <span className="mon-dot" style={{ background: KIND_META[f.kind].color }} title={KIND_META[f.kind].label} />
              <span className="mon-two"><b className="mp-truncate" title={f.path}>{f.path.split('/').at(-1)}</b><small className="mp-mono" title={f.path}>{f.path.slice(0, f.path.lastIndexOf('/')) || '/'}</small></span>
              <span className="mp-muted mon-st__age">{formatRelativeTime(f.modified_at * 1000)}</span>
              <b className="mp-num">{size(f.bytes)}</b>
            </li>
          ))}
        </ol>
      )}
      {shown === 'moonpie' && (u.areas.length > 0
        ? <Bars total={fs.used_bytes} rows={u.areas.map((a) => ({ id: a.label, label: a.label, bytes: a.bytes, files: a.files, color: 'var(--mp-series-1)' }))} />
        : <Quiet icon={<HardDrive size={16} />} title="Nothing of Moon-Pie's here">Its data folder and its chat models are on other drives.</Quiet>)}
      {extra > 0 && (
        <p className="mon-small mp-muted" data-testid="storage-surplus">
          The files add up to {size(extra)} more than the space in use. Copies of a file can share the same space on a drive, and files may have been deleted since the scan. Deleting one copy can free less than its size.
        </p>
      )}
      {(!u.complete || u.denied > 0) && (
        <p className="mon-small mp-muted">
          {!u.complete && 'The scan stopped at its two-hour limit, so these numbers are a lower bound. '}
          {u.denied > 0 && `${formatNumber(u.denied, 0)} ${u.denied === 1 ? 'folder is' : 'folders are'} closed to Moon-Pie's user and counted as "Not scanned".`}
        </p>
      )}
    </div>
  );
}

function Facts({ fs, drives, expanded }: { fs: StorageFilesystem; drives: StorageDrive[]; expanded: boolean }) {
  return (
    <aside className="mon-st__facts">
      <div className="mon-kvgrid">
        <Kv label="Used" hint={`${fs.used_pct}%`}>{size(fs.used_bytes)}</Kv>
        <Kv label="Free" hint={fs.reserved_bytes > 0 ? `and ${size(fs.reserved_bytes)} kept for the system` : undefined}>{size(fs.free_bytes)}</Kv>
        <Kv label="File system" hint={fs.device}>{fs.fs}{fs.read_only ? ', read-only' : ''}</Kv>
        <Kv label="Files" hint={fs.usage ? `in ${formatNumber(fs.usage.folders, 0)} folders` : undefined}>{fs.usage ? formatNumber(fs.usage.files, 0) : 'Not counted yet'}</Kv>
      </div>
      <p className="mon-st__trend"><TrendingUp size={14} aria-hidden /> {trendText(fs)}</p>
      <div>
        <div className="mon-subhead">Space used, last 30 days</div>
        <History mount={fs.mount} height={expanded ? 180 : 110} />
      </div>
      {fs.inodes && (
        <div className="mon-group" title="A file system can run out of file entries (inodes) before it runs out of space.">
          <span className="mon-group__name">File entries</span>
          <span className="mp-num mon-group__val">{formatNumber(fs.inodes.used, 0)} <span className="mp-muted">of {formatNumber(fs.inodes.total, 0)}</span></span>
          <Meter value={fs.inodes.used_pct / 100} label="File entries used" color={fs.inodes.used_pct > 90 ? 'var(--mp-danger)' : 'var(--mp-series-5)'} />
        </div>
      )}
      {drives.map((d) => <DriveRow key={d.name} d={d} />)}
    </aside>
  );
}

function DriveRow({ d }: { d: StorageDrive }) {
  return (
    <div className="mon-group mon-st__drive">
      <span className="mon-group__name mp-truncate" title={d.model ?? d.name}>{d.model ?? TYPE_LABEL[d.type]} <span className="mp-muted mp-mono">{d.name}</span></span>
      <span className="mp-num mon-group__val">{orDash(d.busy_pct, (v) => `${Math.round(v)}% busy`)}</span>
      <Meter value={(d.busy_pct ?? 0) / 100} label={`${d.name} busy`} color={(d.busy_pct ?? 0) > 80 ? 'var(--mp-warn)' : 'var(--mp-series-3)'} />
      <span className="mon-group__io mp-num">
        {TYPE_LABEL[d.type]} · {size(d.size_bytes)}{d.temp_c != null ? ` · ${formatTemp(d.temp_c)}` : ''} · {orDash(d.read_bps, rate)} read · {orDash(d.write_bps, rate)} write
      </span>
    </div>
  );
}

// ------------------------------------------------------------------ panel

function ScanLine({ data, canScan }: { data: MonitorStorage; canScan: boolean }) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const { scan } = data;
  const start = async (): Promise<void> => {
    setBusy(true);
    try {
      await api.monitor.scanStorage();
      await invalidateQueries(KEY);
    } catch (e) {
      toast.error('Could not start the folder scan', e instanceof Error ? e.message : undefined);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="mon-st__scan" data-testid="storage-scan">
      <span className="mp-muted">
        {scan.running ? <>Scanning <span className="mp-mono">{scan.mount ?? 'folders'}</span>, {formatNumber(scan.files, 0)} files so far. It goes slowly so the server stays quick.</>
          : scan.error ? <>The last folder scan failed: {scan.error}</>
            : scan.finished_at ? <>Folders scanned {formatRelativeTime(scan.finished_at * 1000)}. Free space is live.</>
              : <>Folders have not been scanned yet. Free space is live.</>}
      </span>
      {canScan && <Button size="sm" variant="outline" icon={<RefreshCw size={13} className={clsx(scan.running && 'mon-st__spin')} />} disabled={busy || scan.running} onClick={() => void start()}>{scan.running ? 'Scanning' : 'Scan now'}</Button>}
    </div>
  );
}

export function StoragePanel({ order }: { order?: number }) {
  const visible = useLive();
  const { has } = useAuth();
  const q = useQuery(KEY, (signal) => api.monitor.storage({ signal }), { refreshMs: visible ? 5000 : 60_000 });
  const [picked, setPicked] = useState<string | null>(null);
  const data = q.data;
  // The fullest drive first: that is the one to look at.
  const list = data?.filesystems ?? [];
  const fs = list.find((f) => f.mount === picked) ?? [...list].sort((a, b) => b.used_pct - a.used_pct)[0];
  const total = list.reduce((a, f) => a + f.total_bytes, 0);
  const free = list.reduce((a, f) => a + f.free_bytes, 0);
  const idle = (data?.drives ?? []).filter((d) => d.mounts.length === 0);
  const drivesOf = (f: StorageFilesystem): StorageDrive[] => (data?.drives ?? []).filter((d) => f.drives.includes(d.name));
  const kinds = STORAGE_KINDS.filter((k) => list.some((f) => f.usage?.kinds.some((u) => u.kind === k && u.bytes > 0)));
  return (
    <Panel
      icon={<HardDrive size={17} />}
      iconTone="ice" title="Drives and folders"
      subtitle={data ? `${list.length} ${list.length === 1 ? 'file system' : 'file systems'} on ${data.drives.length} ${data.drives.length === 1 ? 'drive' : 'drives'}` : 'Every drive of this machine, and what fills it'}
      value={data && list.length > 0 ? <>{size(free)} <small>free of {size(total)}</small></> : undefined}
      span={12}
      order={order}
    >
      {(x) => !data ? <PanelState loading={q.loading} error={q.error} what="storage information" /> : !fs ? <Quiet icon={<HardDrive size={16} />} title="No drive found">The server could not read its list of mounted file systems.</Quiet> : (
        <div className="mon-stack">
          <div className="mon-st__cards">
            {list.map((f) => <FsCard key={f.mount} fs={f} drives={drivesOf(f)} selected={f.mount === fs.mount} onSelect={() => setPicked(f.mount)} />)}
          </div>
          {kinds.length > 0 && (
            <ul className="mon-st__legend" aria-label="Colours">
              {kinds.map((k) => <li key={k}><span className="mon-dot" style={{ background: KIND_META[k].color }} aria-hidden /> {KIND_META[k].label}</li>)}
              {list.some((f) => unseen(f) > f.used_bytes * 0.001) && <li><span className="mon-dot mon-st__unseen" aria-hidden /> Not scanned</li>}
            </ul>
          )}
          <ScanLine data={data} canScan={has('admin')} />
          <div className="mon-st__detail" data-testid="storage-detail">
            <div className="mon-st__main">
              <h4 className="mon-st__title">{titleOf(fs)} <span className="mp-mono mp-muted">{fs.mount}</span></h4>
              <Breakdown fs={fs} scanning={data.scan.running} expanded={x} />
            </div>
            <Facts fs={fs} drives={drivesOf(fs)} expanded={x} />
          </div>
          {idle.length > 0 && (
            <div>
              <div className="mon-subhead">Drives with nothing mounted</div>
              <div className="mon-st__idle">{idle.map((d) => <DriveRow key={d.name} d={d} />)}</div>
            </div>
          )}
        </div>
      )}
    </Panel>
  );
}

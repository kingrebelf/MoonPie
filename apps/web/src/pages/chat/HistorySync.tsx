/**
 * The chat list's view of server chat history (lib/history-sync.ts): a status chip for the list's footer and the
 * one-time "import my local chats" card.
 */
import { useState } from 'react';
import clsx from 'clsx';
import { motion } from 'motion/react';
import { AlertTriangle, Cloud, CloudOff, CloudUpload, HardDrive, Laptop, RefreshCw } from 'lucide-react';
import { Button, Tooltip, formatRelativeTime } from '@moonpie/ui';
import type { SyncStatus } from './lib/history-sync';
import './history-sync.css';

export interface HistorySyncView {
  status: SyncStatus;
  onImport: () => void;
  onKeepLocal: () => void;
  onSyncNow: () => void;
  /** Upload one chat that is kept on this device only. */
  onUpload: (id: string) => void;
}

const mb = (bytes: number): string => (bytes < 1048576 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1048576).toFixed(1)} MB`);

/** Footer chip: where the chats are kept, and whether the last sync worked. A click syncs again. */
export function SyncChip({ view, count }: { view: HistorySyncView | null; count: number }) {
  const chats = `${count} ${count === 1 ? 'chat' : 'chats'}`;
  if (!view || view.status.phase === 'off') {
    return (
      <Tooltip content={view?.status.message ?? 'These chats live in this browser\'s storage: another browser or device will not show them.'}>
        <span className="chat-list__count mp-num" data-testid="chat-sync-chip" data-phase="off"><HardDrive size={12} aria-hidden /> Stored in this browser · {chats}</span>
      </Tooltip>
    );
  }
  const { phase, lastSyncAt, message, pending, usage } = view.status;
  const icon = phase === 'syncing' ? <RefreshCw size={12} className="chat-sync__spin" aria-hidden />
    : phase === 'offline' ? <CloudOff size={12} aria-hidden />
    : phase === 'error' ? <AlertTriangle size={12} aria-hidden />
    : <Cloud size={12} aria-hidden />;
  const label = phase === 'syncing' ? 'Saving to the server…'
    : phase === 'offline' ? `Offline · kept in this browser${pending ? ` · ${pending} waiting` : ''}`
    : phase === 'error' ? 'Not synced: click to try again'
    : `Saved on the server · ${chats}`;
  const hint = [
    message ?? (phase === 'idle' ? 'Your chats are saved on the server and follow you to any browser you sign in on. Only you can see them.' : null),
    lastSyncAt ? `Last synced ${formatRelativeTime(lastSyncAt)}.` : null,
    usage ? `Using ${mb(usage.bytes)} of ${mb(usage.max_bytes)}.` : null,
    'Incognito chats are never saved.',
  ].filter(Boolean).join(' ');
  return (
    <Tooltip content={hint}>
      <button type="button" className={clsx('chat-list__count', 'chat-sync__chip', `chat-sync__chip--${phase}`, 'mp-num')} data-testid="chat-sync-chip" data-phase={phase} onClick={view.onSyncNow} aria-label={`${label}. Sync now`}>
        {icon} <span className="mp-truncate">{label}</span>
      </button>
    </Tooltip>
  );
}

/** The one-time question: upload the chats that are only in this browser, or keep them here. */
export function ImportCard({ view }: { view: HistorySyncView | null }) {
  const [busy, setBusy] = useState(false);
  const n = view?.status.importable ?? 0;
  if (!view || n === 0 || view.status.phase === 'off') return null;
  return (
    <motion.div className="chat-sync__card" role="region" aria-label="Import chats to the server" data-testid="chat-sync-import" initial={{ opacity: 0, y: -6 }} animate={{ opacity: 1, y: 0 }}>
      <span className="chat-sync__art" aria-hidden><Laptop size={16} /><span className="chat-sync__arrow">→</span><Cloud size={16} /></span>
      <div className="chat-sync__text">
        <strong>Keep your chats on the server?</strong>
        <span>{n} {n === 1 ? 'chat is' : 'chats are'} only in this browser. Upload them so they follow you to other devices. Only you can see them.</span>
      </div>
      <div className="chat-sync__actions">
        <Button size="sm" variant="primary" icon={<CloudUpload size={14} />} loading={busy} onClick={() => { setBusy(true); view.onImport(); }} data-testid="chat-sync-import-yes">
          Upload {n} {n === 1 ? 'chat' : 'chats'}
        </Button>
        <Button size="sm" variant="ghost" icon={<HardDrive size={14} />} onClick={view.onKeepLocal} data-testid="chat-sync-import-no">Keep on this device</Button>
      </div>
    </motion.div>
  );
}

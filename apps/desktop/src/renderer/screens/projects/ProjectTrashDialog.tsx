/** Projects in the server's trash: deleted projects are kept for a few days and can be brought back. */
import { useState } from 'react';
import { ArchiveRestore, Clock, Trash2 } from 'lucide-react';
import { Button, Callout, Dialog, EmptyState, Spinner, formatBytes, formatRelativeTime } from '@moonpie/ui';
import type { ServerProjectDetail } from '../../../shared/server-projects-api';
import { call } from '../../lib/ipc';
import { useApp } from '../../lib/store';
import { useAsync } from '../../components/common';

export function ProjectTrashDialog({ serverId, open, onClose, onRestored }: { serverId: string; open: boolean; onClose: () => void; onRestored: (p: ServerProjectDetail) => void }) {
  const toast = useApp((s) => s.toast);
  const fail = useApp((s) => s.fail);
  const [busy, setBusy] = useState<string | null>(null);
  const list = useAsync(async () => (open ? call('projects.trash', { serverId }) : null), [serverId, open]);
  const items = list.data?.projects ?? [];

  const restore = async (p: ServerProjectDetail) => {
    setBusy(p.id);
    try {
      const back = await call('projects.restore', { serverId, projectId: p.id });
      toast('ok', `Restored "${back.name}"`);
      onRestored(back);
      list.reload();
    } catch (err) {
      fail(err, 'Could not restore the project');
    } finally {
      setBusy(null);
    }
  };

  return (
    <Dialog open={open} onClose={onClose} title="Project trash" description="Deleted projects stay here for a few days (the server owner sets how many), then they are removed for good." width={600} footer={<Button onClick={onClose}>Close</Button>}>
      {list.loading && !list.data ? (
        <div className="center" style={{ height: 120 }}><Spinner size={22} /></div>
      ) : list.error ? (
        <Callout tone="danger" title="Could not read the trash">{list.error}</Callout>
      ) : items.length === 0 ? (
        <EmptyState compact illustration={<Trash2 size={40} strokeWidth={1.2} className="muted" />} title="The trash is empty" description="Projects you delete show up here until the server removes them." />
      ) : (
        <div className="srvlist__rows" data-testid="project-trash">
          {items.map((p) => (
            <div key={p.id} className="srvlist__row">
              <span className="srvlist__kind"><Trash2 size={15} /></span>
              <span className="grow" style={{ minWidth: 0 }}>
                <span className="truncate srvlist__title">{p.name}</span>
                <span className="srvlist__meta">
                  <Clock size={11} /> deleted {p.deleted_at ? formatRelativeTime(p.deleted_at * 1000) : 'recently'} · {p.file_count} files · {formatBytes(p.size_bytes)}
                </span>
              </span>
              <Button size="sm" icon={<ArchiveRestore size={14} />} loading={busy === p.id} onClick={() => void restore(p)} data-testid="project-restore">
                Restore
              </Button>
            </div>
          ))}
        </div>
      )}
    </Dialog>
  );
}

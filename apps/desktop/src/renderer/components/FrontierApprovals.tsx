import { useEffect, useState } from 'react';
import { ShieldQuestion } from 'lucide-react';
import type { FrontierApproval, FrontierApprovalsResponse } from '@moonpie/shared';
import { Badge, Button } from '@moonpie/ui';
import { call } from '../lib/ipc';
import { activeServer, useApp } from '../lib/store';
import './frontier-approvals.css';

const LABEL: Record<string, string> = { claude: 'Claude Code', codex: 'Codex', gemini: 'Antigravity' };

/**
 * Approvals of the frontier CLIs on the active server (docs/FRONTIER-CLIS.md): when Claude Code, Codex or
 * Antigravity, picked as the model, asks before it acts, the question shows in the corner until it is answered.
 * One long-poll through the main process; nothing shows on a server without the CLIs.
 */
export function FrontierApprovals() {
  const serverUrl = useApp((s) => (s.settings ? activeServer(s.settings)?.url ?? null : null));
  const toast = useApp((s) => s.toast);
  const [list, setList] = useState<FrontierApproval[]>([]);
  const [busy, setBusy] = useState<string | null>(null);

  useEffect(() => {
    if (!serverUrl) return;
    let stopped = false;
    void (async () => {
      let version: number | null = null;
      let failures = 0;
      while (!stopped) {
        try {
          const got: FrontierApprovalsResponse | null = await call('frontier.approvals', { since: version, wait: version === null ? 0 : 25 });
          if (!got) return;
          if (got.version !== version && !stopped) setList(got.approvals);
          version = got.version;
          failures = 0;
        } catch {
          failures++;
          await new Promise((resolve) => setTimeout(resolve, Math.min(60_000, 2000 * failures)));
        }
      }
    })();
    return () => {
      stopped = true;
      setList([]);
    };
  }, [serverUrl]);

  const answer = async (approval: FrontierApproval, decision: 'allow_once' | 'allow_always' | 'deny'): Promise<void> => {
    setBusy(approval.id);
    try {
      await call('frontier.answer', { id: approval.id, decision });
      setList((l) => l.filter((a) => a.id !== approval.id));
    } catch (error) {
      toast('danger', 'Could not answer', error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(null);
    }
  };

  if (list.length === 0) return null;
  return (
    <aside className="frontier-tray" aria-live="polite" aria-label="CLI approvals">
      <div className="frontier-tray__head">
        <ShieldQuestion size={18} />
        <strong>{list.length === 1 ? 'A CLI is asking' : `${list.length} CLI requests`}</strong>
      </div>
      {list.slice(0, 3).map((approval) => (
        <div key={approval.id} className={`frontier-approval${approval.dangerous ? ' frontier-approval--danger' : ''}`}>
          <div className="frontier-approval__head">
            <Badge tone="accent" size="sm">{LABEL[approval.provider] ?? approval.provider}</Badge>
            {approval.dangerous && <Badge tone="danger" size="sm">Risky</Badge>}
          </div>
          <div className="frontier-approval__title">{approval.title}</div>
          {approval.reason && <div className="frontier-approval__reason">{approval.reason}</div>}
          <div className="frontier-approval__actions">
            <Button size="sm" variant="primary" loading={busy === approval.id} onClick={() => void answer(approval, 'allow_once')}>Allow</Button>
            {approval.can_always && <Button size="sm" variant="ghost" disabled={busy === approval.id} onClick={() => void answer(approval, 'allow_always')}>Always allow</Button>}
            <Button size="sm" variant="danger" disabled={busy === approval.id} onClick={() => void answer(approval, 'deny')}>Deny</Button>
          </div>
        </div>
      ))}
    </aside>
  );
}

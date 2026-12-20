/**
 * Approvals of the frontier CLIs (docs/FRONTIER-CLIS.md): when Claude Code, Codex or Antigravity asks before it acts,
 * from any chat, agent, Live call or sub-agent, the question waits here. One long-poll for the whole app; a small tray
 * shows in the corner of every page while something waits, and the CLIs page lists them too.
 */
import { useEffect, useState, useSyncExternalStore } from 'react';
import { useLocation } from 'react-router';
import { ShieldQuestion } from 'lucide-react';
import type { FrontierApproval } from '@moonpie/shared';
import { Badge, Button, Textarea, useToast } from '@moonpie/ui';
import { ApiError, invalidateQueries, isAbortError } from '../api';
import { frontierApi } from '../pages/clis/api';
import { useAuth } from './auth';

const LABEL: Record<string, string> = { claude: 'Claude Code', codex: 'Codex', gemini: 'Antigravity' };
const SURFACE: Record<string, string> = { chat: 'chat', live: 'Live', meeting: 'meeting', agent: 'agent', subagent: 'sub-agent', image: 'Image Studio' };

let approvals: FrontierApproval[] = [];
const listeners = new Set<() => void>();
const publish = (next: FrontierApproval[]): void => {
  approvals = next;
  listeners.forEach((listener) => listener());
};
const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

export function useFrontierApprovals(): FrontierApproval[] {
  return useSyncExternalStore(subscribe, () => approvals, () => approvals);
}

/** One approval with its answers. */
function ApprovalItem({ approval }: { approval: FrontierApproval }) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [why, setWhy] = useState('');
  const [explain, setExplain] = useState(false);
  const answer = async (decision: 'allow_once' | 'allow_always' | 'deny'): Promise<void> => {
    setBusy(true);
    try {
      await frontierApi.answer(approval.id, decision, decision === 'deny' && why.trim() ? why.trim() : undefined);
      publish(approvals.filter((a) => a.id !== approval.id));
      invalidateQueries((key) => key.startsWith('frontier:'));
    } catch (error) {
      toast.toast({ title: 'Could not answer', description: error instanceof ApiError ? error.message : String(error), tone: 'danger' });
    } finally {
      setBusy(false);
    }
  };
  const args = Object.keys(approval.args).length ? JSON.stringify(approval.args, null, 2) : '';
  return (
    <div className={`frontier-approval${approval.dangerous ? ' frontier-approval--danger' : ''}`}>
      <div className="frontier-approval__head">
        <Badge tone="accent" size="sm">{LABEL[approval.provider] ?? approval.provider}</Badge>
        <Badge size="sm">{SURFACE[approval.surface] ?? approval.surface}</Badge>
        {approval.dangerous && <Badge tone="danger" size="sm">Risky</Badge>}
      </div>
      <div className="frontier-approval__title">{approval.title}</div>
      {approval.reason && <div className="frontier-approval__reason">{approval.reason}</div>}
      {args && <pre className="frontier-approval__args">{args.slice(0, 4000)}</pre>}
      {explain && <Textarea value={why} onChange={(e) => setWhy(e.target.value)} placeholder="Tell it what to do instead (optional)" rows={2} />}
      <div className="frontier-approval__actions">
        <Button size="sm" variant="primary" loading={busy} onClick={() => void answer('allow_once')}>Allow</Button>
        {approval.can_always && <Button size="sm" variant="ghost" disabled={busy} onClick={() => void answer('allow_always')}>Always allow</Button>}
        <Button size="sm" variant="danger" disabled={busy} onClick={() => (explain || !why ? void answer('deny') : setExplain(true))}>Deny</Button>
        {!explain && <Button size="sm" variant="ghost" disabled={busy} onClick={() => setExplain(true)}>Deny with a note…</Button>}
      </div>
    </div>
  );
}

export function FrontierApprovalList({ empty }: { empty?: string }) {
  const list = useFrontierApprovals();
  if (list.length === 0) return empty ? <p className="clis-card__detail">{empty}</p> : null;
  return (
    <div className="frontier-approvals">
      {list.map((approval) => <ApprovalItem key={approval.id} approval={approval} />)}
    </div>
  );
}

/**
 * The approvals a CLI asks for in a chat, shown under the answer it holds up. A CLI that wants to write a file waits
 * here with nothing in the answer yet, so the question has to sit where the person is looking.
 */
export function ChatApprovals() {
  const list = useFrontierApprovals().filter((approval) => approval.surface === 'chat');
  if (list.length === 0) return null;
  return (
    <div className="frontier-approvals frontier-approvals--chat" role="group" aria-label="Waiting for your approval" data-testid="chat-approvals">
      {list.map((approval) => <ApprovalItem key={approval.id} approval={approval} />)}
    </div>
  );
}

/** The app-wide watcher and corner tray. Renders nothing while no CLI waits for an answer. */
export function FrontierApprovals() {
  const { has } = useAuth();
  const enabled = has('llm');
  const list = useFrontierApprovals();
  const { pathname } = useLocation();
  const [hidden, setHidden] = useState<string[]>([]);

  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    void (async () => {
      let version: number | null = null;
      let failures = 0;
      while (!controller.signal.aborted) {
        try {
          const answer = await frontierApi.approvals(version, version === null ? 0 : 25, { signal: controller.signal });
          if (answer.version !== version) publish(answer.approvals);
          version = answer.version;
          failures = 0;
        } catch (error) {
          if (controller.signal.aborted || isAbortError(error)) return;
          // A server without the CLIs, or an account that may not use them: nothing to watch.
          if (error instanceof ApiError && (error.status === 404 || error.status === 403 || error.status === 401)) return;
          failures++;
          await new Promise((resolve) => setTimeout(resolve, Math.min(60_000, 2000 * failures)));
        }
      }
    })();
    return () => controller.abort();
  }, [enabled]);

  const shown = list.filter((approval) => !hidden.includes(approval.id));
  // A chat shows its own approvals under the answer; the tray keeps the rest.
  const onChat = pathname.startsWith('/chat');
  const tray = onChat ? shown.filter((approval) => approval.surface !== 'chat') : shown;
  if (!enabled || tray.length === 0 || pathname.startsWith('/clis')) return null;
  return (
    <aside className="frontier-tray" aria-live="polite" aria-label="CLI approvals">
      <div className="frontier-tray__head">
        <ShieldQuestion size={18} />
        <strong>{tray.length === 1 ? 'A CLI is asking' : `${tray.length} CLI requests`}</strong>
        <span className="mp-grow" />
        <Button size="sm" variant="ghost" onClick={() => setHidden(list.map((a) => a.id))}>Later</Button>
      </div>
      <div className="frontier-approvals">
        {tray.slice(0, 3).map((approval) => <ApprovalItem key={approval.id} approval={approval} />)}
      </div>
    </aside>
  );
}

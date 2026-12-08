import { useMemo, useState } from 'react';
import { AlertTriangle, Check, CheckCheck, ExternalLink, ShieldCheck, X } from 'lucide-react';
import { Badge, Button, Drawer, EmptyState, IconButton, SuccessSlice, Tooltip } from '@moonpie/ui';
import type { PermissionAnswer } from '../../shared/api';
import type { Approval } from '../../shared/types';
import { call } from '../lib/ipc';
import { useApp } from '../lib/store';

interface Group {
  key: string;
  /** Rule that "always" would add; null when the requests offer none. */
  rule: string | null;
  tool: string;
  dangerous: boolean;
  items: Approval[];
}

/** Group pending requests by the pattern that would allow them, so many agents can be answered at once. */
export function groupApprovals(approvals: Approval[]): Group[] {
  const groups = new Map<string, Group>();
  for (const a of approvals) {
    const rule = a.request.dangerous ? null : a.request.suggestedRule;
    const key = rule ? `rule:${rule}` : a.request.dangerous ? `danger:${a.request.tool}` : `tool:${a.request.tool}`;
    let g = groups.get(key);
    if (!g) {
      g = { key, rule, tool: a.request.tool, dangerous: a.request.dangerous, items: [] };
      groups.set(key, g);
    }
    g.items.push(a);
  }
  return [...groups.values()].sort((a, b) => Number(b.dangerous) - Number(a.dangerous) || b.items.length - a.items.length);
}

/** The approvals inbox: every request from every session and fleet agent, answerable one by one or by pattern. */
export function ApprovalsDrawer() {
  const open = useApp((s) => s.approvalsOpen);
  const setOpen = useApp((s) => s.setApprovalsOpen);
  const approvals = useApp((s) => s.approvals);
  const openSession = useApp((s) => s.openSession);
  const setActiveFleet = useApp((s) => s.setActiveFleet);
  const go = useApp((s) => s.go);
  const fail = useApp((s) => s.fail);
  const toast = useApp((s) => s.toast);
  const [busy, setBusy] = useState<string | null>(null);
  const groups = useMemo(() => groupApprovals(approvals), [approvals]);

  const resolve = async (keys: string[], response: PermissionAnswer, mark: string) => {
    setBusy(mark);
    try {
      const answered = await call('approvals.resolve', { keys, response });
      const gone = keys.length - answered;
      if (gone > 0) {
        toast(
          'warn',
          gone === 1 ? 'That request had already ended' : `${gone} requests had already ended`,
          'The agent that asked was stopped before your answer arrived, so the request was removed. Send it a message if it should try again.',
        );
      }
    } catch (err) {
      fail(err, 'Could not answer the request');
    } finally {
      setBusy(null);
    }
  };

  const jump = (a: Approval) => {
    setOpen(false);
    if (a.sessionId) void openSession(a.sessionId);
    else if (a.fleetId) {
      go('fleet');
      setActiveFleet(a.fleetId);
    }
  };

  return (
    <Drawer
      open={open}
      onClose={() => setOpen(false)}
      width={560}
      title={
        <span className="row">
          <ShieldCheck size={18} /> Approvals {approvals.length > 0 && <Badge tone="gold">{approvals.length}</Badge>}
        </span>
      }
      footer={
        approvals.length > 1 ? (
          <div className="row row--between" style={{ width: '100%' }}>
            <span className="muted small">{approvals.length} requests from {new Set(approvals.map((a) => a.sessionId ?? `${a.fleetId}:${a.taskId}`)).size} agents</span>
            <div className="row">
              <Button variant="danger" size="sm" loading={busy === 'all-deny'} onClick={() => resolve(approvals.map((a) => a.key), { decision: 'deny', feedback: 'Denied from the approvals inbox.' }, 'all-deny')}>
                Deny all
              </Button>
              <Button
                variant="primary"
                size="sm"
                icon={<CheckCheck size={15} />}
                loading={busy === 'all-allow'}
                onClick={() => resolve(approvals.filter((a) => !a.request.dangerous).map((a) => a.key), { decision: 'allow_once' }, 'all-allow')}
                disabled={approvals.every((a) => a.request.dangerous)}
                data-testid="approvals-approve-all"
              >
                Approve all safe ones
              </Button>
            </div>
          </div>
        ) : undefined
      }
    >
      {approvals.length === 0 ? (
        <EmptyState illustration={<SuccessSlice />} artWidth={170} title="Nothing is waiting" description="When an agent needs your say-so, the request lands here. Requests from a whole fleet can be answered together." />
      ) : (
        <div className="stack" data-testid="approvals-list">
          {groups.map((g) => (
            <div key={g.key} className="approvals__group">
              <div className="approvals__grouphead">
                {g.dangerous ? <AlertTriangle size={16} style={{ color: 'var(--mp-danger)' }} /> : <ShieldCheck size={16} style={{ color: 'var(--mp-accent)' }} />}
                <div className="grow">
                  <div className="mono truncate" title={g.rule ?? g.tool}>
                    {g.rule ?? g.tool}
                  </div>
                  <div className="muted tiny">
                    {g.items.length} request{g.items.length === 1 ? '' : 's'}
                    {g.dangerous ? ' · flagged as dangerous, answer each one' : g.rule ? ' · same pattern' : ''}
                  </div>
                </div>
                {!g.dangerous && (
                  <div className="row">
                    {g.rule && (
                      <Tooltip content={`Allow ${g.rule} for the rest of each agent's run`}>
                        <Button size="sm" loading={busy === `${g.key}:always`} onClick={() => resolve(g.items.map((a) => a.key), { decision: 'allow_always', scope: 'session' }, `${g.key}:always`)} data-testid="approvals-group-always">
                          Always
                        </Button>
                      </Tooltip>
                    )}
                    <Button size="sm" variant="primary" loading={busy === `${g.key}:once`} onClick={() => resolve(g.items.map((a) => a.key), { decision: 'allow_once' }, `${g.key}:once`)} data-testid="approvals-group-approve">
                      Approve {g.items.length > 1 ? `all ${g.items.length}` : ''}
                    </Button>
                  </div>
                )}
              </div>
              {g.items.map((a) => (
                <div key={a.key} className="approvals__item">
                  <div className="grow stack stack--tight">
                    <strong className="truncate">{a.label}</strong>
                    <span className="muted tiny truncate">{a.envLabel}</span>
                    <div className="mono small selectable" style={{ overflowWrap: 'anywhere' }}>
                      {a.request.summary}
                    </div>
                    <div className="muted tiny">{a.request.reason}</div>
                  </div>
                  <div className="row">
                    <IconButton label="Open" size="sm" onClick={() => jump(a)}>
                      <ExternalLink size={14} />
                    </IconButton>
                    <IconButton label="Deny" size="sm" variant="ghost" onClick={() => resolve([a.key], { decision: 'deny' }, a.key)}>
                      <X size={15} />
                    </IconButton>
                    <IconButton label="Approve once" size="sm" variant="primary" onClick={() => resolve([a.key], { decision: 'allow_once' }, a.key)}>
                      <Check size={15} />
                    </IconButton>
                  </div>
                </div>
              ))}
            </div>
          ))}
        </div>
      )}
    </Drawer>
  );
}

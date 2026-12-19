/**
 * The CLIs page (docs/FRONTIER-CLIS.md): Claude Code, Codex and Antigravity on the server, signed in with this
 * account's own subscriptions. Sign in, see what each one is doing, and open its real screen in a terminal to look
 * at or change a session by hand.
 */
import { useState } from 'react';
import { KeyRound, Play, RefreshCw, SquareTerminal, Trash2 } from 'lucide-react';
import type { FrontierProviderStatus, FrontierSessionInfo, FrontierTerminalInfo } from '@moonpie/shared';
import { Badge, Button, Callout, Card, EmptyState, Skeleton, formatRelativeTime, useToast } from '@moonpie/ui';
import { ApiError, invalidateQueries, useQuery } from '../../api';
import { Page } from '../../components/Page';
import { FrontierApprovalList } from '../../app/FrontierApprovals';
import { frontierApi } from './api';
import { TerminalView } from './TerminalView';
import './clis.css';

const SIGN_IN_TONE = { signed_in: 'ok', signed_out: 'warn', unknown: 'neutral' } as const;
const SIGN_IN_LABEL = { signed_in: 'Signed in', signed_out: 'Not signed in', unknown: 'Sign-in not known' } as const;
const SURFACE_LABEL: Record<string, string> = { chat: 'Chat', live: 'Live', meeting: 'Meeting', agent: 'Agent', subagent: 'Sub-agent', image: 'Image Studio' };

export default function ClisPage() {
  const toast = useToast();
  const status = useQuery('frontier:status', (signal) => frontierApi.status({ signal }), { refreshMs: 10_000 });
  const terminals = useQuery('frontier:terminals', (signal) => frontierApi.terminals({ signal }), { refreshMs: 15_000 });
  const [open, setOpen] = useState<FrontierTerminalInfo | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const fail = (error: unknown): void => void toast.toast({ title: 'That did not work', description: error instanceof ApiError ? error.message : String(error), tone: 'danger' });
  const refresh = (): void => void invalidateQueries((key) => key.startsWith('frontier:'));

  const openTerminal = async (provider: FrontierProviderStatus['provider'], action: 'login' | 'open' | 'resume', session?: string): Promise<void> => {
    setBusy(`${provider}:${action}:${session ?? ''}`);
    try {
      const terminal = await frontierApi.openTerminal({ provider, action, ...(session ? { session } : {}) });
      setOpen(terminal);
      refresh();
    } catch (error) {
      fail(error);
    } finally {
      setBusy(null);
    }
  };

  const endTerminal = async (id: string): Promise<void> => {
    try {
      await frontierApi.closeTerminal(id);
    } catch (error) {
      fail(error);
    }
    if (open?.id === id) setOpen(null);
    refresh();
  };

  const closeSession = async (session: FrontierSessionInfo): Promise<void> => {
    try {
      await frontierApi.closeSession(session.id, true);
      refresh();
    } catch (error) {
      fail(error);
    }
  };

  const data = status.data;
  return (
    <Page
      title="CLIs"
      icon={<SquareTerminal size={20} />}
      description="Claude Code, Codex and Antigravity running on the server with your own subscriptions. Pick them as models anywhere in Moon-Pie; answer their approvals here or from the bell; open their real screens when something needs a hand."
      actions={<Button variant="ghost" icon={<RefreshCw size={15} />} onClick={() => void frontierApi.status({ refresh: true }).then(refresh, fail)}>Check again</Button>}
      width="wide"
    >
      {status.error && <Callout tone={status.error instanceof ApiError && status.error.status === 403 ? 'warn' : 'danger'} title="The CLIs are not available">{status.error.message}</Callout>}
      {!data && !status.error && <Skeleton height={160} />}
      {data && (
        <>
          {data.providers.some((provider) => provider.installed && provider.enabled && provider.sign_in !== 'signed_in') && (
            <Callout tone="info" title="Getting started">
              <ol className="clis-steps">
                <li>Press <strong>Sign in</strong> on a card below. A terminal opens under the cards.</li>
                <li>Follow what the CLI prints there: open the link it shows, sign in with your own subscription (Claude, ChatGPT or Google) and paste the code back into the terminal.</li>
                <li>When the card says <strong>Signed in</strong> (press Check again if it does not), pick that CLI as the model in a chat, an agent, Live or a meeting.</li>
              </ol>
              {!data.terminal && <p>The sign-in terminal needs python3 on the server; ask the server's owner to install it.</p>}
            </Callout>
          )}
          <section className="clis-grid">
            {data.providers.map((provider) => (
              <Card key={provider.provider} className="clis-card" title={provider.label} subtitle={provider.installed ? `${provider.version ?? 'installed'} · model ${provider.model_id}` : 'Not installed on the server'}>
                <div className="clis-card__badges">
                  {provider.installed && <Badge tone={SIGN_IN_TONE[provider.sign_in]} dot>{SIGN_IN_LABEL[provider.sign_in]}</Badge>}
                  {!provider.enabled && <Badge>Turned off</Badge>}
                  {provider.images && <Badge tone="accent" size="sm">Pictures</Badge>}
                </div>
                {provider.installed && provider.sign_in_detail && <p className="clis-card__detail">{provider.sign_in_detail}</p>}
                {provider.policy && <p className="clis-card__policy">{provider.policy}</p>}
                {!provider.installed && <p className="clis-card__detail">Install it on the server: <code>{provider.install_hint}</code></p>}
                {provider.installed && data.terminal && (
                  <div className="clis-card__actions">
                    <Button size="sm" variant={provider.sign_in === 'signed_in' ? 'ghost' : 'primary'} icon={<KeyRound size={14} />} loading={busy === `${provider.provider}:login:`} onClick={() => void openTerminal(provider.provider, 'login')}>Sign in</Button>
                    <Button size="sm" variant="ghost" icon={<SquareTerminal size={14} />} loading={busy === `${provider.provider}:open:`} onClick={() => void openTerminal(provider.provider, 'open')}>Open terminal</Button>
                  </div>
                )}
              </Card>
            ))}
          </section>

          {open && <TerminalView key={open.id} terminal={open} onClose={() => setOpen(null)} onEnd={() => void endTerminal(open.id)} />}

          <h2 className="clis-h">Waiting for you</h2>
          <FrontierApprovalList empty="No approvals waiting." />

          <h2 className="clis-h">Sessions</h2>
          {data.sessions.length === 0 ? (
            <EmptyState compact title="No CLI sessions yet" description="Pick Claude Code, Codex or Antigravity as the model in Chat, Agents, Live or a meeting, or ask a local agent to hand them a task." />
          ) : (
            <div className="clis-sessions">
              {data.sessions.map((session) => (
                <div key={session.id} className="clis-session">
                  <div className="clis-session__main">
                    <strong>{session.title || 'Untitled'}</strong>
                    <span className="clis-session__meta">
                      {data.providers.find((p) => p.provider === session.provider)?.label ?? session.provider} · {SURFACE_LABEL[session.surface] ?? session.surface} · {formatRelativeTime(session.last_active_at)}
                    </span>
                  </div>
                  <Badge tone={session.state === 'running' ? 'info' : session.state === 'waiting' ? 'warn' : 'neutral'} dot pulse={session.state === 'running'}>{session.in_terminal ? 'In a terminal' : session.state}</Badge>
                  {data.terminal && session.vendor_session && (
                    <Button size="sm" variant="ghost" icon={<Play size={14} />} disabled={session.state === 'running'} loading={busy === `${session.provider}:resume:${session.id}`} onClick={() => void openTerminal(session.provider, 'resume', session.id)}>Open in terminal</Button>
                  )}
                  <Button size="sm" variant="ghost" icon={<Trash2 size={14} />} onClick={() => void closeSession(session)} title="Stop and forget this session">Close</Button>
                </div>
              ))}
            </div>
          )}

          {(terminals.data?.data.length ?? 0) > 0 && (
            <>
              <h2 className="clis-h">Open terminals</h2>
              <div className="clis-sessions">
                {terminals.data!.data.map((terminal) => (
                  <div key={terminal.id} className="clis-session">
                    <div className="clis-session__main">
                      <strong>{terminal.title}</strong>
                      <span className="clis-session__meta">{formatRelativeTime(terminal.created_at)}</span>
                    </div>
                    <Button size="sm" variant="ghost" onClick={() => setOpen(terminal)}>Show</Button>
                    <Button size="sm" variant="ghost" icon={<Trash2 size={14} />} onClick={() => void endTerminal(terminal.id)}>End</Button>
                  </div>
                ))}
              </div>
            </>
          )}
        </>
      )}
    </Page>
  );
}

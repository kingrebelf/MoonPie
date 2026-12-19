/**
 * Mock frontier CLIs (`/v1/frontier*`, docs/FRONTIER-CLIS.md), answering as `apps/server/src/frontier/routes.ts`
 * does: Claude Code and Codex installed and signed in, Antigravity not installed, one chat session, no approvals.
 * Terminals and pictures are refused (the demo has no server to run a CLI on).
 */
import { FRONTIER_ROUTES } from '../types';
import type { FrontierApproval, FrontierSessionInfo, FrontierStatus } from '../types';
import { err, json } from './router';
import type { Router } from './router';

const nowS = (): number => Math.floor(Date.now() / 1000);

export function registerFrontier(router: Router): void {
  const sessions: FrontierSessionInfo[] = [
    { id: 'fcs_demo1', provider: 'claude', surface: 'chat', title: 'Tidy the release notes', vendor_session: 'a1b2c3', model: null, cwd: '/srv/moonpie/frontier/work/fcs_demo1', state: 'idle', in_terminal: false, created_at: nowS() - 3600, last_active_at: nowS() - 600 },
  ];
  const approvals: FrontierApproval[] = [];
  const status = (): FrontierStatus => ({
    enabled: true,
    account: 'user:owner',
    terminal: true,
    sessions,
    approvals,
    providers: [
      { provider: 'claude', label: 'Claude Code', model_id: 'claude-code', enabled: true, installed: true, binary: '/usr/local/bin/claude', version: '2.4.1 (Claude Code)', sign_in: 'signed_in', sign_in_detail: 'Signed in (credentials file present)', models: ['claude-code', 'claude-code:opus'], policy: null, install_hint: 'npm install -g @anthropic-ai/claude-code', images: false },
      { provider: 'codex', label: 'Codex', model_id: 'codex', enabled: true, installed: true, binary: '/usr/local/bin/codex', version: 'codex-cli 0.179.0', sign_in: 'signed_in', sign_in_detail: 'Logged in using ChatGPT', models: ['codex'], policy: null, install_hint: 'npm install -g @openai/codex', images: true },
      { provider: 'gemini', label: 'Antigravity', model_id: 'antigravity', enabled: true, installed: false, binary: null, version: null, sign_in: 'signed_out', sign_in_detail: 'Not installed', models: ['antigravity'], policy: 'Answers only when you drive it (chat, Live, meetings, its terminal); not as a background sub-agent.', install_hint: 'Install Google Antigravity, then make sure `agy` is on PATH', images: true },
    ],
  });
  router.get(FRONTIER_ROUTES.status, () => json(status()));
  router.get(FRONTIER_ROUTES.approvals, async (ctx) => {
    // A long-poll: wait as asked (nothing ever changes in the demo).
    const wait = Math.min(25, Number(ctx.query.get('wait')) || 0);
    if (ctx.query.get('since') !== null && wait > 0) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, wait * 1000);
        ctx.signal?.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
      });
    }
    return json({ version: 1, approvals });
  });
  router.get(FRONTIER_ROUTES.sessions, () => json({ data: sessions }));
  router.delete(FRONTIER_ROUTES.session, (ctx) => {
    const at = sessions.findIndex((s) => s.id === ctx.params.id);
    if (at >= 0) sessions.splice(at, 1);
    return json({ id: ctx.params.id, closed: true });
  });
  router.get(FRONTIER_ROUTES.terminals, () => json({ data: [] }));
  router.post(FRONTIER_ROUTES.terminals, () => err(503, 'model_unavailable', 'The demo has no server to run a CLI on.'));
  router.post(FRONTIER_ROUTES.images, () => err(503, 'model_unavailable', 'The demo has no server to run a CLI on.'));
}

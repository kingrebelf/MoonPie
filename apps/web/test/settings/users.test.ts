/**
 * Settings → Users (docs/ACCOUNTS.md): the shared accounts helpers, the nav following an account's narrowed scopes,
 * the mock routes through the real client, the shared components drawn from data, and the job queue's "who is waiting".
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ToastProvider } from '@moonpie/ui';
import { PriorityEditor, UsersManager, YourLimits, accessOf, accessPatch, byServingOrder, grantableScopes, impactLines, limitsSummary, presetLabel, type AccountsHost } from '@moonpie/ui/accounts';
import { defaultAccess, type AdminQueueJob, type AdminQueueSnapshot, type User } from '@moonpie/shared';
import { api } from '../../src/api/client';
import { installMock, routeNeed } from '../../src/api/mock';
import { stopWorld } from '../../src/api/mock/world';
import { navFor, roleHas, settingsSectionsFor } from '../../src/app/nav';
import { accountText, rankText, waitingAccounts } from '../../src/pages/queue/model';

const user = (id: string, role: User['role'], access = defaultAccess(role)): User => ({
  id, username: id, role, totp_enabled: false, created_at: 0, last_login_at: null, disabled: false, must_change_password: false, email: null, email_verified_at: null, backup_codes_left: 0, access,
});

describe('accounts helpers', () => {
  it('names priority presets and limits in words', () => {
    expect(presetLabel({ priority: 'interactive', rank: 0 })).toBe('First call');
    expect(presetLabel({ priority: 'batch', rank: 9 })).toBe('Background');
    expect(presetLabel({ priority: 'standard', rank: 3 })).toBe('Standard, rank 3');
    expect(limitsSummary(defaultAccess('operator').limits)).toBe('No limits');
    expect(limitsSummary({ rpm: 20, tpm: 0, max_concurrent: 2, monthly_token_quota: 1_500_000, daily_job_quota: 40 })).toBe('2 at once · 20/min · 1.5M tokens/month · 40 jobs/day');
  });

  it('sends only what changed', () => {
    const before = defaultAccess('operator');
    expect(accessPatch(before, before)).toEqual({});
    expect(accessPatch(before, { ...before, rank: 2, limits: { ...before.limits, rpm: 10 }, scopes: ['llm'] })).toEqual({ rank: 2, limits: { rpm: 10 }, scopes: ['llm'] });
  });

  it('lists users in serving order and offers only the role’s scopes', () => {
    const list = [user('zed', 'operator'), user('boss', 'owner'), user('bg', 'operator', { ...defaultAccess('operator'), priority: 'batch', rank: 9 }), user('vip', 'operator', { ...defaultAccess('operator'), rank: 2 })];
    expect([...list].sort(byServingOrder).map((u) => u.id)).toEqual(['boss', 'vip', 'zed', 'bg']);
    expect(grantableScopes('owner')).toEqual([]);
    expect(grantableScopes('viewer')).toEqual(['monitor:read']);
    expect(grantableScopes('operator')).toContain('images');
    expect(grantableScopes('operator')).not.toContain('admin');
    const old = { ...user('legacy', 'viewer') };
    delete old.access;
    expect(accessOf(old).rank).toBe(5);
  });

  it('says what deleting an account does', () => {
    const lines = impactLines({ user_id: 'u', keys: { total: 2, enabled: 1 }, jobs: { active: 1, finished: 4 }, agent_sessions: 3, schedules: 0, webhooks: 1, last_owner: false });
    expect(lines.join('\n')).toMatch(/2 API keys .* stop working/);
    expect(lines.join('\n')).toMatch(/1 waiting or running job is cancelled/);
    expect(lines.join('\n')).toMatch(/4 finished jobs/);
    expect(lines.join('\n')).toMatch(/3 agent sessions, 1 webhook/);
  });
});

describe('nav follows the account’s scopes', () => {
  it('has a Users section for owners only', () => {
    expect(settingsSectionsFor('owner').map((s) => s.id)).toContain('users');
    expect(settingsSectionsFor('operator').map((s) => s.id)).not.toContain('users');
  });

  it('hides pages an owner switched off for the account', () => {
    expect(roleHas('operator', 'images')).toBe(true);
    expect(roleHas('operator', 'images', ['llm', 'monitor:read'])).toBe(false);
    const pages = navFor('operator', ['llm', 'monitor:read']).map((n) => n.to);
    expect(pages).toContain('/chat');
    expect(pages.some((to) => to.startsWith('/studio'))).toBe(false);
  });
});

describe('the users mock routes', () => {
  beforeAll(() => installMock());
  afterAll(() => stopWorld());

  it('are for admins only', () => {
    for (const [m, p] of [['GET', '/api/auth/users'], ['PATCH', '/api/auth/users/x'], ['GET', '/api/auth/users/x/impact'], ['DELETE', '/api/auth/users/x']] as const) expect(routeNeed(m, p), `${m} ${p}`).toBe('admin');
  });

  it('list with usage, change access and role, refuse the last owner, and count what a delete takes', async () => {
    const list = await api.auth.users.listWithUsage();
    expect(list.users.length).toBeGreaterThan(1);
    expect(list.usage?.['usr_owner']).toMatchObject({ month_tokens: expect.any(Number) });
    const changed = await api.auth.users.update('usr_operator', { priority: 'batch', rank: 9, limits: { max_concurrent: 2 } });
    expect(changed.access).toMatchObject({ priority: 'batch', rank: 9, limits: { max_concurrent: 2, rpm: 0 } });
    expect((await api.auth.users.update('usr_viewer', { role: 'operator' })).role).toBe('operator');
    await expect(api.auth.users.update('usr_owner', { role: 'viewer' })).rejects.toMatchObject({ status: 409 });
    await expect(api.auth.users.update('usr_operator', { rank: 99 })).rejects.toMatchObject({ status: 400 });
    expect(await api.auth.users.impact('usr_owner')).toMatchObject({ last_owner: true });
    expect((await api.auth.users.impact('usr_operator')).keys.total).toBe(2);
    await api.auth.users.remove('usr_operator', { deleteKeys: true });
    expect((await api.auth.users.list()).some((u) => u.id === 'usr_operator')).toBe(false);
  });

  it('whoami carries the account', async () => {
    const who = await api.auth.whoami();
    expect(who.account).toMatchObject({ id: 'usr_owner', rank: 0, priority: 'interactive' });
  });
});

describe('the shared account components', () => {
  const wrap = (node: ReturnType<typeof createElement>) => renderToStaticMarkup(createElement(ToastProvider, null, node));

  it('draws your own limits with what you used', () => {
    const html = wrap(createElement(YourLimits, { account: { priority: 'interactive', rank: 0, limits: { rpm: 0, tpm: 0, max_concurrent: 2, monthly_token_quota: 1000, daily_job_quota: 0 }, models: ['qwen'], usage: { month_tokens: 250, day_jobs: 3, running: 1 } } }));
    expect(html).toContain('First call');
    expect(html).toContain('1 of 2');
    expect(html).toContain('250 of 1k');
    expect(html).toContain('3, no limit');
    expect(html).toContain('qwen');
  });

  it('offers the presets, and class and rank for a custom priority', () => {
    const preset = wrap(createElement(PriorityEditor, { value: { priority: 'interactive', rank: 2 }, onChange: () => undefined }));
    expect(preset).toMatch(/aria-checked="true"[^>]*data-testid="user-preset-vip"/);
    const custom = wrap(createElement(PriorityEditor, { value: { priority: 'standard', rank: 7 }, onChange: () => undefined }));
    expect(custom).toContain('Rank in the class: 7');
  });

  it('the manager starts with its add button and a loading list', () => {
    const host = { list: () => new Promise(() => undefined) } as unknown as AccountsHost;
    const html = wrap(createElement(UsersManager, { host, viewer: { userId: 'u', ownerSession: true } }));
    expect(html).toContain('data-testid="user-add"');
    expect(html).toContain('data-testid="users-manager"');
  });
});

describe('who is waiting on the job queue', () => {
  it('names accounts in serving order and the person behind a key', () => {
    const snapshot = {
      jobs: [], models: [], totals: { queued: 3, loading: 0, running: 1 }, generated_at: 0,
      accounts: [
        { account: 'usr_owner', name: 'owner', priority: 'interactive', rank: 0, waiting: 1, running: 1 },
        { account: 'usr_sam', name: null, priority: 'interactive', rank: 5, waiting: 2, running: 0 },
        { account: null, name: null, priority: null, rank: 0, waiting: 1, running: 0 },
      ],
    } as AdminQueueSnapshot;
    expect(waitingAccounts(snapshot).map((row) => row.label)).toEqual(['owner', 'Removed user', 'Keys and server work']);
    expect(waitingAccounts(null)).toEqual([]);
    expect(rankText(0)).toBe('first call');
    expect(rankText(5)).toBe('rank 5');
    const job = { owner: { kind: 'key', id: 'k1', name: 'ci', account: { id: 'usr_sam', name: 'sam', rank: 5 } } } as AdminQueueJob;
    expect(accountText(job)).toBe('sam');
    expect(accountText({ owner: { kind: 'user', id: 'usr_sam', name: 'sam', account: { id: 'usr_sam', name: 'sam', rank: 5 } } } as AdminQueueJob)).toBeNull();
  });
});

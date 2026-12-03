/** Mock-wide state shared by the route modules: the URL flags, who is signed in, and the audit log. */
import type { AuditEntry, Role, User } from '../types';
import { ROLES } from '../types';
import type { MockFlags } from './router';

const STORE_KEY = 'moonpie.mock.flags';

/** The one-time setup token of the mock (`?mockSetup=token` makes the wizard ask for it). */
export const MOCK_SETUP_TOKEN = 'mock-setup-token';

/**
 * Read `?mockAuth=out`, `?mockSetup=1` (or `=token`: setup that needs the token), `?mockRole=`, `?mockOffline=1`,
 * `?mockEmpty=1`, `?mockAccount=password|email` once, and keep them in `sessionStorage` so they survive in-app navigation and reloads of the tab.
 */
export function readFlags(): MockFlags {
  const flags: MockFlags = { loggedOut: false, setup: false, role: 'owner', offline: false, empty: false };
  let stored: Partial<MockFlags> = {};
  try {
    const raw = globalThis.sessionStorage?.getItem(STORE_KEY);
    if (raw) stored = JSON.parse(raw) as Partial<MockFlags>;
  } catch {
    /* no storage: flags come from the URL only */
  }
  Object.assign(flags, stored);
  try {
    const q = new URLSearchParams(globalThis.location?.search ?? '');
    const on = (v: string | null): boolean => v === '1' || v === 'true';
    if (q.has('mockAuth')) flags.loggedOut = q.get('mockAuth') === 'out';
    if (q.has('mockSetup')) {
      flags.setup = on(q.get('mockSetup')) || q.get('mockSetup') === 'token';
      flags.setupToken = q.get('mockSetup') === 'token';
    }
    if (q.has('mockOffline')) flags.offline = on(q.get('mockOffline'));
    if (q.has('mockEmpty')) flags.empty = on(q.get('mockEmpty'));
    const account = q.get('mockAccount');
    if (q.has('mockAccount')) flags.account = account === 'password' || account === 'email' ? account : undefined;
    const role = q.get('mockRole');
    if (role && (ROLES as readonly string[]).includes(role)) flags.role = role as Role;
    globalThis.sessionStorage?.setItem(STORE_KEY, JSON.stringify(flags));
  } catch {
    /* ignore */
  }
  return flags;
}

export const mockState: {
  flags: MockFlags;
  user: User | null;
  /** The audit log in the real shape (`AuditEntry`), newest first. Every mock module may add to it with `recordAudit`. */
  audit: AuditEntry[];
  /** Epoch seconds; route modules set it from the world's clock so entries line up with the rest of the mock. */
  now: () => number;
} = {
  flags: { loggedOut: false, setup: false, role: 'owner', offline: false, empty: false },
  user: null,
  audit: [],
  now: () => Date.now() / 1000,
};

/** Name to put in the audit log for the current request. */
export function actor(): string {
  return mockState.user?.username ?? 'anonymous';
}

let auditSeq = 0;

/**
 * Add an audit entry the way the real server records one: actor `user:<id>` (or `anonymous` / `system`), an action
 * such as `auth.login` or `pool.gpu.drain`, a target, and a detail object that never holds secrets.
 */
export function recordAudit(action: string, target: string | null = null, detail: Record<string, unknown> = {}, ok = true, as: 'user' | 'system' | 'anonymous' = 'user'): AuditEntry {
  const user = mockState.user;
  const entry: AuditEntry = {
    id: ++auditSeq,
    time: mockState.now(),
    actor: as === 'system' ? 'system' : as === 'anonymous' || !user ? 'anonymous' : `user:${user.id}`,
    actor_label: as === 'user' && user ? user.username : null,
    action,
    target,
    ip: '127.0.0.1',
    ok,
    detail,
  };
  mockState.audit.unshift(entry);
  if (mockState.audit.length > 600) mockState.audit.length = 600;
  return entry;
}

/** Start a fresh audit log (a new mock server). */
export function resetAudit(): void {
  mockState.audit = [];
  auditSeq = 0;
}

/** Put a past entry in the log (seeding). Entries must be pushed oldest first. */
export function seedAudit(entry: Omit<AuditEntry, 'id'>): void {
  mockState.audit.unshift({ id: ++auditSeq, ...entry });
}

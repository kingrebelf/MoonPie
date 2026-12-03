import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ApiError, api, invalidateQueries, onUnauthorized, ROLE_SCOPES, scopesAllow, userScopes, type AccountState, type LoginRequest, type Role, type Scope, type SessionInfo, type User, type WhoAmI } from '../api';
import { pendingStep, type AccountStep } from './account';

/**
 * `loading`: asking the server who we are. `setup`: the server has no owner yet (first run). `anonymous`: signed
 * out. `authenticated`: a session cookie the server accepts.
 */
type AuthStatus = 'loading' | 'setup' | 'anonymous' | 'authenticated';

/** Why the login screen is showing, when it is not simply "nobody signed in yet". */
export type SignedOutReason = 'expired' | 'signed_out' | 'unreachable' | null;

interface AuthValue {
  status: AuthStatus;
  user: User | null;
  role: Role | null;
  /** Epoch seconds at which the session ends, as the server reported it. */
  expiresAt: number | null;
  /** Set when a session ended under the user (401 on a call, or the expiry time passed). */
  signedOutReason: SignedOutReason;
  login: (req: LoginRequest) => Promise<SessionInfo>;
  /** Passwordless sign-in with a passkey (`settings.auth.passkeys: passwordless`): the browser's answer to the challenge. */
  loginWithPasskey: (body: { challenge_id: string; response: unknown }) => Promise<SessionInfo>;
  logout: () => Promise<void>;
  /** Take a session the server just opened (the first-run wizard: `POST /api/setup/owner` signs the owner in). */
  adopt: (session: SessionInfo) => void;
  /** Re-read the session (after setup completes, or when two-factor was switched). */
  refresh: () => Promise<void>;
  can: (min: Role) => boolean;
  /**
   * Whether the signed-in role holds `scope`, by the same table the server enforces (`ROLE_SCOPES`): owner all,
   * operator everything but `admin`, viewer `monitor:read`. Gate every control on the scope its route needs.
   */
  has: (scope: Scope) => boolean;
  /** The scopes `has` answers from: the server's list, else the role's narrowed by the account (`userScopes`). */
  scopes: readonly Scope[];
  /**
   * What the server says this sign-in is and may do (`GET /api/auth/whoami`): its scopes, queue class and the
   * policy caps of each feature area. Null until it answered; `has` then uses the server's list of scopes.
   */
  whoami: WhoAmI | null;
  /** What the server says the user still has to do (`SessionInfo.account`); null on an older server. */
  account: AccountState | null;
  /**
   * The account step the app shows instead of itself: `password` (the server allows nothing else until it is done),
   * then `email` (an owner without a recovery email). Null when the app is theirs.
   */
  pending: AccountStep | null;
  /** Take a fresh session answer (after a step: verify email, skip). */
  update: (session: SessionInfo) => void;
}

const RANK: Record<Role, number> = { viewer: 0, operator: 1, owner: 2 };
const Ctx = createContext<AuthValue | null>(null);
/** `setTimeout` cannot wait longer than this (2^31 - 1 ms). */
const MAX_TIMER_MS = 2_000_000_000;

export function AuthProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<AuthStatus>('loading');
  const [user, setUser] = useState<User | null>(null);
  const [expiresAt, setExpiresAt] = useState<number | null>(null);
  const [reason, setReason] = useState<SignedOutReason>(null);
  const [who, setWho] = useState<WhoAmI | null>(null);
  const [account, setAccount] = useState<AccountState | null>(null);
  const statusRef = useRef(status);
  statusRef.current = status;

  const accept = useCallback((s: SessionInfo) => {
    setUser(s.user);
    setExpiresAt(s.expires_at);
    setAccount(s.account ?? null);
    setReason(null);
  }, []);
  const pending = status === 'authenticated' ? pendingStep(account) : null;

  const refresh = useCallback(async () => {
    // A busy or restarting server (429, 5xx, no answer) is not "signed out": try a few times before saying so.
    for (let attempt = 0; ; attempt++) {
      try {
        const [me, setup] = await Promise.all([api.auth.me(), api.setup.status().catch(() => null)]);
        const firstRun = setup !== null && !setup.setup_complete;
        if (me) {
          accept(me);
          // An owner who exists while setup is still open is in the middle of the wizard: keep them there.
          setStatus(firstRun ? 'setup' : 'authenticated');
          return;
        }
        setUser(null);
        setExpiresAt(null);
        setStatus(firstRun ? 'setup' : 'anonymous');
        return;
      } catch (e) {
        const transient = e instanceof ApiError && (e.isNetwork || e.status === 429 || e.status >= 500);
        if (transient && attempt < 4) {
          const wait = e instanceof ApiError && e.retryAfter ? Math.min(e.retryAfter, 10) * 1000 : 800 * 2 ** attempt;
          await new Promise((r) => setTimeout(r, wait));
          continue;
        }
        setUser(null);
        setExpiresAt(null);
        if (transient) setReason('unreachable');
        setStatus('anonymous');
        return;
      }
    }
  }, [accept]);

  useEffect(() => {
    void refresh();
    return onUnauthorized(() => {
      // Any call answered 401: the session is gone (expired, revoked by a password change, or the server restarted
      // with a new database). The gate sends the user to the login screen and remembers where they were.
      if (statusRef.current !== 'authenticated') return;
      setUser(null);
      setExpiresAt(null);
      setReason('expired');
      setStatus('anonymous');
    });
  }, [refresh]);

  // Ask the server what this sign-in may do, instead of working it out from the role or probing routes.
  const userId = user?.id ?? null;
  const userRole = user?.role ?? null;
  useEffect(() => {
    setWho(null);
    // While an account step is pending the server answers nothing but the step's own routes.
    if (status !== 'authenticated' || userId === null || pending !== null) return;
    const controller = new AbortController();
    api.auth.whoami({ signal: controller.signal }).then(
      (answer) => { if (!controller.signal.aborted && answer.id === userId) setWho(answer); },
      () => undefined, // an older server without the route: the role table below stands in
    );
    return () => controller.abort();
  }, [status, userId, userRole, pending]);

  // When the session's own end time passes, ask the server instead of waiting for the next failed call.
  useEffect(() => {
    if (status !== 'authenticated' || expiresAt === null) return;
    const ms = Math.min(MAX_TIMER_MS, Math.max(1000, expiresAt * 1000 - Date.now() + 1500));
    const timer = window.setTimeout(() => {
      void api.auth.me().then(
        (me) => {
          if (me) return accept(me);
          setUser(null);
          setExpiresAt(null);
          setReason('expired');
          setStatus('anonymous');
        },
        () => undefined,
      );
    }, ms);
    return () => window.clearTimeout(timer);
  }, [status, expiresAt, accept]);

  const finishLogin = useCallback(async (s: SessionInfo): Promise<SessionInfo> => {
    // An owner who signs in while first-run setup is still open goes back to the wizard to finish it.
    const firstRun = statusRef.current === 'setup' && (await api.setup.status().then((x) => !x.setup_complete, () => false));
    // Nothing cached for the previous user may be shown to this one (they can have different roles).
    invalidateQueries(() => true);
    accept(s);
    setStatus(firstRun ? 'setup' : 'authenticated');
    return s;
  }, [accept]);
  const value = useMemo<AuthValue>(
    () => ({
      status,
      user,
      role: user?.role ?? null,
      expiresAt,
      signedOutReason: reason,
      refresh,
      adopt: accept,
      login: async (req) => finishLogin(await api.auth.login(req)),
      loginWithPasskey: async (body) => finishLogin(await api.auth.passkeys.login(body)),
      logout: async () => {
        await api.auth.logout().catch(() => undefined);
        // The chat's saved list is per user, but what is on screen and the audio kept in IndexedDB are not: clear
        // them so the next person to sign in on this browser sees none of it. Loaded on demand (the chat is a lazy page).
        await import('../pages/chat/lib/store').then((m) => m.signOutChats(), () => undefined);
        setUser(null);
        setExpiresAt(null);
        setReason('signed_out');
        setStatus('anonymous');
      },
      can: (min) => (user ? RANK[user.role] >= RANK[min] : false),
      // The server's own list when it has answered; until then the role table it is built from.
      has: (scope) => (user ? scopesAllow(who && who.id === user.id && who.role === user.role ? who.scopes : userScopes(user), scope) : false),
      scopes: user ? (who && who.id === user.id && who.role === user.role ? who.scopes : userScopes(user)) : [],
      whoami: who && user && who.id === user.id ? who : null,
      account,
      pending,
      update: accept,
    }),
    [status, user, expiresAt, reason, refresh, accept, finishLogin, who, account, pending],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

/** The auth context, or null outside `<AuthProvider>` (the focused studio page signs in with a key, not a session). */
export function useOptionalAuth(): AuthValue | null {
  return useContext(Ctx);
}

export function useAuth(): AuthValue {
  const v = useContext(Ctx);
  if (!v) throw new Error('useAuth must be used inside <AuthProvider>');
  return v;
}

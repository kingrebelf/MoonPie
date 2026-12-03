/**
 * Settings → Account: the sign-in sessions (SEC-F03) and passkeys (SEC-F04) of the signed-in user. An owner can also
 * list and end every user's sessions.
 */
import { useCallback, useEffect, useState } from 'react';
import { Fingerprint, LogOut, MonitorSmartphone, Plus, Trash2 } from 'lucide-react';
import { browserSupportsWebAuthn, startRegistration } from '@simplewebauthn/browser';
import { Badge, Button, Callout, Dialog, Field, Input, formatDateTime, formatRelativeTime, useToast } from '@moonpie/ui';
import type { AuthSession, Passkey, PasskeyList } from '@moonpie/shared';
import { ApiError, api } from '../../../api';
import { useAuth } from '../../../app/auth';
import { SetCard } from '../shared';
import { browserName } from '../../auth/passkey-logic';

const LIST = { listStyle: 'none', margin: 0, padding: 0, display: 'grid', gap: 8 } as const;
const ROW = { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, padding: '8px 0', borderBottom: '1px solid var(--mp-border, rgba(127,127,127,.2))' } as const;
const META = { fontSize: 12.5, opacity: 0.75, overflowWrap: 'anywhere' } as const;

const said = (e: unknown, fallback: string): string => (e instanceof ApiError && e.isNetwork ? 'The server did not answer.' : e instanceof Error && e.message ? e.message.replace(/^./, (c) => c.toUpperCase()) : fallback);

export function SessionsCard() {
  const toast = useToast();
  const { user, logout } = useAuth();
  const isOwner = user?.role === 'owner';
  const [all, setAll] = useState(false);
  const [sessions, setSessions] = useState<AuthSession[] | null>(null);
  const [idle, setIdle] = useState(0);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const list = await api.auth.sessions.list(all);
      setSessions(list.sessions);
      setIdle(list.idle_s);
      setErr(null);
    } catch (e) {
      setErr(said(e, 'The sessions could not be loaded.'));
    }
  }, [all]);
  useEffect(() => {
    void load();
  }, [load]);

  const end = async (session: AuthSession) => {
    setBusy(session.id);
    try {
      await api.auth.sessions.revoke(session.id);
      if (session.current) {
        await logout();
        return;
      }
      toast.ok('Session ended', `${browserName(session.user_agent)} is signed out.`);
      await load();
    } catch (e) {
      toast.error('Not ended', said(e, 'The session was not ended.'));
    } finally {
      setBusy(null);
    }
  };
  const endOthers = async () => {
    setBusy('others');
    try {
      const { ended } = await api.auth.sessions.revokeOthers();
      toast.ok('Signed out elsewhere', ended === 1 ? 'One other session ended.' : `${ended} other sessions ended.`);
      await load();
    } catch (e) {
      toast.error('Not done', said(e, 'The other sessions were not ended.'));
    } finally {
      setBusy(null);
    }
  };
  const others = (sessions ?? []).filter((session) => !session.current && session.user_id === user?.id).length;

  return (
    <SetCard
      icon={<MonitorSmartphone size={18} />}
      title="Where you are signed in"
      description={`Every browser and app signed in as you, with the address it last used. End any you do not recognise, then change your password.${idle > 0 ? ` A session unused for ${Math.round(idle / 60)} minutes ends by itself.` : ''}`}
      actions={
        <div className="mp-row" style={{ gap: 8 }}>
          {isOwner && <Button size="sm" variant="ghost" data-testid="sessions-all" onClick={() => setAll((v) => !v)}>{all ? 'Only mine' : 'Everyone\'s'}</Button>}
          <Button size="sm" icon={<LogOut size={14} />} data-testid="sessions-end-others" disabled={others === 0 || busy !== null} loading={busy === 'others'} onClick={() => void endOthers()}>Sign out everywhere else</Button>
        </div>
      }
    >
      {err && <Callout tone="danger">{err}</Callout>}
      {sessions && (
        <ul className="set-list" style={LIST} data-testid="sessions-list">
          {sessions.map((session) => (
            <li key={session.id} className="set-list__row" style={ROW} data-testid="session-row">
              <div className="set-list__main" style={{ minWidth: 0 }}>
                <div className="set-list__title" title={session.user_agent ?? undefined}>
                  {browserName(session.user_agent)}
                  {session.current && <Badge size="sm" tone="info" style={{ marginLeft: 8 }}>this browser</Badge>}
                  {session.username && <Badge size="sm" tone="neutral" style={{ marginLeft: 8 }}>{session.username}</Badge>}
                </div>
                <div className="set-list__meta mp-num" style={META}>
                  {session.ip ?? 'unknown address'} · last used {formatRelativeTime(session.last_seen_at * 1000)} · signed in {formatDateTime(session.created_at * 1000)}
                </div>
              </div>
              <Button size="sm" variant="ghost" icon={<LogOut size={14} />} data-testid="session-end" disabled={busy !== null} loading={busy === session.id} onClick={() => void end(session)}>
                {session.current ? 'Sign out' : 'End'}
              </Button>
            </li>
          ))}
        </ul>
      )}
    </SetCard>
  );
}

export function PasskeysCard() {
  const toast = useToast();
  const { user } = useAuth();
  const [list, setList] = useState<PasskeyList | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<Passkey | null>(null);
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [totp, setTotp] = useState('');
  const [busy, setBusy] = useState(false);
  const [formErr, setFormErr] = useState<string | null>(null);
  const supported = browserSupportsWebAuthn();

  const load = useCallback(async () => {
    try {
      setList(await api.auth.passkeys.list());
      setErr(null);
    } catch (e) {
      setErr(said(e, 'The passkeys could not be loaded.'));
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  const reset = () => {
    setName('');
    setPassword('');
    setTotp('');
    setFormErr(null);
    setBusy(false);
  };
  const confirm = { current_password: password, ...(totp ? { totp } : {}) };

  const add = async () => {
    setBusy(true);
    setFormErr(null);
    try {
      const challenge = await api.auth.passkeys.registerOptions(confirm);
      const response = await startRegistration({ optionsJSON: challenge.options as never });
      await api.auth.passkeys.register({ challenge_id: challenge.challenge_id, name: name.trim() || 'Passkey', response });
      toast.ok('Passkey added', list?.mode === 'second_factor' || list?.mode === 'passwordless' ? 'You will be asked for it after your password.' : 'It is used once passkeys are turned on.');
      setAdding(false);
      reset();
      await load();
    } catch (e) {
      setBusy(false);
      if (e instanceof Error && e.name === 'NotAllowedError') setFormErr('The passkey prompt was closed or timed out.');
      else if (e instanceof Error && e.name === 'InvalidStateError') setFormErr('This authenticator already holds a passkey for this account.');
      else if (e instanceof ApiError && e.param === 'totp') setFormErr('Also enter a current code from your authenticator app.');
      else setFormErr(said(e, 'The passkey was not added.'));
    }
  };
  const remove = async () => {
    if (!removing) return;
    setBusy(true);
    setFormErr(null);
    try {
      await api.auth.passkeys.remove(removing.id, confirm);
      toast.ok('Passkey removed', removing.name);
      setRemoving(null);
      reset();
      await load();
    } catch (e) {
      setBusy(false);
      setFormErr(e instanceof ApiError && e.param === 'totp' ? 'Also enter a current code from your authenticator app.' : said(e, 'The passkey was not removed.'));
    }
  };

  const mode = list?.mode ?? 'off';
  const needsTotp = user?.totp_enabled === true;
  const confirmFields = (
    <>
      <input type="text" name="username" autoComplete="username" value={user?.username ?? ''} readOnly hidden />
      <Field label="Current password" htmlFor="pk-pass"><Input id="pk-pass" data-testid="passkey-password" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} /></Field>
      {needsTotp && <Field label="Code from your authenticator app" htmlFor="pk-totp"><Input id="pk-totp" data-testid="passkey-totp" inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={totp} onChange={(e) => setTotp(e.target.value.replace(/\D/g, ''))} /></Field>}
      {formErr && <Callout tone="danger" data-testid="passkey-error">{formErr}</Callout>}
    </>
  );

  return (
    <SetCard
      icon={<Fingerprint size={18} />}
      title="Passkeys"
      description={
        mode === 'off'
          ? 'Passkeys are turned off on this server (an owner can turn them on under Settings → Security).'
          : mode === 'passwordless'
            ? 'A security key, phone or this computer confirms your sign-ins. It cannot be phished, and you can also sign in with it alone.'
            : 'A security key, phone or this computer confirms your sign-ins after the password. It cannot be phished like a 6-digit code.'
      }
      actions={mode !== 'off' && supported ? <Button size="sm" icon={<Plus size={14} />} data-testid="passkey-add" onClick={() => { reset(); setAdding(true); }}>Add a passkey</Button> : undefined}
    >
      {err && <Callout tone="danger">{err}</Callout>}
      {!supported && mode !== 'off' && <Callout tone="warn">This browser cannot use passkeys here (they need https, or http on localhost).</Callout>}
      {list && list.passkeys.length === 0 && <p className="set-card__desc" data-testid="passkeys-empty">No passkeys yet.</p>}
      {list && list.passkeys.length > 0 && (
        <ul className="set-list" style={LIST} data-testid="passkeys-list">
          {list.passkeys.map((passkey) => (
            <li key={passkey.id} className="set-list__row" style={ROW} data-testid="passkey-row">
              <div className="set-list__main" style={{ minWidth: 0 }}>
                <div className="set-list__title">
                  {passkey.name}
                  {passkey.device_type === 'multi_device' && <Badge size="sm" tone="neutral" style={{ marginLeft: 8 }}>synced</Badge>}
                </div>
                <div className="set-list__meta mp-num" style={META}>
                  {passkey.rp_id} · added {formatDateTime(passkey.created_at * 1000)}{passkey.last_used_at ? ` · last used ${formatRelativeTime(passkey.last_used_at * 1000)}` : ' · not used yet'}
                </div>
              </div>
              <Button size="sm" variant="ghost" icon={<Trash2 size={14} />} data-testid="passkey-remove" onClick={() => { reset(); setRemoving(passkey); }}>Remove</Button>
            </li>
          ))}
        </ul>
      )}
      <Dialog open={adding} onClose={() => { setAdding(false); reset(); }} title="Add a passkey" footer={
        <Button variant="primary" data-testid="passkey-add-confirm" disabled={!password || (needsTotp && totp.length !== 6)} loading={busy} onClick={() => void add()}>Continue</Button>
      }>
        <form className="mp-col" style={{ gap: 12 }} onSubmit={(e) => { e.preventDefault(); void add(); }}>
          <Field label="Name" htmlFor="pk-name" hint="So you can tell your passkeys apart: “YubiKey”, “Work laptop”."><Input id="pk-name" data-testid="passkey-name" maxLength={64} value={name} onChange={(e) => setName(e.target.value)} /></Field>
          {confirmFields}
        </form>
      </Dialog>
      <Dialog open={removing !== null} onClose={() => { setRemoving(null); reset(); }} title={`Remove ${removing?.name ?? 'passkey'}?`} footer={
        <Button variant="danger" data-testid="passkey-remove-confirm" disabled={!password || (needsTotp && totp.length !== 6)} loading={busy} onClick={() => void remove()}>Remove</Button>
      }>
        <form className="mp-col" style={{ gap: 12 }} onSubmit={(e) => { e.preventDefault(); void remove(); }}>
          <p>It will no longer sign you in. Remove it from the authenticator too if you no longer use it.</p>
          {confirmFields}
        </form>
      </Dialog>
    </SetCard>
  );
}

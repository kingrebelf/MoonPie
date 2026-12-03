import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import clsx from 'clsx';
import { Crown, Eye, Gauge, KeyRound, Pencil, RotateCcwKey, ShieldCheck, ShieldOff, Trash2, UserCog, UserPlus, Users } from 'lucide-react';
import { PRIORITY_CLASSES, PRIORITY_PRESETS, USER_RANK_MAX, priorityPresetOf, type PriorityClass, type Role, type Scope, type User, type UserAccess, type UserImpact, type UserUsage } from '@moonpie/shared';
import { Avatar, Badge, Button, Callout, Checkbox, ChipInput, EmptyState, Field, IconButton, Input, Segmented, Select, Skeleton, Slider, Switch, type Tone } from '../components/core';
import { ConfirmDialog, Dialog, Tooltip, useToast } from '../components/overlays';
import { formatRelativeTime } from '../lib/format';
import {
  CLASS_LABEL, LIMIT_FIELDS, ROLE_CAN, ROLE_LABEL, SCOPE_LABEL, accessOf, accessPatch, byServingOrder, compact, grantableScopes, limitsSummary, presetLabel,
  type AccountsHost, type AccountsViewer,
} from './model';
import './accounts.css';

const ROLE_ICON: Record<Role, ReactNode> = { owner: <Crown size={14} />, operator: <UserCog size={14} />, viewer: <Eye size={14} /> };
const ROLE_TONE: Record<Role, Tone> = { owner: 'gold', operator: 'accent', viewer: 'neutral' };
const PRESET_TONE: Record<string, Tone> = { first: 'gold', vip: 'accent', normal: 'neutral', background: 'info' };

const said = (error: unknown, fallback: string): string => (error instanceof Error && error.message ? error.message.replace(/^./, (c) => c.toUpperCase()) : fallback);

export interface UsersManagerProps {
  host: AccountsHost;
  viewer: AccountsViewer;
  /** Shown under the list (where a user changes their own password, and the like). */
  footer?: ReactNode;
}

/**
 * Settings → Users (docs/ACCOUNTS.md): every account with its role, priority and limits, and what it used; add,
 * edit, disable, reset a password and delete. Shared by the web UI and the desktop app.
 */
export function UsersManager({ host, viewer, footer }: UsersManagerProps) {
  const toast = useToast();
  const [users, setUsers] = useState<User[] | null>(null);
  const [usage, setUsage] = useState<Record<string, UserUsage>>({});
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<User | null>(null);
  const [resetting, setResetting] = useState<User | null>(null);
  const [removing, setRemoving] = useState<User | null>(null);
  const [models, setModels] = useState<string[]>([]);

  const load = useCallback(async () => {
    try {
      const list = await host.list();
      setUsers(list.users);
      setUsage(list.usage ?? {});
      setError(null);
    } catch (e) {
      setError(said(e, 'The users could not be loaded.'));
    }
  }, [host]);
  useEffect(() => {
    void load();
    void host.models?.().then(setModels, () => undefined);
  }, [host, load]);

  const owners = users?.filter((u) => u.role === 'owner' && !u.disabled).length ?? 0;
  const sorted = useMemo(() => [...(users ?? [])].sort(byServingOrder), [users]);

  const setDisabled = async (user: User, disabled: boolean) => {
    try {
      await host.update(user.id, { disabled });
      toast.ok(disabled ? 'Account disabled' : 'Account enabled', disabled ? `${user.username} is signed out and their keys rest until you enable the account again.` : `${user.username} can sign in again, and their keys work again.`);
      await load();
    } catch (e) {
      toast.error(disabled ? 'The account was not disabled' : 'The account was not enabled', said(e, 'Try again.'));
    }
  };

  return (
    <div className="mp-acct" data-testid="users-manager">
      <div className="mp-acct__head">
        <div>
          <strong className="mp-acct__title"><Users size={16} aria-hidden /> Accounts</strong>
          <p className="mp-acct__lead">Listed in the order they are served when the GPUs are busy: class first, then rank. The owner goes first by default.</p>
        </div>
        <Button variant="primary" size="sm" icon={<UserPlus size={15} />} data-testid="user-add" onClick={() => setAdding(true)}>Add user</Button>
      </div>
      {error ? (
        <Callout tone="danger" title="Could not load the users">{error}</Callout>
      ) : !users ? (
        <div className="mp-col" style={{ gap: 8 }}><Skeleton height={64} radius={12} /><Skeleton height={64} radius={12} /></div>
      ) : sorted.length === 0 ? (
        <EmptyState compact title="No accounts yet" description="Add the people who share this server." />
      ) : (
        <ul className="mp-acct__list" data-testid="users-list">
          {sorted.map((u) => {
            const access = accessOf(u);
            const self = u.id === viewer.userId;
            const lastOwner = u.role === 'owner' && !u.disabled && owners <= 1;
            const ownerLocked = u.role === 'owner' && !viewer.ownerSession;
            const used = usage[u.id];
            const preset = priorityPresetOf(access);
            return (
              <li key={u.id} className={clsx('mp-acct__row', u.disabled && 'mp-acct__row--off')} data-testid={`user-${u.username}`} data-disabled={u.disabled || undefined}>
                <Avatar name={u.username} size={38} />
                <div className="mp-acct__main">
                  <div className="mp-acct__name">
                    <strong>{u.username}</strong>
                    {self && <Badge size="sm" tone="accent">You</Badge>}
                    <Badge size="sm" tone={ROLE_TONE[u.role]} icon={ROLE_ICON[u.role]}>{ROLE_LABEL[u.role]}</Badge>
                    <Badge size="sm" tone={preset ? (PRESET_TONE[preset] ?? 'neutral') : 'neutral'} icon={<Gauge size={11} />} data-testid={`user-priority-${u.username}`}>{presetLabel(access)}</Badge>
                    {u.disabled && <Badge size="sm" tone="warn">Disabled</Badge>}
                    {u.must_change_password && <Badge size="sm" tone="info">Must choose a password</Badge>}
                  </div>
                  <div className="mp-acct__meta">
                    <span data-testid={`user-last-login-${u.username}`}>{u.last_login_at ? `Signed in ${formatRelativeTime(u.last_login_at * 1000)}` : 'Never signed in'}</span>
                    {u.totp_enabled ? <span className="mp-acct__ok"><ShieldCheck size={12} aria-hidden /> Two-factor</span> : <span><ShieldOff size={12} aria-hidden /> Password only</span>}
                    <span>{limitsSummary(access.limits)}</span>
                    {access.models.length > 0 && <span>{access.models.length} model{access.models.length === 1 ? '' : 's'}</span>}
                    {access.scopes && <span>{access.scopes.length} area{access.scopes.length === 1 ? '' : 's'}</span>}
                    {used && (used.month_tokens > 0 || used.day_jobs > 0 || used.running > 0) && (
                      <span>
                        {compact(used.month_tokens)} tokens this month{access.limits.monthly_token_quota ? ` of ${compact(access.limits.monthly_token_quota)}` : ''} · {used.day_jobs} jobs today{used.running ? ` · ${used.running} running` : ''}
                      </span>
                    )}
                  </div>
                </div>
                <div className="mp-acct__actions">
                  <Tooltip content={self ? 'You cannot disable the account you are signed in with.' : lastOwner ? 'The last owner stays enabled.' : ownerLocked ? 'Only a signed-in owner can change an owner account.' : u.disabled ? 'Enable the account' : 'Disable the account: it is signed out and its keys rest'}>
                    <span>
                      <Switch checked={!u.disabled} disabled={self || lastOwner || ownerLocked} aria-label={`${u.username} enabled`} onChange={(on) => void setDisabled(u, !on)} />
                    </span>
                  </Tooltip>
                  <IconButton label={`Edit ${u.username}`} size="sm" disabled={ownerLocked} title={ownerLocked ? 'Only a signed-in owner can change an owner account.' : undefined} data-testid={`user-edit-${u.username}`} onClick={() => setEditing(u)}><Pencil size={15} /></IconButton>
                  <IconButton label={`Reset the password of ${u.username}`} size="sm" disabled={self || ownerLocked} title={self ? 'Change your own password under Your account.' : undefined} data-testid={`user-reset-${u.username}`} onClick={() => setResetting(u)}><RotateCcwKey size={15} /></IconButton>
                  <IconButton label={`Delete ${u.username}`} size="sm" disabled={self || lastOwner || ownerLocked} title={self ? 'You cannot delete the account you are signed in with.' : lastOwner ? 'The last owner cannot be removed.' : undefined} data-testid={`user-delete-${u.username}`} onClick={() => setRemoving(u)}><Trash2 size={15} /></IconButton>
                </div>
              </li>
            );
          })}
        </ul>
      )}
      {footer}
      <AddUserDialog open={adding} host={host} viewer={viewer} taken={(users ?? []).map((u) => u.username.toLowerCase())} onClose={() => setAdding(false)} onDone={() => void load()} />
      <EditUserDialog user={editing} host={host} viewer={viewer} models={models} lastOwner={!!editing && editing.role === 'owner' && !editing.disabled && owners <= 1} onClose={() => setEditing(null)} onDone={() => void load()} />
      <ResetPasswordDialog user={resetting} host={host} onClose={() => setResetting(null)} onDone={() => void load()} />
      <DeleteUserDialog user={removing} host={host} onClose={() => setRemoving(null)} onDone={() => void load()} />
    </div>
  );
}

/* ---------------- add ---------------- */

function RolePicker({ value, onChange, ownerAllowed }: { value: Role; onChange: (role: Role) => void; ownerAllowed: boolean }) {
  return (
    <div className="mp-acct__roles" role="radiogroup" aria-label="Role">
      {(['owner', 'operator', 'viewer'] as const).map((r) => {
        const disabled = r === 'owner' && !ownerAllowed;
        return (
          <button key={r} type="button" role="radio" aria-checked={value === r} disabled={disabled} title={disabled ? 'Only a signed-in owner can make an owner.' : undefined} data-testid={`user-role-${r}`} className={clsx('mp-acct__role', value === r && 'mp-acct__role--on')} onClick={() => onChange(r)}>
            <span aria-hidden>{ROLE_ICON[r]}</span>
            <strong>{ROLE_LABEL[r]}</strong>
            <span>{ROLE_CAN[r]}</span>
          </button>
        );
      })}
    </div>
  );
}

function AddUserDialog({ open, host, viewer, taken, onClose, onDone }: { open: boolean; host: AccountsHost; viewer: AccountsViewer; taken: readonly string[]; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [role, setRole] = useState<Role>('operator');
  const [mustChange, setMustChange] = useState(true);
  const [touched, setTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (open) { setUsername(''); setPassword(''); setRole('operator'); setMustChange(true); setTouched(false); setError(null); }
  }, [open]);
  const name = username.trim();
  const nameError = !/^[a-zA-Z0-9._-]{2,64}$/.test(name) ? 'Letters, digits, dot, dash and underscore; 2 to 64 characters.' : taken.includes(name.toLowerCase()) ? 'That user name is taken.' : undefined;
  const pwError = password.length < 10 ? 'At least 10 characters.' : password.length > 1024 ? 'At most 1024 characters.' : undefined;
  const submit = async () => {
    setTouched(true);
    if (nameError || pwError) return;
    setBusy(true);
    setError(null);
    try {
      await host.create({ username: name, password, role, must_change_password: mustChange });
      toast.ok('User added', mustChange ? `${name} can sign in now, and chooses their own password at once.` : `${name} can sign in now.`);
      onDone();
      onClose();
    } catch (e) {
      setError(said(e, 'The user was not added.'));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open={open} onClose={onClose} width={560} title="Add a user" description="Each person gets their own sign-in, so the audit log shows who did what. Set their priority and limits afterwards with Edit."
      footer={<><Button variant="ghost" onClick={onClose}>Cancel</Button><Button variant="primary" data-testid="user-create" icon={<UserPlus size={15} />} loading={busy} onClick={() => void submit()}>Add user</Button></>}
    >
      <form className="mp-col" style={{ gap: 16 }} onSubmit={(e) => { e.preventDefault(); void submit(); }}>
        <div className="mp-acct__grid">
          <Field label="User name" htmlFor="user-name" error={touched ? nameError : undefined}>
            <Input id="user-name" data-testid="user-username" value={username} autoComplete="off" spellCheck={false} placeholder="sam" onChange={(e) => setUsername(e.target.value)} invalid={touched && !!nameError} data-autofocus />
          </Field>
          <Field label="First password" htmlFor="user-pass" error={touched ? pwError : undefined} hint="Give it to them yourself; it is not emailed.">
            <Input id="user-pass" data-testid="user-password" type="password" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} invalid={touched && !!pwError} />
          </Field>
        </div>
        <div data-testid="user-must-change"><Checkbox checked={mustChange} onChange={setMustChange} label="They choose their own password at first sign-in (recommended: you know this one)" /></div>
        <Field label="Role"><RolePicker value={role} onChange={setRole} ownerAllowed={viewer.ownerSession} /></Field>
        {error && <Callout tone="danger">{error}</Callout>}
        <button type="submit" hidden />
      </form>
    </Dialog>
  );
}

/* ---------------- edit ---------------- */

/** Priority: a preset, or class and rank by hand. */
export function PriorityEditor({ value, onChange }: { value: Pick<UserAccess, 'priority' | 'rank'>; onChange: (next: { priority: PriorityClass; rank: number }) => void }) {
  const preset = priorityPresetOf(value);
  const [custom, setCustom] = useState(preset === null);
  return (
    <div className="mp-col" style={{ gap: 10 }} data-testid="user-priority">
      <div className="mp-acct__presets" role="radiogroup" aria-label="Priority">
        {PRIORITY_PRESETS.map((p) => (
          <button key={p.id} type="button" role="radio" aria-checked={!custom && preset === p.id} data-testid={`user-preset-${p.id}`} className={clsx('mp-acct__preset', !custom && preset === p.id && 'mp-acct__preset--on')} onClick={() => { setCustom(false); onChange({ priority: p.priority, rank: p.rank }); }}>
            <strong>{p.label}</strong>
            <span>{p.help}</span>
          </button>
        ))}
        <button type="button" role="radio" aria-checked={custom} data-testid="user-preset-custom" className={clsx('mp-acct__preset', custom && 'mp-acct__preset--on')} onClick={() => setCustom(true)}>
          <strong>Custom</strong>
          <span>Pick the class and rank yourself.</span>
        </button>
      </div>
      {custom && (
        <div className="mp-acct__grid">
          <Field label="Highest class" hint="Their requests and keys never run above it. Classes are served in order; waiting work moves up over time.">
            <Select<PriorityClass> value={value.priority} onChange={(priority) => onChange({ priority, rank: value.rank })} options={PRIORITY_CLASSES.map((c) => ({ value: c, label: CLASS_LABEL[c] }))} data-testid="user-class" />
          </Field>
          <Field label={`Rank in the class: ${value.rank}`} hint="0 goes first. Inside a class a lower rank is always served before a higher one.">
            <Slider value={value.rank} onChange={(rank) => onChange({ priority: value.priority, rank })} min={0} max={USER_RANK_MAX} label="Rank" />
          </Field>
        </div>
      )}
    </div>
  );
}

function EditUserDialog({ user, host, viewer, models, lastOwner, onClose, onDone }: { user: User | null; host: AccountsHost; viewer: AccountsViewer; models: readonly string[]; lastOwner: boolean; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const [role, setRole] = useState<Role>('operator');
  const [access, setAccess] = useState<UserAccess | null>(null);
  const [limitText, setLimitText] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!user) return;
    const a = accessOf(user);
    setRole(user.role);
    setAccess(a);
    setLimitText(Object.fromEntries(LIMIT_FIELDS.map(({ key }) => [key, a.limits[key] ? String(a.limits[key]) : ''])));
    setError(null);
  }, [user]);
  if (!user || !access) return null;
  const scopes = grantableScopes(role);
  const allowed = access.scopes ?? scopes;
  const badLimit = LIMIT_FIELDS.find(({ key }) => (limitText[key] ?? '') !== '' && !/^\d+$/.test(limitText[key] ?? ''));
  const self = user.id === viewer.userId;
  const save = async () => {
    if (badLimit) return;
    const limits = { ...access.limits };
    for (const { key } of LIMIT_FIELDS) limits[key] = Number(limitText[key] || 0);
    // Scopes outside the (new) role go; if none is left the account gets what the role allows.
    const kept = access.scopes ? access.scopes.filter((s) => scopes.includes(s)) : null;
    const next: UserAccess = { ...access, limits, scopes: role === 'owner' || !kept || kept.length === 0 ? null : kept };
    const patch = { ...accessPatch(accessOf(user), next), ...(role !== user.role ? { role } : {}) };
    if (Object.keys(patch).length === 0) { onClose(); return; }
    setBusy(true);
    setError(null);
    try {
      await host.update(user.id, patch);
      toast.ok('Account saved', user.username);
      onDone();
      onClose();
    } catch (e) {
      setError(said(e, 'The account was not saved.'));
    } finally {
      setBusy(false);
    }
  };
  const toggleScope = (scope: Scope, on: boolean) => {
    const current = access.scopes ?? scopes;
    const next = on ? [...new Set([...current, scope])] : current.filter((s) => s !== scope);
    setAccess({ ...access, scopes: next.length === scopes.length && scopes.every((s) => next.includes(s)) ? null : next });
  };
  return (
    <Dialog
      open={!!user} onClose={onClose} width={680} title={`Edit ${user.username}`} description="Their API keys are held to all of this too: a key never gets more than its account."
      footer={<><Button variant="ghost" onClick={onClose}>Cancel</Button><Button variant="primary" data-testid="user-save" disabled={!!badLimit} loading={busy} onClick={() => void save()}>Save</Button></>}
    >
      <div className="mp-col" style={{ gap: 18 }} data-testid="user-edit-dialog">
        <Field label="Role" hint={lastOwner ? 'The last owner keeps the owner role: make another account an owner first.' : self && user.role === 'owner' ? 'If you step down, you lose access to this page.' : undefined}>
          <RolePicker value={role} onChange={(r) => (lastOwner && r !== 'owner' ? undefined : setRole(r))} ownerAllowed={viewer.ownerSession} />
        </Field>
        <Field label="Priority" hint="Who goes first when several people want the GPUs. It covers web chat, the studios, agents and their keys.">
          <PriorityEditor value={access} onChange={(p) => setAccess({ ...access, ...p })} />
        </Field>
        <div>
          <div className="mp-acct__label"><Gauge size={14} aria-hidden /> Limits <span className="mp-acct__muted">(empty or 0 = no limit; they hold the whole account, keys included)</span></div>
          <div className="mp-acct__limits">
            {LIMIT_FIELDS.map((f) => (
              <Field key={f.key} label={f.label} hint={f.hint} error={badLimit?.key === f.key ? 'A whole number.' : undefined}>
                <Input inputMode="numeric" placeholder="No limit" value={limitText[f.key] ?? ''} data-testid={`user-limit-${f.key}`} onChange={(e) => setLimitText({ ...limitText, [f.key]: e.target.value.trim() })} />
              </Field>
            ))}
          </div>
        </div>
        <Field label="Models" hint="Only these language models; empty means every model.">
          <ChipInput value={access.models} onChange={(m) => setAccess({ ...access, models: m })} suggestions={models} placeholder="Every model" aria-label="Model allow-list" />
        </Field>
        {role === 'owner' ? (
          <p className="mp-acct__muted"><KeyRound size={13} aria-hidden /> An owner can use every studio and area.</p>
        ) : (
          <div data-testid="user-scopes">
            <div className="mp-acct__label">Studios and areas</div>
            <div className="mp-acct__scopes">
              {scopes.map((s) => (
                <Checkbox key={s} checked={allowed.includes(s)} onChange={(on) => toggleScope(s, on)} label={SCOPE_LABEL[s] ?? s} />
              ))}
            </div>
          </div>
        )}
        {error && <Callout tone="danger">{error}</Callout>}
      </div>
    </Dialog>
  );
}

/* ---------------- reset ---------------- */

function ResetPasswordDialog({ user, host, onClose, onDone }: { user: User | null; host: AccountsHost; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const [password, setPassword] = useState('');
  const [mustChange, setMustChange] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (user) { setPassword(''); setMustChange(true); setError(null); }
  }, [user]);
  const short = password.length > 0 && password.length < 10;
  const submit = async () => {
    if (!user || password.length < 10) return;
    setBusy(true);
    setError(null);
    try {
      await host.resetPassword(user.id, { new_password: password, must_change_password: mustChange });
      toast.ok('Password reset', `${user.username} was signed out everywhere.${mustChange ? ' They choose their own password at the next sign-in.' : ''}`);
      onDone();
      onClose();
    } catch (e) {
      setError(said(e, 'The password was not reset.'));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open={!!user} onClose={onClose} width={480} title={`Reset the password of ${user?.username ?? ''}`}
      description="For someone who forgot theirs. Every session of the account ends. Give them the new password yourself."
      footer={<><Button variant="ghost" onClick={onClose}>Cancel</Button><Button variant="primary" data-testid="user-reset-confirm" disabled={password.length < 10} loading={busy} onClick={() => void submit()}>Reset password</Button></>}
    >
      <form className="mp-col" style={{ gap: 12 }} onSubmit={(e) => { e.preventDefault(); void submit(); }}>
        <Field label="New password" htmlFor="user-reset-pass" error={short ? 'At least 10 characters.' : undefined}>
          <Input id="user-reset-pass" data-testid="user-reset-password" type="password" autoComplete="new-password" value={password} invalid={short} onChange={(e) => setPassword(e.target.value)} data-autofocus />
        </Field>
        <div data-testid="user-reset-must-change"><Checkbox checked={mustChange} onChange={setMustChange} label="They choose their own password at the next sign-in" /></div>
        {error && <Callout tone="danger">{error}</Callout>}
        <button type="submit" hidden />
      </form>
    </Dialog>
  );
}

/* ---------------- delete ---------------- */

/** What deleting an account does, in words, from the server's count. */
export function impactLines(impact: UserImpact): string[] {
  const lines: string[] = ['They are signed out everywhere and cannot sign in again. Their chat history and preferences are removed.'];
  if (impact.keys.total > 0) lines.push(`Their ${impact.keys.total} API key${impact.keys.total === 1 ? '' : 's'} (and keys those made) stop working at once.`);
  else lines.push('They have no API keys.');
  if (impact.jobs.active > 0) lines.push(`${impact.jobs.active} waiting or running job${impact.jobs.active === 1 ? ' is' : 's are'} cancelled.`);
  if (impact.jobs.finished > 0) lines.push(`${impact.jobs.finished} finished job${impact.jobs.finished === 1 ? '' : 's'} and their files stay in the library, shown as made by a removed user.`);
  const other = [
    impact.agent_sessions ? `${impact.agent_sessions} agent session${impact.agent_sessions === 1 ? '' : 's'}` : null,
    impact.schedules ? `${impact.schedules} schedule${impact.schedules === 1 ? '' : 's'}` : null,
    impact.webhooks ? `${impact.webhooks} webhook${impact.webhooks === 1 ? '' : 's'}` : null,
  ].filter(Boolean);
  if (other.length) lines.push(`Their ${other.join(', ')} stay but can no longer run as them.`);
  lines.push('Usage history and the audit log keep their name.');
  return lines;
}

function DeleteUserDialog({ user, host, onClose, onDone }: { user: User | null; host: AccountsHost; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const [impact, setImpact] = useState<UserImpact | null>(null);
  const [deleteKeys, setDeleteKeys] = useState(false);
  useEffect(() => {
    setImpact(null);
    setDeleteKeys(false);
    if (user) void host.impact(user.id).then(setImpact, () => undefined);
  }, [user, host]);
  return (
    <ConfirmDialog
      open={!!user} onClose={onClose} danger title={`Delete ${user?.username ?? ''}?`} confirmLabel="Delete user"
      onConfirm={async () => {
        if (!user) return;
        try {
          await host.remove(user.id, { deleteKeys });
          toast.ok('User deleted', user.username);
          onDone();
        } catch (e) {
          toast.error('The user was not deleted', said(e, 'Try again.'));
          throw e;
        }
      }}
    >
      <div className="mp-col" style={{ gap: 8 }} data-testid="user-delete-impact">
        {impact ? (
          <>
            <ul className="mp-acct__impact">{impactLines(impact).map((line) => <li key={line}>{line}</li>)}</ul>
            {impact.keys.total > 0 && <Checkbox checked={deleteKeys} onChange={setDeleteKeys} label={`Also delete their ${impact.keys.total} key${impact.keys.total === 1 ? '' : 's'} (otherwise they stay listed, disabled in effect)`} />}
          </>
        ) : (
          <Skeleton height={60} radius={10} />
        )}
      </div>
    </ConfirmDialog>
  );
}

/* ---------------- your own limits ---------------- */

export interface OwnAccount {
  priority: PriorityClass;
  rank: number;
  limits: UserAccess['limits'];
  models: string[];
  usage: UserUsage;
}

/** "Your account": the priority and limits an owner set for you, and how much of them you used. */
export function YourLimits({ account }: { account: OwnAccount }) {
  const rows = LIMIT_FIELDS.map((f) => {
    const limit = account.limits[f.key];
    const used = f.key === 'monthly_token_quota' ? account.usage.month_tokens : f.key === 'daily_job_quota' ? account.usage.day_jobs : f.key === 'max_concurrent' ? account.usage.running : null;
    return { ...f, limit, used };
  });
  return (
    <div className="mp-acct__mine" data-testid="your-limits">
      <div className="mp-acct__name">
        <Badge tone={PRESET_TONE[priorityPresetOf(account) ?? ''] ?? 'neutral'} icon={<Gauge size={11} />}>{presetLabel(account)}</Badge>
        <span className="mp-acct__muted">{CLASS_LABEL[account.priority]} class, rank {account.rank} of 0–{USER_RANK_MAX} (0 is served first)</span>
      </div>
      <dl className="mp-acct__mine-grid">
        {rows.map((r) => (
          <div key={r.key}>
            <dt>{r.label}</dt>
            <dd>
              {r.limit ? (r.used !== null ? `${compact(r.used)} of ${compact(r.limit)}` : compact(r.limit)) : r.used !== null && r.used > 0 ? `${compact(r.used)}, no limit` : 'No limit'}
            </dd>
          </div>
        ))}
        <div>
          <dt>Models</dt>
          <dd>{account.models.length ? account.models.join(', ') : 'Every model'}</dd>
        </div>
      </dl>
      <p className="mp-acct__muted">Your API keys are held to these as well. Ask an owner to change them.</p>
    </div>
  );
}

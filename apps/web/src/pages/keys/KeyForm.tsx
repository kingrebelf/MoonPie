import { useId, type CSSProperties, type ReactNode } from 'react';
import clsx from 'clsx';
import { motion } from 'motion/react';
import { CalendarClock, Check, Gauge, Globe2, Infinity as InfinityIcon, Layers, ListChecks, Network, Sparkles, Timer } from 'lucide-react';
import {
  Badge, Callout, ChipInput, Field, IconLlm, Input, Segmented, Textarea, Tooltip, formatDate, formatTokens, formatInt,
} from '@moonpie/ui';
import type { PriorityClass, Scope } from '../../api';
import { SettingLabel, SettingTip } from '../../components/SettingHelp';
import {
  PRIORITY_META, SCOPE_META, SCOPE_ORDER, SCOPE_PRESETS, draftExpiry, effectiveScopes, expiryText, isCidr,
  type DraftProblems, type ExpiryMode, type KeyDraft,
} from './keyMeta';

/**
 * A language model a key can be limited to. The allow-list of a key applies to the LLM routes only (the generators
 * are gated by scope), so these come from `GET /v1/models`.
 */
export interface ModelOption {
  id: string;
  label: string;
}

export interface FormProps {
  draft: KeyDraft;
  set: (patch: Partial<KeyDraft>) => void;
  problems?: DraftProblems;
  /** Show problems (after the first attempt to continue). */
  touched?: boolean;
}

/* ---------------- small pieces ---------------- */

/** Compact scope chips for lists: icon tiles with a tooltip, plus "+N". */
export function ScopeChips({ scopes, max = 6, size = 26 }: { scopes: readonly Scope[]; max?: number; size?: number }) {
  const ordered = SCOPE_ORDER.filter((s) => scopes.includes(s));
  const shown = ordered.slice(0, max);
  const rest = ordered.slice(max);
  return (
    <span className="keys-scopes" role="group" aria-label={`Scopes: ${ordered.map((s) => SCOPE_META[s].label).join(', ')}`}>
      {shown.map((s) => {
        const m = SCOPE_META[s];
        return (
          <Tooltip key={s} content={<><strong>{m.label}</strong><br />{m.description}</>}>
            <span className="keys-scope" style={{ '--_c': m.color, width: size, height: size } as CSSProperties} data-scope={s}>
              {m.icon(Math.round(size * 0.62))}
            </span>
          </Tooltip>
        );
      })}
      {rest.length > 0 && (
        <Tooltip content={rest.map((s) => SCOPE_META[s].label).join(', ')}>
          <span className="keys-scope keys-scope--more" style={{ height: size, minWidth: size }}>+{rest.length}</span>
        </Tooltip>
      )}
    </span>
  );
}

function FormSection({ icon, title, description, children, help }: { icon: ReactNode; title: string; description?: ReactNode; children: ReactNode; help?: string }) {
  return (
    <section className="keys-fsec">
      <header className="keys-fsec__head">
        <span className="keys-fsec__icon" aria-hidden>{icon}</span>
        <div>
          <h4 className="keys-fsec__title">{help ? <SettingLabel path={help} label={title} /> : title}</h4>
          {description && <p className="keys-fsec__desc">{description}</p>}
        </div>
      </header>
      {children}
    </section>
  );
}

interface LimitFieldProps {
  testId?: string;
  /** Help registry key (`ui.keys.limits.rpm`). */
  help?: string;
  label: string;
  hint: string;
  unit: string;
  value: number;
  onChange: (v: number) => void;
  presets: readonly number[];
  format?: (v: number) => string;
}

/** A whole number where 0 means "unlimited", with one-tap presets. */
function LimitField({ label, hint, unit, value, onChange, presets, format = formatInt, testId, help }: LimitFieldProps) {
  const id = useId();
  return (
    <Field label={help ? <SettingLabel path={help} label={label} /> : label} hint={hint} htmlFor={id}>
      <Input
        id={id}
        data-testid={testId}
        type="number"
        inputMode="numeric"
        min={0}
        step={1}
        value={value === 0 ? '' : value}
        placeholder="Unlimited"
        onChange={(e) => {
          const n = Math.max(0, Math.floor(Number(e.target.value)));
          onChange(Number.isFinite(n) ? n : 0);
        }}
        suffix={<span className="keys-unit">{value === 0 ? <InfinityIcon size={14} aria-hidden /> : unit}</span>}
      />
      <div className="keys-presets" role="group" aria-label={`${label} presets`}>
        {[0, ...presets].map((p) => (
          <button key={p} type="button" className="keys-preset" aria-pressed={value === p} onClick={() => onChange(p)}>
            {p === 0 ? 'Unlimited' : format(p)}
          </button>
        ))}
      </div>
    </Field>
  );
}

/* ---------------- sections ---------------- */

export function FormIdentity({ draft, set, problems, touched }: FormProps) {
  return (
    <FormSection icon={<Sparkles size={16} />} help="ui.keys.name" title="Name" description="A name you will recognise in the usage charts and the audit log.">
      <div className="keys-fgrid">
        <Field label="Name" error={touched ? problems?.name : undefined}>
          <Input data-testid="key-name" value={draft.name} maxLength={64} placeholder="e.g. Laptop chat client" onChange={(e) => set({ name: e.target.value })} invalid={touched && !!problems?.name} data-autofocus />
        </Field>
        <Field label="Note" optional hint="Who uses it, where it lives, when to rotate it.">
          <Textarea rows={2} value={draft.note} maxLength={1000} placeholder="Runs on the build machine in the office." onChange={(e) => set({ note: e.target.value })} />
        </Field>
      </div>
    </FormSection>
  );
}

/** `grantable`: the scopes the signed-in role may hand out (the server refuses the rest with 403 `scope_denied`). Omit for an owner. */
export function FormScopes({ draft, set, problems, touched, grantable }: FormProps & { grantable?: readonly Scope[] }) {
  const has = (s: Scope) => draft.scopes.includes(s);
  const admin = has('admin');
  const toggle = (s: Scope) => set({ scopes: has(s) ? draft.scopes.filter((x) => x !== s) : SCOPE_ORDER.filter((x) => x === s || has(x)) });
  const presetActive = (scopes: Scope[]) => scopes.length === draft.scopes.length && scopes.every(has);
  const groups = ['Language', 'Generators', 'Workspace', 'Admin'] as const;
  return (
    <FormSection icon={<ListChecks size={16} />} help="ui.keys.scopes" title="Scopes" description="What the key may call. Start from a preset, then fine-tune.">
      <div className="keys-presetrow" role="group" aria-label="Scope presets">
        {SCOPE_PRESETS.filter((p) => !grantable || p.scopes.every((s) => grantable.includes(s))).map((p) => (
          <button key={p.id} type="button" className="keys-presetcard" title={p.description} aria-pressed={presetActive(p.scopes)} onClick={() => set({ scopes: p.scopes.slice(), priority: p.priority })}>
            <span className="keys-presetcard__icon" aria-hidden>{p.icon}</span>
            <span className="keys-presetcard__text">
              <strong>{p.label}</strong>
              <small>{p.description}</small>
            </span>
          </button>
        ))}
      </div>
      {groups.map((g) => (
        <div key={g} className="keys-scopegroup">
          <div className="mp-eyebrow">{g}</div>
          <div className="keys-scopegrid">
            {SCOPE_ORDER.filter((s) => SCOPE_META[s].group === g).map((s) => {
              const m = SCOPE_META[s];
              const implied = admin && s !== 'admin';
              const on = has(s) || implied;
              // A scope the key already carries stays visible but cannot be switched by someone who does not hold it.
              const locked = grantable ? !grantable.includes(s) : false;
              return (
                <span key={s} className="keys-scopecell">
                <button
                  type="button"
                  role="switch"
                  data-testid={`key-scope-${s}`}
                  aria-checked={on}
                  disabled={locked || implied}
                  className={clsx('keys-scopecard', on && 'keys-scopecard--on', implied && 'keys-scopecard--implied')}
                  style={{ '--_c': m.color } as CSSProperties}
                  onClick={() => toggle(s)}
                  title={locked ? `Your role does not hold the ${m.label} scope, so you cannot grant it. Only an owner can.` : undefined}
                >
                  <span className="keys-scopecard__icon" aria-hidden>{m.icon(22)}</span>
                  <span className="keys-scopecard__text">
                    <span className="keys-scopecard__label">{m.label}</span>
                    <span className="keys-scopecard__desc">{implied ? 'Included with Admin.' : locked ? 'Only an owner can grant this.' : m.description}</span>
                  </span>
                  <span className="keys-scopecard__check" aria-hidden>
                    {on && (
                      <motion.span initial={{ scale: 0.3, opacity: 0 }} animate={{ scale: 1, opacity: 1 }} transition={{ type: 'spring', stiffness: 600, damping: 26 }}>
                        <Check size={12} strokeWidth={3.2} />
                      </motion.span>
                    )}
                  </span>
                </button>
                <SettingTip path={`ui.keys.scopes.${s}`} label={`${m.label} scope`} chip={false} />
                </span>
              );
            })}
          </div>
        </div>
      ))}
      {touched && problems?.scopes && <span className="mp-field__error" role="alert">{problems.scopes}</span>}
      {admin && <Callout tone="warn" title="Admin keys can change everything">Use one only for automation you fully trust, give it an expiry, and lock it to an address range.</Callout>}
    </FormSection>
  );
}

export function FormModels({ draft, set, models }: FormProps & { models: readonly ModelOption[] }) {
  const all = draft.models.length === 0;
  const toggle = (id: string) => set({ models: draft.models.includes(id) ? draft.models.filter((m) => m !== id) : [...draft.models, id] });
  const unknown = draft.models.filter((id) => !models.some((m) => m.id === id));
  return (
    <FormSection icon={<Layers size={16} />} help="ui.keys.models" title="Language models" description="Which language models the key may call. Every model includes the ones you add later. Generators are not limited here: their scopes decide.">
      <div className="keys-modelmode">
        <Segmented<'all' | 'some'>
          aria-label="Model access"
          value={all ? 'all' : 'some'}
          onChange={(v) => set({ models: v === 'all' ? [] : models[0] ? [models[0].id] : [] })}
          options={[{ value: 'all', label: 'Every model' }, { value: 'some', label: 'Only these' }]}
        />
        <span className="mp-muted">{all ? 'No allow-list.' : `${draft.models.length} of ${models.length} allowed`}</span>
      </div>
      <div className={clsx('keys-modelgrid', all && 'keys-modelgrid--all')}>
        {models.map((m) => {
          const on = draft.models.includes(m.id);
          return (
            <button key={m.id} type="button" role="checkbox" aria-checked={all || on} className={clsx('keys-modelcard', on && 'keys-modelcard--on')} onClick={() => toggle(m.id)}>
              <span className="keys-modelcard__icon" aria-hidden><IconLlm size={20} /></span>
              <span className="keys-modelcard__text">
                <span className="keys-modelcard__label">{m.label}</span>
                <span className="keys-modelcard__id mp-mono">{m.id}</span>
              </span>
              <span className="keys-scopecard__check" aria-hidden>{(all || on) && <Check size={12} strokeWidth={3.2} />}</span>
            </button>
          );
        })}
      </div>
      {models.length === 0 && <p className="mp-muted">This server has no language model configured yet.</p>}
      {unknown.length > 0 && (
        <Callout tone="warn" title="Unknown model ids">
          {unknown.join(', ')} {unknown.length === 1 ? 'is' : 'are'} on the allow-list but {unknown.length === 1 ? 'is not a model id' : 'are not model ids'} of this server (an alias also works).
        </Callout>
      )}
    </FormSection>
  );
}

export function FormLimits({ draft, set }: FormProps) {
  const p = PRIORITY_META[draft.priority];
  return (
    <>
      <FormSection icon={<Timer size={16} />} help="ui.keys.priority" title="Priority class" description="Where this key's requests stand in the queue when the GPUs are busy.">
        <Segmented<PriorityClass>
          aria-label="Priority class"
          value={draft.priority}
          onChange={(priority) => set({ priority })}
          options={(['interactive', 'standard', 'batch'] as const).map((c) => ({ value: c, label: PRIORITY_META[c].label }))}
        />
        <div className="keys-prio" aria-live="polite">
          <div className="keys-prio__lanes" aria-hidden>
            {(['interactive', 'standard', 'batch'] as const).map((c) => (
              <span key={c} className={clsx('keys-prio__lane', c === draft.priority && 'keys-prio__lane--on')} data-class={c}>
                <i /><i /><i />
              </span>
            ))}
          </div>
          <div>
            <strong>{p.short}.</strong> <span className="mp-muted">{p.description}</span>
          </div>
        </div>
      </FormSection>
      <FormSection icon={<Gauge size={16} />} title="Rate limits" description="Short-term ceilings. A request over the per-minute limits gets 429 with a Retry-After header; one over the concurrency limit waits its turn.">
        <div className="keys-fgrid keys-fgrid--3">
          <LimitField testId="key-limit-rpm" help="ui.keys.limits.rpm" label="Requests per minute" hint="rpm" unit="/ min" value={draft.rpm} onChange={(rpm) => set({ rpm })} presets={[30, 60, 120, 600]} />
          <LimitField help="ui.keys.limits.tpm" label="Tokens per minute" hint="tpm, prompt plus output" unit="tok / min" value={draft.tpm} onChange={(tpm) => set({ tpm })} presets={[60_000, 200_000, 400_000]} format={formatTokens} />
<LimitField help="ui.keys.limits.max_concurrent" label="At the same time" hint="More than this wait in the queue" unit="at once" value={draft.max_concurrent} onChange={(max_concurrent) => set({ max_concurrent })} presets={[1, 2, 4, 12]} />
        </div>
      </FormSection>
      <FormSection icon={<Gauge size={16} />} title="Quotas" description="Longer budgets. They reset on the first of the month and at midnight, UTC.">
        <div className="keys-fgrid">
          <LimitField help="ui.keys.limits.monthly_token_quota" label="Tokens per month" hint="Language model tokens" unit="tokens" value={draft.monthly_token_quota} onChange={(monthly_token_quota) => set({ monthly_token_quota })} presets={[50_000_000, 300_000_000, 2_000_000_000]} format={formatTokens} />
          <LimitField help="ui.keys.limits.daily_job_quota" label="Generator jobs per day" hint="Images, 3D, sound, video, avatar, voice" unit="jobs" value={draft.daily_job_quota} onChange={(daily_job_quota) => set({ daily_job_quota })} presets={[100, 400, 1500]} />
        </div>
      </FormSection>
    </>
  );
}

export function FormNetwork({ draft, set, problems, touched }: FormProps) {
  const expires = draftExpiry(draft);
  const today = new Date().toISOString().slice(0, 10);
  return (
    <>
      <FormSection icon={<Network size={16} />} help="ui.keys.ip_allow" title="IP allow-list" description="Only these addresses may use the key. Leave it empty to allow any address.">
        <ChipInput value={draft.ip_allow} onChange={(ip_allow) => set({ ip_allow })} validate={isCidr} placeholder="192.168.1.0/24, 203.0.113.7, fd00::/8" aria-label="Allowed addresses (CIDR)" suggestions={['192.168.1.0/24', '10.0.0.0/8', '127.0.0.1/32']} />
        <span className="mp-field__hint">
          IPv4 or IPv6, with or without a prefix length. Press Enter to add. Requests through the tunnel are matched on the visitor's address.
        </span>
      </FormSection>
      <FormSection icon={<CalendarClock size={16} />} help="ui.keys.expires_at" title="Expiry" description="An expired key stops working at once and stays in the list for the audit trail.">
        <Segmented<ExpiryMode>
          aria-label="Expiry"
          value={draft.expiryMode}
          onChange={(expiryMode) => set({ expiryMode })}
          options={[
            { value: 'never', label: 'Never' },
            { value: '7d', label: '7 days' },
            { value: '30d', label: '30 days' },
            { value: '90d', label: '90 days' },
            { value: 'custom', label: 'Pick a date' },
          ]}
          className="keys-expseg"
        />
        {draft.expiryMode === 'custom' && (
          <Field label="Last day it works" error={touched ? problems?.expiry : undefined} className="keys-expdate">
            <Input type="date" min={today} value={draft.expiryDate} onChange={(e) => set({ expiryDate: e.target.value })} />
          </Field>
        )}
        <div className="keys-expnote">
          <CalendarClock size={15} aria-hidden />
          {expires === null ? 'This key works until you disable or delete it.' : <>Works until <strong>{formatDate(expires * 1000)}</strong> ({expiryText(expires).toLowerCase()}).</>}
        </div>
      </FormSection>
    </>
  );
}

/* ---------------- live summary ---------------- */

const lim = (v: number, f: (n: number) => string = formatInt) => (v === 0 ? 'Unlimited' : f(v));

export function KeySummary({ draft, models }: { draft: KeyDraft; models: readonly ModelOption[] }) {
  const scopes = effectiveScopes(draft.scopes);
  const expires = draftExpiry(draft);
  const routes: string[] = [];
  if (scopes.includes('llm')) routes.push('/v1/chat/completions', '/v1/messages', '/v1/responses');
  if (scopes.includes('decisions')) routes.push('/v1/decide');
  if (scopes.includes('images')) routes.push('/v1/images/*');
  if (scopes.includes('3d')) routes.push('/v1/assets');
  if (scopes.includes('sound')) routes.push('/v1/sounds');
  if (scopes.includes('video')) routes.push('/v1/videos');
  if (scopes.includes('avatar')) routes.push('/v1/avatars/*');
  if (scopes.includes('voice')) routes.push('/v1/audio/speech', '/v1/audio/transcriptions');
  if (scopes.includes('agents')) routes.push('/api/sessions/*', '/api/fleets');
  if (scopes.includes('projects')) routes.push('/api/projects/*');
  if (scopes.includes('monitor:read')) routes.push('/api/monitor/*');
  if (scopes.includes('keys:manage')) routes.push('/api/keys');
  if (scopes.includes('admin')) routes.push('/api/settings', '/api/pool/*');
  const modelNames = draft.models.map((id) => models.find((m) => m.id === id)?.label ?? id);
  return (
    <aside className="keys-summary" aria-label="What this key will be able to do" aria-live="polite">
      <div className="keys-summary__card">
        <div className="keys-summary__chip" aria-hidden />
        <div className="keys-summary__name">{draft.name.trim() || 'Untitled key'}</div>
        <div className="keys-summary__mono mp-mono">mp_········_····························</div>
        <div className="keys-summary__row">
          <Badge tone={PRIORITY_META[draft.priority].tone} size="sm">{PRIORITY_META[draft.priority].label}</Badge>
          <span className="mp-muted">{expires === null ? 'No expiry' : expiryText(expires)}</span>
        </div>
      </div>
      <div className="mp-eyebrow">This key will be able to</div>
      {scopes.length === 0 ? (
        <p className="mp-muted">Nothing yet. Pick at least one scope.</p>
      ) : (
        <ul className="keys-summary__list">
          {scopes.slice(0, 13).map((s) => (
            <motion.li key={s} layout initial={{ opacity: 0, x: -6 }} animate={{ opacity: 1, x: 0 }}>
              <span className="keys-scope" style={{ '--_c': SCOPE_META[s].color, width: 22, height: 22 } as CSSProperties}>{SCOPE_META[s].icon(14)}</span>
              {SCOPE_META[s].label}
            </motion.li>
          ))}
        </ul>
      )}
      <dl className="keys-summary__facts">
        <div><dt><Layers size={13} aria-hidden /> Models</dt><dd>{modelNames.length === 0 ? 'Every model' : modelNames.join(', ')}</dd></div>
        <div><dt><Gauge size={13} aria-hidden /> Rate</dt><dd>{lim(draft.rpm)} rpm · {lim(draft.tpm, formatTokens)} tpm · {lim(draft.max_concurrent)} at once</dd></div>
        <div><dt><Gauge size={13} aria-hidden /> Quotas</dt><dd>{lim(draft.monthly_token_quota, formatTokens)} tokens a month · {lim(draft.daily_job_quota)} jobs a day</dd></div>
        <div><dt><Globe2 size={13} aria-hidden /> From</dt><dd>{draft.ip_allow.length === 0 ? 'Any address' : draft.ip_allow.join(', ')}</dd></div>
      </dl>
      {routes.length > 0 && (
        <div className="keys-summary__routes">
          {routes.slice(0, 9).map((r) => <code key={r}>{r}</code>)}
          {routes.length > 9 && <span className="mp-muted">+{routes.length - 9} more</span>}
        </div>
      )}
    </aside>
  );
}

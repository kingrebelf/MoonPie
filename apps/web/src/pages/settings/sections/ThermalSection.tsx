/**
 * Settings → Thermals and fans: the GPU thermal governor, profiles, quiet hours and the BIOS fan profile
 * (`/api/thermal*`, config section `thermal`). The live part reads `GET /api/thermal` (`monitor:read`); the override,
 * the BIOS controls and the reboot need `admin`. Profiles, quiet hours and the governor are config fields, saved with
 * the settings bar.
 */
import { useEffect, useState, type ReactNode } from 'react';
import clsx from 'clsx';
import { Activity, Clock, Cpu, Fan, Gauge, Moon, Power, RefreshCw, Rocket, Scale, Settings2, SlidersHorizontal, Thermometer, Undo2, Zap } from 'lucide-react';
import { Badge, Button, Callout, Checkbox, Dialog, EmptyState, ErrorCrumbs, Input, Select, Skeleton, formatClock, formatRelativeTime, useToast } from '@moonpie/ui';
import { ApiError, api, invalidateQueries, setQueryData } from '../../../api';
import type { BiosThermalValue, ThermalProfileName, ThermalStatus } from '../../../api';
import { BIOS_THERMAL_LABELS, BIOS_THERMAL_VALUES, THERMAL_PROFILES, THERMAL_REBOOT_PHRASE, effectiveCap } from '../../../api';
import { useAuth } from '../../../app/auth';
import { SettingTip } from '../../../components/SettingHelp';
import {
  OVERRIDE_CHOICES, PROFILE_WORDS, SOURCE_WORDS, canOfferReboot, daysText, fanAverage, groupBmcTemps, helperProblem, overrideBody, overrideUntilText, type OverrideChoice,
} from '../../../components/thermal/logic';
import { BmcTemps, FanList, GpuThermalGrid, ThermalTimeline } from '../../../components/thermal/ThermalViews';
import { THERMAL_KEY, useThermalStatus } from '../../../components/thermal/useThermal';
import { useSettingsDraft } from '../draft';
import { SchemaFields, useRestKeys } from '../SchemaForm';
import { schemaAt } from '../schema';
import { ReadOnlyNote, SetCard, useAdminOnly } from '../shared';
import './thermal.css';

const said = (e: unknown, fallback: string): string => (e instanceof ApiError && e.isNetwork ? 'The server did not answer.' : e instanceof Error && e.message ? e.message.replace(/^./, (c) => c.toUpperCase()) : fallback);
const clock = (ms: number): string => formatClock(ms, { seconds: false });
const biosLabel = (v: string | null): string => (v == null ? 'Unknown' : (BIOS_THERMAL_LABELS as Record<string, string>)[v] ?? v);
const PROFILE_ICON: Record<ThermalProfileName, ReactNode> = { quiet: <Moon size={16} />, balanced: <Scale size={16} />, performance: <Rocket size={16} /> };

/* ---------------- what the hardware allows ---------------- */

export function CanCannot() {
  const tiles: { id: string; icon: ReactNode; title: string; text: string }[] = [
    { id: 'fans', icon: <Fan size={16} />, title: 'Fan speed: not live', text: 'iLO 4 on this Gen9 does not let anything set the fan speed. The fans follow the CPUs and the board; they cannot see the GPUs at all.' },
    { id: 'power', icon: <Zap size={16} />, title: 'GPU power limit: live', text: 'The feedback loop is the power limit. The governor lowers a card\'s limit as it nears its target temperature and raises it again as it cools.' },
    { id: 'bios', icon: <Settings2 size={16} />, title: 'BIOS fan profile: at reboot', text: 'The only fan setting is the BIOS fan profile. It can be staged here and applies at the next reboot. Moon-Pie never reboots by itself.' },
  ];
  return (
    <ul className="th-can" data-testid="thermal-can-cannot">
      {tiles.map((t) => (
        <li key={t.id} className={clsx('th-can__tile', `th-can__tile--${t.id}`)}>
          <span className="th-can__icon" aria-hidden>{t.icon}</span>
          <div><strong>{t.title}</strong><p>{t.text}</p></div>
        </li>
      ))}
    </ul>
  );
}

/* ---------------- profiles and the override ---------------- */

export interface ProfileActions {
  onUse: (profile: ThermalProfileName, choice: OverrideChoice) => void;
  onClear: () => void;
}

export function ProfileCard({ status, adminOnly, busy, onUse, onClear }: { status: ThermalStatus; adminOnly: string | false; busy: string | null } & ProfileActions) {
  const [choice, setChoice] = useState<OverrideChoice>('60');
  const p = status.profile;
  const qh = status.quiet_hours;
  const limits = status.helper.limits;
  const noEdge = !qh.enabled || qh.next_change == null;
  return (
    <SetCard
      icon={<Gauge size={18} />} title="Profile"
      description="How much heat and noise you accept: each profile sets the power cap and the target temperature. An override beats quiet hours and the setting until it ends."
      actions={
        <div className="th-head-actions">
          <Select<OverrideChoice>
            size="sm" aria-label="How long to use a profile" data-testid="thermal-override-duration" value={choice} disabled={!!adminOnly}
            options={OVERRIDE_CHOICES.map((o) => ({ ...o, disabled: o.value === 'edge' && noEdge }))} onChange={setChoice}
          />
          <SettingTip path="ui.thermal.override" label="Use a profile now" chip={false} />
        </div>
      }
    >
      <div className="th-active" data-testid="thermal-active">
        <span className="th-active__icon" aria-hidden>{PROFILE_ICON[p.active]}</span>
        <div className="th-active__text">
          <span className="mp-eyebrow">In use now</span>
          <strong>{PROFILE_WORDS[p.active].label}</strong>
          <span className="mp-muted">
            {p.source === 'override' && p.override
              ? <>Override{p.override.set_by ? ` by ${p.override.set_by}` : ''}, {overrideUntilText(p.override, clock)}.</>
              : p.source === 'quiet_hours' ? <>Quiet hours are on, until {qh.end}.</>
              : <>The profile in the settings.</>}
            {status.holding_batch && <> Batch work is held back.</>}
          </span>
        </div>
        <Badge tone={p.source === 'override' ? 'gold' : p.source === 'quiet_hours' ? 'info' : 'neutral'} data-testid="thermal-source">{SOURCE_WORDS[p.source]}</Badge>
        {p.override && (
          <Button size="sm" icon={<Undo2 size={13} />} data-testid="thermal-override-clear" disabled={!!adminOnly} title={adminOnly || 'Follow the setting and quiet hours again'} loading={busy === 'clear'} onClick={onClear}>
            Clear override
          </Button>
        )}
      </div>

      <ul className="th-profiles" data-testid="thermal-profiles">
        {THERMAL_PROFILES.map((name) => {
          const v = status.profiles[name];
          const w = PROFILE_WORDS[name];
          const active = p.active === name;
          const cap = effectiveCap(v, limits);
          return (
            <li key={name} className={clsx('th-profile', `th-profile--${name}`, active && 'th-profile--active')} data-testid={`thermal-profile-${name}`} data-active={active ? '' : undefined}>
              <div className="th-profile__head">
                <span className="th-profile__icon" aria-hidden>{PROFILE_ICON[name]}</span>
                <strong>{w.label}</strong>
                {active && <Badge size="sm" tone="ok">In use</Badge>}
                {!active && status.profile.setting === name && <Badge size="sm" tone="neutral" outline>Setting</Badge>}
              </div>
              <dl className="th-profile__facts mp-num">
                <div><dt>Power cap</dt><dd>{cap} W{cap !== v.power_cap_w ? <small> (asked {v.power_cap_w})</small> : null}</dd></div>
                <div><dt>Target</dt><dd>{v.target_c} °C</dd></div>
                <div><dt>Memory</dt><dd>{v.memory_target_c} °C</dd></div>
              </dl>
              <p className="th-profile__blurb">{w.blurb}{v.hold_batch ? ' Holds back batch work.' : ''}</p>
              {w.risk && <p className="th-profile__risk" data-testid={`thermal-risk-${name}`}>{w.risk}</p>}
              <Button
                size="sm" variant={name === 'performance' ? 'gold' : 'default'} data-testid={`thermal-use-${name}`}
                disabled={!!adminOnly || (active && p.source === 'override')} title={adminOnly || `Use ${w.label.toLowerCase()} now, ${OVERRIDE_CHOICES.find((o) => o.value === choice)?.label.toLowerCase()}`}
                loading={busy === `use:${name}`} onClick={() => onUse(name, choice)}
              >
                Use now
              </Button>
            </li>
          );
        })}
      </ul>

      <div className="th-quiet" data-testid="thermal-quiet-hours">
        <Clock size={15} aria-hidden />
        {qh.enabled ? (
          <span>
            Quiet hours: <b>{qh.start} to {qh.end}</b>, {daysText(qh.days)}, {PROFILE_WORDS[qh.profile].label.toLowerCase()} profile ({qh.zone}).{' '}
            {qh.active ? <Badge size="sm" tone="info">Active now</Badge> : <Badge size="sm" tone="neutral" outline>Not active</Badge>}{' '}
            {qh.next_change != null && <span className="mp-muted mp-num">{qh.active ? 'Ends' : 'Starts'} at {formatClock(qh.next_change * 1000, { seconds: false })} ({formatRelativeTime(qh.next_change * 1000)}).</span>}
          </span>
        ) : <span>Quiet hours are off. Turn them on below to switch to a quieter profile every night.</span>}
      </div>
    </SetCard>
  );
}

/* ---------------- live state ---------------- */

export function LiveCard({ status }: { status: ThermalStatus }) {
  const g = groupBmcTemps(status.bmc_temps);
  const avg = fanAverage(status.fans.units);
  const inlet = g.inlet[0]?.temp_c;
  return (
    <SetCard
      icon={<Activity size={18} />} title="Right now"
      description={`Each GPU against the ${status.profile.values.target_c} °C target, and the power limit the governor set against the most it may give the card.`}
      actions={<Badge tone={status.governor.status === 'ok' ? 'ok' : status.governor.status === 'off' ? 'neutral' : 'warn'} data-testid="thermal-governor">{status.governor.status === 'ok' ? 'Governor on' : status.governor.status === 'off' ? 'Governor off' : `Governor ${status.governor.status}`}</Badge>}
    >
      <GpuThermalGrid status={status} />
      <dl className="th-facts">
        <div><dt>Inlet</dt><dd className="mp-num">{inlet == null ? '--' : `${inlet} °C`}</dd></div>
        <div><dt>Fans</dt><dd className="mp-num">{avg == null ? '--' : `${avg}%`}{status.fans.redundancy ? <small> {status.fans.redundancy.toLowerCase()}</small> : null}</dd></div>
        <div><dt>GPU power budget</dt><dd className="mp-num">{status.governor.power_budget_w} W</dd></div>
        <div><dt>Helper</dt><dd>{status.helper.status === 'ok' ? `moonpie-thermal ${status.helper.version ?? ''}` : status.helper.status}</dd></div>
      </dl>
    </SetCard>
  );
}

/* ---------------- BIOS fan profile ---------------- */

export interface BiosActions {
  onRefresh: () => void;
  onStage: (value: BiosThermalValue) => Promise<boolean>;
  onWithdraw: () => void;
  onReboot: (phrase: string) => Promise<boolean>;
}

function StageDialog({ value, current, onClose, onConfirm }: { value: BiosThermalValue | null; current: string | null; onClose: () => void; onConfirm: (v: BiosThermalValue) => Promise<boolean> }) {
  const [ack, setAck] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => setAck(false), [value]);
  const louder = value === 'IncreasedCooling' || value === 'MaxCooling';
  return (
    <Dialog
      open={!!value} onClose={onClose} width={560} title={value ? `Stage ${biosLabel(value).toLowerCase()}?` : ''}
      description={`Now: ${biosLabel(current).toLowerCase()}. The BIOS keeps the new value as a pending change.`}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} data-testid="thermal-stage-cancel">Cancel</Button>
          <Button
            variant="primary" data-testid="thermal-stage-confirm" disabled={!ack} loading={busy}
            onClick={() => {
              if (!value) return;
              setBusy(true);
              void onConfirm(value).then((ok) => {
                setBusy(false);
                if (ok) onClose();
              });
            }}
          >
            Stage it
          </Button>
        </>
      }
    >
      <div className="th-dialog" data-testid="thermal-stage-dialog">
        <Callout tone="warn" title="Applies at the next reboot">
          Applies at the next reboot. Increased and Maximum cooling make the fans louder all the time, day and night.
        </Callout>
        <p>Nothing changes now. The change waits for whatever restarts the machine next, a reboot you start or one you did not plan. You can withdraw it before then.</p>
        {louder && <p>{biosLabel(value)} raises the fan floor whatever the GPUs are doing; quiet hours cannot lower it.</p>}
        <span data-testid="thermal-stage-ack"><Checkbox checked={ack} onChange={setAck} label="I understand: it applies at the next reboot, and the fans may be louder all the time." /></span>
      </div>
    </Dialog>
  );
}

function RebootDialog({ open, onClose, onConfirm, pending }: { open: boolean; onClose: () => void; onConfirm: (phrase: string) => Promise<boolean>; pending: string | null }) {
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => setTyped(''), [open]);
  const ok = typed === THERMAL_REBOOT_PHRASE;
  return (
    <Dialog
      open={open} onClose={onClose} width={540} title="Reboot the server now?"
      description={`To apply the BIOS fan profile ${biosLabel(pending).toLowerCase()}.`}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button
            variant="danger" icon={<Power size={14} />} data-testid="thermal-reboot-confirm" disabled={!ok} loading={busy}
            onClick={() => {
              setBusy(true);
              void onConfirm(typed).then((done) => {
                setBusy(false);
                if (done) onClose();
              });
            }}
          >
            Reboot now
          </Button>
        </>
      }
    >
      <div className="th-dialog" data-testid="thermal-reboot-dialog">
        <Callout tone="danger" title="Everything stops">Every model, job and agent session is interrupted, and the server is gone for several minutes while it starts again.</Callout>
        <p>Moon-Pie never reboots by itself; this button is the only way it does, and only because you allowed it in the settings and on the helper.</p>
        <label className="th-typed">
          <span>Type <code>{THERMAL_REBOOT_PHRASE}</code> to confirm</span>
          <Input value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" spellCheck={false} data-testid="thermal-reboot-phrase" aria-label="Confirmation phrase" invalid={typed.length > 0 && !THERMAL_REBOOT_PHRASE.startsWith(typed)} />
        </label>
      </div>
    </Dialog>
  );
}

export function BiosCard({ status, adminOnly, busy, onRefresh, onStage, onWithdraw, onReboot }: { status: ThermalStatus; adminOnly: string | false; busy: string | null } & BiosActions) {
  const b = status.bios;
  const allowed = (b.allowed.length ? b.allowed : [...BIOS_THERMAL_VALUES]).filter((v): v is BiosThermalValue => (BIOS_THERMAL_VALUES as readonly string[]).includes(v));
  const [choice, setChoice] = useState<BiosThermalValue>((b.pending ?? b.current ?? 'OptimalCooling') as BiosThermalValue);
  const [staging, setStaging] = useState<BiosThermalValue | null>(null);
  const [rebooting, setRebooting] = useState(false);
  const usable = b.status === 'ok';
  const target = b.pending ?? b.current;
  return (
    <SetCard
      icon={<Fan size={18} />} title="BIOS fan profile"
      description="The only fan setting this server has. It applies at the next reboot, and Moon-Pie never reboots by itself."
      actions={<Button size="sm" icon={<RefreshCw size={13} />} data-testid="thermal-bios-refresh" disabled={!!adminOnly || !usable} title={adminOnly || 'Ask the helper to read the BIOS setting again'} loading={busy === 'bios-refresh'} onClick={onRefresh}>Read again</Button>}
    >
      {b.note && <p className="set-note">{b.note}</p>}
      <dl className="th-facts th-facts--bios" data-testid="thermal-bios">
        <div><dt>Current</dt><dd data-testid="thermal-bios-current">{biosLabel(b.current)}</dd></div>
        <div><dt>Pending (next reboot)</dt><dd data-testid="thermal-bios-pending">{b.pending ? <Badge tone="gold">{biosLabel(b.pending)}</Badge> : 'Nothing pending'}</dd></div>
        <div><dt>Read</dt><dd className="mp-num">{b.read_at ? formatRelativeTime(b.read_at * 1000) : 'never'}</dd></div>
      </dl>
      <div className="th-bios-row">
        <Select<BiosThermalValue>
          aria-label="BIOS fan profile to stage" data-testid="thermal-bios-select" value={choice} disabled={!!adminOnly || !usable}
          options={allowed.map((v) => ({ value: v, label: `${BIOS_THERMAL_LABELS[v]}${v === b.current ? ' (current)' : ''}` }))} onChange={setChoice}
        />
        <Button data-testid="thermal-bios-stage" disabled={!!adminOnly || !usable || choice === target} title={adminOnly || (choice === target ? 'Already current or pending' : 'Stage this value for the next reboot')} onClick={() => setStaging(choice)}>
          Stage for next reboot
        </Button>
        <SettingTip path="ui.thermal.bios_stage" label="Stage a BIOS fan profile" chip={false} />
        {b.pending && (
          <Button variant="ghost" icon={<Undo2 size={13} />} data-testid="thermal-bios-withdraw" disabled={!!adminOnly} title={adminOnly || 'Keep the current BIOS fan profile'} loading={busy === 'bios-withdraw'} onClick={onWithdraw}>Withdraw</Button>
        )}
      </div>
      {b.pending && (
        canOfferReboot(status) ? (
          <div className="th-reboot">
            <p>A change is pending. You can reboot now to apply it, or let it wait for the next reboot.</p>
            <Button variant="danger" icon={<Power size={14} />} data-testid="thermal-reboot" disabled={!!adminOnly} title={adminOnly || 'Restart the machine (typed confirmation)'} onClick={() => setRebooting(true)}>Reboot now</Button>
            <SettingTip path="ui.thermal.reboot" label="Reboot now" chip={false} />
          </div>
        ) : (
          <p className="set-note" data-testid="thermal-reboot-off">It applies the next time the machine restarts. Moon-Pie does not reboot it{!b.allow_reboot ? '; rebooting from here is off in the settings' : !b.helper_allows_reboot ? '; the helper was not started with --allow-reboot' : ''}.</p>
        )
      )}
      <StageDialog value={staging} current={b.current} onClose={() => setStaging(null)} onConfirm={onStage} />
      <RebootDialog open={rebooting} onClose={() => setRebooting(false)} onConfirm={onReboot} pending={b.pending} />
    </SetCard>
  );
}

/* ---------------- the whole view ---------------- */

export interface ThermalViewProps extends ProfileActions, BiosActions {
  status: ThermalStatus;
  adminOnly: string | false;
  busy: string | null;
}

export function ThermalView({ status, adminOnly, busy, onUse, onClear, ...bios }: ThermalViewProps) {
  const problem = helperProblem(status);
  return (
    <>
      {problem && <Callout tone={problem.tone} title={problem.title}><span data-testid="thermal-helper-problem" data-status={status.helper.status}>{problem.text}</span></Callout>}
      <SetCard icon={<Thermometer size={18} />} title="What this server can and cannot do" description="An HPE ML350 Gen9 with passively cooled GPUs: the cards rely entirely on the chassis fans.">
        <CanCannot />
      </SetCard>
      <ProfileCard status={status} adminOnly={adminOnly} busy={busy} onUse={onUse} onClear={onClear} />
      {status.gpus.length > 0 && <LiveCard status={status} />}
      <SetCard icon={<Fan size={18} />} title="Fans and board temperatures" description="What iLO reports. The fans follow the CPUs and the board, not the GPUs.">
        <div className="th-two">
          <FanList fans={status.fans} />
          <BmcTemps temps={status.bmc_temps} />
        </div>
      </SetCard>
      <BiosCard status={status} adminOnly={adminOnly} busy={busy} {...bios} />
      {status.actions.length > 0 && (
        <SetCard icon={<Cpu size={18} />} title="What the governor did" description="Power limit changes, profile switches and BIOS actions, newest first. The Monitor shows the same.">
          <ThermalTimeline actions={status.actions} limit={10} />
        </SetCard>
      )}
    </>
  );
}

/* ---------------- config ---------------- */

const GENERAL = ['enabled', 'profile'] as const;
const USED = [...GENERAL, 'profiles', 'quiet_hours', 'governor', 'pool', 'bios', 'helper'];

function ThermalSettings() {
  const draft = useSettingsDraft();
  const rest = useRestKeys(['thermal'], USED);
  useEffect(() => {
    if (draft.saved) invalidateQueries(THERMAL_KEY);
  }, [draft.saved]);
  if (draft.error && !draft.draft) return <Callout tone="danger" title="The thermal settings did not load">{draft.error.message}</Callout>;
  if (!draft.draft || !draft.schema) return <Skeleton height={220} radius={20} />;
  if (!schemaAt(draft.schema, ['thermal'])) return <p className="set-note" data-testid="thermal-no-schema">This server's settings have no <code>thermal</code> section.</p>;
  return (
    <>
      <SetCard icon={<SlidersHorizontal size={18} />} title="Profile setting" description="The master switch and the profile used outside quiet hours. Saved with the bar at the bottom.">
        <SchemaFields path={['thermal']} only={GENERAL} />
      </SetCard>
      <SetCard icon={<Gauge size={18} />} title="Profiles" description="Power cap, target temperatures and batch hold of each profile. The helper clamps them to its own limits.">
        <SchemaFields path={['thermal', 'profiles']} only={THERMAL_PROFILES} />
      </SetCard>
      <SetCard icon={<Moon size={18} />} title="Quiet hours" description="A daily window that switches to a quieter profile.">
        <SchemaFields path={['thermal', 'quiet_hours']} />
      </SetCard>
      <SetCard icon={<Zap size={18} />} title="Governor" description="How the helper moves the power limits. The defaults suit this machine.">
        <SchemaFields path={['thermal', 'governor']} />
      </SetCard>
      <SetCard icon={<Cpu size={18} />} title="GPU pool" description="How temperatures steer which GPU gets work.">
        <SchemaFields path={['thermal', 'pool']} />
      </SetCard>
      <details className="th-advanced" data-testid="thermal-advanced">
        <summary>Advanced: reboot permission and where the helper is</summary>
        <div className="set-stack">
          <SetCard icon={<Power size={18} />} title="Reboot from the app" tone="warn" description={'Off by default. Both this and the helper\'s --allow-reboot are needed before "Reboot now" appears.'}>
            <SchemaFields path={['thermal', 'bios']} />
          </SetCard>
          <SetCard icon={<Settings2 size={18} />} title="Helper" description="Where the root helper and the sensors file are. Change only if you installed them elsewhere.">
            <SchemaFields path={['thermal', 'helper']} />
            {rest.length > 0 && <SchemaFields path={['thermal']} only={rest} />}
          </SetCard>
        </div>
      </details>
    </>
  );
}

/* ---------------- section ---------------- */

export default function ThermalSection() {
  const toast = useToast();
  const { has } = useAuth();
  const admin = has('admin');
  const adminOnly = useAdminOnly();
  const q = useThermalStatus();
  const [busy, setBusy] = useState<string | null>(null);
  const status = q.data;

  if (q.error && !status) {
    const missing = q.error instanceof ApiError && q.error.status === 404;
    return (
      <EmptyState
        illustration={<ErrorCrumbs />} title={missing ? 'This server has no thermal control yet' : 'Thermals did not load'}
        description={missing ? 'It has no /api/thermal routes. Update Moon-Pie to use profiles, quiet hours and the governor.' : q.error.message}
        action={missing ? undefined : <Button onClick={() => void q.refetch()}>Try again</Button>}
      />
    );
  }
  if (!status) return <div className="set-stack"><Skeleton height={140} radius={20} /><Skeleton height={320} radius={20} /></div>;

  /** Run a call that answers with a fresh status; false when it was refused. */
  const act = async (key: string, fn: () => Promise<ThermalStatus | unknown>, ok?: [string, string?]): Promise<boolean> => {
    setBusy(key);
    try {
      const next = await fn();
      if (next && typeof next === 'object' && 'gpus' in next) setQueryData(THERMAL_KEY, next as ThermalStatus);
      else invalidateQueries(THERMAL_KEY);
      if (ok) toast.ok(...ok);
      return true;
    } catch (e) {
      toast.error('Refused', said(e, 'Try again.'));
      return false;
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="set-stack th" data-testid="thermal-section">
      <ReadOnlyNote />
      <ThermalView
        status={status} adminOnly={adminOnly} busy={busy}
        onUse={(profile, choice) => void act(`use:${profile}`, () => api.thermal.override(overrideBody(profile, choice)), [`${PROFILE_WORDS[profile].label} profile in use`, OVERRIDE_CHOICES.find((o) => o.value === choice)?.label])}
        onClear={() => void act('clear', () => api.thermal.override(overrideBody(null, '60')), ['Override cleared', 'Back to the setting and quiet hours.'])}
        onRefresh={() => void act('bios-refresh', () => api.thermal.biosRefresh())}
        onStage={(v) => act('bios-stage', () => api.thermal.biosStage(v), [`${BIOS_THERMAL_LABELS[v]} staged`, 'It applies at the next reboot.'])}
        onWithdraw={() => void act('bios-withdraw', () => api.thermal.biosWithdraw(), ['Staged change withdrawn'])}
        onReboot={(phrase) => act('reboot', () => api.thermal.reboot(phrase), ['Reboot requested', 'The server restarts in a moment.'])}
      />
      {admin ? <ThermalSettings /> : (
        <SetCard icon={<SlidersHorizontal size={18} />} title="Thermal settings" description="The values in use right now.">
          <dl className="set-facts" data-testid="thermal-readonly-facts">
            <div><dt>Thermal control</dt><dd>{status.enabled ? 'On' : 'Off'}</dd></div>
            <div><dt>Profile setting</dt><dd>{PROFILE_WORDS[status.profile.setting].label}</dd></div>
            <div><dt>Quiet hours</dt><dd>{status.quiet_hours.enabled ? `${status.quiet_hours.start} to ${status.quiet_hours.end}` : 'Off'}</dd></div>
            <div><dt>Governor</dt><dd>{status.governor.enabled ? 'On' : 'Off'}</dd></div>
          </dl>
        </SetCard>
      )}
    </div>
  );
}

import { CalendarClock, CalendarDays, CalendarOff, CalendarRange, CircleAlert, CircleCheck, Clock, FolderOpen, History, KeyRound, Layers, Lock, Mic, Star } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { Badge, Callout, Input, Segmented, Select, Slider, Switch, formatBytes, formatRelativeTime } from '@moonpie/ui';
import type { BackupEstimate, BackupFrequency, BackupsConfig, StoredBackupList } from '@moonpie/shared';
import { SettingLabel } from '../../../../components/SettingHelp';
import { useSettingsDraft } from '../../draft';
import { SetCard } from '../../shared';
import { WEEKDAYS, hourLabel, keepFootprint, scheduleSentence, upcomingRuns, withDefaults } from './logic';

const FREQUENCIES: { value: BackupFrequency; label: string; icon: ReactNode; title: string }[] = [
  { value: 'off', label: 'Off', icon: <CalendarOff size={14} aria-hidden />, title: 'No backups by themselves' },
  { value: 'daily', label: 'Daily', icon: <CalendarDays size={14} aria-hidden />, title: 'One backup every day' },
  { value: 'weekly', label: 'Weekly', icon: <CalendarRange size={14} aria-hidden />, title: 'One backup every week' },
];
const HOURS = Array.from({ length: 24 }, (_, h) => ({ value: String(h), label: `${String(h).padStart(2, '0')}:00 (${hourLabel(h)})` }));

/** A size beside a switch: "about 21.7 MB, 12 voices". */
function SizeChip({ bytes, extra }: { bytes: number | undefined; extra?: string }) {
  if (bytes === undefined) return null;
  return <Badge size="sm" tone="neutral" outline>{`≈ ${formatBytes(bytes)}${extra ? ` · ${extra}` : ''}`}</Badge>;
}

/** `age1…` public keys, typed as one line (spaces or commas between them); stored in the draft when the field is left. */
function RecipientsField({ value, problem, onChange }: { value: readonly string[]; problem: string | undefined; onChange: (next: string[]) => void }) {
  const joined = value.join(' ');
  const [text, setText] = useState(joined);
  useEffect(() => setText(joined), [joined]);
  const commit = () => {
    const next = text.split(/[\s,]+/).map((part) => part.trim()).filter(Boolean);
    if (next.join(' ') !== joined) onChange(next);
  };
  return (
    <label className="bk-field bk-field--wide">
      <span className="bk-field__label"><Lock size={13} aria-hidden /> <SettingLabel path="backups.encrypt_to" label="Encrypt to (age public keys)" /></span>
      <Input
        value={text} placeholder="age1… (empty: archives are not encrypted)" invalid={!!problem} spellCheck={false} aria-label="Encrypt backups to these age public keys"
        data-testid="backup-encrypt-to" onChange={(e) => setText(e.target.value)} onBlur={commit}
      />
      <span className="bk-hint">
        {problem ?? (value.length
          ? `Every archive is encrypted to ${value.length === 1 ? 'this key' : `these ${value.length} keys`}: the server cannot read them back. Keep the private key off this machine.`
          : 'Public keys only (from age-keygen). The private key stays with you, never on the server.')}
      </span>
    </label>
  );
}

/**
 * The `backups` section of the config, drawn by hand: how often, when, how many to keep, where, and what goes in.
 * Edits go into the settings draft, so the save bar saves them (and asks first before the master key is turned on).
 */
export function BackupScheduleCard({ estimate, status, nowMs }: { estimate: BackupEstimate | undefined; status: StoredBackupList | undefined; nowMs: number }) {
  const d = useSettingsDraft();
  if (!d.enabled || !d.draft) return null;
  const c: BackupsConfig = withDefaults(d.get(['backups']));
  const set = <K extends keyof BackupsConfig>(key: K, value: BackupsConfig[K]) => d.set(['backups', key], value);
  const runs = upcomingRuns(c, nowMs, 3);
  const last = status?.schedule.last ?? null;
  const newest = status?.backups.find((b) => b.scheduled) ?? status?.backups[0];
  const dirProblem = d.problemAt(['backups', 'dir']);
  const on = c.schedule !== 'off';

  return (
    <SetCard
      id="backup-schedule"
      icon={<CalendarClock size={18} />}
      title={<SettingLabel path="backups.schedule" label="Backup schedule" />}
      description="Let the server write a backup by itself and keep the newest few in its backup folder. Save with the bar at the bottom."
      actions={<Badge tone={on ? 'ok' : 'neutral'} dot pulse={on} data-testid="backup-schedule-state">{on ? (c.schedule === 'daily' ? 'Daily' : 'Weekly') : 'Off'}</Badge>}
    >
      <div className="bk-sched">
        <div className="bk-sched__row">
          <Segmented<BackupFrequency>
            aria-label="How often"
            value={c.schedule}
            onChange={(v) => set('schedule', v)}
            options={FREQUENCIES.map((f) => ({ value: f.value, label: f.label, icon: f.icon, title: f.title }))}
          />
          <p className="bk-sched__sentence" data-testid="backup-schedule-sentence"><Clock size={14} aria-hidden /> {scheduleSentence(c)}</p>
        </div>

        {on && (
          <>
            <div className="bk-sched__grid">
              <label className="bk-field">
                <span className="bk-field__label"><Clock size={13} aria-hidden /> <SettingLabel path="backups.hour" label="At" /></span>
                <Select aria-label="Hour of the backup" value={String(c.hour)} onChange={(v) => set('hour', Number(v))} options={HOURS} />
              </label>
              {c.schedule === 'weekly' && (
                <div className="bk-field">
                  <span className="bk-field__label"><CalendarRange size={13} aria-hidden /> <SettingLabel path="backups.weekday" label="On" /></span>
                  <div className="bk-days" role="radiogroup" aria-label="Day of the week">
                    {WEEKDAYS.map((day, i) => (
                      <button
                        key={day} type="button" role="radio" aria-checked={c.weekday === i} title={day}
                        className={`bk-day${c.weekday === i ? ' bk-day--on' : ''}`} onClick={() => set('weekday', i)}
                      >
                        {day.slice(0, 2)}
                      </button>
                    ))}
                  </div>
                </div>
              )}
              <div className="bk-field bk-field--wide">
                <span className="bk-field__label"><Layers size={13} aria-hidden /> <SettingLabel path="backups.keep" label="Keep" /></span>
                <Slider value={c.keep} onChange={(v) => set('keep', v)} min={1} max={60} format={(v) => `${v} backup${v === 1 ? '' : 's'}`} aria-label="Scheduled backups to keep" />
                {newest && (
                  <span className="bk-hint">
                    At about {formatBytes(newest.bytes)} each, {c.keep} take about <strong>{formatBytes(keepFootprint(newest.bytes, c.keep))}</strong>
                    {status?.free_bytes ? ` of ${formatBytes(status.free_bytes)} free` : ''}. Backups made by hand are never deleted by this.
                  </span>
                )}
              </div>
            </div>

            {runs.length > 0 && (
              <ol className="bk-runs" aria-label="Next scheduled backups" data-testid="backup-next-runs">
                {runs.map((at, i) => (
                  <li key={at} className={`bk-run${i === 0 ? ' bk-run--next' : ''}`}>
                    <CalendarDays size={14} aria-hidden />
                    <span>{new Date(at).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' })}</span>
                    <small>{new Date(at).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}</small>
                  </li>
                ))}
              </ol>
            )}
          </>
        )}

        <label className="bk-field bk-field--wide">
          <span className="bk-field__label"><FolderOpen size={13} aria-hidden /> <SettingLabel path="backups.dir" label="Backup folder" /></span>
          <Input
            value={c.dir ?? ''} placeholder={status?.dir ?? 'backups/ in the data directory'} invalid={!!dirProblem} spellCheck={false} aria-label="Backup folder"
            onChange={(e) => set('dir', e.target.value.trim() ? e.target.value : null)}
          />
          <span className="bk-hint">{dirProblem ?? 'Empty keeps them in the data directory. A folder on another disk survives a disk failure.'}</span>
        </label>

        <RecipientsField value={c.encrypt_to} problem={d.problemAt(['backups', 'encrypt_to'])} onChange={(next) => set('encrypt_to', next)} />

        <fieldset className="set-group">
          <legend>Also put in scheduled backups</legend>
          <div className="set-optlist">
            <Switch checked={c.include_voices} onChange={(v) => set('include_voices', v)} data-testid="schedule-opt-voices"
              label={<span className="bk-optlabel"><Mic size={14} aria-hidden /> <SettingLabel path="backups.include_voices" label="Voice library" /> <SizeChip bytes={estimate?.voices.bytes} extra={estimate ? `${estimate.voices.voices} voices` : undefined} /></span>}
              description="Cloned voices and blends. Small, and hard to make again."
            />
            <Switch checked={c.include_favourites} onChange={(v) => set('include_favourites', v)} data-testid="schedule-opt-favourites"
              label={<span className="bk-optlabel"><Star size={14} aria-hidden /> <SettingLabel path="backups.include_favourites" label="Starred results" /> <SizeChip bytes={estimate?.favourites.bytes} extra={estimate ? `${estimate.favourites.results} starred` : undefined} /></span>}
              description="The files of images, songs, sounds, videos and 3D models someone starred. Nothing else from the studio."
            />
            <Switch checked={c.include_metrics} onChange={(v) => set('include_metrics', v)}
              label={<span className="bk-optlabel"><History size={14} aria-hidden /> <SettingLabel path="backups.include_metrics" label="Monitor history" /> <SizeChip bytes={estimate?.metrics.bytes} /></span>}
              description="The charts of the Monitor page."
            />
            <Switch checked={c.include_projects} onChange={(v) => set('include_projects', v)}
              label={<span className="bk-optlabel"><Layers size={14} aria-hidden /> <SettingLabel path="backups.include_projects" label="Agent projects" /> <SizeChip bytes={estimate?.projects.bytes} /></span>}
              description="Workspaces, transcripts, memory and skills. Often the largest part, once per kept backup."
            />
            <Switch checked={c.include_secrets} onChange={(v) => set('include_secrets', v)}
              label={<span className="bk-optlabel"><KeyRound size={14} aria-hidden /> <SettingLabel path="backups.include_secrets" label="Master key" /></span>}
              description="Lets a restore on another machine open two-factor secrets and MCP credentials. Every archive in the folder can then unlock them."
            />
          </div>
        </fieldset>
        {c.include_secrets && <Callout tone="warn" icon={<KeyRound size={17} aria-hidden />} title="Every scheduled backup will hold the master key">Keep the backup folder as private as the server itself.</Callout>}

        {last && (
          <div className={`bk-last${last.ok ? '' : ' bk-last--bad'}`} data-testid="backup-last-run">
            {last.ok ? <CircleCheck size={16} aria-hidden /> : <CircleAlert size={16} aria-hidden />}
            <span>
              Last {last.scheduled ? 'scheduled' : 'manual'} backup {formatRelativeTime(last.at * 1000)}: {last.ok ? <code>{last.name}</code> : <>failed. {last.error}</>}
            </span>
          </div>
        )}
      </div>
    </SetCard>
  );
}

/**
 * Daily Slice (`/workflows/daily-slice`, docs/DAILY-SLICE.md): choose a time, the days, the sections and the format;
 * the server makes the briefing and sends it to your linked chats. Every briefing stays here to play again.
 * `?edition=<id>` (the link in the chat message) opens that briefing.
 */
import { useEffect, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import clsx from 'clsx';
import { AlertTriangle, CheckCircle2, Info, Play, Sunrise, Trash2 } from 'lucide-react';
import { Badge, Button, Callout, Checkbox, EmptyState, Field, IconButton, Input, Segmented, Select, Skeleton, Switch, useConfirm, useToast } from '@moonpie/ui';
import { SLICE_SECTIONS, SLICE_SECTION_LABELS } from '@moonpie/shared';
import type { SliceEdition, SliceFormat, SliceInfo, SliceLine, SliceSettings } from '@moonpie/shared';
import { ApiError, invalidateQueries, useQuery } from '../../../api';
import { Page } from '../../../components/Page';
import { usePlayable } from '../radio-slice-media';
import { DAY_LABELS, DAY_ORDER, daysWords, editionStatus, sliceApi, whenText } from './api';
import './slice.css';

const KEYS = { info: 'slice-info', preview: 'slice-preview', editions: 'slice-editions' } as const;
const message = (error: unknown): string => (error instanceof ApiError || error instanceof Error ? error.message : 'Something went wrong');
const LEVEL_ICON = { warn: AlertTriangle, good: CheckCircle2, info: Info } as const;

function Lines({ lines }: { lines: readonly SliceLine[] }) {
  if (lines.length === 0) return <p className="slc-hint">A quiet night: nothing to report.</p>;
  return (
    <ul className="slc-lines">
      {lines.map((line) => {
        const Icon = LEVEL_ICON[line.level];
        return (
          <li key={line.section} className={clsx('slc-line', `slc-line--${line.level}`)}>
            <Icon size={16} className="slc-line__icon" aria-hidden />
            <div>
              <span className="slc-line__section">{SLICE_SECTION_LABELS[line.section].title}</span>
              <p>{line.text}{line.link && <> <Link className="slc-link" to={line.link}>Open</Link></>}</p>
            </div>
          </li>
        );
      })}
    </ul>
  );
}

function SettingsCard({ info, onSaved }: { info: SliceInfo; onSaved: () => void }) {
  const toast = useToast();
  const [draft, setDraft] = useState<SliceSettings>(info.settings);
  const [busy, setBusy] = useState(false);
  useEffect(() => setDraft(info.settings), [info.settings]);
  const dirty = JSON.stringify(draft) !== JSON.stringify(info.settings);
  const set = <K extends keyof SliceSettings>(key: K, value: SliceSettings[K]): void => setDraft((d) => ({ ...d, [key]: value }));
  const toggleDay = (day: number): void => set('days', draft.days.includes(day) ? draft.days.filter((d) => d !== day) : [...draft.days, day].sort((a, b) => a - b));
  const voices = info.voices.some((v) => v.id === draft.voice) ? info.voices : [{ id: draft.voice, name: draft.voice }, ...info.voices];
  const formats: { value: SliceFormat; label: string; disabled?: boolean }[] = [
    { value: 'voice', label: 'Voice note', disabled: !info.can_speak },
    { value: 'video', label: 'Video', disabled: !info.can_video },
    { value: 'text', label: 'Text only' },
  ];

  const save = async (patch?: Partial<SliceSettings>): Promise<void> => {
    setBusy(true);
    try {
      await sliceApi.save({ ...draft, ...patch });
      invalidateQueries((key) => key.includes('slice-'));
      onSaved();
      toast.ok('Saved');
    } catch (error) {
      toast.error('Could not save', message(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="slc-card" aria-labelledby="slc-settings">
      <header className="slc-card__head">
        <h2 id="slc-settings">Your briefing</h2>
        <Switch checked={draft.enabled} onChange={(v) => { set('enabled', v); void save({ enabled: v }); }} label={draft.enabled ? 'On' : 'Off'} aria-label="Send the briefing on schedule" />
      </header>
      <p className="slc-next" data-testid="slice-next">
        {info.next_at ? <>Next: <strong>{whenText(info.next_at, draft.timezone || info.server_timezone)}</strong></> : 'Off: nothing is sent until you turn it on.'}
      </p>

      <div className="slc-grid">
        <Field label="Time"><Input type="time" value={draft.time} onChange={(e) => set('time', e.target.value)} data-testid="slice-time" /></Field>
        <Field label="Time zone" hint={`Empty: the server's (${info.server_timezone}).`}><Input value={draft.timezone} placeholder={info.server_timezone} onChange={(e) => set('timezone', e.target.value.trim())} /></Field>
      </div>
      <Field label={`Days (${daysWords(draft.days)})`}>
        <div className="slc-days" role="group" aria-label="Days of the week">
          {DAY_ORDER.map((day) => (
            <button key={day} type="button" className={clsx('slc-day', draft.days.includes(day) && 'is-on')} aria-pressed={draft.days.includes(day)} onClick={() => toggleDay(day)} data-testid={`slice-day-${day}`}>{DAY_LABELS[day]}</button>
          ))}
        </div>
      </Field>

      <Field label="What it covers">
        <div className="slc-sections">
          {SLICE_SECTIONS.map((section) => {
            const allowed = info.sections[section];
            return (
              <div key={section} className="slc-section">
                <Checkbox checked={draft.sections[section] && allowed} disabled={!allowed} onChange={(v) => set('sections', { ...draft.sections, [section]: v })} label={SLICE_SECTION_LABELS[section].title} data-testid={`slice-section-${section}`} />
                <span>{allowed ? SLICE_SECTION_LABELS[section].about : `Your account cannot see this (needs the ${SLICE_SECTION_LABELS[section].scope} scope).`}</span>
              </div>
            );
          })}
        </div>
      </Field>

      <Field label="Send as" hint={draft.format === 'video' ? 'A talking video from the Avatar studio. It starts rendering ahead of time at low priority; if it is late, the voice note goes out and the video appears here.' : !info.can_speak ? 'The voice model is not available for your account, so the briefing is text.' : undefined}>
        <Segmented value={draft.format} onChange={(v) => set('format', v)} options={formats} />
      </Field>
      {!info.can_video && info.video_why_not && draft.format !== 'video' && <p className="slc-hint">Video: {info.video_why_not}</p>}
      {draft.format === 'video' && (
        <Field label="Presented by" error={info.avatar_profiles.length === 0 ? 'Make a profile in the Avatar studio first.' : undefined}>
          <Select value={draft.avatar_profile ?? ''} onChange={(v) => set('avatar_profile', v || null)} options={[{ value: '', label: 'Choose a profile…' }, ...info.avatar_profiles.map((p) => ({ value: p.id, label: p.name }))]} />
        </Field>
      )}
      {draft.format !== 'text' && (
        <div className="slc-grid">
          <Field label="Host's name"><Input value={draft.host_name} maxLength={40} onChange={(e) => set('host_name', e.target.value)} /></Field>
          <Field label="Voice"><Select value={draft.voice} onChange={(v) => set('voice', v)} options={voices.map((v) => ({ value: v.id, label: v.name }))} /></Field>
        </div>
      )}

      <Switch checked={draft.deliver_chat} onChange={(v) => set('deliver_chat', v)} label="Send to my linked chats" description={info.linked_chats > 0 ? `${info.linked_chats} linked chat${info.linked_chats === 1 ? '' : 's'} with notifications on.` : <>No chat is linked yet. Link Telegram, Discord, Slack or Matrix under <Link className="slc-link" to="/settings/channels">Settings → Channels</Link>; until then the briefing waits here.</>} />
      <Switch checked={draft.deliver_email} onChange={(v) => set('deliver_email', v)} label="Email me the text too" description={info.email_ready ? 'To your verified address.' : 'Needs outgoing mail on this server and a verified address on your account.'} />

      <div className="slc-card__foot">
        <Button variant="primary" loading={busy} disabled={!dirty} onClick={() => void save()} data-testid="slice-save">Save</Button>
        {dirty && <Button variant="ghost" onClick={() => setDraft(info.settings)}>Discard</Button>}
      </div>
    </section>
  );
}

/** The briefing's video when there is one, else its voice note. */
function Recording({ edition }: { edition: SliceEdition }) {
  const src = usePlayable(edition.video_url ?? edition.audio_url);
  if (!src) return null;
  return edition.video_url ? <video className="slc-video" src={src} controls playsInline preload="metadata" /> : <audio className="slc-audio" src={src} controls preload="none" data-testid="slice-audio" />;
}

function EditionCard({ edition, open, timeZone, onToggle, onDeleted }: { edition: SliceEdition; open: boolean; timeZone: string; onToggle: () => void; onDeleted: () => void }) {
  const confirm = useConfirm();
  const toast = useToast();
  const status = editionStatus(edition);
  const remove = async (): Promise<void> => {
    if (!(await confirm({ title: 'Delete this briefing?', description: 'Its recording goes with it.', confirmLabel: 'Delete', danger: true }))) return;
    try {
      await sliceApi.remove(edition.id);
      onDeleted();
    } catch (error) {
      toast.error('Could not delete the briefing', message(error));
    }
  };
  return (
    <li className={clsx('slc-edition', open && 'is-open')} id={edition.id} data-testid="slice-edition">
      <div className="slc-edition__head">
        <button type="button" className="slc-edition__toggle" onClick={onToggle} aria-expanded={open}>
          <span className="slc-edition__when">{whenText(edition.deliver_at, timeZone)}</span>
          <span className="slc-edition__headline">{edition.status === 'preparing' ? 'Gathering what happened and recording…' : edition.headline}</span>
        </button>
        <Badge size="sm" tone={status.tone} pulse={edition.status === 'preparing'} dot={edition.status === 'preparing'}>{status.label}</Badge>
        {edition.reason === 'manual' && <Badge size="sm" outline>made by hand</Badge>}
        <IconButton label="Delete this briefing" variant="ghost" size="sm" disabled={edition.status === 'preparing'} onClick={() => void remove()}><Trash2 size={14} /></IconButton>
      </div>
      {open && edition.status !== 'preparing' && (
        <div className="slc-edition__body">
          <Recording edition={edition} />
          {edition.video_state === 'rendering' && <p className="slc-hint">The video is still rendering at low priority; it appears here when it is done.</p>}
          {edition.error && <Callout tone={edition.status === 'failed' ? 'danger' : 'warn'} title={edition.status === 'failed' ? 'This briefing could not be made' : 'Note'}>{edition.error}</Callout>}
          <Lines lines={edition.lines} />
          {edition.script && (
            <details className="slc-script">
              <summary>What {edition.host_name} said</summary>
              <p>{edition.script}</p>
            </details>
          )}
          {Object.keys(edition.delivery).length > 0 && <p className="slc-hint">{Object.entries(edition.delivery).map(([channel, result]) => `${channel}: ${result}`).join(' · ')}</p>}
        </div>
      )}
    </li>
  );
}

export default function DailySlicePage() {
  const toast = useToast();
  const [params, setParams] = useSearchParams();
  const info = useQuery(KEYS.info, (signal) => sliceApi.info(signal));
  const on = info.data?.enabled === true;
  const preview = useQuery(KEYS.preview, (signal) => sliceApi.preview(signal), { enabled: on });
  const editions = useQuery(KEYS.editions, (signal) => sliceApi.editions(signal), { enabled: on });
  const [running, setRunning] = useState(false);
  const wanted = params.get('edition');
  const [openId, setOpenId] = useState<string | null>(wanted);

  const list = useMemo(() => editions.data ?? [], [editions.data]);
  const pending = list.some((edition) => edition.status === 'preparing' || edition.video_state === 'rendering');
  // While one is being made, look again every two seconds.
  useEffect(() => {
    if (!pending) return undefined;
    const timer = setInterval(() => invalidateQueries(KEYS.editions), 2000);
    return () => clearInterval(timer);
  }, [pending]);
  useEffect(() => {
    if (wanted) document.getElementById(wanted)?.scrollIntoView({ block: 'center' });
  }, [wanted, list.length]);
  // Open the newest one by default.
  const shown = openId ?? list[0]?.id ?? null;

  const run = async (send: boolean): Promise<void> => {
    setRunning(true);
    try {
      const made = await sliceApi.run(send);
      setOpenId(made.id);
      invalidateQueries(KEYS.editions);
    } catch (error) {
      toast.error('Could not make a briefing', message(error));
    } finally {
      setRunning(false);
    }
  };

  const zone = info.data ? info.data.settings.timezone || info.data.server_timezone : '';
  return (
    <Page title="Daily Slice" icon={<Sunrise size={20} />} description="A short briefing about your own server, at a time you choose: agent runs, finished jobs, new results, server health and what is scheduled today." width="wide"
      actions={on ? (
        <>
          <Button icon={<Play size={15} />} loading={running} disabled={pending} onClick={() => void run(false)} data-testid="slice-run">Make one now</Button>
          <Button variant="primary" loading={running} disabled={pending} onClick={() => void run(true)} data-testid="slice-run-send">Make and send</Button>
        </>
      ) : undefined}>
      {info.loading && !info.data ? <Skeleton height={320} radius={18} /> : info.error ? (
        <Callout tone="danger" title="Daily Slice could not be loaded">{message(info.error)}</Callout>
      ) : !info.data?.enabled ? (
        <EmptyState icon={<Sunrise size={28} />} title="Daily Slice is turned off" description="The owner can turn it on under Settings → Agents → Daily Slice." />
      ) : (
        <div className="slc-layout">
          <SettingsCard info={info.data} onSaved={() => undefined} />
          <div className="slc-main">
            <section className="slc-card" aria-labelledby="slc-preview">
              <header className="slc-card__head">
                <h2 id="slc-preview">If it went out now</h2>
                {preview.data && <span className="slc-hint">since {whenText(preview.data.window_from, zone)}</span>}
              </header>
              {preview.loading && !preview.data ? <Skeleton height={120} radius={12} /> : preview.data ? <div data-testid="slice-preview"><Lines lines={preview.data.lines} /></div> : <p className="slc-hint">{message(preview.error)}</p>}
            </section>
            <section className="slc-card" aria-labelledby="slc-editions">
              <header className="slc-card__head"><h2 id="slc-editions">Briefings</h2></header>
              {editions.loading && !editions.data ? <Skeleton height={120} radius={12} /> : list.length === 0 ? (
                <EmptyState compact icon={<Sunrise size={24} />} title="No briefing yet" description="The first one arrives at the time you set, or make one now." />
              ) : (
                <ul className="slc-editions">
                  {list.map((edition) => (
                    <EditionCard key={edition.id} edition={edition} open={shown === edition.id} timeZone={zone} onToggle={() => { setOpenId(shown === edition.id ? '' : edition.id); if (wanted) setParams({}, { replace: true }); }} onDeleted={() => invalidateQueries(KEYS.editions)} />
                  ))}
                </ul>
              )}
            </section>
          </div>
        </div>
      )}
    </Page>
  );
}

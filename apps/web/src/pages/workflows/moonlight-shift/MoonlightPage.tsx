/**
 * Moonlight Shift (`/workflows/moonlight-shift`, docs/MOONLIGHT.md): tonight's wish list on the left, this morning's
 * breakfast tray on the right. The owner also sets the night window and its budgets here.
 */
import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router';
import { Check, Moon, Play, Settings2, Sparkles, Square, Star, Trash2, X } from 'lucide-react';
import { aboutGpuTime, formatGpuTime } from '@moonpie/shared';
import type { MoonlightConfig, MoonlightStatus, TrayItem, TrayNight, Wish, WishEstimate } from '@moonpie/shared';
import { Badge, Button, Callout, Dialog, EmptyState, Field, Input, Select, Skeleton, Switch, useConfirm, useToast } from '@moonpie/ui';
import { useQuery } from '../../../api';
import { Page } from '../../../components/Page';
import { errorText } from '../../studio/util';
import { JobTile } from '../recipes/JobTile';
import { moonlightApi } from './api';
import './moonlight.css';
import '../recipes/recipes.css';

const SHIFT_TONE: Record<MoonlightStatus['shift']['state'], 'neutral' | 'ok' | 'warn' | 'info' | 'accent'> = { off: 'neutral', idle: 'neutral', working: 'accent', yielding: 'warn', quiet_hours: 'warn', budget_spent: 'info', finishing: 'info' };
const SHIFT_WORD: Record<MoonlightStatus['shift']['state'], string> = { off: 'Off', idle: 'Resting', working: 'Working', yielding: 'Paused for someone', quiet_hours: 'Quiet hours', budget_spent: 'Budget used', finishing: 'Finishing' };
const REQUEST_WORD: Record<string, string> = { text: 'in words', job: 'from a studio form', recipe: 'a recipe' };

export const kwhText = (kwh: number): string => (kwh < 0.05 ? 'under 0.1 kWh' : `about ${kwh < 10 ? kwh.toFixed(1) : Math.round(kwh)} kWh`);
export const nightTitle = (night: string): string => new Date(`${night}T12:00:00`).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });

function WishRow({ wish, onRemove }: { wish: Wish; onRemove: () => void }) {
  return (
    <li className={`mls-wish mls-wish--${wish.state}`} data-testid="wish">
      <div className="mls-wish__text">
        <strong>{wish.text}</strong>
        <span>{wish.note ? `${wish.note} · ` : ''}{wish.state === 'running' ? 'being made now' : REQUEST_WORD[wish.request.type]}{wish.source === 'chat' ? ' · texted to the bot' : wish.source === 'surprise' ? ' · a surprise' : ''}{wish.message ? ` · ${wish.message}` : ''}</span>
      </div>
      <span className="mls-wish__cost" title={`${wish.estimate.jobs} job${wish.estimate.jobs === 1 ? '' : 's'}${wish.estimate.basis === 'default' ? ', a rule of thumb: nothing of this kind was made here yet' : ', from this server\'s own past jobs'}`}>{formatGpuTime(wish.estimate.gpu_s)}</span>
      <Button size="sm" variant="ghost" icon={<X size={14} />} aria-label={`Remove the wish ${wish.text}`} onClick={onRemove} />
    </li>
  );
}

function SettingsDialog({ open, onClose, onSaved }: { open: boolean; onClose: () => void; onSaved: () => void }) {
  const toast = useToast();
  const loaded = useQuery('moonlight-settings', (signal) => moonlightApi.settings({ signal }), { enabled: open });
  const [draft, setDraft] = useState<MoonlightConfig | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (loaded.data) setDraft(loaded.data); }, [loaded.data]);
  const set = <K extends keyof MoonlightConfig>(key: K, value: MoonlightConfig[K]): void => setDraft((d) => (d ? { ...d, [key]: value } : d));
  const num = (key: 'max_gpu_hours' | 'max_jobs' | 'max_jobs_per_wish' | 'parallel' | 'expire_days' | 'picks_per_wish', label: string, hint: string, min: number, max: number, step = 1) => (
    <Field label={label} hint={hint}>
      <Input type="number" min={min} max={max} step={step} value={draft ? String(draft[key]) : ''} onChange={(e) => { const v = Number(e.target.value); if (Number.isFinite(v)) set(key, v); }} />
    </Field>
  );
  const save = (): void => {
    if (!draft) return;
    setBusy(true);
    moonlightApi.saveSettings(draft).then(() => { toast.toast({ tone: 'ok', title: 'Night shift saved' }); onSaved(); onClose(); }, (e: unknown) => toast.toast({ tone: 'danger', title: 'Could not save', description: errorText(e) })).finally(() => setBusy(false));
  };
  return (
    <Dialog open={open} onClose={onClose} width={640} title="Night shift" description="When the idle GPUs work, and how much a night may use. Night work is always batch class: a person's own request goes first."
      footer={<><Button variant="ghost" onClick={onClose}>Cancel</Button><Button variant="primary" loading={busy} disabled={!draft} onClick={save} data-testid="moonlight-save">Save</Button></>}>
      {!draft ? <Skeleton height={260} radius={12} /> : (
        <div className="mls-settings">
          <Switch checked={draft.enabled} onChange={(on) => set('enabled', on)} label="Work through the wish list at night" description="Off: wishes can still be left, nothing runs." />
          <div className="mls-settings__row">
            <Field label="Starts at"><Input type="time" value={draft.start} onChange={(e) => set('start', e.target.value)} /></Field>
            <Field label="Stops at" hint="Running jobs finish."><Input type="time" value={draft.end} onChange={(e) => set('end', e.target.value)} /></Field>
          </div>
          <div className="mls-settings__row">
            {num('max_gpu_hours', 'GPU hours per night', 'Summed over all cards.', 0.1, 96, 0.5)}
            {num('max_jobs', 'Jobs per night', 'All wishes together.', 1, 2000)}
          </div>
          <div className="mls-settings__row">
            {num('max_jobs_per_wish', 'Jobs per wish', '"200 ideas" is cut to this.', 1, 200)}
            {num('parallel', 'Jobs at once', 'More use more cards at a time.', 1, 8)}
          </div>
          <Switch checked={draft.yield_to_people} onChange={(on) => set('yield_to_people', on)} label="Stop for people" description="Start nothing new while someone has a job of their own waiting or running." />
          <Switch checked={draft.run_in_quiet_hours} onChange={(on) => set('run_in_quiet_hours', on)} label="Work during thermal quiet hours" description="Off: the shift waits while quiet hours are in force, so the fans stay quiet." />
          <Switch checked={draft.judge} onChange={(on) => set('judge', on)} label="Let the vision model mark top picks" description="Everything stays on the tray either way." />
          <Switch checked={draft.allow_surprise} onChange={(on) => set('allow_surprise', on)} label={'Allow "Surprise me"'} description="On a night with an empty list, new takes on a person's recent favourites, if they asked for it." />
          <Switch checked={draft.notify} onChange={(on) => set('notify', on)} label="Morning message" description="The top picks, sent to the linked chats of whoever left the wishes." />
          <div className="mls-settings__row">
            {num('picks_per_wish', 'Top picks per wish', '', 1, 10)}
            {num('expire_days', 'Delete what nobody kept after (days)', '0: never. Kept results are never deleted.', 0, 365)}
          </div>
        </div>
      )}
    </Dialog>
  );
}

function TrayCard({ item, onVerdict }: { item: TrayItem; onVerdict: (verdict: 'keep' | 'toss' | 'clear') => void }) {
  return (
    <li className={`mls-item${item.verdict === 'kept' ? ' is-kept' : ''}`} data-testid="tray-item" data-pick={item.top_pick || undefined}>
      <JobTile id={item.job_id} />
      {item.top_pick && <span className="mls-item__pick" title={item.pick_reason ?? 'The judge\'s pick'}><Star size={11} aria-hidden /> top pick</span>}
      <div className="mls-item__foot">
        <Link to={`/studio?job=${item.job_id}`} className="mls-item__title" title={item.pick_reason ? `${item.title} · ${item.pick_reason}` : item.title}>{item.title}</Link>
        <span className="mls-item__acts">
          <Button size="sm" variant={item.verdict === 'kept' ? 'primary' : 'ghost'} icon={<Check size={14} />} aria-label={`Keep ${item.title}`} aria-pressed={item.verdict === 'kept'} onClick={() => onVerdict(item.verdict === 'kept' ? 'clear' : 'keep')} data-testid="tray-keep" />
          <Button size="sm" variant="ghost" className="st-danger" icon={<Trash2 size={14} />} aria-label={`Toss ${item.title}`} onClick={() => onVerdict('toss')} data-testid="tray-toss" />
        </span>
      </div>
    </li>
  );
}

function Tray({ nights, onChanged }: { nights: TrayNight[]; onChanged: () => void }) {
  const toast = useToast();
  const confirm = useConfirm();
  const [which, setWhich] = useState<string | null>(null);
  const night = nights.find((n) => n.night === which) ?? nights[0];
  const fail = (e: unknown): void => { toast.toast({ tone: 'danger', title: 'That did not work', description: errorText(e) }); };
  if (!night) return <EmptyState compact title="Nothing on the tray yet" description="Leave a wish; what the night makes waits here in the morning, with the best few marked." />;
  const keepable = night.items.filter((item) => item.top_pick || item.verdict === 'kept').length;
  const finish = async (): Promise<void> => {
    const toss = night.items.length - keepable;
    if (!(await confirm({ title: `Keep ${keepable}, toss ${toss}?`, description: 'Tossed results are deleted for good, here and in the library.', confirmLabel: `Toss ${toss}`, danger: true }))) return;
    moonlightApi.finish(night.night).then((r) => { toast.toast({ tone: 'ok', title: `Kept ${r.kept}, tossed ${r.tossed}` }); onChanged(); }, fail);
  };
  return (
    <div className="mls-tray" data-testid="tray">
      <header className="mls-tray__head">
        <Select aria-label="Night" value={night.night} onChange={(v) => setWhich(v)} options={nights.map((n) => ({ value: n.night, label: `${nightTitle(n.night)} · ${n.counts.total}` }))} />
        <span className="mls-dim">{night.counts.top_picks} top pick{night.counts.top_picks === 1 ? '' : 's'} of {night.counts.total} · {formatGpuTime(night.gpu_s)} of GPU time</span>
        <span className="mls-tray__acts">
          {night.collection_id && <Link className="mp-btn mp-btn--ghost mp-btn--sm" to={`/library?collection=${night.collection_id}`}>See all {night.counts.total} in the Library</Link>}
          <Button size="sm" variant="outline" disabled={keepable === 0 || keepable === night.items.length} title={keepable === 0 ? 'Keep at least one result first' : undefined} onClick={() => void finish()} data-testid="tray-finish">Keep picks, toss rest</Button>
        </span>
      </header>
      {night.wishes.filter((w) => w.state !== 'done' || w.message).map((w) => (
        <Callout key={w.id} tone={w.state === 'failed' ? 'danger' : 'info'} title={w.text}>{w.state === 'failed' ? `Did not work${w.message ? `: ${w.message}` : ''}` : (w.message ?? '')}</Callout>
      ))}
      {night.wishes.map((wish) => {
        const items = night.items.filter((item) => item.wish_id === wish.id).sort((a, b) => Number(b.top_pick) - Number(a.top_pick));
        if (items.length === 0) return null;
        return (
          <section key={wish.id} className="mls-tray__wish">
            <h4>{wish.text} <span className="mls-dim">· {items.length}</span></h4>
            <ul className="mls-grid">
              {items.map((item) => <TrayCard key={item.job_id} item={item} onVerdict={(verdict) => moonlightApi.verdict([{ job_id: item.job_id, verdict }]).then(onChanged, fail)} />)}
            </ul>
          </section>
        );
      })}
      {night.expires_at && night.counts.undecided > 0 && <p className="mls-dim">What nobody keeps or tosses is deleted on {new Date(night.expires_at * 1000).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })}.</p>}
    </div>
  );
}

export default function MoonlightPage() {
  const toast = useToast();
  const status = useQuery('moonlight', (signal) => moonlightApi.status({ signal }), { refreshMs: 4000 });
  const tray = useQuery('moonlight-tray', (signal) => moonlightApi.tray({ signal }), { refreshMs: 20_000 });
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [settings, setSettings] = useState(false);
  const [guess, setGuess] = useState<WishEstimate | null>(null);
  const s = status.data;
  const fail = (e: unknown): void => { toast.toast({ tone: 'danger', title: 'That did not work', description: errorText(e) }); };
  const refresh = (): void => { void status.refetch(); void tray.refetch(); };

  // The estimate of what is being typed, a moment after the typing stops.
  useEffect(() => {
    const wish = text.trim();
    if (wish.length < 4) { setGuess(null); return; }
    const controller = new AbortController();
    const timer = window.setTimeout(() => void moonlightApi.estimate({ text: wish }, { signal: controller.signal }).then(setGuess, () => undefined), 350);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [text]);

  const add = (): void => {
    const wish = text.trim();
    if (!wish) return;
    setBusy(true);
    moonlightApi.addWish({ text: wish }).then(() => { setText(''); setGuess(null); void status.refetch(); }, fail).finally(() => setBusy(false));
  };
  const waiting = useMemo(() => (s?.wishes ?? []).filter((w) => w.state === 'waiting' || w.state === 'running'), [s]);
  const over = s ? s.total.gpu_s > s.limits.max_gpu_hours * 3600 : false;

  return (
    <Page
      title="Moonlight Shift"
      icon={<Moon size={20} />}
      description="Leave wishes during the day. The idle GPUs work through them at night, and the best results wait on your breakfast tray."
      width="wide"
      actions={s && (
        <>
          <Badge tone={SHIFT_TONE[s.shift.state]} dot pulse={s.shift.state === 'working'} title={s.shift.reason} data-testid="shift-state">{SHIFT_WORD[s.shift.state]}</Badge>
          <span className="mls-window" data-testid="moonlight-window">Tonight {s.window.start} to {s.window.end}</span>
          {s.can_configure && (s.shift.night ? (
            <Button variant="outline" icon={<Square size={14} />} onClick={() => moonlightApi.stop().then(refresh, fail)}>Stop</Button>
          ) : (
            <Button variant="outline" icon={<Play size={14} />} disabled={waiting.length === 0} title="Work through the list now; it still stops for people" onClick={() => moonlightApi.runNow().then(refresh, fail)} data-testid="moonlight-run-now">Run now</Button>
          ))}
          {s.can_configure && <Button variant="outline" icon={<Settings2 size={15} />} onClick={() => setSettings(true)} data-testid="moonlight-settings">Night shift</Button>}
        </>
      )}
    >
      {status.loading ? <Skeleton height={360} radius={18} /> : !s ? (
        <Callout tone="danger" title="Moonlight Shift could not be loaded">{errorText(status.error)}</Callout>
      ) : (
        <div className="mls-layout">
          <section className="mls-panel" aria-labelledby="mls-list">
            <header className="mls-panel__head"><h3 id="mls-list">Wish list</h3><span className="mls-dim">{waiting.length} wish{waiting.length === 1 ? '' : 'es'}</span></header>
            {!s.enabled && <Callout tone="warn" title="The night shift is turned off">Wishes stay on the list until the owner turns it on again.</Callout>}
            {s.shift.night && <p className="mls-shift" data-testid="shift-reason">{s.shift.reason} · {s.shift.jobs_started} job{s.shift.jobs_started === 1 ? '' : 's'} started, {formatGpuTime(s.shift.gpu_s_used)} used</p>}
            {waiting.length === 0 ? (
              <p className="mls-dim">Nothing yet. Type a wish below, press the moon beside any Create button in the Studio, or text <code>/wish …</code> to the bot.</p>
            ) : (
              <ul className="mls-wishes">{waiting.map((wish) => <WishRow key={wish.id} wish={wish} onRemove={() => moonlightApi.removeWish(wish.id).then(() => void status.refetch(), fail)} />)}</ul>
            )}
            <form className="mls-add" onSubmit={(e) => { e.preventDefault(); add(); }}>
              <Input value={text} maxLength={500} placeholder="Add a wish, or text it to the bot…" aria-label="A wish" onChange={(e) => setText(e.target.value)} data-testid="wish-input" />
              <Button type="submit" variant="primary" icon={<Moon size={15} />} loading={busy} disabled={!text.trim()} data-testid="wish-add">Wish</Button>
            </form>
            {guess && <p className="mls-dim" data-testid="wish-guess">That is {guess.jobs} job{guess.jobs === 1 ? '' : 's'}, {aboutGpuTime(guess.gpu_s)} of GPU time.</p>}
            <dl className="mls-totals" data-testid="moonlight-totals">
              <div><dt>GPU time</dt><dd>{aboutGpuTime(s.total.gpu_s)}</dd></div>
              <div><dt>Electricity (est.)</dt><dd>{kwhText(s.total.kwh)}</dd></div>
              <div><dt>Disk (est.)</dt><dd>about {s.total.disk_mb < 1000 ? `${s.total.disk_mb} MB` : `${(s.total.disk_mb / 1000).toFixed(1)} GB`}</dd></div>
              <div><dt>Stops at</dt><dd>{s.window.end} or when done</dd></div>
            </dl>
            {over && <Callout tone="info" title="More than one night">The list is longer than tonight's {s.limits.max_gpu_hours} GPU hours: what is not reached stays for the next night.</Callout>}
            {s.total.basis === 'default' && waiting.length > 0 && <p className="mls-dim">Estimates are rules of thumb until this server has made a few of each kind.</p>}
            {s.surprise.allowed && (
              <Switch checked={s.surprise.on} onChange={(on) => moonlightApi.setSurprise(on).then(() => void status.refetch(), fail)} label={<><Sparkles size={13} aria-hidden /> Surprise me if the list is empty</>} description="New takes on your recent favourites, on nights you wished for nothing." />
            )}
          </section>
          <section className="mls-panel" aria-labelledby="mls-tray">
            <header className="mls-panel__head"><h3 id="mls-tray">Breakfast tray</h3></header>
            {tray.loading ? <Skeleton height={240} radius={14} /> : <Tray nights={tray.data?.nights ?? []} onChanged={refresh} />}
          </section>
        </div>
      )}
      {settings && <SettingsDialog open onClose={() => setSettings(false)} onSaved={refresh} />}
    </Page>
  );
}

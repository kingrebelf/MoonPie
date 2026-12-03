/**
 * The Scenes card of Settings > GPU pool: named presets of which models stay loaded and which GPUs they prefer, applied
 * with one click (after a preview) or on a timetable. Owner only (`/api/pool/scenes*`).
 */
import { useEffect, useMemo, useState, type ComponentType } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import {
  Bot, Box, Brain, Briefcase, CalendarClock, Camera, CircleSlash, Clapperboard, Clock, Cpu, Eye, Gamepad2, Hourglass, Image as ImageIcon, Layers, Mic, Moon, Music, Pencil, Pin, PinOff,
  Play, Plus, PowerOff, ShieldCheck, Sparkles, Sun, Trash2, Video, X, Zap,
} from 'lucide-react';
import {
  Badge, Button, Callout, Checkbox, ConfirmDialog, Dialog, Field, IconButton, Input, Skeleton, Switch, Textarea, Tooltip, formatRelativeTime, useToast, KindIcon,
} from '@moonpie/ui';
import { ApiError, api, invalidateQueries, useQuery, type PoolModelStatus, type PoolScene, type PoolSceneIcon, type PoolSceneInput, type PoolScenePlan, type PoolSceneStep, type PoolSnapshot } from '../../../api';
import { POOL_SCENE_ICONS, POOL_WORDS, describeTimetable, isValidTimeZone } from '@moonpie/shared';
import { ZonePicker } from '@moonpie/ui/schedules';
import { SettingTip } from '../../../components/SettingHelp';
import { SetCard } from '../shared';
import './pool-scenes.css';
import { GeneratorAvatar } from '../../models/parts';

type IconC = ComponentType<{ size?: number; 'aria-hidden'?: boolean }>;
export const SCENE_ICONS: Record<PoolSceneIcon, IconC> = {
  layers: Layers, music: Music, bot: Bot, image: ImageIcon, video: Video, mic: Mic, box: Box, moon: Moon, sun: Sun, sparkles: Sparkles, gamepad: Gamepad2, briefcase: Briefcase, brain: Brain, zap: Zap,
};

/** Icon, colour and words of each step of a plan. */
export const STEP_LOOK: Record<PoolSceneStep['action'], { icon: IconC; tone: 'ok' | 'gold' | 'info' | 'warn' | 'neutral' | 'danger'; word: string }> = {
  pin: { icon: Pin, tone: 'ok', word: 'Load and keep loaded' },
  prefer: { icon: Cpu, tone: 'info', word: 'Prefer GPUs' },
  release: { icon: PinOff, tone: 'neutral', word: `${POOL_WORDS.unpin} (unloads once idle)` },
  unload: { icon: PowerOff, tone: 'gold', word: `${POOL_WORDS.unload} now (idle)` },
  queue: { icon: Hourglass, tone: 'warn', word: 'Unload when its jobs finish' },
  keep: { icon: ShieldCheck, tone: 'neutral', word: 'Left as it is' },
  skip: { icon: CircleSlash, tone: 'danger', word: 'Skipped' },
};

const DAYS = ['S', 'M', 'T', 'W', 'T', 'F', 'S'] as const;
const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'] as const;
const KINDS = ['llm', 'image', '3d', 'sound', 'video', 'avatar', 'voice'] as const;
const badgeKind = (kind: string): (typeof KINDS)[number] => (kind === 'cutout' ? 'image' : kind === 'music' ? 'sound' : (KINDS as readonly string[]).includes(kind) ? (kind as (typeof KINDS)[number]) : 'llm');
const said = (e: unknown, fallback: string): string => (e instanceof ApiError && e.isNetwork ? 'The server did not answer.' : e instanceof Error && e.message ? e.message.replace(/^./, (c) => c.toUpperCase()) : fallback);

/** One step of a plan, as a row with its icon. */
export function StepRow({ step }: { step: PoolSceneStep }) {
  const look = STEP_LOOK[step.action];
  const Icon = look.icon;
  return (
    <li className="scn-step" data-action={step.action} data-testid={`scene-step-${step.action}-${step.model}`}>
      <span className={`scn-step__icon scn-tone--${look.tone}`}><Icon size={14} aria-hidden /></span>
      <strong className="mp-truncate">{step.model}</strong>
      <span className="scn-step__word">
        {look.word}
        {step.action === 'prefer' && step.gpus && <> · {step.from_gpus?.length ? `GPU ${step.from_gpus.join(' › ')}` : 'on demand'} → GPU {step.gpus.join(' › ')}</>}
        {step.reason && <span className="mp-muted"> · {step.reason}</span>}
      </span>
    </li>
  );
}

/* ---------------- editor ---------------- */

interface Draft {
  name: string;
  description: string;
  icon: PoolSceneIcon;
  keep: string[];
  prefer: Record<string, number[]>;
  releaseOthers: boolean;
  timed: boolean;
  start: string;
  endOn: boolean;
  end: string;
  days: number[];
  /** IANA zone of the times; `null`: the server's own (and it follows the server's zone if that changes). */
  timezone: string | null;
  /** The scene already has a timetable: switching it off pauses it (kept, `enabled: false`) instead of deleting it. */
  hasTimetable: boolean;
}

const emptyDraft = (): Draft => ({ name: '', description: '', icon: 'layers', keep: [], prefer: {}, releaseOthers: true, timed: false, start: '09:00', endOn: true, end: '18:00', days: [1, 2, 3, 4, 5], timezone: null, hasTimetable: false });

export function draftOf(scene: PoolScene): Draft {
  const tt = scene.timetable;
  return {
    name: scene.name, description: scene.description, icon: scene.icon, keep: [...scene.keep_loaded], prefer: { ...scene.prefer_gpus }, releaseOthers: scene.release_others,
    timed: !!tt && tt.enabled, start: tt?.start ?? '09:00', endOn: tt ? tt.end !== null : true, end: tt?.end ?? '18:00', days: tt?.days ?? [1, 2, 3, 4, 5],
    timezone: tt?.timezone ?? null, hasTimetable: !!tt,
  };
}

/** The pool as it is now, as a draft: the pinned models and their home GPUs. */
function draftFromPool(snap: PoolSnapshot): Draft {
  const pinned = (snap.models ?? []).filter((m) => m.pinned && !m.external);
  return { ...emptyDraft(), name: 'My setup', icon: 'sparkles', keep: pinned.map((m) => m.id), prefer: Object.fromEntries(pinned.filter((m) => m.home.length).map((m) => [m.id, m.home])) };
}

export function bodyOf(d: Draft): PoolSceneInput {
  return {
    name: d.name.trim(), description: d.description.trim(), icon: d.icon, keep_loaded: d.keep, prefer_gpus: Object.fromEntries(Object.entries(d.prefer).filter(([, g]) => g.length > 0)),
    release_others: d.releaseOthers,
    // A paused timetable stays paused (and keeps its times and zone) when only the name or the models change.
    timetable: d.timed || d.hasTimetable ? { enabled: d.timed, start: d.start, end: d.endOn ? d.end : null, days: [...d.days].sort((a, b) => a - b), timezone: d.timezone } : null,
  };
}

function SceneEditor({ open, scene, seed, snap, serverZone, onClose }: { open: boolean; scene: PoolScene | null; seed: Draft | null; snap: PoolSnapshot; serverZone: string; onClose: () => void }) {
  const toast = useToast();
  const [d, setD] = useState<Draft>(emptyDraft);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!open) return;
    setD(scene ? draftOf(scene) : (seed ?? emptyDraft()));
    setError(null);
  }, [open, scene, seed]);
  const models = (snap.models ?? []).filter((m) => !m.external);
  const gpus = snap.gpus.map((g) => g.index);
  const set = <K extends keyof Draft>(k: K, v: Draft[K]) => setD((x) => ({ ...x, [k]: v }));
  const toggleKeep = (id: string, on: boolean) => setD((x) => ({ ...x, keep: on ? [...x.keep, id] : x.keep.filter((k) => k !== id) }));
  const toggleGpu = (id: string, g: number) => setD((x) => {
    const cur = x.prefer[id] ?? [];
    return { ...x, prefer: { ...x.prefer, [id]: cur.includes(g) ? cur.filter((n) => n !== g) : [...cur, g] } };
  });
  const zoneBad = d.timezone !== null && !isValidTimeZone(d.timezone);
  const problem = !d.name.trim() ? 'Give the scene a name.' : d.timed && d.days.length === 0 ? 'Pick at least one day.' : d.timed && d.endOn && d.start === d.end ? 'The end must differ from the start.' : d.timed && zoneBad ? 'Pick a known time zone.' : null;
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      const saved = scene ? await api.poolScenes.update(scene.id, bodyOf(d)) : await api.poolScenes.create(bodyOf(d));
      invalidateQueries('pool-scenes');
      toast.ok(scene ? 'Scene saved' : 'Scene created', saved.name);
      onClose();
    } catch (e) {
      setError(said(e, 'The scene was refused.'));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open={open} onClose={onClose} width={760} title={scene ? `Edit ${scene.name}` : 'New scene'}
      description="Which models stay loaded, which GPUs they prefer, and when the scene applies itself. Nothing is applied until you press Apply (or the timetable does)."
      footer={
        <>
          {problem && <span className="set-bad mp-grow">{problem}</span>}
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button variant="primary" icon={<Sparkles size={14} />} data-testid="scene-save" loading={busy} disabled={!!problem} onClick={() => void save()}>{scene ? 'Save' : 'Create scene'}</Button>
        </>
      }
    >
      <div className="scn-editor">
        <div className="scn-editor__top">
          <span className="scn-hero" aria-hidden>{(() => { const I = SCENE_ICONS[d.icon]; return <I size={30} />; })()}</span>
          <div className="mp-col mp-grow" style={{ gap: 10 }}>
            <Field label="Name"><Input value={d.name} maxLength={60} placeholder="Music session" data-testid="scene-name" onChange={(e) => set('name', e.target.value)} /></Field>
            <Field label="What it is for" optional><Textarea value={d.description} maxLength={300} rows={2} placeholder="Music and sound effects warm, everything else out of the way." onChange={(e) => set('description', e.target.value)} /></Field>
          </div>
        </div>
        <div>
          <span className="mp-eyebrow">Icon</span>
          <div className="scn-icons" role="radiogroup" aria-label="Icon">
            {POOL_SCENE_ICONS.map((name) => {
              const I = SCENE_ICONS[name];
              return (
                <button key={name} type="button" role="radio" aria-checked={d.icon === name} aria-label={name} className="scn-icons__btn" data-on={d.icon === name || undefined} onClick={() => set('icon', name)}>
                  <I size={18} aria-hidden />
                </button>
              );
            })}
          </div>
        </div>

        <div>
          <span className="mp-eyebrow">Models <span className="mp-muted">· tick what to keep loaded; click GPUs (in order) to prefer them</span></span>
          {models.length === 0 ? <p className="set-note">No model is registered with the scheduler.</p> : (
            <ul className="scn-models" data-testid="scene-models">
              {models.map((m) => {
                const pref = d.prefer[m.id] ?? [];
                const kept = d.keep.includes(m.id);
                return (
                  <li key={m.id} data-on={kept || undefined}>
                    <GeneratorAvatar kind={badgeKind(m.kind)} id={m.id} name={m.id} size={26} />
                    <Checkbox checked={kept} onChange={(on) => toggleKeep(m.id, on)} label={<span className="mp-truncate"><strong>{m.id}</strong> <span className="mp-muted">{m.kind}</span></span>} aria-label={`Keep ${m.id} loaded`} />
                    <span className="mp-grow" />
                    {m.min_replicas > 0 && <Tooltip content="Always on: it has a minimum replica count, so scenes never unload it"><span><Badge size="sm" icon={<ShieldCheck size={10} />}>Always on</Badge></span></Tooltip>}
                    <span className="scn-gpus" aria-label={`Preferred GPUs of ${m.id}`}>
                      {gpus.map((g) => {
                        const at = pref.indexOf(g);
                        return (
                          <button key={g} type="button" className="scn-gpu" data-on={at >= 0 || undefined} aria-pressed={at >= 0} title={at >= 0 ? `Choice ${at + 1}; click to remove` : `Prefer GPU ${g}`} data-testid={`scene-gpu-${m.id}-${g}`} onClick={() => toggleGpu(m.id, g)}>
                            {g}{at >= 0 && <sup>{at + 1}</sup>}
                          </button>
                        );
                      })}
                    </span>
                  </li>
                );
              })}
            </ul>
          )}
          <p className="set-note"><Cpu size={12} aria-hidden /> No GPU picked: the model keeps the placement it has. Picked GPUs become its home, in the order you clicked them.</p>
        </div>

        <div className="scn-row">
          <Switch checked={d.releaseOthers} onChange={(v) => set('releaseOthers', v)} label="Release other models" description="Unpin every model not ticked above, and unload it once idle. Busy models finish their jobs first." />
          <SettingTip path="ui.pool.scenes.release_others" label="Release other models" chip={false} />
        </div>

        <div className="scn-timetable" data-on={d.timed || undefined}>
          <div className="scn-row">
            <Switch checked={d.timed} onChange={(v) => set('timed', v)} label={<span className="mp-row" style={{ gap: 6 }}><CalendarClock size={15} aria-hidden /> On a timetable</span>} description={d.hasTimetable && !d.timed ? 'Paused: the timetable is kept but does not apply the scene. Switch it on to use it again.' : 'Apply this scene by itself at a time of day.'} />
            <SettingTip path="ui.pool.scenes.timetable" label="Timetable" chip={false} />
          </div>
          {d.timed && (
            <div className="scn-timetable__body">
              <div className="scn-days" role="group" aria-label="Days">
                {DAYS.map((letter, i) => (
                  <button key={i} type="button" className="scn-day" aria-pressed={d.days.includes(i)} aria-label={DAY_NAMES[i]} data-on={d.days.includes(i) || undefined} onClick={() => set('days', d.days.includes(i) ? d.days.filter((x) => x !== i) : [...d.days, i])}>{letter}</button>
                ))}
              </div>
              <Field label="Start"><Input type="time" value={d.start} data-testid="scene-start" onChange={(e) => set('start', e.target.value)} prefix={<Play size={13} />} /></Field>
              <Checkbox checked={d.endOn} onChange={(v) => set('endOn', v)} label="Put the pool back at" />
              <Field label="End"><Input type="time" value={d.end} disabled={!d.endOn} onChange={(e) => set('end', e.target.value)} prefix={<Moon size={13} />} /></Field>
              {/* Picking the server's zone means "the server's own" (null), so the scene follows it. */}
              <ZonePicker value={d.timezone ?? serverZone} serverZone={serverZone} error={zoneBad ? 'unknown time zone' : undefined} onChange={(z) => set('timezone', z === serverZone ? null : z)} />
            </div>
          )}
        </div>
        {error && <Callout tone="danger" title="The server refused this scene">{error}</Callout>}
      </div>
    </Dialog>
  );
}

/* ---------------- apply ---------------- */

function ApplyDialog({ scene, onClose }: { scene: PoolScene | null; onClose: () => void }) {
  const toast = useToast();
  const [plan, setPlan] = useState<PoolScenePlan | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!scene) return;
    setPlan(null);
    setError(null);
    const ac = new AbortController();
    api.poolScenes.preview(scene.id, { signal: ac.signal }).then(setPlan, (e: unknown) => { if (!ac.signal.aborted) setError(said(e, 'The preview failed.')); });
    return () => ac.abort();
  }, [scene]);
  const apply = async () => {
    if (!scene) return;
    setBusy(true);
    try {
      const result = await api.poolScenes.apply(scene.id);
      invalidateQueries('pool');
      const queued = result.steps.filter((s) => s.action === 'queue').length;
      toast.ok(`${scene.name} applied`, queued ? `${queued} busy ${queued === 1 ? 'model unloads' : 'models unload'} when ${queued === 1 ? 'its' : 'their'} jobs finish.` : undefined);
      onClose();
    } catch (e) {
      setError(said(e, 'The scene was not applied.'));
    } finally {
      setBusy(false);
    }
  };
  const steps = plan?.steps ?? [];
  const Icon = scene ? SCENE_ICONS[scene.icon] : Layers;
  return (
    <Dialog
      open={!!scene} onClose={onClose} width={620} title={<span className="mp-row" style={{ gap: 8 }}><Icon size={18} aria-hidden /> Apply {scene?.name ?? ''}?</span>}
      description="What happens now. Running jobs are never interrupted: busy models unload only once their jobs are done."
      footer={
        <>
          <span className="mp-grow" />
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button variant="primary" icon={<Play size={14} />} data-testid="scene-apply-confirm" loading={busy} disabled={!plan} onClick={() => void apply()}>Apply scene</Button>
        </>
      }
    >
      {error ? <Callout tone="danger" title="Something went wrong">{error}</Callout>
        : !plan ? <Skeleton height={140} radius={14} />
        : steps.length === 0 ? <Callout tone="ok" title="Nothing to change">The pool already matches this scene.</Callout>
        : <ul className="scn-steps" data-testid="scene-plan">{steps.map((s, i) => <StepRow key={`${s.action}-${s.model}-${i}`} step={s} />)}</ul>}
    </Dialog>
  );
}

/* ---------------- card ---------------- */

function SceneTile({ scene, active, models, onApply, onEdit, onDelete }: { scene: PoolScene; active: boolean; models: PoolModelStatus[]; onApply: () => void; onEdit: () => void; onDelete: () => void }) {
  const Icon = SCENE_ICONS[scene.icon] ?? Layers;
  const kind = (id: string) => models.find((m) => m.id === id)?.kind ?? 'llm';
  return (
    <motion.article layout initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, scale: 0.96 }} className="scn-tile" data-active={active || undefined} data-testid={`scene-${scene.id}`}>
      <header className="scn-tile__head">
        <span className="scn-tile__icon" aria-hidden><Icon size={22} /></span>
        <div className="scn-tile__titles">
          <strong className="mp-truncate">{scene.name}</strong>
          {scene.description && <span className="mp-muted scn-tile__desc">{scene.description}</span>}
        </div>
        {active && <Badge size="sm" tone="ok" dot pulse data-testid={`scene-active-${scene.id}`}>In force</Badge>}
      </header>
      <div className="scn-tile__models">
        {scene.keep_loaded.length === 0 ? <span className="mp-muted scn-tile__none">{scene.release_others ? 'Releases every model' : 'Keeps nothing extra'}</span>
          : scene.keep_loaded.map((id) => (
            <span key={id} className="scn-chip" title={scene.prefer_gpus[id] ? `Prefers GPU ${scene.prefer_gpus[id]!.join(' › ')}` : undefined}>
              <KindIcon kind={badgeKind(kind(id))} size="xs" />{id}{scene.prefer_gpus[id] && <i>GPU {scene.prefer_gpus[id]!.join('›')}</i>}
            </span>
          ))}
      </div>
      <div className="scn-tile__meta">
        {scene.timetable && <Badge size="sm" tone={scene.timetable.enabled ? 'info' : 'neutral'} icon={<CalendarClock size={10} />}>{describeTimetable(scene.timetable)}</Badge>}
        {!scene.release_others && <Badge size="sm" icon={<Plus size={10} />}>Add-on</Badge>}
        <span className="mp-muted mp-num">{scene.last_applied_at ? `Applied ${formatRelativeTime(scene.last_applied_at * 1000)}` : 'Never applied'}</span>
      </div>
      <footer className="scn-tile__foot">
        <Button size="sm" variant="primary" icon={<Play size={13} />} data-testid={`scene-apply-${scene.id}`} onClick={onApply}>Apply</Button>
        <Button size="sm" variant="ghost" icon={<Pencil size={13} />} data-testid={`scene-edit-${scene.id}`} onClick={onEdit}>Edit</Button>
        <span className="mp-grow" />
        <IconButton size="sm" label={`Delete ${scene.name}`} data-testid={`scene-delete-${scene.id}`} onClick={onDelete}><Trash2 size={14} /></IconButton>
      </footer>
    </motion.article>
  );
}

/** Settings > GPU pool > Scenes (owner only). */
export default function PoolScenes({ snap }: { snap: PoolSnapshot }) {
  const toast = useToast();
  const q = useQuery('pool-scenes', (signal) => api.poolScenes.status({ signal }), { refreshMs: 5000 });
  const [editing, setEditing] = useState<{ scene: PoolScene | null; seed: Draft | null } | null>(null);
  const [applying, setApplying] = useState<PoolScene | null>(null);
  const [deleting, setDeleting] = useState<PoolScene | null>(null);
  const status = q.data;
  const models = useMemo(() => snap.models ?? [], [snap.models]);
  const actions = (
    <span className="mp-row" style={{ gap: 6 }}>
      <Button size="sm" icon={<Camera size={13} />} data-testid="scene-capture" title="Start a scene from the models kept loaded right now" onClick={() => setEditing({ scene: null, seed: draftFromPool(snap) })}>From current</Button>
      <Button size="sm" variant="primary" icon={<Plus size={13} />} data-testid="scene-new" onClick={() => setEditing({ scene: null, seed: null })}>New scene</Button>
      <SettingTip path="ui.pool.scenes" label="Scenes" chip={false} />
    </span>
  );
  return (
    <SetCard icon={<Clapperboard size={18} />} title="Scenes" description="Presets of which models stay loaded and which GPUs they prefer. Apply one with a click, or let it apply itself on a timetable. Running jobs are never interrupted." actions={actions}>
      {q.error && !status ? <Callout tone="danger" title="Scenes did not load">{q.error.message}</Callout> : !status ? <Skeleton height={150} radius={18} /> : (
        <div className="scn-stack">
          {status.pending.length > 0 && (
            <Callout tone="warn" icon={<Hourglass size={17} aria-hidden />} title={`${status.pending.length} ${status.pending.length === 1 ? 'model unloads' : 'models unload'} when idle`}
              action={<Button size="sm" variant="ghost" icon={<X size={13} />} data-testid="scene-pending-clear" onClick={() => void api.poolScenes.clearPending().then(() => { invalidateQueries('pool-scenes'); toast.ok('Queued unloads forgotten'); }, (e: unknown) => toast.error('Not done', said(e, 'Try again.')))}>Keep them</Button>}>
              <span data-testid="scene-pending">{status.pending.map((p) => `${p.model} (since ${formatRelativeTime(p.since * 1000)})`).join(', ')}. They are busy now; nothing is cut off.</span>
            </Callout>
          )}
          {status.scenes.length === 0 ? (
            <div className="scn-empty" data-testid="scene-empty">
              <span className="scn-empty__art" aria-hidden><Music size={22} /><Bot size={26} /><ImageIcon size={22} /></span>
              <strong>No scenes yet</strong>
              <span className="mp-muted">Make one for each way you use this machine: a music session, an agent day, a night of video renders.</span>
            </div>
          ) : (
            <div className="scn-grid">
              <AnimatePresence initial={false}>
                {status.scenes.map((s) => (
                  <SceneTile key={s.id} scene={s} active={status.active?.scene === s.id && status.active.source !== 'restore'} models={models} onApply={() => setApplying(s)} onEdit={() => setEditing({ scene: s, seed: null })} onDelete={() => setDeleting(s)} />
                ))}
              </AnimatePresence>
            </div>
          )}
          {(status.upcoming.length > 0 || status.active) && (
            <div className="scn-foot">
              {status.active && <span className="scn-foot__item"><Eye size={13} aria-hidden /> Last applied: <b>{status.active.name}</b> {status.active.source === 'manual' ? 'by hand' : status.active.source === 'timetable' ? 'by its timetable' : '(timetable end)'} {formatRelativeTime(status.active.applied_at * 1000)}</span>}
              {status.upcoming.slice(0, 3).map((u) => (
                <span key={`${u.scene}-${u.at}`} className="scn-foot__item" data-testid={`scene-upcoming-${u.scene}`}><Clock size={13} aria-hidden /> {u.edge === 'start' ? <>Next: <b>{u.name}</b></> : <>Back from <b>{u.name}</b></>} {formatRelativeTime(u.at)}</span>
              ))}
              <span className="scn-foot__item mp-muted">Times in {status.zone}</span>
            </div>
          )}
        </div>
      )}
      <SceneEditor open={!!editing} scene={editing?.scene ?? null} seed={editing?.seed ?? null} snap={snap} serverZone={status?.zone ?? 'UTC'} onClose={() => setEditing(null)} />
      <ApplyDialog scene={applying} onClose={() => setApplying(null)} />
      <ConfirmDialog
        open={!!deleting} onClose={() => setDeleting(null)} danger title={`Delete ${deleting?.name ?? ''}?`} confirmLabel="Delete scene"
        description="The scene and its timetable are removed. Models it pinned stay as they are."
        onConfirm={async () => {
          if (!deleting) return;
          try {
            await api.poolScenes.remove(deleting.id);
            invalidateQueries('pool-scenes');
            toast.ok('Scene deleted', deleting.name);
          } catch (e) {
            toast.error('Not deleted', said(e, 'Try again.'));
          }
        }}
      />
    </SetCard>
  );
}


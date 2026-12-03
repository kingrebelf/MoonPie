import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { Clapperboard, Download, FileText, Film, GraduationCap, Languages, Plus, Radio, RefreshCw, Sparkles, Trash2, Upload, UserRound, Video, X } from 'lucide-react';
import {
  AVATAR_ASPECTS, AVATAR_BACKGROUNDS, AVATAR_TIERS, AVATAR_EMOTIONS, AVATAR_ENGINES, AVATAR_FPS, AVATAR_RANGES, AVATAR_RECORDING_STEPS, AVATAR_RENDER_DEFAULTS,
  AVATAR_RESOLUTIONS, AVATAR_TRAIN_PRESETS, AVATAR_VIDEO_LIMITS,
  type AvatarClipView, type AvatarLiveLook, type AvatarProfileView, type AvatarRecordingStep, type AvatarRenderSettings, type AvatarVideoRequest, type AvatarVideoView,
} from '@moonpie/shared';
import { Badge, Button, Callout, Card, Checkbox, EmptyState, Field, Input, Meter, Segmented, Select, Slider, Switch, Textarea } from '../components/core';
import { Tabs } from '../components/data';
import { ConfirmDialog, Dialog, useConfirm, type ConfirmFn } from '../components/overlays';
import { useDraft } from '../lib/useDraft';
import { ConsentCheck } from './ConsentCheck';
import { Recorder } from './Recorder';
import { ScriptPrompter, usePrompterPrefs } from './ScriptPrompter';
import { TranslateDialog, type TranslateHost } from '../translate';
import { clipUploadLabel, clipUploadProblem, estimateRenderMinutes, estimateSeconds, formatSeconds, isActiveState, profileBusy, uploadClips, type AvatarStudioHost, type ClipUploadState } from './model';
import './avatar-studio.css';

export type AvatarStudioTab = 'make' | 'profiles' | 'videos';

export interface AvatarStudioProps {
  host: AvatarStudioHost;
  /**
   * A live look was made from a profile: the host applies `settings` to the live avatar and may switch to it. Without
   * it the studio says where to find the look.
   */
  onUseLive?: (live: AvatarLiveLook) => void;
  initialTab?: AvatarStudioTab;
  className?: string;
  /**
   * Shown above the finished videos: the host's "Only mine" / "Everyone" switch for the owner and admins. The host
   * makes a new `host` when the choice changes, so the list loads again.
   */
  videosToolbar?: ReactNode;
}

const STEP_LABEL = Object.fromEntries(AVATAR_RECORDING_STEPS.map((s) => [s.id, s.label])) as Record<string, string>;
const TONE = { good: 'ok', ok: 'warn', bad: 'danger' } as const;

function useHostMedia(host: AvatarStudioHost, path: string | null | undefined): string | null {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    let made: string | null = null;
    if (!path) {
      setUrl(null);
      return;
    }
    void host.mediaUrl(path).then((u) => {
      made = u;
      if (live) setUrl(u);
    }).catch(() => live && setUrl(null));
    return () => {
      live = false;
      if (made && made.startsWith('blob:')) URL.revokeObjectURL(made);
    };
  }, [host, path]);
  return url;
}

function Media({ host, path, kind, className }: { host: AvatarStudioHost; path: string | null | undefined; kind: 'image' | 'video'; className?: string }) {
  const url = useHostMedia(host, path);
  if (!url) return <div className={`${className ?? ''} mp-avs-media--empty`} />;
  return kind === 'image' ? <img src={url} alt="" className={className} /> : <video src={url} controls playsInline preload="metadata" className={className} />;
}

/**
 * The Avatar studio (`@moonpie/ui/avatar-studio`): talking videos of a person from their own footage. Profiles (guided
 * recording, uploads with quality checks, lip-sync training), the video maker (script or audio, voice, engine, style,
 * framing, background, finishing) and the finished videos. Shared by the web Studio and the desktop app.
 */
export function AvatarStudio({ host, initialTab = 'make', className, onUseLive, videosToolbar }: AvatarStudioProps) {
  const [tab, setTab] = useState<AvatarStudioTab>(initialTab);
  const [profiles, setProfiles] = useState<AvatarProfileView[] | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [videos, setVideos] = useState<AvatarVideoView[]>([]);
  const [voices, setVoices] = useState<{ id: string; name: string; group?: string }[]>([]);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const [list, vids] = await Promise.all([host.profiles.list(), host.videos.list()]);
      setProfiles(list);
      setVideos(vids);
      setSelected((s) => s && list.some((p) => p.id === s) ? s : list[0]?.id ?? null);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setProfiles((p) => p ?? []);
    }
  }, [host]);

  useEffect(() => {
    void refresh();
    void host.voices().then(setVoices).catch(() => setVoices([]));
  }, [host, refresh]);

  // Poll while anything is working: checks, preparation, training, videos.
  const busy = (profiles ?? []).some(profileBusy) || videos.some((v) => isActiveState(v.state));
  useEffect(() => {
    if (!busy) return;
    const t = window.setInterval(() => void refresh(), 3000);
    return () => window.clearInterval(t);
  }, [busy, refresh]);

  const profile = (profiles ?? []).find((p) => p.id === selected) ?? null;

  return (
    <div className={`mp-avs ${className ?? ''}`}>
      <p className="mp-avs-muted mp-avs__tier"><strong>{AVATAR_TIERS.prerecorded.title}.</strong> {AVATAR_TIERS.prerecorded.summary}</p>
      <div className="mp-avs__bar">
        <Tabs<AvatarStudioTab>
          value={tab}
          onChange={setTab}
          tabs={[
            { id: 'make', label: 'Make a video', icon: <Clapperboard size={15} /> },
            { id: 'profiles', label: 'Profiles', icon: <UserRound size={15} /> },
            { id: 'videos', label: 'Videos', icon: <Film size={15} />, ...(videos.length ? { count: videos.length } : {}) },
          ]}
        />
        <Button variant="ghost" size="sm" icon={<RefreshCw size={14} />} onClick={() => void refresh()}>Refresh</Button>
      </div>
      {error && <Callout tone="danger">{error}</Callout>}
      {/* "Make a video" stays mounted on the other tabs: its script, audio, background and settings survive a look at
          the profiles or the videos. The script is also kept per profile for a reload (useDraft). */}
      {profiles !== null && (
        <div hidden={tab !== 'make'}>
          <MakeScreen host={host} profiles={profiles} profile={profile} onSelect={setSelected} voices={voices} onMade={async () => { await refresh(); setTab('videos'); }} onProfiles={() => setTab('profiles')} />
        </div>
      )}
      {profiles === null || tab === 'make' ? null : tab === 'profiles' ? (
        <ProfilesScreen host={host} profiles={profiles} selected={profile} onSelect={setSelected} voices={voices} onChanged={refresh} onUseLive={onUseLive} />
      ) : (
        <>
          {videosToolbar ? <div className="mp-avs-videos__bar">{videosToolbar}</div> : null}
          <VideosScreen host={host} videos={videos} onChanged={refresh} />
        </>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------------------------------------ profiles */

function ProfilesScreen({ host, profiles, selected, onSelect, voices, onChanged, onUseLive }: {
  host: AvatarStudioHost; profiles: AvatarProfileView[]; selected: AvatarProfileView | null; onSelect: (id: string) => void;
  voices: { id: string; name: string }[]; onChanged: () => Promise<void>; onUseLive?: (live: AvatarLiveLook) => void;
}) {
  const [creating, setCreating] = useState(false);
  return (
    <div className="mp-avs-profiles">
      <aside className="mp-avs-profiles__list">
        <Button variant="primary" block icon={<Plus size={15} />} onClick={() => setCreating(true)}>New profile</Button>
        {profiles.map((p) => (
          <button key={p.id} type="button" className="mp-avs-pcard" data-active={p.id === selected?.id || undefined} onClick={() => onSelect(p.id)}>
            <Media host={host} path={p.poster_url} kind="image" className="mp-avs-pcard__poster" />
            <span className="mp-avs-pcard__name">{p.name}</span>
            <small>{formatSeconds(p.readiness.usable_seconds)} of footage{p.active_training ? ' · trained' : ''}</small>
          </button>
        ))}
      </aside>
      <section className="mp-avs-profiles__detail">
        {selected ? (
          <ProfileDetail key={selected.id} host={host} profile={selected} voices={voices} onChanged={onChanged} onUseLive={onUseLive} />
        ) : (
          <EmptyState icon={<UserRound size={22} />} title="No profile yet" description="A profile is you (or someone who agreed): a few minutes of footage the studio learns your look, voice timing and gestures from." action={<Button variant="primary" onClick={() => setCreating(true)}>Create one</Button>} />
        )}
      </section>
      <NewProfileDialog open={creating} onClose={() => setCreating(false)} voices={voices} onCreate={async (body) => {
        const made = await host.profiles.create(body);
        await onChanged();
        onSelect(made.id);
        setCreating(false);
      }} />
    </div>
  );
}

function NewProfileDialog({ open, onClose, onCreate, voices }: { open: boolean; onClose: () => void; voices: { id: string; name: string }[]; onCreate: (body: { name: string; framing: 'head' | 'half_body'; voice: string | null; consent: true }) => Promise<void> }) {
  const [name, setName] = useState('');
  const [framing, setFraming] = useState<'head' | 'half_body'>('half_body');
  const [voice, setVoice] = useState('');
  const [consent, setConsent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <Dialog open={open} onClose={onClose} title="New avatar profile" footer={
      <>
        <Button variant="ghost" onClick={onClose}>Cancel</Button>
        <Button variant="primary" loading={busy} disabled={!name.trim() || !consent} onClick={async () => {
          setBusy(true);
          try {
            await onCreate({ name: name.trim(), framing, voice: voice || null, consent: true });
            setName('');
            setConsent(false);
          } catch (e) {
            setError(e instanceof Error ? e.message : String(e));
          } finally {
            setBusy(false);
          }
        }}>Create</Button>
      </>
    }>
      <Field label="Name"><Input value={name} maxLength={60} onChange={(e) => setName(e.target.value)} placeholder="Me, studio look" /></Field>
      <Field label="Framing" hint="Half body shows your hands and gestures; head is a close-up.">
        <Segmented value={framing} onChange={setFraming} options={[{ value: 'half_body', label: 'Half body' }, { value: 'head', label: 'Head and shoulders' }]} />
      </Field>
      <Field label="Voice" hint="The voice scripts are read in. Clone yours in the Voice tab first." optional>
        <Select value={voice} onChange={setVoice} options={[{ value: '', label: 'Choose later' }, ...voices.map((v) => ({ value: v.id, label: v.name }))]} />
      </Field>
      <ConsentCheck checked={consent} onChange={setConsent} />
      {error && <Callout tone="danger">{error}</Callout>}
    </Dialog>
  );
}

function ClipRow({ clip, onRemove }: { clip: AvatarClipView; onRemove: () => void }) {
  const [open, setOpen] = useState(false);
  const a = clip.analysis;
  const bad = a.checks.filter((c) => c.status !== 'good');
  return (
    <li className="mp-avs-clip">
      <div className="mp-avs-clip__head">
        <Video size={15} aria-hidden />
        <span className="mp-avs-clip__name">{clip.name}</span>
        {clip.step && <Badge size="sm" outline>{STEP_LABEL[clip.step] ?? clip.step}</Badge>}
        <small>{clip.still ? 'picture' : formatSeconds(clip.seconds)}</small>
        {a.state === 'done' && a.verdict ? <Badge size="sm" tone={TONE[a.verdict]}>{a.verdict === 'good' ? 'Good' : a.verdict === 'ok' ? 'Usable' : 'Not usable'}</Badge>
          : a.state === 'failed' ? <Badge size="sm" tone="danger">Check failed</Badge> : <Badge size="sm" pulse>Checking…</Badge>}
        {a.checks.length > 0 && <Button size="sm" variant="ghost" onClick={() => setOpen((o) => !o)}>{open ? 'Hide' : `Details${bad.length ? ` (${bad.length})` : ''}`}</Button>}
        <Button size="sm" variant="ghost" icon={<Trash2 size={14} />} aria-label="Delete clip" onClick={onRemove} />
      </div>
      {a.error && <small className="mp-avs-clip__error">{a.error}</small>}
      {!open && bad.length > 0 && <small className="mp-avs-clip__tip">{bad.find((c) => c.tip)?.tip}</small>}
      {open && (
        <ul className="mp-avs-checks">
          {a.checks.map((c) => (
            <li key={c.id} data-status={c.status}>
              <Badge size="sm" tone={TONE[c.status]} dot>{c.label}</Badge>
              <span>{c.value === null ? '–' : `${c.value}${c.unit ? ` ${c.unit}` : ''}`}</span>
              {c.tip && <small>{c.tip}</small>}
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}

function ProfileDetail({ host, profile, voices, onChanged, onUseLive }: { host: AvatarStudioHost; profile: AvatarProfileView; voices: { id: string; name: string }[]; onChanged: () => Promise<void>; onUseLive?: (live: AvatarLiveLook) => void }) {
  const [liveDone, setLiveDone] = useState<string | null>(null);
  const [recording, setRecording] = useState(false);
  // The recorder holds a take that is recording or not used yet: closing it asks first.
  const [recBusy, setRecBusy] = useState(false);
  const [confirmClose, setConfirmClose] = useState(false);
  const [scriptOpen, setScriptOpen] = useState(false);
  const [prompter, setPrompter] = usePrompterPrefs();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [upload, setUpload] = useState<{ state: ClipUploadState; ctl: AbortController } | null>(null);
  const [preset, setPreset] = useState<string>('standard');
  const confirm = useConfirm();
  const r = profile.readiness;
  const run = async (what: string, fn: () => Promise<unknown>): Promise<void> => {
    setBusy(what);
    setError(null);
    try {
      await fn();
      await onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };
  const recorded = Object.entries(r.by_step).filter(([step, s]) => s >= (AVATAR_RECORDING_STEPS.find((x) => x.id === step)?.seconds ?? 1) * 0.5).map(([step]) => step);
  const steps = AVATAR_TRAIN_PRESETS.find((p) => p.id === preset)?.steps ?? 800;
  return (
    <div className="mp-avs-detail">
      <div className="mp-avs-detail__head">
        <Media host={host} path={profile.idle_url} kind="video" className="mp-avs-detail__idle" />
        <div className="mp-avs-detail__meta">
          <h3>{profile.name}</h3>
          <Field label="Voice for scripts">
            <Select value={profile.voice ?? ''} onChange={(v) => void run('voice', () => host.profiles.update(profile.id, { voice: v || null }))} options={[{ value: '', label: 'Default voice' }, ...voices.map((v) => ({ value: v.id, label: v.name }))]} />
          </Field>
          <Field label="Framing">
            <Segmented value={profile.framing} onChange={(v) => void run('framing', () => host.profiles.update(profile.id, { framing: v }))} options={[{ value: 'half_body', label: 'Half body' }, { value: 'head', label: 'Head' }]} />
          </Field>
          <div className="mp-avs-ready">
            <Meter value={Math.min(1, r.usable_seconds / 300)} label="Footage" />
            <small>{formatSeconds(r.usable_seconds)} of usable footage · 10 s for instant videos, 2 min to train, 5+ min recommended</small>
            <div className="mp-avs-ready__badges">
              <Badge tone={r.instant_ready ? 'ok' : 'neutral'} dot>Instant videos</Badge>
              <Badge tone={r.train_ready ? 'ok' : 'neutral'} dot>Training</Badge>
              <Badge tone={profile.prepare.state === 'done' ? 'ok' : profile.prepare.state === 'failed' ? 'danger' : 'neutral'} dot>
                Prepared{profile.prepare.state === 'running' || profile.prepare.state === 'queued' ? '…' : profile.prepare.state === 'stale' ? ' (new clips)' : ''}
              </Badge>
            </div>
            {r.missing_steps.length > 0 && <small>Still useful: {r.missing_steps.map((s) => STEP_LABEL[s] ?? s).join(', ')}.</small>}
          </div>
          <div className="mp-avs-detail__actions">
            <Button variant="ghost" size="sm" icon={<Trash2 size={14} />} onClick={async () => { if (await confirm({ title: `Delete the profile "${profile.name}"?`, description: 'Its footage and training go with it. This cannot be undone.', confirmLabel: 'Delete profile', danger: true })) void run('delete', () => host.profiles.remove(profile.id)); }}>Delete profile</Button>
            <Button variant="outline" size="sm" loading={busy === 'prepare'} disabled={!r.instant_ready} onClick={() => void run('prepare', () => host.profiles.prepare(profile.id, profile.prepare.state === 'done'))}>Prepare footage now</Button>
          </div>
        </div>
      </div>
      {profile.prepare.error && <Callout tone="danger" title="Preparing the footage failed">{profile.prepare.error}</Callout>}
      {error && <Callout tone="danger">{error}</Callout>}

      <Card title="Footage" subtitle="Record yourself step by step, or upload clips you already have (MP4, MOV, WebM; best in 1080p or 4K, 25-30 fps, with sound)." actions={
        <div className="mp-avs-row">
          {host.canRecord !== false && <Button size="sm" variant={recording ? 'outline' : 'primary'} icon={recording ? <X size={14} /> : <Video size={14} />} onClick={() => { if (recording && recBusy) setConfirmClose(true); else setRecording((v) => !v); }}>{recording ? 'Close recorder' : 'Record yourself'}</Button>}
          {!recording && <Button size="sm" variant={scriptOpen ? 'outline' : 'ghost'} icon={scriptOpen ? <X size={14} /> : <FileText size={14} />} onClick={() => setScriptOpen((v) => !v)} title="A script to read while you film on another camera, then upload">{scriptOpen ? 'Hide script' : 'Script to read'}</Button>}
          <label className="mp-btn mp-btn--sm mp-btn--outline">
            <Upload size={14} aria-hidden /> Upload clips
            <input type="file" hidden multiple accept="video/*,image/*" onChange={(e) => {
              const files = Array.from(e.target.files ?? []);
              e.target.value = '';
              if (!files.length) return;
              // Every file is checked before the first byte is sent.
              const problem = clipUploadProblem(files, AVATAR_VIDEO_LIMITS.upload_mb);
              if (problem) {
                setError(problem);
                return;
              }
              const ctl = new AbortController();
              setUpload({ state: { index: 1, total: files.length, fraction: 0 }, ctl });
              void run('upload', async () => {
                try {
                  await uploadClips(host, profile.id, files, { signal: ctl.signal, onState: (state) => setUpload((u) => (u && u.ctl === ctl ? { ...u, state } : u)) });
                } catch (e) {
                  if (!ctl.signal.aborted) throw e;
                } finally {
                  setUpload((u) => (u?.ctl === ctl ? null : u));
                }
              });
            }} />
          </label>
        </div>
      }>
        <ConfirmDialog
          open={confirmClose} onClose={() => setConfirmClose(false)} danger confirmLabel="Discard and close"
          title="Discard this take?" description="The take being recorded, or the one waiting for “Use this take”, is not uploaded and will be lost."
          onConfirm={() => setRecording(false)}
        />
        {recording && <Recorder framing={profile.framing} done={recorded} onBusyChange={setRecBusy} onTake={async (blob, step: AvatarRecordingStep, filename) => {
          if (blob.size > AVATAR_VIDEO_LIMITS.upload_mb * 1024 * 1024) throw new Error(`This take is larger than ${AVATAR_VIDEO_LIMITS.upload_mb} MB. Record a shorter one.`);
          await host.profiles.uploadClip(profile.id, blob, { name: `${STEP_LABEL[step] ?? step}`, step, filename });
          await onChanged();
        }} />}
        {!recording && scriptOpen && <ScriptPrompter prefs={prompter} onPrefs={setPrompter} />}
        {busy === 'upload' && (
          <div className="mp-avs-row" data-testid="avatar-upload-progress">
            <Meter label={upload ? `Uploading ${clipUploadLabel(upload.state)}` : 'Uploading'} {...(upload && upload.state.fraction > 0 ? { value: upload.state.fraction } : {})} />
            {upload && <small className="mp-avs-muted mp-num">{clipUploadLabel(upload.state)}</small>}
            {upload && <Button size="sm" variant="ghost" icon={<X size={14} />} onClick={() => upload.ctl.abort()}>Cancel</Button>}
          </div>
        )}
        {profile.clips.length === 0 ? <p className="mp-avs-muted">No footage yet.</p> : (
          <ul className="mp-avs-clips">
            {profile.clips.map((clip) => <ClipRow key={clip.id} clip={clip} onRemove={async () => { if (await confirm({ title: `Delete "${clip.name}"?`, description: 'This piece of footage is deleted from the server.', confirmLabel: 'Delete', danger: true })) void run('clip', () => host.profiles.removeClip(profile.id, clip.id)); }} />)}
          </ul>
        )}
      </Card>

      <Card title="Use as a live avatar" icon={<Radio size={16} />} subtitle={AVATAR_TIERS.live.summary}>
        {profile.prepare.state !== 'done' && profile.prepare.state !== 'stale' ? (
          <Callout tone="info">Prepare the footage first (it is prepared on its own when you make a video, or with “Prepare footage now”).</Callout>
        ) : (
          <div className="mp-avs-row">
            {(['idle', 'portrait'] as const).map((source) => (
              <Button key={source} variant={source === 'idle' ? 'primary' : 'outline'} size="sm" loading={busy === `live-${source}`} onClick={() => void run(`live-${source}`, async () => {
                const live = await host.profiles.liveLook(profile.id, source);
                if (onUseLive) onUseLive(live);
                else setLiveDone(live.look);
              })}>{source === 'idle' ? 'From my idle footage' : 'From my portrait'}{profile.live_looks?.[source] ? ' (made)' : ''}</Button>
            ))}
          </div>
        )}
        <small className="mp-avs-muted">Idle footage keeps your own calm movement (one expression); the portrait is animated and has five expressions. {profile.voice && /^v[0-9a-f]{8}$/.test(profile.voice) ? 'Your cloned voice is used live too: it takes a few seconds per sentence; a built-in voice answers at once.' : 'Pick your cloned voice on the profile to talk in it live.'}</small>
        {liveDone && <Callout tone="ok">Live look ready: pick it under Look in the live avatar.</Callout>}
      </Card>

      <Card title="Train on this person" subtitle="Fine-tunes the lip-sync model on your footage so your mouth, teeth and lips move like yours. Runs on one GPU; you can keep making videos meanwhile." icon={<GraduationCap size={16} />}>
        {!r.train_ready && <Callout tone="info">Training needs at least 2 minutes of good footage with sound (5 minutes or more works best).</Callout>}
        <div className="mp-avs-row">
          <Segmented value={preset} onChange={setPreset} options={AVATAR_TRAIN_PRESETS.map((p) => ({ value: p.id, label: p.label }))} />
          <Button variant="primary" icon={<Sparkles size={14} />} disabled={!r.train_ready} loading={busy === 'train'} onClick={() => void run('train', () => host.profiles.train(profile.id, { steps }))}>Start training ({steps} steps)</Button>
        </div>
        <small className="mp-avs-muted">{AVATAR_TRAIN_PRESETS.find((p) => p.id === preset)?.summary}</small>
        {profile.trainings.length > 0 && (
          <ul className="mp-avs-trainings">
            {profile.trainings.map((t) => (
              <li key={t.job_id}>
                <Badge tone={t.state === 'succeeded' ? 'ok' : t.state === 'failed' ? 'danger' : isActiveState(t.state) ? 'info' : 'neutral'} pulse={isActiveState(t.state)}>{t.state}</Badge>
                <span>{t.steps} steps · {new Date(t.created_at * 1000).toLocaleString()}</span>
                {isActiveState(t.state) && <Meter value={t.progress || undefined} label={t.message ?? 'Training'} />}
                {t.result && <small>{formatSeconds(t.result.train_seconds)} training on {formatSeconds(t.result.footage_seconds)} of footage · loss {t.result.final_loss?.toFixed(4) ?? '–'}</small>}
                {t.error && <small className="mp-avs-clip__error">{t.error}</small>}
                {t.state === 'succeeded' && (
                  <Switch checked={t.active} label="Use for instant videos" onChange={(on) => void run('active', () => host.profiles.update(profile.id, { active_training: on ? t.job_id : null }))} />
                )}
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}

/* ------------------------------------------------------------------------------------------------ make */

function Group({ title, children }: { title: string; children: ReactNode }) {
  return <fieldset className="mp-avs-group"><legend>{title}</legend>{children}</fieldset>;
}

async function fileData(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error(`${file.name} could not be read`));
    reader.readAsDataURL(file);
  });
}

function MakeScreen({ host, profiles, profile, onSelect, voices, onMade, onProfiles }: {
  host: AvatarStudioHost; profiles: AvatarProfileView[]; profile: AvatarProfileView | null; onSelect: (id: string) => void;
  voices: { id: string; name: string }[]; onMade: () => Promise<void>; onProfiles: () => void;
}) {
  const [settings, setSettings] = useState<AvatarRenderSettings>({ ...AVATAR_RENDER_DEFAULTS, ...(profile?.settings ?? {}) });
  const [script, setScript] = useDraft(profile ? `avs:make:${profile.id}` : null, '');
  const [mode, setMode] = useState<'script' | 'audio'>('script');
  const [audio, setAudio] = useState<File | null>(null);
  const [voice, setVoice] = useState('');
  const [background, setBackground] = useState<File | null>(null);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  useEffect(() => {
    setSettings({ ...AVATAR_RENDER_DEFAULTS, ...(profile?.settings ?? {}), framing: profile?.settings.framing ?? (profile?.framing ?? 'auto') });
    setVoice(profile?.voice ?? '');
  }, [profile?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const set = <K extends keyof AvatarRenderSettings>(key: K, value: AvatarRenderSettings[K]) => setSettings((s) => ({ ...s, [key]: value }));
  const seconds = mode === 'script' ? estimateSeconds(script) : 0;
  const minutes = useMemo(() => estimateRenderMinutes(seconds || 30, settings), [seconds, settings]);
  const trained = profile?.trainings.find((t) => t.job_id === profile.active_training);
  if (!profiles.length) {
    return <EmptyState icon={<UserRound size={22} />} title="Make a profile first" description="Record a few minutes of yourself, or upload clips. The studio checks the quality and prepares your footage." action={<Button variant="primary" onClick={onProfiles}>Go to profiles</Button>} />;
  }
  const make = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      const body: AvatarVideoRequest = { ...settings, profile: profile?.id, ...(name.trim() ? { name: name.trim() } : {}) };
      if (mode === 'script') {
        body.script = script;
        if (voice) body.voice = voice;
      } else if (audio) body.audio = await fileData(audio);
      if (settings.background === 'replace' && background) body.background_image = await fileData(background);
      await host.videos.create(body);
      await onMade();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="mp-avs-make">
      <div className="mp-avs-make__main">
        <Group title="Who">
          <div className="mp-avs-row">
            <Select value={profile?.id ?? ''} onChange={onSelect} options={profiles.map((p) => ({ value: p.id, label: `${p.name} (${formatSeconds(p.readiness.usable_seconds)})` }))} aria-label="Profile" />
            {profile && !profile.readiness.instant_ready && <Badge tone="warn">needs footage</Badge>}
            {trained && settings.engine === 'lipsync' && <Switch checked={settings.use_trained} onChange={(v) => set('use_trained', v)} label="Use trained lip-sync" />}
          </div>
        </Group>
        <Group title="What to say">
          <Segmented value={mode} onChange={setMode} options={[{ value: 'script', label: 'Script' }, { value: 'audio', label: 'Audio file' }]} />
          {mode === 'script' ? (
            <>
              <Textarea rows={8} value={script} maxLength={AVATAR_VIDEO_LIMITS.script_chars} onChange={(e) => setScript(e.target.value)} placeholder="Hi, I'm… Paste or write the script. Long scripts are spoken and animated in parts and joined smoothly." />
              <div className="mp-avs-row mp-avs-muted">
                <small>{script.length.toLocaleString()} / {AVATAR_VIDEO_LIMITS.script_chars.toLocaleString()} characters · about {formatSeconds(seconds)} of video</small>
              </div>
              <Field label="Voice" hint="Your cloned voice from the Voice tab, or a built-in one.">
                <Select value={voice} onChange={setVoice} options={[{ value: '', label: profile?.voice ? 'The profile’s voice' : 'Default voice' }, ...voices.map((v) => ({ value: v.id, label: v.name }))]} />
              </Field>
            </>
          ) : (
            <Field label="Speech" hint="WAV, MP3, M4A, OGG or FLAC; the video is as long as the audio (at most 10 minutes).">
              <input type="file" accept="audio/*,video/mp4" onChange={(e) => setAudio(e.target.files?.[0] ?? null)} />
            </Field>
          )}
        </Group>
        <Group title="Engine">
          <Segmented value={settings.engine} onChange={(v) => set('engine', v)} options={AVATAR_ENGINES.map((e) => ({ value: e.id, label: e.label }))} />
          <small className="mp-avs-muted">{AVATAR_ENGINES.find((e) => e.id === settings.engine)?.summary}</small>
          {settings.engine === 'talk' && (
            <Field label="Start from">
              <Segmented value={settings.source} onChange={(v) => set('source', v)} options={[{ value: 'footage', label: 'My footage (keeps my gestures)' }, { value: 'portrait', label: 'My portrait (new motion)' }]} />
            </Field>
          )}
        </Group>
        <Group title="Style">
          <Slider label="Gestures" value={settings.gesture} min={AVATAR_RANGES.gesture.min} max={AVATAR_RANGES.gesture.max} step={AVATAR_RANGES.gesture.step} onChange={(v) => set('gesture', v)} format={(v) => (v < 0.2 ? 'calm' : v < 0.55 ? 'natural' : 'expressive')} />
          <Slider label="Head motion" value={settings.head_motion} min={0} max={1} step={0.05} onChange={(v) => set('head_motion', v)} format={(v) => (v < 0.25 ? 'steady' : v < 0.65 ? 'natural' : 'lively')} />
          <div className="mp-avs-row">
            <Switch checked={settings.eye_contact} onChange={(v) => set('eye_contact', v)} label="Eye contact" />
            <Field label="Expression"><Select value={settings.emotion} onChange={(v) => set('emotion', v as AvatarRenderSettings['emotion'])} options={AVATAR_EMOTIONS.map((e) => ({ value: e, label: e[0]!.toUpperCase() + e.slice(1) }))} /></Field>
          </div>
          <small className="mp-avs-muted">{settings.engine === 'lipsync' ? 'Instant mode picks the stretches of your footage that match these: your own gestures, head motion and gaze.' : 'The generative engine is told these in words; it invents the motion.'}</small>
        </Group>
        <Group title="Framing and output">
          <Field label="Framing"><Segmented value={settings.framing} onChange={(v) => set('framing', v)} options={[{ value: 'auto', label: 'As recorded' }, { value: 'half_body', label: 'Half body' }, { value: 'head', label: 'Head' }]} /></Field>
          <div className="mp-avs-row">
            <Field label="Aspect"><Select value={settings.aspect} onChange={(v) => set('aspect', v as AvatarRenderSettings['aspect'])} options={AVATAR_ASPECTS.map((a) => ({ value: a, label: a === 'source' ? 'As recorded' : a }))} /></Field>
            <Field label="Resolution"><Select value={String(settings.resolution)} onChange={(v) => set('resolution', Number(v) as AvatarRenderSettings['resolution'])} options={AVATAR_RESOLUTIONS.map((r) => ({ value: String(r), label: r === 2160 ? '4K (2160p)' : `${r}p` }))} /></Field>
            <Field label="Frame rate"><Select value={String(settings.fps)} onChange={(v) => set('fps', Number(v) as AvatarRenderSettings['fps'])} options={AVATAR_FPS.map((f) => ({ value: String(f), label: `${f} fps` }))} /></Field>
          </div>
        </Group>
        <Group title="Background">
          <Segmented value={settings.background} onChange={(v) => set('background', v)} options={AVATAR_BACKGROUNDS.map((b) => ({ value: b, label: { keep: 'Keep', replace: 'Replace', blur: 'Blur', green: 'Green screen' }[b] }))} />
          {settings.background === 'replace' && (
            <div className="mp-avs-row">
              <Field label="Picture"><input type="file" accept="image/*" onChange={(e) => setBackground(e.target.files?.[0] ?? null)} /></Field>
              <Field label="or colour"><input type="color" value={settings.background_color ?? '#1d2433'} onChange={(e) => set('background_color', e.target.value)} /></Field>
            </div>
          )}
        </Group>
        <Group title="Finishing">
          <Switch checked={settings.face_restore} onChange={(v) => set('face_restore', v)} label="Face restoration (GFPGAN)" description="Sharper eyes, teeth and skin. Blended with the original so it does not look plastic." />
          {settings.face_restore && <Slider label="Restoration strength" value={settings.face_strength} min={0} max={1} step={0.05} onChange={(v) => set('face_strength', v)} format={(v) => `${Math.round(v * 100)}%`} />}
          <Switch checked={settings.upscale} onChange={(v) => set('upscale', v)} label="AI upscaling (Real-ESRGAN)" description="When the output is larger than what the engine makes." />
        </Group>
        <Group title="Quality">
          <Segmented value={settings.quality} onChange={(v) => set('quality', v)} options={[{ value: 'fast', label: 'Fast' }, { value: 'standard', label: 'Standard' }, { value: 'high', label: 'High' }]} />
          <Slider label="Lip-sync strength" value={settings.lip_sync_strength} min={1} max={3} step={0.1} onChange={(v) => set('lip_sync_strength', v)} format={(v) => v.toFixed(1)} />
          <details className="mp-avs-adv">
            <summary>Advanced</summary>
            {settings.engine === 'talk' && <Field label="Scene description" hint="Lighting, clothing, setting (generative engine)." optional><Textarea rows={2} maxLength={600} value={settings.prompt} onChange={(e) => set('prompt', e.target.value)} /></Field>}
            <Field label="Seed" optional><Input type="number" value={settings.seed ?? ''} onChange={(e) => set('seed', e.target.value === '' ? null : Math.max(0, Math.floor(Number(e.target.value))))} placeholder="random" /></Field>
            <Field label="Title" optional><Input value={name} maxLength={80} onChange={(e) => setName(e.target.value)} /></Field>
          </details>
        </Group>
      </div>
      <aside className="mp-avs-make__side">
        <Card variant="inset" title="Ready to make">
          <p className="mp-avs-muted">{profile?.name ?? '–'} · {AVATAR_ENGINES.find((e) => e.id === settings.engine)?.label} · {settings.resolution}p {settings.fps} fps</p>
          <p>About {minutes} minute{minutes === 1 ? '' : 's'} on one GPU{mode === 'script' && seconds ? ` for ${formatSeconds(seconds)} of video` : ''}.</p>
          {error && <Callout tone="danger">{error}</Callout>}
          <Button variant="primary" block icon={<Clapperboard size={15} />} loading={busy}
            disabled={!profile || (mode === 'script' ? !script.trim() : !audio)} onClick={() => void make()}>Make the video</Button>
          {profile && (
            <Button variant="ghost" size="sm" block onClick={async () => {
              await host.profiles.update(profile.id, { settings });
              setSaved(true);
              window.setTimeout(() => setSaved(false), 2000);
            }}>{saved ? 'Saved' : 'Save as this profile’s defaults'}</Button>
          )}
        </Card>
      </aside>
    </div>
  );
}

/* ------------------------------------------------------------------------------------------------ videos */

/** The shared Translate dialog's host for one way of translating a video. */
function translateHost(host: AvatarStudioHost, mode: 'relipsync' | 'rerender'): TranslateHost | null {
  const t = host.translate;
  if (!t) return null;
  return {
    options: (id) => t.options(id),
    preview: (id, request) => t.preview(id, { language: request.language, ...(request.engine ? { engine: request.engine } : {}) }),
    translate: (id, { mode: _songMode, ...request }) => t.translate(id, { ...request, mode }),
  };
}

/**
 * Delete an avatar video after asking. True when deleted, false when the person said no, `{ error }` when the
 * server refused (shown on the card; it used to be an unhandled rejection).
 */
export async function removeVideo(video: Pick<AvatarVideoView, 'id' | 'name'>, deps: { confirm: ConfirmFn; remove: (id: string) => Promise<unknown>; onChanged: () => Promise<void> }): Promise<boolean | { error: string }> {
  if (!(await deps.confirm({ title: `Delete "${video.name ?? 'Avatar video'}"?`, description: 'The video is deleted from the server. This cannot be undone.', confirmLabel: 'Delete', danger: true }))) return false;
  try {
    await deps.remove(video.id);
    await deps.onChanged();
    return true;
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
}

function VideoCard({ host, video, onChanged }: { host: AvatarStudioHost; video: AvatarVideoView; onChanged: () => Promise<void> }) {
  const [translating, setTranslating] = useState<'relipsync' | 'rerender' | null>(null);
  const dialogHost = useMemo(() => (translating ? translateHost(host, translating) : null), [host, translating]);
  // One object per video: the list refreshes every few seconds, and a new `job` would restart the open dialog.
  const translateJob = useMemo(() => ({ id: video.id, name: video.name, kind: 'avatar' }), [video.id, video.name]);
  const fromProfile = typeof video.params?.profile_id === 'string' && video.params.profile_id !== '';
  const result = video.metadata ?? {};
  const pub = video.params ?? {};
  const active = isActiveState(video.state);
  const url = useHostMedia(host, video.state === 'succeeded' ? video.video_url : null);
  const confirm = useConfirm();
  const [failed, setFailed] = useState<string | null>(null);
  const remove = async () => {
    setFailed(null);
    const r = await removeVideo(video, { confirm, remove: (id) => host.videos.remove(id), onChanged });
    if (r !== true && r !== false) setFailed(r.error);
  };
  return (
    <Card className="mp-avs-vcard" title={video.name ?? 'Avatar video'} subtitle={new Date(video.created_at * 1000).toLocaleString()} actions={
      <div className="mp-avs-row">
        {active && <Button size="sm" variant="ghost" onClick={() => void host.videos.cancel(video.id).then(onChanged)}>Cancel</Button>}
        {url && <a className="mp-btn mp-btn--sm mp-btn--outline" href={url} download={`${video.name ?? 'avatar-video'}.mp4`}><Download size={14} aria-hidden /> Download</a>}
        {video.state === 'succeeded' && host.translate && <Button size="sm" variant="ghost" icon={<Languages size={14} />} onClick={() => setTranslating('relipsync')}>Translate…</Button>}
        {video.state === 'succeeded' && host.translate && fromProfile && <Button size="sm" variant="ghost" onClick={() => setTranslating('rerender')}>Remake in another language…</Button>}
        {!active && <Button size="sm" variant="ghost" icon={<Trash2 size={14} />} aria-label="Delete video" onClick={() => void remove()} />}
      </div>
    }>
      {video.state === 'succeeded' ? (url ? <video src={url} controls playsInline className="mp-avs-vcard__video" /> : null)
        : active ? <><Meter value={video.progress || undefined} label={video.message ?? video.state} /><small className="mp-avs-muted">{video.message ?? 'Waiting for a GPU'}</small></>
          : <Callout tone="danger">{video.error?.message ?? video.state}</Callout>}
      {failed && <Callout tone="danger" title="Could not delete the video">{failed}</Callout>}
      {dialogHost && (
        <TranslateDialog job={translateJob} host={dialogHost} onClose={() => setTranslating(null)}
          onMade={() => { setTranslating(null); void onChanged(); }} />
      )}
      <div className="mp-avs-vcard__facts">
        {typeof pub.engine === 'string' && <Badge size="sm" outline>{pub.engine === 'talk' ? 'Generative' : 'Instant'}</Badge>}
        {pub.trained_with ? <Badge size="sm" tone="accent">trained</Badge> : null}
        {pub.translation && typeof pub.translation === 'object' ? <Badge size="sm" tone="info">translated: {String((pub.translation as { language?: string }).language ?? '')}</Badge> : null}
        {typeof result.seconds === 'number' && <small>{formatSeconds(result.seconds)} video</small>}
        {typeof result.render_seconds === 'number' && <small>made in {formatSeconds(result.render_seconds)} ({String(result.seconds_per_video_second)} s per second)</small>}
        {typeof result.width === 'number' && <small>{String(result.width)}×{String(result.height)} @ {String(result.fps)} fps</small>}
      </div>
    </Card>
  );
}

function VideosScreen({ host, videos, onChanged }: { host: AvatarStudioHost; videos: AvatarVideoView[]; onChanged: () => Promise<void> }) {
  if (!videos.length) return <EmptyState icon={<Film size={22} />} title="No videos yet" description="Videos you make appear here, with their progress while they are made." />;
  return <div className="mp-avs-videos">{videos.map((v) => <VideoCard key={v.id} host={host} video={v} onChanged={onChanged} />)}</div>;
}

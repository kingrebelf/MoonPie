/**
 * The avatar's settings, drawn from the server's schema: one collapsible section per group, one control per field
 * type. Looks, voices and voice samples have their own pickers; everything else is a generic control.
 */
import { preferredInputDevice, withDevice } from '@moonpie/ui/studio/devices';
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { Eye, ImagePlus, MessagesSquare, Mic, PhoneCall, Play, ScanFace, ScrollText, SlidersHorizontal, Smile, Square, Trash2, Upload, Users, X } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { Badge, Button, Dialog, Field, IconButton, IconTile, Input, Segmented, Select, Slider, Spinner, Switch, Textarea, useConfirm } from '@moonpie/ui';
import { api } from '../../api';
import type { AvatarPreset, AvatarVoices } from '../../api';
import { AuthImg } from '../studio/blobs';
import { formatRange, isSubgroup, visible } from './lib/settings';
import type { AvatarField, AvatarSchema, AvatarSettings } from './lib/settings';

export interface AvatarLook {
  id: string;
  name: string;
  builtin: boolean;
  prepared: boolean;
  chin: number | null;
  still: boolean;
  variants: string[];
  frames: number | null;
  width: number | null;
  height: number | null;
}

export interface SettingsActions {
  set(key: string, value: unknown): void;
  /** Speak a line with the current voice settings (needs the avatar on). */
  testVoice(): void;
  addLook(file: File, name: string): Promise<void>;
  deleteLook(look: AvatarLook): Promise<void>;
  addVoice(file: Blob, filename: string, name: string): Promise<void>;
  voiceFromCall(name: string): Promise<void>;
  deleteVoice(id: string): Promise<void>;
  /** Mute the call while the user records a voice sample, so the avatar does not answer the reading. */
  setRecording(on: boolean): void;
}

export interface SettingsPanelProps {
  schema: AvatarSchema;
  settings: AvatarSettings;
  looks: AvatarLook[];
  voices: AvatarVoices | null;
  /** Look being prepared right now, and the expression it is at. */
  preparing: { look: string | null; variant: string | null };
  /** Power is on, so a voice test and "use this call" can work. */
  on: boolean;
  open: Record<string, boolean>;
  onToggle(id: string, open: boolean): void;
  actions: SettingsActions;
}

const str = (v: unknown): string => (typeof v === 'string' ? v : v === undefined || v === null ? '' : String(v));

/** A small dialog that asks for one name; resolves through `onDone`. */
export function NameDialog({ ask, onClose }: { ask: { title: string; initial: string; max: number; confirm: string; onDone: (name: string) => void } | null; onClose: () => void }) {
  const [name, setName] = useState('');
  const id = useId();
  useEffect(() => {
    if (ask) setName(ask.initial);
  }, [ask]);
  const submit = () => {
    const value = name.trim();
    if (!ask || !value) return;
    ask.onDone(value);
    onClose();
  };
  return (
    <Dialog
      open={ask !== null}
      onClose={onClose}
      title={ask?.title}
      width={420}
      footer={<><Button variant="ghost" onClick={onClose}>Cancel</Button><Button variant="primary" disabled={!name.trim()} onClick={submit} data-testid="avatar-name-confirm">{ask?.confirm ?? 'Save'}</Button></>}
    >
      <form onSubmit={(e) => { e.preventDefault(); submit(); }}>
        <Field label="Name" htmlFor={id}>
          <Input id={id} value={name} maxLength={ask?.max ?? 40} autoFocus onChange={(e) => setName(e.target.value)} data-testid="avatar-name-input" />
        </Field>
      </form>
    </Dialog>
  );
}

// ---- looks ----------------------------------------------------------------------------------------------------

const LOOK_TYPES = 'image/png,image/jpeg,image/webp,video/mp4,video/quicktime,video/webm';

function LookPicker({ field, value, looks, preparing, chin, actions }: { field: AvatarField; value: string; looks: AvatarLook[]; preparing: SettingsPanelProps['preparing']; chin: number; actions: SettingsActions }) {
  const input = useRef<HTMLInputElement>(null);
  const [pending, setPending] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [remove, setRemove] = useState<AvatarLook | null>(null);
  const upload = async (file: File, name: string) => {
    setBusy(true);
    try {
      await actions.addLook(file, name);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="av-field" data-key={field.key}>
      <div className="av-field__label" id={`av-f-${field.key}`}>{field.label}</div>
      <div className="av-looks" role="radiogroup" aria-labelledby={`av-f-${field.key}`}>
        {looks.map((look) => {
          const selected = look.id === value;
          const isPreparing = preparing.look === look.id;
          const ready = look.prepared && look.chin === chin;
          return (
            <div key={look.id} className={`av-look${selected ? ' av-look--on' : ''}`}>
              <button type="button" role="radio" aria-checked={selected} className="av-look__pick" onClick={() => actions.set('look', look.id)} data-testid={`avatar-look-${look.id}`} title={look.name}>
                <span className="av-look__img">
                  <AuthImg src={api.studio.avatar.posterUrl(look.id)} alt="" fallback={<span className="av-look__ph" aria-hidden>{look.name.slice(0, 1).toUpperCase()}</span>} />
                  {isPreparing && <span className="av-look__busy"><Spinner size={16} /></span>}
                </span>
                <span className="av-look__name">{look.name}</span>
                <span className="av-look__meta">
                  {isPreparing ? `Preparing${preparing.variant && preparing.variant !== 'neutral' ? ' expressions' : ''}…` : ready ? (look.still ? `${look.variants.length} expression${look.variants.length === 1 ? '' : 's'}` : 'From a clip') : 'Prepared on first use'}
                </span>
              </button>
              {!look.builtin && (
                <IconButton label={`Delete the look ${look.name}`} size="sm" className="av-look__del" onClick={() => setRemove(look)}><X size={13} /></IconButton>
              )}
            </div>
          );
        })}
        <button type="button" className="av-look av-look--add" onClick={() => input.current?.click()} disabled={busy} data-testid="avatar-look-add">
          <span className="av-look__img">{busy ? <Spinner size={18} /> : <ImagePlus size={20} aria-hidden />}</span>
          <span className="av-look__name">{busy ? 'Uploading…' : 'Add a face'}</span>
          <span className="av-look__meta">Picture or short clip</span>
        </button>
      </div>
      <input
        ref={input}
        type="file"
        accept={LOOK_TYPES}
        hidden
        data-testid="avatar-look-file"
        onChange={(e) => {
          const file = e.target.files?.[0] ?? null;
          e.target.value = '';
          if (file) setPending(file);
        }}
      />
      {looks.length === 0 && <p className="av-note">No face exists on this server yet. Add a front-facing picture (PNG, JPG, WebP) or a short clip (MP4, MOV, WebM) of one person, up to 120 MB.</p>}
      {field.help && <p className="av-note">{field.help}</p>}
      <NameDialog
        ask={pending ? { title: 'Name this look', initial: pending.name.replace(/\.[^.]+$/, '').slice(0, 30), max: 40, confirm: 'Add the look', onDone: (name) => void upload(pending, name) } : null}
        onClose={() => setPending(null)}
      />
      <Dialog
        open={remove !== null}
        onClose={() => setRemove(null)}
        title={`Delete the look “${remove?.name ?? ''}”?`}
        description="Its picture and the prepared face are removed from the server."
        width={420}
        footer={<><Button variant="ghost" onClick={() => setRemove(null)}>Keep it</Button><Button variant="danger" onClick={() => { const look = remove; setRemove(null); if (look) void actions.deleteLook(look); }}>Delete</Button></>}
      />
    </div>
  );
}

// ---- voices ---------------------------------------------------------------------------------------------------

function VoiceSelect({ field, value, voices, on, actions }: { field: Extract<AvatarField, { type: 'voice' }>; value: string; voices: AvatarVoices | null; on: boolean; actions: SettingsActions }) {
  const id = useId();
  const groups = new Map<string, AvatarVoices['kokoro']>();
  for (const v of voices?.kokoro ?? []) groups.set(v.language, [...(groups.get(v.language) ?? []), v]);
  const known = (voices?.kokoro ?? []).some((v) => v.id === value);
  return (
    <div className="av-field" data-key={field.key}>
      <label className="av-field__label" htmlFor={id}>{field.label}</label>
      <div className="av-row">
        <select id={id} className="mp-select" value={value} onChange={(e) => actions.set(field.key, e.target.value)} data-testid={`avatar-field-${field.key}`}>
          {field.optional && <option value="">None</option>}
          {!known && value !== '' && <option value={value}>{value}</option>}
          {[...groups.entries()].map(([language, rows]) => (
            <optgroup key={language} label={language}>
              {rows.map((v) => <option key={v.id} value={v.id}>{v.name} · {v.gender}</option>)}
            </optgroup>
          ))}
        </select>
        {!field.optional && <Button icon={<Play size={14} />} disabled={!on} title={on ? 'Hear this voice' : 'Switch the avatar on to hear the voice'} onClick={actions.testVoice} data-testid="avatar-voice-test">Test</Button>}
      </div>
      {field.help && <p className="av-note">{field.help}</p>}
    </div>
  );
}

// No noise filtering while recording a sample: the copy keeps more of the real voice.
const READ_ALOUD = 'When the sunlight strikes raindrops in the air, they act like a prism and form a rainbow. I like to take my time in the morning, make a strong cup of coffee, and think about the day ahead before the phone starts ringing. Honestly? Some days go better than others, but that is half the fun.';
const RECORD_SECONDS = 15;

function SamplePicker({ field, value, voices, on, actions }: { field: AvatarField; value: string; voices: AvatarVoices | null; on: boolean; actions: SettingsActions }) {
  const id = useId();
  const file = useRef<HTMLInputElement>(null);
  const [ask, setAsk] = useState<{ title: string; initial: string; onDone: (name: string) => void } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [left, setLeft] = useState<number | null>(null);
  const [recordError, setRecordError] = useState('');
  const recorder = useRef<MediaRecorder | null>(null);
  const samples = voices?.samples ?? [];
  const confirm = useConfirm();

  const run = async (label: string, send: () => Promise<void>) => {
    setBusy(label);
    try {
      await send();
    } finally {
      setBusy(null);
    }
  };
  useEffect(() => () => recorder.current?.stop(), []);

  const record = async () => {
    if (recorder.current) return recorder.current.stop();
    setRecordError('');
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined' || !window.isSecureContext) {
      setRecordError('This browser cannot record here. Upload a recording instead.');
      return;
    }
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: withDevice({ echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 }, preferredInputDevice('audioinput')) });
    } catch (e) {
      setRecordError(`The microphone could not be opened (${e instanceof Error ? e.message : String(e)}). Upload a recording instead.`);
      return;
    }
    actions.setRecording(true);
    const parts: Blob[] = [];
    const r = new MediaRecorder(stream);
    recorder.current = r;
    let remaining = RECORD_SECONDS;
    setLeft(remaining);
    const timer = setInterval(() => {
      remaining -= 1;
      setLeft(remaining);
      if (remaining <= 0) r.stop();
    }, 1000);
    r.ondataavailable = (e) => parts.push(e.data);
    r.onstop = () => {
      clearInterval(timer);
      recorder.current = null;
      for (const t of stream.getTracks()) t.stop();
      setLeft(null);
      actions.setRecording(false);
      if (RECORD_SECONDS - remaining < 5) {
        setRecordError('Too short: at least 5 seconds are needed.');
        return;
      }
      const blob = new Blob(parts, { type: r.mimeType || 'audio/webm' });
      setAsk({ title: 'Name this voice', initial: 'My voice', onDone: (name) => void run('Making the voice…', () => actions.addVoice(blob, 'voice.webm', name)) });
    };
    r.start();
  };

  return (
    <div className="av-field" data-key={field.key}>
      <label className="av-field__label" htmlFor={id}>{field.label}</label>
      <div className="av-row">
        <Select id={id} value={value} onChange={(v) => actions.set(field.key, v)} options={[{ value: '', label: 'Default voice' }, ...samples.map((s) => ({ value: s.id, label: str(s.name) || s.id }))]} data-testid="avatar-field-sample" />
        <Button icon={<Play size={14} />} disabled={!on} title={on ? 'Hear this voice' : 'Switch the avatar on to hear the voice'} onClick={actions.testVoice}>Test</Button>
        <IconButton label="Delete this voice sample" variant="outline" disabled={!value} onClick={async () => {
          const name = str(samples.find((x) => x.id === value)?.name) || 'this voice sample';
          if (await confirm({ title: `Delete ${name}?`, description: 'The recording is deleted from the server. Characters that use it fall back to the default voice.', confirmLabel: 'Delete', danger: true })) void run('Deleting…', () => actions.deleteVoice(value));
        }}><Trash2 size={14} /></IconButton>
      </div>
      <div className="av-row av-row--wrap">
        <Button size="sm" icon={left === null ? <Mic size={14} /> : <Square size={12} />} variant={left === null ? 'default' : 'danger'} onClick={() => void record()} disabled={busy !== null}>
          {left === null ? 'Record my voice' : `Stop (${left}s)`}
        </Button>
        <Button size="sm" icon={<Upload size={14} />} onClick={() => file.current?.click()} disabled={busy !== null || left !== null} data-testid="avatar-voice-upload">Upload a recording</Button>
        <Button size="sm" icon={<PhoneCall size={14} />} disabled={busy !== null || left !== null || !on} title={on ? 'Make a voice from what you have said in this call' : 'Start a call first'} onClick={() => setAsk({ title: 'Name this voice', initial: 'My voice', onDone: (name) => void run('Making the voice…', () => actions.voiceFromCall(name)) })} data-testid="avatar-voice-from-call">
          Use this call
        </Button>
        {busy && <span className="av-inline" role="status"><Spinner size={14} /> {busy}</span>}
      </div>
      <input
        ref={file}
        type="file"
        accept="audio/*,video/mp4,video/webm"
        hidden
        data-testid="avatar-voice-file"
        onChange={(e) => {
          const picked = e.target.files?.[0] ?? null;
          e.target.value = '';
          if (picked) setAsk({ title: 'Name this voice', initial: picked.name.replace(/\.[^.]+$/, '').slice(0, 30), onDone: (name) => void run('Making the voice…', () => actions.addVoice(picked, picked.name, name)) });
        }}
      />
      {left !== null && <p className="av-note av-note--read" role="status">Recording. Read this aloud in your normal voice: “{READ_ALOUD}”</p>}
      {recordError && <p className="av-note av-note--bad" role="alert">{recordError}</p>}
      {field.help && <p className="av-note">{field.help}</p>}
      <NameDialog ask={ask ? { ...ask, max: 40, confirm: 'Make the voice' } : null} onClose={() => setAsk(null)} />
    </div>
  );
}

// ---- generic fields -------------------------------------------------------------------------------------------

function Chips({ field, value, onChange }: { field: Extract<AvatarField, { type: 'chips' }>; value: string; onChange: (v: string) => void }) {
  const labelId = `av-f-${field.key}`;
  return (
    <div className="av-field" data-key={field.key}>
      <div className="av-field__label" id={labelId}>{field.label}</div>
      <div className="av-chips" role="radiogroup" aria-labelledby={labelId}>
        {field.options.map(([k, label]) => (
          <button key={k} type="button" role="radio" aria-checked={k === value} className={`av-chip${k === value ? ' av-chip--on' : ''}`} onClick={() => onChange(k)}>{label}</button>
        ))}
      </div>
      {field.help && <p className="av-note">{field.help}</p>}
    </div>
  );
}

function TextField({ field, value, onChange }: { field: Extract<AvatarField, { type: 'text' | 'textarea' }>; value: string; onChange: (v: string) => void }) {
  const id = useId();
  const max = field.max ?? 200;
  return (
    <div className="av-field" data-key={field.key}>
      <label className="av-field__label" htmlFor={id}>
        {field.label}
        {field.type === 'textarea' && value.length > max * 0.8 && <span className="av-field__count mp-num">{value.length} / {max}</span>}
      </label>
      {field.type === 'text'
        ? <Input id={id} value={value} maxLength={max} placeholder={field.placeholder} onChange={(e) => onChange(e.target.value)} data-testid={`avatar-field-${field.key}`} />
        : <Textarea id={id} value={value} maxLength={max} rows={field.rows ?? 3} placeholder={field.placeholder} onChange={(e) => onChange(e.target.value)} data-testid={`avatar-field-${field.key}`} />}
      {field.help && <p className="av-note">{field.help}</p>}
    </div>
  );
}

function FieldControl({ field, props }: { field: AvatarField; props: SettingsPanelProps }): ReactNode {
  const { settings, actions } = props;
  if (!visible(field, settings)) return null;
  const value = settings[field.key];
  switch (field.type) {
    case 'toggle':
      return (
        <div className="av-field" data-key={field.key}>
          <Switch checked={value === true} onChange={(v) => actions.set(field.key, v)} label={field.label} description={field.help} />
        </div>
      );
    case 'range':
      return (
        <div className="av-field" data-key={field.key}>
          <Slider value={Number(value ?? field.default)} min={field.min} max={field.max} step={field.step} label={field.label} format={(v) => formatRange(field, v)} onChange={(v) => actions.set(field.key, v)} />
          {field.help && <p className="av-note">{field.help}</p>}
        </div>
      );
    case 'text':
    case 'textarea':
      return <TextField field={field} value={str(value)} onChange={(v) => actions.set(field.key, v)} />;
    case 'select': {
      const id = `av-s-${field.key}`;
      return (
        <div className="av-field" data-key={field.key}>
          <label className="av-field__label" htmlFor={id}>{field.label}</label>
          <Select id={id} value={str(value)} onChange={(v) => actions.set(field.key, v)} options={field.options.map(([k, label]) => ({ value: k, label }))} data-testid={`avatar-field-${field.key}`} />
          {field.help && <p className="av-note">{field.help}</p>}
        </div>
      );
    }
    case 'seg':
      return (
        <div className="av-field" data-key={field.key}>
          <div className="av-field__label" id={`av-f-${field.key}`}>{field.label}</div>
          <Segmented value={str(value)} onChange={(v) => actions.set(field.key, v)} options={field.options.map(([k, label]) => ({ value: k, label }))} aria-label={field.label} size="sm" />
          {field.help && <p className="av-note">{field.help}</p>}
        </div>
      );
    case 'chips':
      return <Chips field={field} value={str(value)} onChange={(v) => actions.set(field.key, v)} />;
    case 'look':
      return <LookPicker field={field} value={str(value)} looks={props.looks} preparing={props.preparing} chin={Number(settings['chin'] ?? 10)} actions={actions} />;
    case 'voice':
      return <VoiceSelect field={field} value={str(value)} voices={props.voices} on={props.on} actions={actions} />;
    case 'sample':
      return <SamplePicker field={field} value={str(value)} voices={props.voices} on={props.on} actions={actions} />;
    default:
      return null;
  }
}

/** The icon of each settings group the server sends (avatar-settings.ts); a new group falls back to sliders. */
const GROUP_ICONS: Record<string, LucideIcon> = { look: ScanFace, voice: Mic, personality: Smile, rules: ScrollText, conversation: MessagesSquare, vision: Eye };
const AV_TONE = 'var(--st-kind, var(--mp-violet))';

export function SettingsPanel(props: SettingsPanelProps) {
  return (
    <div className="av-groups">
      {props.schema.groups.map((group) => (
        <details key={group.id} className="av-group" open={props.open[group.id] === true} onToggle={(e) => props.onToggle(group.id, (e.currentTarget as HTMLDetailsElement).open)} data-testid={`avatar-group-${group.id}`}>
          <summary><span className="av-group__title"><IconTile icon={GROUP_ICONS[group.id] ?? SlidersHorizontal} size="sm" tone={AV_TONE} /><h2>{group.title}</h2></span></summary>
          <div className="av-group__body">
            {group.fields.map((field) =>
              isSubgroup(field) ? (
                <details key={field.group} className="av-sub">
                  <summary>{field.group}</summary>
                  <div className="av-group__body">{field.fields.map((sub) => <FieldControl key={sub.key} field={sub} props={props} />)}</div>
                </details>
              ) : (
                <FieldControl key={field.key} field={field} props={props} />
              ),
            )}
          </div>
        </details>
      ))}
    </div>
  );
}

// ---- presets --------------------------------------------------------------------------------------------------

export function PresetBar({ presets, active, onPick, onSave, onDelete, onReset }: { presets: AvatarPreset[]; active: string; onPick(p: AvatarPreset): void; onSave(name: string): void; onDelete(p: AvatarPreset): void; onReset(): void }) {
  const [ask, setAsk] = useState(false);
  return (
    <section className="av-presets" aria-labelledby="av-presets-h">
      <div className="av-group__title"><IconTile icon={Users} size="sm" tone={AV_TONE} /><h2 id="av-presets-h">Characters</h2></div>
      <div className="av-chips" role="group" aria-label="Characters">
        {presets.map((p) => (
          <span key={p.id} className={`av-chip av-chip--preset${p.id === active ? ' av-chip--on' : ''}`}>
            <button type="button" aria-pressed={p.id === active} onClick={() => onPick(p)} data-testid={`avatar-preset-${p.id}`}>{p.name}</button>
            {!p.builtin && <button type="button" className="av-chip__x" aria-label={`Delete the character ${p.name}`} title="Delete this character" onClick={() => onDelete(p)}><X size={12} aria-hidden /></button>}
          </span>
        ))}
        {presets.length === 0 && <Badge tone="neutral">None yet</Badge>}
      </div>
      <div className="av-row av-row--wrap">
        <Button size="sm" onClick={() => setAsk(true)} data-testid="avatar-preset-save">Save current as…</Button>
        <Button size="sm" variant="ghost" onClick={onReset}>Reset all</Button>
      </div>
      <p className="av-note">A character sets the face, voice and personality together. Change anything below afterwards.</p>
      <NameDialog ask={ask ? { title: 'Save this character', initial: '', max: 60, confirm: 'Save', onDone: onSave } : null} onClose={() => setAsk(false)} />
    </section>
  );
}

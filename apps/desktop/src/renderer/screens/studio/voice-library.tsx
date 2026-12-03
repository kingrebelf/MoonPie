/**
 * The Voice tab's library: the list of saved voices (clones and blends) with play, details, edit and delete, a way to
 * delete several at once, the blend dialog (mix 2 or 3 Kokoro voices), the edit dialog (name, description, language,
 * tags) and the details dialog (engine, consent, owner, source, mix). Ported from the web studio's BlendDialog and
 * EditVoiceDialog; every server call goes through main (`studio.voiceBlend`, `studio.voiceUpdate`, `studio.voice`,
 * `studio.voiceRemove`).
 */
import { useEffect, useId, useMemo, useState, type ReactNode } from 'react';
import {
  AudioLines,
  Blend,
  CalendarClock,
  CheckSquare,
  Clock,
  Cpu,
  History,
  Info,
  Languages,
  Mic,
  Pencil,
  Play,
  Plus,
  Search,
  ShieldCheck,
  ShieldQuestion,
  Shapes,
  Tag,
  Timer,
  Trash2,
  User,
  X,
} from 'lucide-react';
import { Badge, Button, Callout, Checkbox, ConfirmDialog, Dialog, Field, IconButton, IconTile, Input, Select, Skeleton, Slider, Spinner, Textarea, Tooltip } from '@moonpie/ui';
import type { BuiltinVoice, VoiceLibraryEntry, VoiceMixPart } from '@moonpie/shared';
import { STUDIO_INCOGNITO_OFF_TEXT } from '../../../shared/media';
import { call, errorMessage } from '../../lib/ipc';
import { bytesUrl } from './blobs';
import {
  MAX_DESCRIPTION,
  MAX_NAME,
  blendRequest,
  blendableVoices,
  canChange,
  editDraftOf,
  mixRows,
  nextBlendVoice,
  normaliseMix,
  sortLibrary,
  startingMix,
  updateRequest,
  validateBlend,
  validateEdit,
  voiceFacts,
  type EditDraft,
  type FactIcon,
} from './voice-library-model';
import { hasRecordings, profileLine } from './voice-profile-model';
import './voice-library.css';

const BLEND_LINE = 'Hello! This is a blend of voices. How does it sound?';
const SEARCH_FROM = 6;

type Toast = (tone: 'ok' | 'danger', title: string, body?: string) => void;

/* ---------------------------------------------------------------- list */

export interface VoiceLibraryProps {
  library: VoiceLibraryEntry[];
  builtins: BuiltinVoice[];
  /** The voice picked in the form (highlighted). */
  current: string;
  incognito: boolean;
  onUse: (entry: VoiceLibraryEntry) => void;
  onPlay: (id: string) => void;
  onDetails: (entry: VoiceLibraryEntry) => void;
  onEdit: (entry: VoiceLibraryEntry) => void;
  onDelete: (entry: VoiceLibraryEntry) => void;
  /** Delete these voices (after the user confirmed); resolves when done. */
  onDeleteMany: (entries: VoiceLibraryEntry[]) => Promise<void>;
  /** Open a clone's recordings (voice profile): add, check, keep or drop recordings; range; voice model. */
  onRecordings?: (entry: VoiceLibraryEntry) => void;
}

/** Every saved voice the caller can see, with its actions; "Select" deletes several at once. */
export function VoiceLibrary({ library, builtins, current, incognito, onUse, onPlay, onDetails, onEdit, onDelete, onDeleteMany, onRecordings }: VoiceLibraryProps) {
  const [query, setQuery] = useState('');
  const [selecting, setSelecting] = useState(false);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [confirming, setConfirming] = useState(false);
  const sorted = useMemo(() => sortLibrary(library), [library]);
  const q = query.trim().toLowerCase();
  const shown = q ? sorted.filter((v) => v.name.toLowerCase().includes(q) || v.tags.some((t) => t.toLowerCase().includes(q)) || v.description.toLowerCase().includes(q)) : sorted;
  const changeable = shown.filter(canChange);
  const chosen = sorted.filter((v) => picked.has(v.id));

  // Voices that left the library leave the selection too.
  useEffect(() => {
    setPicked((p) => new Set([...p].filter((id) => library.some((v) => v.id === id))));
  }, [library]);

  if (!library.length) {
    return (
      <div className="sd-vlib-empty" data-testid="voice-library-empty">
        <span className="sd-vlib-empty__art" aria-hidden>
          <IconTile icon={AudioLines} tone="gold" size="md" />
          <IconTile icon={Blend} tone="violet" size="md" />
        </span>
        <p className="sd-vnote">No saved voices yet. Clone one from a recording, or blend two or three built-in voices into a new one.</p>
      </div>
    );
  }

  const toggle = (id: string, on: boolean) => setPicked((p) => {
    const next = new Set(p);
    if (on) next.add(id);
    else next.delete(id);
    return next;
  });
  const stopSelecting = () => {
    setSelecting(false);
    setPicked(new Set());
  };

  return (
    <div className="sd-vlib" data-testid="voice-library">
      <div className="sd-vlib__bar">
        {library.length >= SEARCH_FROM && (
          <span className="sd-vlib__search">
            <Search size={13} aria-hidden />
            <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Find a voice by name or tag" aria-label="Find a saved voice" data-testid="voice-library-search" />
          </span>
        )}
        <span className="sd-vlib__spacer" />
        {selecting ? (
          <>
            <Button type="button" size="sm" variant="ghost" onClick={() => setPicked(chosen.length === changeable.length ? new Set() : new Set(changeable.map((v) => v.id)))} data-testid="voice-select-all">
              {chosen.length === changeable.length && changeable.length ? 'Select none' : 'Select all'}
            </Button>
            <Button type="button" size="sm" variant="danger" icon={<Trash2 size={13} />} disabled={!chosen.length || incognito} onClick={() => setConfirming(true)} data-testid="voice-delete-selected">
              Delete {chosen.length || ''}
            </Button>
            <IconButton size="sm" variant="ghost" label="Stop selecting" onClick={stopSelecting}>
              <X size={13} />
            </IconButton>
          </>
        ) : (
          library.some(canChange) && (
            <Tooltip content={incognito ? STUDIO_INCOGNITO_OFF_TEXT : 'Tick several of your voices and delete them together'}>
              <Button type="button" size="sm" variant="ghost" icon={<CheckSquare size={13} />} disabled={incognito} onClick={() => setSelecting(true)} data-testid="voice-select">
                Select
              </Button>
            </Tooltip>
          )
        )}
      </div>
      <ul className="sd-vlib__list" data-testid="voice-mine">
        {shown.map((v) => {
          const mine = canChange(v);
          const on = current === v.id;
          return (
            <li key={v.id} className={`sd-vlib__row${on ? ' is-on' : ''}`} data-testid={`voice-row-${v.id}`}>
              {selecting && (
                <span className="sd-vlib__tick">
                  <Checkbox checked={picked.has(v.id)} disabled={!mine} onChange={(c) => toggle(v.id, c)} aria-label={`Select ${v.name}`} />
                </span>
              )}
              <IconTile icon={v.type === 'clone' ? AudioLines : Blend} tone={v.type === 'clone' ? 'gold' : 'violet'} size="sm" className="sd-vlib__icon" />
              <button type="button" className="sd-vlib__main" onClick={() => onUse(v)} title={on ? 'The voice in use' : `Speak with ${v.name}`}>
                <span className="sd-vlib__name mp-truncate">
                  <b>{v.name}</b>
                  <span className="muted small">
                    {v.type === 'clone' ? (v.profile ? profileLine(v.profile) : `clone${v.seconds ? ` · ${v.seconds.toFixed(1)} s` : ''}`) : 'blend'}
                    {v.owner === 'shared' ? ' · shared' : v.owner === 'other' ? " · another user's" : ''}
                  </span>
                </span>
                {v.type === 'blend' && v.mix?.length ? <MixBar rows={mixRows(v.mix, builtins)} compact /> : null}
                {v.tags.length > 0 && (
                  <span className="sd-vlib__tags">
                    {v.tags.slice(0, 4).map((t) => (
                      <span key={t} className="sd-vlib__tag">
                        <Tag size={9} aria-hidden /> {t}
                      </span>
                    ))}
                  </span>
                )}
              </button>
              <IconButton size="sm" variant="ghost" label={`Play ${v.name}`} onClick={() => onPlay(v.id)}>
                <Play size={13} />
              </IconButton>
              <IconButton size="sm" variant="ghost" label={`Details of ${v.name}`} onClick={() => onDetails(v)} data-testid={`voice-details-${v.id}`}>
                <Info size={13} />
              </IconButton>
              {mine && onRecordings && hasRecordings(v) && (
                <IconButton size="sm" variant="ghost" label={`Recordings of ${v.name}: add, check and choose them; singing range; voice model`} onClick={() => onRecordings(v)} data-testid={`voice-recordings-${v.id}`}>
                  <Mic size={13} />
                </IconButton>
              )}
              {mine && (
                <>
                  <IconButton size="sm" variant="ghost" label={incognito ? 'Editing voices is off while incognito' : `Edit ${v.name}`} disabled={incognito} onClick={() => onEdit(v)} data-testid={`voice-edit-${v.id}`}>
                    <Pencil size={13} />
                  </IconButton>
                  <IconButton size="sm" variant="ghost" label={incognito ? 'Deleting voices is off while incognito' : `Delete ${v.name}`} disabled={incognito} onClick={() => onDelete(v)} data-testid={`voice-delete-${v.id}`}>
                    <Trash2 size={13} />
                  </IconButton>
                </>
              )}
            </li>
          );
        })}
        {!shown.length && <li className="sd-vnote muted">No saved voice matches “{query}”.</li>}
      </ul>
      <ConfirmDialog
        open={confirming}
        onClose={() => setConfirming(false)}
        onConfirm={async () => {
          await onDeleteMany(chosen);
          stopSelecting();
        }}
        danger
        confirmLabel={`Delete ${chosen.length}`}
        title={`Delete ${chosen.length} ${chosen.length === 1 ? 'voice' : 'voices'}?`}
        description={`${chosen.map((v) => v.name).join(', ')}. Their samples are removed from the server. Lines already spoken with them stay in the history.`}
      />
    </div>
  );
}

/** A blend's share of each voice, as coloured segments with a legend. */
export function MixBar({ rows, compact }: { rows: { voice: string; label: string; percent: number }[]; compact?: boolean }) {
  return (
    <span className={`sd-mixbar${compact ? ' is-compact' : ''}`} data-testid="voice-mixbar">
      <span className="sd-mixbar__track" role="img" aria-label={rows.map((r) => `${r.label} ${r.percent}%`).join(', ')}>
        {rows.map((r, i) => (
          <span key={r.voice} className={`sd-mixbar__seg is-${i}`} style={{ width: `${Math.max(2, r.percent)}%` }} />
        ))}
      </span>
      {!compact && (
        <span className="sd-mixbar__legend">
          {rows.map((r, i) => (
            <span key={r.voice}>
              <i className={`sd-mixbar__dot is-${i}`} aria-hidden />
              {r.label} <b className="mp-num">{r.percent}%</b>
            </span>
          ))}
        </span>
      )}
    </span>
  );
}

/* ---------------------------------------------------------------- blend */

/**
 * Mix 2 or 3 Kokoro voices by weight into a named voice (the server averages their style vectors). With `editing`,
 * changes that blend instead (name, description, tags, accent and mix).
 */
export function BlendDialog({
  open,
  onClose,
  onSaved,
  builtins,
  languages,
  editing,
  play,
  toast,
}: {
  open: boolean;
  onClose: () => void;
  onSaved: (entry: VoiceLibraryEntry) => void;
  builtins: BuiltinVoice[];
  languages: Record<string, string>;
  editing?: VoiceLibraryEntry | null;
  play: (url: string) => Promise<void>;
  toast: Toast;
}) {
  const own = useMemo(() => blendableVoices(builtins), [builtins]);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [tags, setTags] = useState('');
  const [language, setLanguage] = useState('');
  const [parts, setParts] = useState<VoiceMixPart[]>([]);
  const [tried, setTried] = useState(false);
  const [busy, setBusy] = useState(false);
  const [hearing, setHearing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ids = { name: useId(), desc: useId(), tags: useId() };

  useEffect(() => {
    if (!open) return;
    setName(editing?.name ?? '');
    setDescription(editing?.description ?? '');
    setTags(editing?.tags.join(', ') ?? '');
    setLanguage(editing?.language ?? '');
    setParts(startingMix(own, editing));
    setTried(false);
    setError(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, editing]);

  const problem = validateBlend(name, parts);
  const shares = normaliseMix(parts);
  const options = own.map((v) => ({ value: v.id, label: `${v.name ?? v.id}${v.language ? ` · ${v.language}` : ''}${v.gender ? `, ${v.gender}` : ''}` }));
  const setPart = (i: number, change: Partial<VoiceMixPart>) => setParts((ps) => ps.map((p, j) => (j === i ? { ...p, ...change } : p)));

  const hear = async () => {
    if (shares.length < 2) return;
    setHearing(true);
    setError(null);
    try {
      const res = await call('studio.speech', { input: BLEND_LINE, voice: shares[0]!.voice, mix: shares, ...(language ? { language } : {}), response_format: 'mp3' });
      await play(await bytesUrl(`blend-draft:${Date.now()}`, res));
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setHearing(false);
    }
  };

  const save = async () => {
    setTried(true);
    if (problem || busy) return;
    setBusy(true);
    setError(null);
    try {
      const draft = { name, description, tags, language, parts };
      let entry: VoiceLibraryEntry;
      if (editing) {
        const req = updateRequest(editing, draft, parts);
        entry = req ? await call('studio.voiceUpdate', req) : editing;
      } else entry = await call('studio.voiceBlend', blendRequest(draft));
      toast('ok', editing ? 'Blend saved' : 'Blend made', entry.name);
      onSaved(entry);
      onClose();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={
        <span className="sd-vdlg-title">
          <IconTile icon={Blend} tone="violet" size="sm" /> {editing ? `Edit ${editing.name}` : 'Blend voices'}
        </span>
      }
      description="Kokoro voices are style vectors: a blend is their weighted average, a new voice in between. Blends always speak with Kokoro."
      width={580}
      footer={
        <>
          <Button variant="ghost" icon={hearing ? <Spinner size={14} /> : <Play size={14} />} disabled={hearing || shares.length < 2} onClick={() => void hear()} data-testid="voice-blend-hear">
            Hear it
          </Button>
          <Button variant="gold" loading={busy} icon={<Blend size={14} />} onClick={() => void save()} data-testid="voice-blend-save">
            {editing ? 'Save' : 'Save the blend'}
          </Button>
        </>
      }
    >
      <form
        className="sd-vclone"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
        noValidate
        data-testid="voice-blend"
      >
        {own.length < 2 && <Callout tone="warn">This server lists fewer than two built-in Kokoro voices, so there is nothing to blend.</Callout>}
        <div className="sd-vblend">
          {parts.map((p, i) => (
            <div className="sd-vblend__part" key={i} data-testid="voice-blend-part">
              <i className={`sd-mixbar__dot is-${i}`} aria-hidden />
              <Select<string> value={p.voice} onChange={(voice) => setPart(i, { voice })} options={options.some((o) => o.value === p.voice) ? options : [{ value: p.voice, label: p.voice }, ...options]} aria-label={`Voice ${i + 1}`} />
              <Slider aria-label={`Weight of voice ${i + 1}`} value={p.weight} min={0.05} max={1} step={0.05} format={() => `${Math.round((shares[i]?.weight ?? 0) * 100)}%`} onChange={(weight) => setPart(i, { weight })} />
              <IconButton size="sm" variant="ghost" label={`Remove voice ${i + 1}`} disabled={parts.length <= 2} onClick={() => setParts((ps) => ps.filter((_, j) => j !== i))}>
                <Trash2 size={14} />
              </IconButton>
            </div>
          ))}
        </div>
        {parts.length < 3 && (
          <Button type="button" size="sm" variant="ghost" icon={<Plus size={14} />} onClick={() => setParts((ps) => [...ps, { voice: nextBlendVoice(own, ps), weight: 0.33 }])} data-testid="voice-blend-add">
            Add a third voice
          </Button>
        )}
        {shares.length >= 2 && (
          <div aria-live="polite" data-testid="voice-blend-shares">
            <MixBar rows={mixRows(shares, builtins)} />
          </div>
        )}
        <div className="sd-pair">
          <Field label="Name" htmlFor={ids.name} error={tried && problem?.includes('name') ? problem : undefined}>
            <Input id={ids.name} value={name} maxLength={MAX_NAME} onChange={(e) => setName(e.target.value)} placeholder="Warm narrator" data-testid="voice-blend-name" />
          </Field>
          <Field label="Accent" hint="Default: the first voice's language">
            <Select<string> value={language} onChange={setLanguage} aria-label="Accent" options={[{ value: '', label: 'Automatic' }, ...Object.entries(languages).map(([value, label]) => ({ value, label }))]} />
          </Field>
        </div>
        <Field label="Tags" htmlFor={ids.tags} optional hint="Comma separated, up to 8">
          <Input id={ids.tags} value={tags} maxLength={200} onChange={(e) => setTags(e.target.value)} placeholder="warm, narration" />
        </Field>
        <Field label="Description" htmlFor={ids.desc} optional>
          <Textarea id={ids.desc} rows={2} value={description} maxLength={MAX_DESCRIPTION} onChange={(e) => setDescription(e.target.value)} />
        </Field>
        {tried && problem && !problem.includes('name') && <Callout tone="warn">{problem}</Callout>}
        {error && (
          <Callout tone="danger" title="That did not work">
            {error}
          </Callout>
        )}
      </form>
    </Dialog>
  );
}

/* ---------------------------------------------------------------- edit */

/** Rename a cloned voice and edit its description, language and tags. */
export function EditVoiceDialog({ entry, onClose, onSaved, toast }: { entry: VoiceLibraryEntry | null; onClose: () => void; onSaved: (entry: VoiceLibraryEntry) => void; toast: Toast }) {
  const [draft, setDraft] = useState<EditDraft>({ name: '', description: '', language: '', tags: '' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ids = { name: useId(), desc: useId(), lang: useId(), tags: useId() };

  useEffect(() => {
    if (!entry) return;
    setDraft(editDraftOf(entry));
    setError(null);
  }, [entry]);

  const save = async () => {
    if (!entry || busy) return;
    const problem = validateEdit(draft);
    if (problem) return setError(problem);
    const req = updateRequest(entry, draft);
    if (!req) return onClose();
    setBusy(true);
    setError(null);
    try {
      const saved = await call('studio.voiceUpdate', req);
      toast('ok', 'Voice saved', saved.name);
      onSaved(saved);
      onClose();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const set = (change: Partial<EditDraft>) => setDraft((d) => ({ ...d, ...change }));
  return (
    <Dialog
      open={!!entry}
      onClose={onClose}
      title={
        <span className="sd-vdlg-title">
          <IconTile icon={Pencil} tone="violet" size="sm" /> Edit voice
        </span>
      }
      description="Change how the voice is named and described. Its recording stays the same."
      width={500}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={busy} onClick={() => void save()} data-testid="voice-edit-save">
            Save
          </Button>
        </>
      }
    >
      <form
        className="sd-vclone"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
        noValidate
        data-testid="voice-edit"
      >
        <Field label="Name" htmlFor={ids.name}>
          <Input id={ids.name} value={draft.name} maxLength={MAX_NAME} autoFocus onChange={(e) => set({ name: e.target.value })} data-testid="voice-edit-name" />
        </Field>
        <div className="sd-pair">
          <Field label="Language" htmlFor={ids.lang} optional>
            <Input id={ids.lang} value={draft.language} maxLength={40} onChange={(e) => set({ language: e.target.value })} />
          </Field>
          <Field label="Tags" htmlFor={ids.tags} optional hint="Comma separated, up to 8">
            <Input id={ids.tags} value={draft.tags} maxLength={200} onChange={(e) => set({ tags: e.target.value })} data-testid="voice-edit-tags" />
          </Field>
        </div>
        <Field label="Description" htmlFor={ids.desc} optional>
          <Textarea id={ids.desc} rows={3} value={draft.description} maxLength={MAX_DESCRIPTION} onChange={(e) => set({ description: e.target.value })} />
        </Field>
        {error && <Callout tone="danger">{error}</Callout>}
      </form>
    </Dialog>
  );
}

/* ---------------------------------------------------------------- details */

const FACT_ICON: Record<FactIcon, ReactNode> = {
  type: <Shapes size={14} />,
  engine: <Cpu size={14} />,
  owner: <User size={14} />,
  consent: <ShieldCheck size={14} />,
  source: <History size={14} />,
  language: <Languages size={14} />,
  length: <Timer size={14} />,
  created: <CalendarClock size={14} />,
  updated: <Clock size={14} />,
};

/** Everything known about a library voice, read fresh from the server (`studio.voice`). */
export function VoiceDetailsDialog({
  entry,
  onClose,
  builtins,
  languages,
  incognito,
  onPlay,
  onEdit,
}: {
  entry: VoiceLibraryEntry | null;
  onClose: () => void;
  builtins: BuiltinVoice[];
  languages: Record<string, string>;
  incognito: boolean;
  onPlay: (id: string) => void;
  onEdit: (entry: VoiceLibraryEntry) => void;
}) {
  const [fresh, setFresh] = useState<VoiceLibraryEntry | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!entry) return;
    let live = true;
    setFresh(null);
    setError(null);
    setLoading(true);
    call('studio.voice', { id: entry.id }).then(
      (v) => live && setFresh(v),
      (e: unknown) => live && setError(errorMessage(e)),
    ).finally(() => live && setLoading(false));
    return () => {
      live = false;
    };
  }, [entry]);

  const v = fresh ?? entry;
  if (!v) return <Dialog open={false} onClose={onClose} />;
  const facts = voiceFacts(v, languages);
  const mix = mixRows(v.mix, builtins);
  return (
    <Dialog
      open={!!entry}
      onClose={onClose}
      title={
        <span className="sd-vdlg-title">
          <IconTile icon={v.type === 'clone' ? AudioLines : Blend} tone={v.type === 'clone' ? 'gold' : 'violet'} size="sm" /> {v.name}
        </span>
      }
      width={520}
      footer={
        <>
          <Button variant="ghost" icon={<Play size={14} />} onClick={() => onPlay(v.id)}>
            Play a sample
          </Button>
          {canChange(v) && (
            <Button variant="ghost" icon={<Pencil size={14} />} disabled={incognito} onClick={() => onEdit(v)} data-testid="voice-details-edit">
              Edit
            </Button>
          )}
          <Button variant="primary" onClick={onClose}>
            Close
          </Button>
        </>
      }
    >
      <div className="sd-vclone" data-testid="voice-details">
        {v.description && <p className="sd-vnote">{v.description}</p>}
        {v.tags.length > 0 && (
          <span className="sd-vlib__tags">
            {v.tags.map((t) => (
              <Badge key={t} size="sm" tone="neutral" icon={<Tag size={10} />}>
                {t}
              </Badge>
            ))}
          </span>
        )}
        <dl className="sd-vfacts">
          {facts.map((f) => (
            <div key={f.label} className={`sd-vfact${f.tone ? ` is-${f.tone}` : ''}`} data-testid={`voice-fact-${f.icon}`}>
              <dt>
                <span className="sd-vfact__icon" aria-hidden>
                  {f.icon === 'consent' && f.tone === 'warn' ? <ShieldQuestion size={14} /> : FACT_ICON[f.icon]}
                </span>
                {f.label}
              </dt>
              <dd>{f.value}</dd>
            </div>
          ))}
        </dl>
        {mix.length > 0 && (
          <div className="sd-vfacts__mix">
            <span className="sd-vfacts__head">
              <Blend size={14} aria-hidden /> The mix
            </span>
            <MixBar rows={mix} />
          </div>
        )}
        {loading && !fresh && <Skeleton height={14} radius={6} />}
        {error && (
          <Callout tone="warn" title="Showing the saved list's copy">
            {error}
          </Callout>
        )}
        <p className="sd-vnote muted">{v.owner === 'you' ? 'Only you (and admins) can see and use this voice.' : v.owner === 'shared' ? 'Everyone on this server can use this voice; only an admin can change it.' : 'You see this voice because you are an admin.'}</p>
      </div>
    </Dialog>
  );
}

/**
 * Cast (`/workflows/cast`, docs/CAST.md): describe someone, get a character sheet (a portrait and three more views, a
 * voice to audition, a short bio), adjust it, and use the character in the studios and in Showrunner.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router';
import { AudioLines, Clapperboard, Copy, Film, ImagePlus, Mic, Pause, Play, Plus, RefreshCw, Share2, Sparkles, Trash2, UserRound, UsersRound, Wand2 } from 'lucide-react';
import { Badge, Button, Callout, Checkbox, ChipInput, EmptyState, Field, Input, Select, Skeleton, Slider, Spinner, Switch, Textarea, useConfirm, useToast } from '@moonpie/ui';
import { CAST_LIMITS, CAST_SLOTS, CAST_SLOT_LABELS, EMOTION_PRESETS } from '@moonpie/shared';
import type { CastCharacter, CastCreateRequest, CastDraft, CastSlot, CastVoice } from '@moonpie/shared';
import { api, invalidateQueries, useQuery } from '../../../api';
import { useAuth } from '../../../app/auth';
import { Page } from '../../../components/Page';
import { AuthImg } from '../../studio/blobs';
import { errorText } from '../../studio/util';
import { castApi } from './api';
import { castFace, isDrawing, voiceLine } from './logic';
import './cast.css';

interface Sheet {
  name: string;
  description: string;
  bio: string;
  traits: string[];
  look: string;
  style: string;
  line: string;
  voice: CastVoice | null;
  real_person: boolean;
  consent: boolean;
  shared: boolean;
}

const EMPTY: Sheet = { name: '', description: '', bio: '', traits: [], look: '', style: '', line: '', voice: { voice: 'af_heart' }, real_person: false, consent: false, shared: false };
const STYLES = ['gouache storybook illustration', '3D animated film still', 'watercolour', 'comic book ink and flat colour', 'claymation', 'photograph, 50 mm, soft light'];

const sheetOf = (c: CastCharacter): Sheet => ({
  name: c.name, description: c.description, bio: c.bio, traits: c.traits, look: c.look, style: c.style, line: c.line,
  voice: c.voice ? { voice: c.voice.voice, ...(c.voice.engine ? { engine: c.voice.engine } : {}), ...(c.voice.preset ? { preset: c.voice.preset } : {}), ...(typeof c.voice.speed === 'number' ? { speed: c.voice.speed } : {}) } : null,
  real_person: c.real_person, consent: c.consent?.given === true, shared: c.shared,
});

const same = (a: Sheet, b: Sheet): boolean => JSON.stringify(a) === JSON.stringify(b);

/** The voices a character may speak with: the caller's library first, then the built-in ones. */
function useVoices(enabled: boolean): { options: { value: string; label: string }[]; isClone: (id: string) => boolean } {
  const q = useQuery(['cast-voices'], (signal) => api.studio.voices.list({ signal }), { enabled });
  return useMemo(() => {
    const library = (q.data?.library ?? []).filter((v) => v.owner !== 'other');
    const builtin = (q.data?.data ?? []).filter((v) => !v.alias_of);
    const options = [
      ...library.map((v) => ({ value: v.id, label: `${v.name} (${v.type === 'clone' ? 'cloned voice' : 'blend'})` })),
      ...builtin.map((v) => ({ value: v.id, label: `${v.name ?? v.id}${v.gender ? ` · ${v.gender}` : ''}${v.language ? ` · ${v.language}` : ''}` })),
    ];
    const clones = new Set(library.filter((v) => v.type === 'clone').map((v) => v.id));
    return { options, isClone: (id: string) => clones.has(id) };
  }, [q.data]);
}

/** Play a character's audition: the speech job is polled, then its audio is fetched and played. */
function useAudition(): { play: (id: string, text: string) => void; stop: () => void; state: 'idle' | 'waiting' | 'playing'; error: string | null } {
  const [state, setState] = useState<'idle' | 'waiting' | 'playing'>('idle');
  const [error, setError] = useState<string | null>(null);
  const audio = useRef<HTMLAudioElement | null>(null);
  const run = useRef(0);
  const stop = (): void => {
    run.current += 1;
    audio.current?.pause();
    audio.current = null;
    setState('idle');
  };
  useEffect(() => stop, []);
  const play = (id: string, text: string): void => {
    stop();
    const mine = run.current;
    setError(null);
    setState('waiting');
    void (async () => {
      try {
        let job = await castApi.audition(id, text.trim() || undefined);
        for (let n = 0; n < 600 && (job.state === 'queued' || job.state === 'loading' || job.state === 'running'); n += 1) {
          await new Promise((resolve) => setTimeout(resolve, 700));
          if (mine !== run.current) return;
          job = await api.jobs.get(job.id);
        }
        if (mine !== run.current) return;
        if (job.state !== 'succeeded' || !job.result_url) throw new Error(job.error?.message ?? 'The audition could not be spoken');
        const blob = await api.jobs.blob(job.result_url);
        if (mine !== run.current) return;
        const url = URL.createObjectURL(blob);
        const element = new Audio(url);
        audio.current = element;
        element.onended = () => {
          URL.revokeObjectURL(url);
          if (mine === run.current) setState('idle');
        };
        setState('playing');
        await element.play();
      } catch (e) {
        if (mine !== run.current) return;
        setError(errorText(e));
        setState('idle');
      }
    })();
  };
  return { play, stop, state, error };
}

function Picture({ character, slot, canEdit, onDraw, busy }: { character: CastCharacter; slot: CastSlot; canEdit: boolean; onDraw: (slot: CastSlot) => void; busy: boolean }) {
  const picture = character.pictures.find((p) => p.slot === slot);
  const drawing = picture?.state === 'drawing';
  return (
    <figure className={`cast-pic cast-pic--${slot}`} data-testid={`cast-picture-${slot}`}>
      <div className="cast-pic__frame">
        {picture?.url ? <AuthImg src={picture.url} alt={`${character.name}: ${CAST_SLOT_LABELS[slot].toLowerCase()}`} fallback={<Skeleton height="100%" radius={0} />} /> : <span className="cast-pic__blank" aria-hidden><UserRound size={slot === 'portrait' ? 54 : 30} /></span>}
        {drawing && <span className="cast-pic__busy"><Spinner size={16} /> Drawing…</span>}
      </div>
      <figcaption>
        <span>{CAST_SLOT_LABELS[slot]}</span>
        {canEdit && <Button type="button" size="sm" variant="ghost" icon={<RefreshCw size={13} />} disabled={drawing || busy || (slot !== 'portrait' && !character.pictures[0]?.url)} onClick={() => onDraw(slot)}>{picture?.url ? 'New look' : 'Draw'}</Button>}
      </figcaption>
      {picture?.state === 'failed' && picture.error && <p className="cast-pic__error" role="alert">{picture.error}</p>}
    </figure>
  );
}

/** The form of a character sheet: used for a new character (from a draft) and for an existing one. */
function SheetForm({ sheet, onChange, canEdit, canVoice, voiceWarning }: { sheet: Sheet; onChange: (next: Sheet) => void; canEdit: boolean; canVoice: boolean; voiceWarning?: string | null }) {
  const voices = useVoices(canVoice);
  const set = <K extends keyof Sheet>(key: K, value: Sheet[K]): void => onChange({ ...sheet, [key]: value });
  const voice = sheet.voice;
  const needsConsent = sheet.real_person || (voice ? voices.isClone(voice.voice) : false);
  const voiceOptions = voice && !voices.options.some((o) => o.value === voice.voice) ? [{ value: voice.voice, label: voice.voice }, ...voices.options] : voices.options;
  return (
    <div className="cast-form">
      <Field label="Name"><Input value={sheet.name} maxLength={CAST_LIMITS.name} disabled={!canEdit} onChange={(e) => set('name', e.target.value)} data-testid="cast-name" /></Field>
      <Field label="Bio" hint="Who they are and how they talk."><Textarea rows={3} value={sheet.bio} maxLength={CAST_LIMITS.bio} disabled={!canEdit} onChange={(e) => set('bio', e.target.value)} data-testid="cast-bio" /></Field>
      <Field label="Traits" optional><ChipInput value={sheet.traits} onChange={(traits) => set('traits', traits.slice(0, CAST_LIMITS.traits))} placeholder="dry humour, short sentences…" aria-label="Traits" /></Field>
      <Field label="Look" hint="What a picture of them shows: body, face, clothes, colours. Every picture of the sheet is drawn from this.">
        <Textarea rows={3} value={sheet.look} maxLength={CAST_LIMITS.look} disabled={!canEdit} onChange={(e) => set('look', e.target.value)} data-testid="cast-look" />
      </Field>
      <Field label="Picture style" optional>
        <Input value={sheet.style} maxLength={CAST_LIMITS.style} list="cast-styles" disabled={!canEdit} placeholder="gouache storybook illustration" onChange={(e) => set('style', e.target.value)} />
        <datalist id="cast-styles">{STYLES.map((s) => <option key={s} value={s} />)}</datalist>
      </Field>
      <fieldset className="cast-voice" disabled={!canEdit}>
        <legend><Mic size={14} aria-hidden /> Voice</legend>
        {!canVoice ? (
          <p className="cast-note">Your account cannot use the voice model, so a voice cannot be chosen here.</p>
        ) : (
          <>
            <div className="cast-voice__row">
              <Field label="Speaks with">
                <Select<string> value={voice?.voice ?? ''} aria-label="Voice" data-testid="cast-voice" onChange={(id) => set('voice', id ? { ...(voice ?? {}), voice: id } : null)} options={[{ value: '', label: 'No voice' }, ...voiceOptions]} />
              </Field>
              <Field label="Usual mood">
                <Select<string> value={voice?.preset ?? ''} aria-label="Usual mood" disabled={!voice} onChange={(preset) => voice && set('voice', { ...voice, preset: preset || null })} options={[{ value: '', label: 'As the voice is' }, ...EMOTION_PRESETS.filter((p) => p.id !== 'neutral').map((p) => ({ value: p.id, label: p.label }))]} />
              </Field>
            </div>
            <Slider label="Pace" value={voice?.speed ?? 1} min={0.7} max={1.3} step={0.05} disabled={!voice} format={(v) => `${v.toFixed(2)}x`} onChange={(speed) => voice && set('voice', { ...voice, speed: Math.round(speed * 100) / 100 })} />
            <Field label="A line they would say" hint="The audition reads it." optional>
              <Input value={sheet.line} maxLength={CAST_LIMITS.line} onChange={(e) => set('line', e.target.value)} placeholder="Crumbs. Every one of you." data-testid="cast-line" />
            </Field>
            {voiceWarning && <Callout tone="warn">{voiceWarning}</Callout>}
          </>
        )}
      </fieldset>
      <Switch checked={sheet.real_person} onChange={(real_person) => set('real_person', real_person)} disabled={!canEdit} label="This is a real person" description="A character made to look or sound like someone who exists." />
      {needsConsent && (
        <Callout tone="warn" title="A real person's likeness">
          <Checkbox checked={sheet.consent} onChange={(consent) => set('consent', consent)} disabled={!canEdit} label="I have the right to use this person's likeness and voice." data-testid="cast-consent" />
        </Callout>
      )}
      <Switch checked={sheet.shared} onChange={(shared) => set('shared', shared)} disabled={!canEdit} label="Share with everyone on this server" description="Others can use the character in their own work and copy it; only you can change it." />
    </div>
  );
}

function NewCharacter({ canVoice, onMade, onCancel }: { canVoice: boolean; onMade: (c: CastCharacter) => void; onCancel: (() => void) | null }) {
  const [description, setDescription] = useState('');
  const [style, setStyle] = useState('');
  const [draft, setDraft] = useState<CastDraft | null>(null);
  const [sheet, setSheet] = useState<Sheet>(EMPTY);
  const [busy, setBusy] = useState<'draft' | 'create' | null>(null);
  const [error, setError] = useState<string | null>(null);

  const write = async (): Promise<void> => {
    if (description.trim().length < 3) { setError('Describe the character in a sentence.'); return; }
    setBusy('draft');
    setError(null);
    try {
      const d = await castApi.draft(description.trim(), style.trim() || undefined);
      setDraft(d);
      setSheet({ ...EMPTY, name: d.name, description: description.trim(), bio: d.bio, traits: d.traits, look: d.look, style: d.style, line: d.line, voice: canVoice ? d.voice : null });
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(null);
    }
  };
  const create = async (): Promise<void> => {
    setBusy('create');
    setError(null);
    try {
      const body: CastCreateRequest = { ...sheet, name: sheet.name.trim(), draw: 'sheet' };
      onMade(await castApi.create(body));
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(null);
    }
  };

  return (
    <section className="cast-new" aria-label="New character">
      <h2><Sparkles size={16} aria-hidden /> New character</h2>
      <Field label="Describe someone" hint="One sentence is enough. Moon-Pie drafts the sheet; you adjust it.">
        <Textarea rows={3} value={description} maxLength={CAST_LIMITS.description} autoFocus placeholder="Captain Biscuit, a grumpy tin robot who runs a bakery on the moon." onChange={(e) => setDescription(e.target.value)} data-testid="cast-describe" />
      </Field>
      <Field label="Picture style" optional>
        <Input value={style} maxLength={CAST_LIMITS.style} list="cast-styles-new" placeholder="Let the draft choose" onChange={(e) => setStyle(e.target.value)} />
        <datalist id="cast-styles-new">{STYLES.map((s) => <option key={s} value={s} />)}</datalist>
      </Field>
      <div className="cast-actions">
        <Button type="button" variant={draft ? 'outline' : 'primary'} icon={<Wand2 size={15} />} loading={busy === 'draft'} onClick={() => void write()} data-testid="cast-draft">{draft ? 'Draft again' : 'Draft the sheet'}</Button>
        {onCancel && <Button type="button" variant="ghost" onClick={onCancel}>Cancel</Button>}
      </div>
      {draft?.note && <Callout tone="info">{draft.note}</Callout>}
      {draft && (
        <>
          <SheetForm sheet={sheet} onChange={setSheet} canEdit canVoice={canVoice} />
          <div className="cast-actions">
            <Button type="button" variant="primary" icon={<ImagePlus size={15} />} loading={busy === 'create'} disabled={!sheet.name.trim()} onClick={() => void create()} data-testid="cast-create">Create and draw the sheet</Button>
            <span className="cast-note">Four pictures: the portrait first, then side, back and full body drawn from it.</span>
          </div>
        </>
      )}
      {error && <Callout tone="danger">{error}</Callout>}
    </section>
  );
}

function CharacterSheet({ character, canVoice, onChanged, onDeleted, onCopied }: { character: CastCharacter; canVoice: boolean; onChanged: () => void; onDeleted: () => void; onCopied: (c: CastCharacter) => void }) {
  const { has } = useAuth();
  const toast = useToast();
  const confirm = useConfirm();
  const audition = useAudition();
  const canEdit = character.owner !== 'shared';
  const saved = useMemo(() => sheetOf(character), [character]);
  const [sheet, setSheet] = useState<Sheet>(saved);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const loadedFor = useRef(character.id);
  // Another character, or a save that came back: show the server's sheet. A poll must not undo what is being typed.
  const lastSaved = useRef(saved);
  useEffect(() => {
    if (loadedFor.current !== character.id || same(sheet, lastSaved.current)) setSheet(saved);
    loadedFor.current = character.id;
    lastSaved.current = saved;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [saved, character.id]);
  const dirty = !same(sheet, saved);

  const act = async (name: string, fn: () => Promise<unknown>, done?: string): Promise<void> => {
    setBusy(name);
    setError(null);
    try {
      await fn();
      if (done) toast.toast({ tone: 'ok', title: done });
      onChanged();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(null);
    }
  };
  const save = (): Promise<void> => act('save', () => castApi.update(character.id, { ...sheet, name: sheet.name.trim() }), 'Character saved');
  const draw = (slot: CastSlot): Promise<void> => act(`draw-${slot}`, async () => {
    if (dirty) await castApi.update(character.id, { ...sheet, name: sheet.name.trim() });
    await castApi.draw(character.id, [slot]);
  });
  const remove = async (): Promise<void> => {
    if (!(await confirm({ title: `Delete ${character.name}?`, description: 'The character is removed from Cast. Its pictures stay in your image library.', confirmLabel: 'Delete', danger: true }))) return;
    await act('delete', async () => {
      await castApi.remove(character.id);
      onDeleted();
    }, 'Character deleted');
  };
  const toAvatar = (): Promise<void> => act('avatar', async () => {
    const face = castFace(character);
    if (!face) throw new Error('Draw the portrait first.');
    const picture = await api.jobs.blob(face);
    await api.studio.avatar.addLook(picture, `${character.name.replace(/[^A-Za-z0-9 _-]+/g, '').trim().replace(/\s+/g, '-') || 'character'}.png`, character.name.slice(0, 40));
    invalidateQueries('avatar');
  }, `${character.name} was added as an avatar look: pick it under Look in the Avatar tab`);
  const missing = character.pictures.filter((p) => !p.url && p.state !== 'drawing').map((p) => p.slot);
  const voiceWarning = character.voice && !character.voice.usable ? (character.voice.reason ?? 'This voice cannot be used by your account.') : null;

  return (
    <section className="cast-sheet" aria-label={`Character sheet of ${character.name}`} data-testid="cast-sheet">
      <header className="cast-sheet__head">
        <div>
          <h2>{character.name}</h2>
          <p>{character.description || character.bio.slice(0, 160)}</p>
        </div>
        <div className="cast-sheet__tags">
          <Badge tone={character.shared ? 'accent' : 'neutral'} icon={character.shared ? <Share2 size={12} /> : undefined}>{character.owner === 'shared' ? 'Shared with you' : character.shared ? 'Shared with everyone' : character.owner === 'other' ? 'Another user\'s' : 'Private to you'}</Badge>
          {character.real_person && <Badge tone="warn">Real person</Badge>}
          <Button type="button" size="sm" variant="ghost" icon={<Copy size={14} />} loading={busy === 'copy'} onClick={() => void act('copy', async () => onCopied(await castApi.duplicate(character.id)), 'Copied: the copy is yours')}>Duplicate</Button>
          {canEdit && <Button type="button" size="sm" variant="ghost" icon={<Trash2 size={14} />} onClick={() => void remove()}>Delete</Button>}
        </div>
      </header>
      <div className="cast-sheet__body">
        <div className="cast-pics">
          <Picture character={character} slot="portrait" canEdit={canEdit} onDraw={(s) => void draw(s)} busy={busy !== null} />
          <div className="cast-pics__views">
            {CAST_SLOTS.filter((s) => s !== 'portrait').map((slot) => <Picture key={slot} character={character} slot={slot} canEdit={canEdit} onDraw={(s) => void draw(s)} busy={busy !== null} />)}
          </div>
          {canEdit && missing.length > 0 && !isDrawing(character) && (
            <Button type="button" size="sm" variant="outline" icon={<ImagePlus size={14} />} loading={busy === 'draw-all'} onClick={() => void act('draw-all', () => castApi.draw(character.id))}>Draw the {missing.length === 4 ? 'sheet' : 'missing views'}</Button>
          )}
          {character.voice && canVoice && (
            <div className="cast-audition">
              <Button type="button" variant="outline" icon={audition.state === 'playing' ? <Pause size={15} /> : audition.state === 'waiting' ? <Spinner size={14} /> : <Play size={15} />} onClick={() => (audition.state === 'idle' ? audition.play(character.id, sheet.line) : audition.stop())} disabled={!character.voice.usable || (dirty && JSON.stringify(sheet.voice) !== JSON.stringify(saved.voice))} data-testid="cast-audition">
                {audition.state === 'playing' ? 'Stop' : audition.state === 'waiting' ? 'Speaking…' : 'Audition'}
              </Button>
              <span className="cast-note">{dirty && JSON.stringify(sheet.voice) !== JSON.stringify(saved.voice) ? 'Save to hear the new voice.' : voiceLine(character)}</span>
              {audition.error && <p className="cast-pic__error" role="alert">{audition.error}</p>}
            </div>
          )}
        </div>
        <div className="cast-sheet__form">
          <SheetForm sheet={sheet} onChange={setSheet} canEdit={canEdit} canVoice={canVoice} voiceWarning={voiceWarning} />
          {canEdit && (
            <div className="cast-actions">
              <Button type="button" variant="primary" disabled={!dirty || !sheet.name.trim()} loading={busy === 'save'} onClick={() => void save()} data-testid="cast-save">Save</Button>
              {dirty && <Button type="button" variant="ghost" onClick={() => setSheet(saved)}>Undo changes</Button>}
            </div>
          )}
          {error && <Callout tone="danger">{error}</Callout>}
        </div>
        <aside className="cast-uses" aria-label="Where the character appears">
          <h3>Appears in</h3>
          <ul>
            {has('images') && <li><Link to={`/studio/images?cast=${character.id}`}><ImagePlus size={15} aria-hidden /><span><b>Image</b>the look is sent as reference pictures</span></Link></li>}
            {has('voice') && character.voice?.usable && <li><Link to={`/studio/voice?cast=${character.id}`}><AudioLines size={15} aria-hidden /><span><b>Voice</b>the voice and its usual mood</span></Link></li>}
            {has('video') && <li><Link to={`/studio/video?cast=${character.id}`}><Film size={15} aria-hidden /><span><b>Video</b>cast in a clip as a subject reference</span></Link></li>}
            {has('video') && <li><Link to={`/workflows/showrunner?cast=${character.id}`}><Clapperboard size={15} aria-hidden /><span><b>Showrunner</b>in a film, or as its narrator</span></Link></li>}
            {has('avatar') && (
              <li>
                <button type="button" onClick={() => void toAvatar()} disabled={busy !== null || !castFace(character)}>
                  <UserRound size={15} aria-hidden /><span><b>Avatar</b>{busy === 'avatar' ? 'adding the look…' : 'add the portrait as a look to talk to'}</span>
                </button>
              </li>
            )}
          </ul>
          <p className="cast-note">In each studio the <b>Cast</b> button does the same from there.</p>
        </aside>
      </div>
    </section>
  );
}

export default function CastPage() {
  const { has } = useAuth();
  const canVoice = has('voice');
  const [selected, setSelected] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  // While pictures are being drawn the sheets are read again every moment.
  const [drawing, setDrawing] = useState(false);
  const list = useQuery(['cast-list'], (signal) => castApi.list(signal), drawing ? { refreshMs: 1500 } : {});
  const characters = list.data?.data ?? [];
  const current = characters.find((c) => c.id === selected) ?? (adding ? null : characters[0] ?? null);
  const anyDrawing = characters.some(isDrawing);
  useEffect(() => setDrawing(anyDrawing), [anyDrawing]);
  const refresh = (): void => invalidateQueries('cast-list');
  const showNew = adding || (!list.loading && characters.length === 0);

  return (
    <Page title="Cast" icon={<UsersRound size={20} />} width="wide" description="Create a character once (a look, a voice, a short bio) and use it in every studio, so it looks and sounds the same everywhere."
      actions={characters.length > 0 && !adding ? <Button variant="primary" icon={<Plus size={15} />} onClick={() => setAdding(true)} data-testid="cast-new">New character</Button> : undefined}>
      {list.error ? (
        <Callout tone="danger" title="The cast could not be loaded">{errorText(list.error)}</Callout>
      ) : list.loading ? (
        <Skeleton height={360} radius={18} />
      ) : (
        <div className="cast-layout">
          {characters.length > 0 && (
            <nav className="cast-list" aria-label="Characters">
              {characters.map((c) => {
                const face = castFace(c);
                return (
                  <button key={c.id} type="button" className={`cast-card${current?.id === c.id && !showNew ? ' is-on' : ''}`} onClick={() => { setSelected(c.id); setAdding(false); }} data-testid={`cast-card-${c.id}`}>
                    <span className="cast-card__face">{face ? <AuthImg src={face} alt="" /> : <UserRound size={22} aria-hidden />}{isDrawing(c) && <i className="cast-card__busy" aria-label="Drawing" />}</span>
                    <span className="cast-card__text"><b>{c.name}</b><small>{voiceLine(c)}</small></span>
                    {c.owner === 'shared' && <Badge size="sm" tone="accent">shared</Badge>}
                  </button>
                );
              })}
              <p className="cast-note">{characters.filter((c) => c.owner === 'you').length} of {list.data?.limit || '∞'} characters</p>
            </nav>
          )}
          <div className="cast-main">
            {showNew ? (
              <NewCharacter canVoice={canVoice} onCancel={characters.length ? () => setAdding(false) : null} onMade={(c) => { setAdding(false); setSelected(c.id); refresh(); }} />
            ) : current ? (
              <CharacterSheet key={current.id} character={current} canVoice={canVoice} onChanged={refresh} onDeleted={() => setSelected(null)} onCopied={(c) => setSelected(c.id)} />
            ) : (
              <EmptyState title="No character yet" description="Describe someone to draft the first character sheet." />
            )}
          </div>
        </div>
      )}
    </Page>
  );
}

/**
 * "Edit song" on the desktop (`POST /v1/music/edit`, the web Studio's editor in apps/web/src/pages/studio/
 * music-edit.tsx): a finished song made again in part (repaint), sung in a new style or with new words over the same
 * structure (cover), or made longer (extend). The stretch to repaint is picked with two sliders over a picture of
 * the song; the new song lands in the queue and gallery like every other.
 */
import { useId, useState, type ReactNode } from 'react';
import { ArrowLeftToLine, ArrowRightToLine, Disc3, Paintbrush, Sparkles, StretchHorizontal, WandSparkles, X } from 'lucide-react';
import { Button, Callout, Field, IconButton, Segmented, Slider, Switch, Textarea } from '@moonpie/ui';
import { MUSIC_EDIT_LABELS, MUSIC_EDIT_MODES, clockOf, maxExtendSeconds, type MusicEditMode } from '@moonpie/shared';
import type { JobView } from '../../../shared/media';
import { Disclosure, SeedField, VariationsField, titleOf } from './parts';
import { editProblem, initialEdit, songEditBody, songSeconds, type SongEditState } from './music-edit-model';
import './music-edit.css';

const ICON: Record<MusicEditMode, ReactNode> = {
  repaint: <Paintbrush size={17} aria-hidden />,
  cover: <Disc3 size={17} aria-hidden />,
  extend: <StretchHorizontal size={17} aria-hidden />,
};

/** A picture of the song: the part to repaint lit up, or the new part of an extension drawn beside it. */
function SongStrip({ s, duration }: { s: SongEditState; duration: number }) {
  const total = s.mode === 'extend' ? duration + s.extendSeconds : duration;
  const share = total > 0 ? duration / total : 1;
  const left = s.mode === 'extend' && s.side === 'start' ? 1 - share : 0;
  const bars = Array.from({ length: 72 }, (_, i) => 0.3 + 0.7 * Math.abs(Math.sin(i * 1.7) * Math.cos(i * 0.31)));
  return (
    <div className={`sd-edit__strip sd-edit__strip--${s.mode}`} aria-hidden>
      <div className="sd-edit__song" style={{ left: `${left * 100}%`, width: `${share * 100}%` }}>
        {bars.map((h, i) => {
          const t = ((i + 0.5) / bars.length) * duration;
          const lit = s.mode === 'repaint' && t >= s.start && t <= s.end;
          return <i key={i} className={lit ? 'is-in' : undefined} style={{ height: `${Math.round(h * 100)}%` }} />;
        })}
      </div>
      {s.mode === 'repaint' && duration > 0 && <span className="sd-edit__sel" style={{ left: `${(s.start / duration) * 100}%`, width: `${((s.end - s.start) / duration) * 100}%` }} />}
      {s.mode === 'extend' && <span className="sd-edit__new" style={{ left: `${(s.side === 'start' ? 0 : share) * 100}%`, width: `${(1 - share) * 100}%` }}><Sparkles size={12} /> +{Math.round(s.extendSeconds)} s</span>}
      {s.mode === 'cover' && <span className="sd-edit__cover"><Disc3 size={13} /> Same structure, new sound</span>}
    </div>
  );
}

export function SongEditPanel({ song, available, busy, onClose, onSend }: { song: JobView; available: boolean | null; busy: boolean; onClose: () => void; onSend: (body: Record<string, unknown>) => Promise<boolean> }) {
  const [s, setS] = useState<SongEditState>(() => initialEdit(song));
  const set = (patch: Partial<SongEditState>) => setS((prev) => ({ ...prev, ...patch }));
  const duration = songSeconds(song);
  const maxExtend = maxExtendSeconds(duration || null);
  const problem = editProblem(s, duration);
  const ids = { style: useId(), lyrics: useId() };
  const label = MUSIC_EDIT_LABELS[s.mode];
  const action = s.mode === 'repaint' ? `Repaint ${clockOf(s.start)}–${clockOf(s.end)}` : s.mode === 'cover' ? 'Make the cover' : `Extend by ${Math.round(s.extendSeconds)} s`;
  return (
    <section className="sd-edit" data-testid="music-edit-panel" aria-label={`Edit ${titleOf(song)}`}>
      <header className="sd-edit__head">
        <span className="sd-edit__badge"><WandSparkles size={17} aria-hidden /></span>
        <div className="sd-edit__titles">
          <b>Edit “{titleOf(song)}”</b>
          <small>{duration > 0 ? `${clockOf(duration)} · ` : ''}A new song is made; this one stays as it is.</small>
        </div>
        <IconButton size="sm" variant="ghost" label="Close the song editor" onClick={onClose}><X size={15} /></IconButton>
      </header>
      {available === false ? (
        <Callout tone="warn" title="Song editing is not installed">Editing songs needs ACE-Step 1.5 XL, which this server does not have.</Callout>
      ) : (
        <>
          <div className="sd-edit__modes" role="radiogroup" aria-label="What to do">
            {MUSIC_EDIT_MODES.map((m) => (
              <button key={m} type="button" role="radio" aria-checked={m === s.mode} className={`sd-model sd-edit__mode${m === s.mode ? ' is-on' : ''}`} onClick={() => set({ mode: m })} data-testid={`music-edit-mode-${m}`}>
                <span className="sd-edit__mode-icon">{ICON[m]}</span>
                <b>{MUSIC_EDIT_LABELS[m].label}</b>
                <small>{MUSIC_EDIT_LABELS[m].hint}</small>
              </button>
            ))}
          </div>
          <SongStrip s={s} duration={duration} />
          {s.mode === 'repaint' && duration > 0 && (
            <div className="sd-edit__times">
              <Slider label="From" value={s.start} onChange={(v) => set({ start: Math.min(v, Math.max(0, s.end - 1)) })} min={0} max={duration} step={0.5} format={clockOf} />
              <Slider label="To" value={s.end} onChange={(v) => set({ end: Math.max(v, Math.min(duration, s.start + 1)) })} min={0} max={duration} step={0.5} format={clockOf} />
            </div>
          )}
          {s.mode === 'extend' && (
            <Field label="New music" hint={maxExtend < 5 ? 'This song is already at the 10 minute limit.' : `Up to ${maxExtend} s more (a song can be at most 10 minutes).`}>
              <Segmented aria-label="Where" value={s.side} onChange={(v) => set({ side: v })} options={[{ value: 'end', label: 'After the end', icon: <ArrowRightToLine size={14} /> }, { value: 'start', label: 'Before the start', icon: <ArrowLeftToLine size={14} /> }]} />
              {maxExtend >= 5 && <Slider label="Seconds to add" value={Math.min(s.extendSeconds, maxExtend)} onChange={(v) => set({ extendSeconds: v })} min={5} max={maxExtend} step={5} format={(v) => `+${clockOf(v)}`} />}
            </Field>
          )}
          <Field label={s.mode === 'cover' ? 'New style' : 'Style'} htmlFor={ids.style} hint={s.mode === 'cover' ? 'How the cover should sound: genre, instruments, singer.' : 'Kept from the song; change it to steer the new part.'}>
            <Textarea id={ids.style} rows={2} value={s.style} maxLength={1000} onChange={(e) => set({ style: e.target.value })} />
          </Field>
          <Switch checked={s.instrumental} onChange={(v) => set({ instrumental: v })} label="Instrumental" description="No singing in the result." />
          {!s.instrumental && (
            <Field label="Lyrics" htmlFor={ids.lyrics} hint={s.mode === 'cover' ? 'Keep the words, or write new ones for the same tune.' : 'The whole song’s lyrics. Change the lines of the part you make again.'}>
              <Textarea id={ids.lyrics} rows={5} value={s.lyrics} onChange={(e) => set({ lyrics: e.target.value })} />
            </Field>
          )}
          <Slider label={label.strength} value={s.strength} onChange={(v) => set({ strength: v })} min={0} max={1} step={0.05} format={(v) => `${v < 0.34 ? 'Subtle' : v < 0.67 ? 'Balanced' : 'Bold'} · ${Math.round(v * 100)}%`} />
          <Field label="Quality" hint={s.quality === 'high' ? 'Finished result. Slower.' : 'A quick draft to hear the idea.'}>
            <Segmented aria-label="Quality" value={s.quality} onChange={(v) => set({ quality: v })} options={[{ value: 'high', label: 'High' }, { value: 'fast', label: 'Fast' }]} />
          </Field>
          <VariationsField value={s.variations} onChange={(n) => set({ variations: n })} noun="take" />
          <Disclosure summary={s.seed ? `seed ${s.seed}` : 'Seed'}>
            <SeedField value={s.seed} onChange={(v) => set({ seed: v })} />
          </Disclosure>
          {problem && <p className="sd-hint">{problem}</p>}
        </>
      )}
      <div className="sd-edit__btns">
        <Button type="button" variant="ghost" onClick={onClose}>Close</Button>
        {available !== false && (
          <Button type="button" variant="primary" icon={ICON[s.mode]} loading={busy} disabled={!!problem} onClick={() => void onSend(songEditBody(song, s))} data-testid="music-edit-go">{action}</Button>
        )}
      </div>
    </section>
  );
}

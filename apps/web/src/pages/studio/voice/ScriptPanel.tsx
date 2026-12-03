/**
 * Script mode of the Voice studio: a script (or a long text) with a cast list, one voice per speaker. The voice,
 * engine and emotion sections of the form below are the narrator's, and every speaker's defaults.
 */
import { useId, useRef } from 'react';
import { BookOpen, Clapperboard, Drama, Headphones, Hourglass, Layers, Play, ScrollText, Square, UserPlus, UserRound, Users } from 'lucide-react';
import { Button, Callout, Field, IconButton, Input, Select, Slider, Switch, Textarea, Tooltip } from '@moonpie/ui';
import { MAX_LINE_GAP_MS, speakerKey } from '@moonpie/shared';
import type { BuiltinVoice, VoiceLibraryEntry } from '@moonpie/shared';
import { api } from '../../../api';
import type { Preview } from './preview';
import type { VoicePick } from '@moonpie/ui/studio';
import { MAX_NARRATION_CHARS, NARRATOR, SCRIPT_EXAMPLE, aboutLength, insertSpeaker, speakerColor } from './script';
import type { ScriptDraft, ScriptSummary } from './script';

const SAME = '';

/** The voices a speaker can have: the narrator's, then the caller's clones and blends, then the built-ins. */
function voiceOptions(builtins: readonly BuiltinVoice[], library: readonly VoiceLibraryEntry[], narrator: string): { value: string; label: string }[] {
  return [
    { value: SAME, label: `Same as the narrator (${narrator})` },
    ...library.map((v) => ({ value: v.id, label: `${v.type === 'clone' ? 'My voice' : 'Blend'}: ${v.name}` })),
    ...builtins.map((v) => ({ value: v.id, label: `${v.name ?? v.id} · ${[v.language, v.gender].filter(Boolean).join(', ')}` })),
  ];
}

function pickFor(id: string, builtins: readonly BuiltinVoice[], library: readonly VoiceLibraryEntry[]): VoicePick | null {
  const own = library.find((v) => v.id === id);
  if (own) return { kind: own.type, id: own.id, label: own.name };
  const builtin = builtins.find((v) => v.id === id);
  return builtin ? { kind: 'builtin', id: builtin.id, label: builtin.name ?? builtin.id } : null;
}

function sampleUrl(pick: VoicePick): string {
  return pick.kind === 'clone' ? api.studio.voices.urls.sample(pick.id) : api.studio.voices.urls.preview(pick.id);
}

export function ScriptEditor({ draft, onChange, summary, builtins, library, narrator, preview }: {
  draft: ScriptDraft;
  onChange: (change: Partial<ScriptDraft>) => void;
  summary: ScriptSummary;
  builtins: readonly BuiltinVoice[];
  library: readonly VoiceLibraryEntry[];
  narrator: VoicePick;
  preview: Preview;
}) {
  const textRef = useRef<HTMLTextAreaElement>(null);
  const textId = useId();
  const nameId = useId();
  const over = draft.text.length > MAX_NARRATION_CHARS;
  const options = voiceOptions(builtins, library, narrator.label);

  const addSpeaker = (name: string) => {
    const el = textRef.current;
    const out = insertSpeaker(draft.text, el?.selectionStart ?? draft.text.length, name);
    onChange({ text: out.text });
    requestAnimationFrame(() => {
      el?.focus();
      el?.setSelectionRange(out.caret, out.caret);
    });
  };
  const setVoice = (speaker: string, id: string) => {
    const cast = { ...draft.cast };
    const pick = id === SAME ? null : pickFor(id, builtins, library);
    if (pick) cast[speakerKey(speaker)] = pick;
    else delete cast[speakerKey(speaker)];
    onChange({ cast });
  };

  return (
    <section className="vs-sm" aria-labelledby="vs-script-title" data-testid="voice-script">
      <header className="vs-section__head">
        <h3 id="vs-script-title" className="vs-sm__title"><ScrollText size={16} aria-hidden /> {draft.script ? 'Script' : 'Narration'}</h3>
        <span className={`st-count mp-num${over ? ' is-over' : ''}`} data-testid="voice-script-count">{draft.text.length.toLocaleString('en')} / {MAX_NARRATION_CHARS.toLocaleString('en')}</span>
      </header>
      <Switch
        checked={draft.script}
        onChange={(script) => onChange({ script })}
        label={<span className="vs-inline"><Drama size={14} aria-hidden /> Several voices</span>}
        description={draft.script ? 'Lines starting “Name:” or [voice:Name] switch the speaker. Lines starting # are notes.' : 'One voice reads the whole text, however long: it is cut into parts and joined.'}
      />
      <Field label="Text" htmlFor={textId} error={over ? `Keep it under ${MAX_NARRATION_CHARS.toLocaleString('en')} characters.` : undefined}>
        <Textarea
          ref={textRef}
          id={textId}
          data-testid="voice-script-text"
          rows={draft.script ? 10 : 12}
          value={draft.text}
          invalid={over}
          placeholder={draft.script ? SCRIPT_EXAMPLE : 'Paste a chapter, an article or a long story. Blank lines become short pauses.'}
          onChange={(e) => onChange({ text: e.target.value })}
          className="st-prompt vs-sm__text"
        />
      </Field>
      {draft.script && (
        <div className="vs-inserts" role="toolbar" aria-label="Insert a speaker">
          {summary.speakers.slice(0, 6).map((name, i) => (
            <Tooltip key={name} content={`Start a line for ${name} at the cursor`}>
              <Button type="button" size="sm" variant="ghost" icon={<UserRound size={13} style={{ color: speakerColor(i) }} />} onClick={() => addSpeaker(name)}>{name}</Button>
            </Tooltip>
          ))}
          <Tooltip content="Back to the narrator: [voice] at the cursor"><Button type="button" size="sm" variant="ghost" icon={<BookOpen size={13} />} onClick={() => addSpeaker('')} data-testid="voice-script-narrator">Narrator</Button></Tooltip>
          {!draft.text.trim() && <Tooltip content="Load a short example script to see how it works"><Button type="button" size="sm" variant="ghost" icon={<Clapperboard size={13} />} onClick={() => onChange({ text: SCRIPT_EXAMPLE })} data-testid="voice-script-example">Example</Button></Tooltip>}
        </div>
      )}

      <div className="vs-sm__facts" aria-live="polite" data-testid="voice-script-summary">
        <span title="Lines that will be read"><ScrollText size={13} aria-hidden /> {summary.lines} line{summary.lines === 1 ? '' : 's'}</span>
        <span title="Each part is spoken as its own job, then the parts are joined"><Layers size={13} aria-hidden /> {summary.parts} part{summary.parts === 1 ? '' : 's'}</span>
        <span title="A rough guess: about 15 characters a second"><Hourglass size={13} aria-hidden /> {summary.lines ? aboutLength(summary.seconds) : '–'}</span>
        {draft.script && <span><Users size={13} aria-hidden /> {summary.speakers.length + (summary.narrator ? 1 : 0)} voice{summary.speakers.length + (summary.narrator ? 1 : 0) === 1 ? '' : 's'}</span>}
      </div>
      {summary.warnings.map((w) => <Callout key={w} tone="warn">{w}</Callout>)}

      {draft.script && (
        <div className="vs-cast" data-testid="voice-cast">
          <div className="vs-cast__head"><Users size={14} aria-hidden /> Cast <span className="vs-note vs-note--muted">a voice per speaker; settings below apply to everyone</span></div>
          <ul className="vs-cast__list">
            <li className="vs-cast__row" style={{ ['--vs-who' as string]: speakerColor(-1) }} data-testid="voice-cast-row">
              <span className="vs-cast__who"><span className="vs-cast__dot" aria-hidden><BookOpen size={12} /></span>{NARRATOR}</span>
              <span className="vs-cast__voice vs-note">{narrator.label} <span className="vs-note--muted">(the voice picked below)</span></span>
              <span className="vs-cast__lines mp-num" title="Lines">{summary.linesBy[''] ?? 0}</span>
              <span />
            </li>
            {summary.speakers.map((name, i) => {
              const pick = draft.cast[speakerKey(name)] ?? null;
              const id = `cast-${i}`;
              const playing = pick ? preview.playing === `cast:${pick.id}` : false;
              return (
                <li key={name} className="vs-cast__row" style={{ ['--vs-who' as string]: speakerColor(i) }} data-testid="voice-cast-row">
                  <label className="vs-cast__who" htmlFor={id}><span className="vs-cast__dot" aria-hidden><UserRound size={12} /></span>{name}</label>
                  <Select<string> id={id} size="sm" className="vs-cast__voice" value={pick?.id ?? SAME} onChange={(v) => setVoice(name, v)} options={options} aria-label={`Voice of ${name}`} data-testid="voice-cast-pick" />
                  <span className="vs-cast__lines mp-num" title="Lines">{summary.linesBy[speakerKey(name)] ?? 0}</span>
                  <IconButton size="sm" variant="ghost" label={playing ? `Stop the sample of ${name}'s voice` : `Play a sample of ${name}'s voice`} disabled={!pick} onClick={() => pick && void preview.play(`cast:${pick.id}`, sampleUrl(pick))}>
                    {playing ? <Square size={13} /> : <Play size={13} />}
                  </IconButton>
                </li>
              );
            })}
          </ul>
          {!summary.speakers.length && (
            <p className="vs-note vs-note--muted vs-cast__empty"><UserPlus size={14} aria-hidden /> No speakers yet. Start a line with a name and a colon (<code>Ava: Hello!</code>) or put <code>[voice:Ava]</code> on its own line.</p>
          )}
          <Slider label="Pause between speakers" value={draft.gapMs} min={0} max={MAX_LINE_GAP_MS} step={50} format={(v) => `${v} ms`} onChange={(gapMs) => onChange({ gapMs })} />
        </div>
      )}
      <Field label="Name (optional)" htmlFor={nameId} hint="How it shows in your history.">
        <Input id={nameId} value={draft.name} maxLength={80} placeholder={draft.script ? 'Chapter one' : 'My audiobook'} onChange={(e) => onChange({ name: e.target.value })} data-testid="voice-script-name" />
      </Field>
      <Switch
        checked={draft.live}
        onChange={(live) => onChange({ live })}
        label={<span className="vs-inline"><Headphones size={14} aria-hidden /> Play as it generates</span>}
        description="Hear each part the moment it is ready, while the rest is still being made."
      />
    </section>
  );
}

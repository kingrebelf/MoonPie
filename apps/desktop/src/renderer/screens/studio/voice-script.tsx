/**
 * Script mode of the Studio's Voice tab (as in the web Voice studio): a long text, or a script whose lines switch
 * voices, sent as one background job (`studio.create` kind `narration` → `POST /v1/audio/narrations`). The finished
 * recording appears in the Voice history like any other job.
 */
import { useId } from 'react';
import { BookOpen, Drama, Hourglass, Layers, ScrollText, UserRound, Users } from 'lucide-react';
import { Field, Select, Slider, Switch, Textarea } from '@moonpie/ui';
import { DEFAULT_LINE_GAP_MS, MAX_CAST, MAX_LINE_GAP_MS, MAX_NARRATION_CHARS, narrationLines, parseSpeechScript, planNarration, speakerKey } from '@moonpie/shared';
import type { SpeechCastEntry } from '@moonpie/shared';
import { buildSpeechRequest, type VoiceControls, type VoicePick } from '@moonpie/ui/studio';

export interface ScriptState {
  text: string;
  script: boolean;
  /** Speaker (lower case) -> voice option value (`builtin:af_heart`, `clone:v…`); missing = the narrator's voice. */
  cast: Record<string, string>;
  gapMs: number;
}

export const emptyScript = (): ScriptState => ({ text: '', script: true, cast: {}, gapMs: DEFAULT_LINE_GAP_MS });

export function scriptFacts(s: ScriptState): { speakers: string[]; lines: number; parts: number; seconds: number } {
  const lines = s.script ? parseSpeechScript(s.text) : { lines: narrationLines(s.text), speakers: [] as string[] };
  const parts = planNarration(lines.lines, { gapMs: s.gapMs });
  return { speakers: lines.speakers, lines: lines.lines.length, parts: parts.length, seconds: Math.round(parts.reduce((n, p) => n + p.text.length, 0) / 15) };
}

/** Why it cannot be sent yet, or null. */
export function scriptProblem(s: ScriptState): string | null {
  if (!s.text.trim()) return 'Write or paste the text to read.';
  if (s.text.length > MAX_NARRATION_CHARS) return `Keep it under ${MAX_NARRATION_CHARS.toLocaleString('en')} characters.`;
  const facts = scriptFacts(s);
  if (!facts.lines) return 'There is nothing to read.';
  if (facts.speakers.length > MAX_CAST) return `A script can have at most ${MAX_CAST} speakers.`;
  return null;
}

const WHOLE = new Set(['input', 'response_format', 'sample_rate', 'normalize', 'loudness_lufs', 'trim_silence', 'pad_ms', 'markup', 'seed']);

/**
 * The request: the narrator's settings for everyone, and for each speaker with a voice of their own a cast entry
 * built for that voice's engine (narrator-only settings sent as null so they are not applied to that speaker).
 */
export function narrationBody(s: ScriptState, narrator: VoicePick, controls: VoiceControls, pickOf: (value: string) => VoicePick | null): Record<string, unknown> {
  const base = buildSpeechRequest('x', narrator, controls, null) as unknown as Record<string, unknown>;
  const body: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(base)) if (key !== 'input' && key !== 'seed') body[key] = value;
  body.input = s.text.trim();
  body.script = s.script;
  if (s.gapMs !== DEFAULT_LINE_GAP_MS) body.gap_ms = s.gapMs;
  if (s.script) {
    const cast: Record<string, SpeechCastEntry> = {};
    for (const speaker of scriptFacts(s).speakers) {
      const value = s.cast[speakerKey(speaker)];
      const pick = value ? pickOf(value) : null;
      if (!pick || pick.id === narrator.id) continue;
      const own = buildSpeechRequest('x', pick, { ...controls, engine: 'auto' }, null) as unknown as Record<string, unknown>;
      const entry: Record<string, unknown> = {};
      for (const [key, v] of Object.entries(own)) if (!WHOLE.has(key)) entry[key] = v;
      for (const key of Object.keys(base)) if (!WHOLE.has(key) && !(key in entry)) entry[key] = null;
      cast[speaker] = entry as SpeechCastEntry;
    }
    if (Object.keys(cast).length) body.cast = cast;
  }
  return body;
}

const series = (i: number): string => `var(--mp-series-${(i % 8) + 1})`;

export function ScriptFields({ value, onChange, voiceOptions, narrator }: {
  value: ScriptState;
  onChange: (change: Partial<ScriptState>) => void;
  voiceOptions: { value: string; label: string }[];
  narrator: string;
}) {
  const textId = useId();
  const facts = scriptFacts(value);
  const over = value.text.length > MAX_NARRATION_CHARS;
  const options = [{ value: '', label: `Same as the narrator (${narrator})` }, ...voiceOptions];
  return (
    <section className="sd-vsec" aria-label="Script" data-testid="voice-script">
      <Switch
        checked={value.script}
        onChange={(script) => onChange({ script })}
        label={<span className="sd-inline"><Drama size={14} aria-hidden /> Several voices</span>}
        description={value.script ? 'Lines starting “Name:” or [voice:Name] switch the speaker; [voice] goes back to the narrator; # lines are notes.' : 'One voice reads the whole text, however long: it is cut into parts and joined.'}
      />
      <Field label={value.script ? 'Script' : 'Text'} htmlFor={textId} error={over ? `Keep it under ${MAX_NARRATION_CHARS.toLocaleString('en')} characters.` : undefined} action={<span className={`sd-count mp-num${over ? ' is-over' : ''}`}>{value.text.length.toLocaleString('en')} / {MAX_NARRATION_CHARS.toLocaleString('en')}</span>}>
        <Textarea id={textId} rows={9} value={value.text} onChange={(e) => onChange({ text: e.target.value })} placeholder={value.script ? 'The rain had not stopped.\nAva: Did you hear that?\nBen: Hear what?' : 'Paste a chapter or a long story.'} data-testid="voice-script-text" />
      </Field>
      <p className="sd-vnote sd-inline-row">
        <span className="sd-inline"><ScrollText size={13} aria-hidden /> {facts.lines} lines</span>
        <span className="sd-inline"><Layers size={13} aria-hidden /> {facts.parts} parts</span>
        <span className="sd-inline"><Hourglass size={13} aria-hidden /> about {facts.seconds < 60 ? `${Math.max(1, facts.seconds)} s` : `${Math.round(facts.seconds / 60)} min`}</span>
      </p>
      {value.script && (
        <div className="sd-cast" data-testid="voice-cast">
          <div className="sd-inline"><Users size={14} aria-hidden /> <b>Cast</b></div>
          <div className="sd-cast__row" style={{ ['--sd-who' as string]: 'var(--mp-accent)' }}>
            <span className="sd-inline"><BookOpen size={13} aria-hidden /> Narrator</span>
            <span className="sd-vnote">{narrator} (the voice below)</span>
          </div>
          {facts.speakers.map((name, i) => (
            <div key={name} className="sd-cast__row" style={{ ['--sd-who' as string]: series(i) }}>
              <span className="sd-inline"><UserRound size={13} aria-hidden /> {name}</span>
              <Select<string> size="sm" value={value.cast[speakerKey(name)] ?? ''} onChange={(v) => onChange({ cast: { ...value.cast, [speakerKey(name)]: v } })} options={options} aria-label={`Voice of ${name}`} />
            </div>
          ))}
          {!facts.speakers.length && <p className="sd-vnote">No speakers yet: start a line with a name and a colon, like “Ava: Hello!”.</p>}
          <Slider label="Pause between speakers" value={value.gapMs} min={0} max={MAX_LINE_GAP_MS} step={50} format={(v) => `${v} ms`} onChange={(gapMs) => onChange({ gapMs })} />
        </div>
      )}
    </section>
  );
}

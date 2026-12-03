import { useId } from 'react';
import { HelpCircle, RotateCcw, Smile } from 'lucide-react';
import { Lbl } from '../formParts';
import { Button, Field, IconButton, Input, Select, Slider, Switch, Textarea, Tooltip } from '@moonpie/ui';
import { CHATTERBOX_MTL_LANGUAGES, EMOTION_PRESETS, INDEXTTS_EMOTIONS, SPEECH_PARAMS } from '@moonpie/shared';
import type { SpeechParamSpec, VoiceEngine, VoiceLibraryEntry } from '@moonpie/shared';
import { COSYVOICE_INSTRUCTIONS, EMOTION_LABELS, MAX_INSTRUCT, applyPreset, engineFacts, formatValue, isDefault, presetChanges, resetAll, resetValue, setEmotion, setInstruct, setValue, specFor } from '@moonpie/ui/studio';
import type { EngineRow, VoiceControls } from '@moonpie/ui/studio';

const ENGINE_NAME: Record<VoiceEngine, string> = { kokoro: 'Kokoro', chatterbox: 'Chatterbox', chatterbox_mtl: 'Chatterbox Multilingual', cosyvoice: 'CosyVoice', indextts: 'IndexTTS-2' };

export function ParamSlider({ spec: base, controls, onChange, engine }: { spec: SpeechParamSpec; controls: VoiceControls; onChange: (c: VoiceControls) => void; engine: VoiceEngine }) {
  const spec = specFor(base.id, engine);
  const applies = spec.engines.includes(engine);
  const value = controls.values[spec.id];
  return (
    <div className={`vs-param${applies ? '' : ' is-off'}`} data-testid={`voice-param-${spec.id}`}>
      <Slider
        label={
          <span className="vs-param__label">
            {spec.label}
            <Tooltip content={applies ? spec.help : `${spec.help} Does nothing on ${ENGINE_NAME[engine]}.`}>
              <span className="vs-help" tabIndex={0} role="img" aria-label={`About ${spec.label}: ${spec.help}`}><HelpCircle size={13} aria-hidden /></span>
            </Tooltip>
          </span>
        }
        value={value}
        min={spec.min}
        max={spec.max}
        step={spec.step}
        disabled={!applies}
        format={(v) => formatValue(spec, v)}
        onChange={(v) => onChange(setValue(controls, spec.id, v, engine))}
      />
      <IconButton size="sm" variant="ghost" label={`Reset ${spec.label}`} className="vs-param__reset" disabled={!applies || isDefault(controls, spec.id, engine)} onClick={() => onChange(resetValue(controls, spec.id, engine))}>
        <RotateCcw size={13} />
      </IconButton>
    </div>
  );
}

/** What a preset does on this engine, honestly. */
function presetNote(engine: VoiceEngine, changes: string[]): string {
  const list = changes.length ? changes.join(', ') : 'nothing beyond the defaults';
  switch (engine) {
    case 'kokoro':
      return `On Kokoro this only changes ${list}; Kokoro has no emotion parameters. Pick a cloned voice or another engine for real emotion.`;
    case 'chatterbox_mtl':
      return `On Chatterbox Multilingual this changes ${list}. Its emotion dial does much less than in the English model.`;
    case 'cosyvoice':
      return `On CosyVoice this changes ${list}; the emotion comes from the instruction.`;
    case 'indextts':
      return `On IndexTTS-2 this changes ${list}.`;
    default:
      return '';
  }
}

function CosyVoicePanel({ controls, onChange }: { controls: VoiceControls; onChange: (c: VoiceControls) => void }) {
  const id = useId();
  const official = COSYVOICE_INSTRUCTIONS.some((i) => i.text === controls.instruct.trim());
  return (
    <div className="vs-engine-panel" data-testid="voice-cosyvoice-panel">
      <Field label="Style instruction" htmlFor={id} optional action={<span className={`st-count mp-num${controls.instruct.length >= MAX_INSTRUCT ? ' is-over' : ''}`}>{controls.instruct.length} / {MAX_INSTRUCT}</span>}>
        <Textarea id={id} rows={2} value={controls.instruct} maxLength={MAX_INSTRUCT} data-testid="voice-instruct" placeholder="Please speak warmly and gently, with a smile." onChange={(e) => onChange(setInstruct(controls, e.target.value))} />
      </Field>
      <div className="vs-presets" role="group" aria-label="Official CosyVoice instructions">
        {COSYVOICE_INSTRUCTIONS.map((i) => {
          const on = controls.instruct.trim() === i.text;
          return (
            <button key={i.id} type="button" aria-pressed={on} className={`vs-chip${on ? ' is-on' : ''}`} title={i.text} data-testid={`voice-instruct-${i.id}`} onClick={() => onChange(setInstruct(controls, on ? '' : i.text))}>{i.label}</button>
          );
        })}
      </div>
      <p className="vs-note vs-note--muted">
        {official ? 'An official instruction: CosyVoice 3 was trained with it, so it works best. ' : controls.instruct.trim() ? 'Free text is best-effort: the model was trained on a fixed set of instructions (the chips). ' : 'The chips are the instructions CosyVoice 3 was trained with and work best; free text is best-effort. '}
        Vocal tags such as [breath] and [laughter] go in the text (buttons above it).
      </p>
    </div>
  );
}

function IndexTtsPanel({ controls, onChange, clones }: { controls: VoiceControls; onChange: (c: VoiceControls) => void; clones: readonly VoiceLibraryEntry[] }) {
  const textId = useId();
  const anySlider = INDEXTTS_EMOTIONS.some((e) => controls.emotion[e] > 0);
  const set = (change: Partial<VoiceControls>) => onChange({ ...controls, ...change });
  return (
    <div className="vs-engine-panel" data-testid="voice-indextts-panel">
      <div className="vs-params vs-emotions">
        {INDEXTTS_EMOTIONS.map((e) => (
          <div key={e} data-testid={`voice-emotion-${e}`}>
            <Slider label={EMOTION_LABELS[e]} value={controls.emotion[e]} min={0} max={1} step={0.05} format={(v) => (v ? v.toFixed(2) : 'off')} onChange={(v) => onChange(setEmotion(controls, e, v))} />
          </div>
        ))}
      </div>
      {SPEECH_PARAMS.filter((p) => p.id === 'emotion_alpha').map((spec) => <ParamSlider key={spec.id} spec={spec} controls={controls} onChange={onChange} engine="indextts" />)}
      <Field label="Or describe it" htmlFor={textId} optional hint={anySlider ? 'Not used while a slider above is up: the sliders win.' : 'IndexTTS-2 turns the description into emotion values.'}>
        <Input id={textId} value={controls.emotionText} maxLength={200} disabled={anySlider} placeholder="nervous but trying to sound brave" data-testid="voice-emotion-text" onChange={(e) => set({ emotionText: e.target.value })} />
      </Field>
      <Field label="Or copy the emotion of another of my voices" hint={clones.length ? 'The way that recording was spoken sets the emotion; the voice itself stays the one picked above.' : 'Clone a second voice (spoken with the feeling you want) to use this.'}>
        <Select<string> value={controls.emotionVoice} disabled={anySlider || !!controls.emotionText.trim() || !clones.length} aria-label="Emotion from a voice" onChange={(v) => set({ emotionVoice: v })} options={[{ value: '', label: 'None' }, ...clones.map((c) => ({ value: c.id, label: c.name }))]} />
      </Field>
      <Switch checked={controls.emotionRandom} onChange={(v) => set({ emotionRandom: v })} label="Random emotion" description="Pick emotion prototypes at random: more variety between takes, less control." />
    </div>
  );
}

/** Preset chips, then the controls of the engine in use. Honest about what each engine can do. */
export function EmotionPanel({ controls, onChange, engine, rows, clones }: { controls: VoiceControls; onChange: (c: VoiceControls) => void; engine: VoiceEngine; rows?: readonly EngineRow[]; clones: readonly VoiceLibraryEntry[] }) {
  const current = EMOTION_PRESETS.find((p) => p.id === controls.preset);
  const facts = engineFacts(engine, rows);
  const main = SPEECH_PARAMS.filter((p) => (p.group === 'emotion' || p.group === 'sound') && p.id !== 'emotion_alpha' && p.engines.includes(engine));
  return (
    <section className="vs-emotion" aria-labelledby="vs-emotion-title" data-engine={engine}>
      <header className="vs-section__head">
        <h3 id="vs-emotion-title"><Lbl icon={Smile}>Emotion</Lbl></h3>
        <Button size="sm" variant="ghost" icon={<RotateCcw size={13} />} onClick={() => onChange(resetAll(controls, engine))} data-testid="voice-reset-all">Reset all</Button>
      </header>
      <div className="vs-presets" role="radiogroup" aria-label="Emotion preset">
        {EMOTION_PRESETS.map((p) => (
          <button key={p.id} type="button" role="radio" aria-checked={controls.preset === p.id} className={`vs-chip${controls.preset === p.id ? ' is-on' : ''}`} data-testid={`voice-preset-${p.id}`} title={p.summary} onClick={() => onChange(applyPreset(controls, p.id, engine))}>
            {p.label}
          </button>
        ))}
      </div>
      <p className="vs-note" aria-live="polite" data-testid="voice-preset-note">
        {current ? (
          <>
            <b>{current.label}:</b> {current.summary} {presetNote(engine, presetChanges(current.id, engine))}
            {engine === 'cosyvoice' && current.instruct ? ` Instruction: “${current.instruct}”${current.instruct_official ? ' (official)' : ' (free text, best-effort)'}.` : ''}
          </>
        ) : (
          'Custom settings.'
        )}
      </p>
      {engine === 'kokoro' && <p className="vs-note vs-note--muted">Kokoro reads evenly and has no emotion dial. Speed, pitch, brightness and volume work on every engine.</p>}
      {engine === 'chatterbox_mtl' && (
        <>
          <Field label="Language" hint="Write the text in this language; a cloned voice keeps its own timbre.">
            <Select<string> value={controls.mtlLanguage} aria-label="Language" data-testid="voice-mtl-language" onChange={(v) => onChange({ ...controls, mtlLanguage: v })} options={Object.entries(facts.pick_language ? facts.languages : CHATTERBOX_MTL_LANGUAGES).map(([value, label]) => ({ value, label }))} />
          </Field>
          <p className="vs-note vs-note--muted">Measured: the emotion dial changes much less here than in the English model. For strong emotion in English use Chatterbox; in other languages try CosyVoice.</p>
        </>
      )}
      {engine === 'cosyvoice' && <CosyVoicePanel controls={controls} onChange={onChange} />}
      {engine === 'indextts' && <IndexTtsPanel controls={controls} onChange={onChange} clones={clones} />}
      <div className="vs-params">
        {main.map((spec) => <ParamSlider key={spec.id} spec={spec} controls={controls} onChange={onChange} engine={engine} />)}
      </div>
    </section>
  );
}

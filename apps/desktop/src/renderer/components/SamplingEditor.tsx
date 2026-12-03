/**
 * Editor of one sampling layer (a model's values or a session's): every sampler field with what applies when it is
 * left blank. Used by Settings (per model) and by a session's instructions and sampling drawer.
 */
import { useEffect, useState, type ReactNode } from 'react';
import { Brain, Dices, Gauge, Repeat, RotateCcw, Thermometer } from 'lucide-react';
import { Field, IconButton, Input, Segmented, Tooltip } from '@moonpie/ui';
import {
  SAMPLING_FIELDS,
  parseSamplingText,
  samplingValueText,
  type SamplingNumberField,
  type SamplingOverride,
  type SamplingValues,
  type ThinkingSetting,
} from '../../shared/agent-prefs';
import './agent-prefs.css';

/** Label and plain-English hint of each number field. */
export const SAMPLING_FIELD_INFO: Record<SamplingNumberField, { label: string; hint: string }> = {
  temperature: { label: 'Temperature', hint: '0 is the most predictable; higher is more varied.' },
  topP: { label: 'Top-p', hint: 'Only the likeliest words that add up to this share are kept.' },
  topK: { label: 'Top-k', hint: 'Only this many of the likeliest words are kept. 0 turns it off.' },
  minP: { label: 'Min-p', hint: 'Drops words less likely than this share of the top word. 0.05 to 0.1 trims nonsense.' },
  maxTokens: { label: 'Max output tokens', hint: 'Per answer, thinking included.' },
  repeatPenalty: { label: 'Repeat penalty', hint: 'Above 1 makes repeating recent words less likely. 1 is off.' },
  presencePenalty: { label: 'Presence penalty', hint: 'Pushes the model towards new topics. 0 is off.' },
  frequencyPenalty: { label: 'Frequency penalty', hint: 'The more often a word was used, the less likely it gets. 0 is off.' },
  seed: { label: 'Seed', hint: 'Same seed and settings, same answer. Blank is random.' },
};

const GROUPS: { title: string; icon: ReactNode; fields: SamplingNumberField[]; note?: string }[] = [
  { title: 'Randomness', icon: <Thermometer size={16} />, fields: ['temperature', 'topP', 'topK', 'minP'] },
  { title: 'Repetition', icon: <Repeat size={15} />, fields: ['repeatPenalty', 'presencePenalty', 'frequencyPenalty'], note: 'Leave these blank unless the model loops.' },
  { title: 'Limits and seed', icon: <Gauge size={16} />, fields: ['maxTokens', 'seed'] },
];

type Texts = Record<SamplingNumberField, string>;

function textsOf(layer: SamplingOverride): Texts {
  const out = {} as Texts;
  for (const f of SAMPLING_FIELDS) {
    const v = layer[f];
    out[f] = v === undefined || v === null ? '' : String(v);
  }
  return out;
}

/** The layer the texts describe (blank boxes are left out), or null when one of them does not parse. */
function layerOf(texts: Texts, thinking: ThinkingSetting | undefined): SamplingOverride | null {
  const out: SamplingOverride = {};
  for (const f of SAMPLING_FIELDS) {
    const p = parseSamplingText(f, texts[f]);
    if (!p.ok) return null;
    if (p.value !== undefined) out[f] = p.value;
  }
  if (thinking) out.thinking = thinking;
  return out;
}

export interface SamplingEditorProps {
  /** The layer when the editor opened. */
  value: SamplingOverride;
  /** What applies for a field this layer leaves blank. */
  inherited: SamplingValues;
  /** Where the inherited values come from, for placeholders: "Settings", "the model". */
  inheritedFrom: string;
  /** Every edit: the new layer, or null while a box holds something that is not a valid number. */
  onChange: (layer: SamplingOverride | null) => void;
  /** Changes when the parent loads a different layer (opened again, reset). */
  resetKey?: unknown;
  testId?: string;
}

export function SamplingEditor({ value, inherited, inheritedFrom, onChange, resetKey, testId }: SamplingEditorProps) {
  const [texts, setTexts] = useState<Texts>(() => textsOf(value));
  const [thinking, setThinking] = useState<ThinkingSetting | undefined>(value.thinking);
  useEffect(() => {
    setTexts(textsOf(value));
    setThinking(value.thinking);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resetKey]);

  const emit = (t: Texts, th: ThinkingSetting | undefined) => onChange(layerOf(t, th));
  const setText = (f: SamplingNumberField, v: string) => {
    const next = { ...texts, [f]: v };
    setTexts(next);
    emit(next, thinking);
  };
  const setThink = (v: 'inherit' | ThinkingSetting) => {
    const th = v === 'inherit' ? undefined : v;
    setThinking(th);
    emit(texts, th);
  };

  const thinkingLabel = (t: ThinkingSetting) => (t === 'default' ? 'server default' : t);

  return (
    <div className="samp" data-testid={testId}>
      <section className="samp__group">
        <h4 className="samp__title">
          <span className="samp__icon"><Brain size={16} /></span>Thinking
        </h4>
        <span data-testid="samp-thinking" data-value={thinking ?? 'inherit'}>
          <Segmented
            size="sm"
            aria-label="Thinking"
            value={thinking ?? 'inherit'}
            onChange={setThink}
            options={[
              { value: 'inherit', label: `As ${inheritedFrom} (${thinkingLabel(inherited.thinking)})` },
              { value: 'default', label: 'Server' },
              { value: 'on', label: 'On' },
              { value: 'off', label: 'Off' },
            ]}
          />
        </span>
      </section>
      {GROUPS.map((g) => (
        <section key={g.title} className="samp__group">
          <h4 className="samp__title">
            <span className="samp__icon">{g.icon}</span>
            {g.title}
          </h4>
          <div className="samp__grid">
            {g.fields.map((f) => {
              const info = SAMPLING_FIELD_INFO[f];
              const parsed = parseSamplingText(f, texts[f]);
              const set = texts[f].trim() !== '';
              return (
                <Field key={f} label={info.label} hint={parsed.ok ? info.hint : undefined} error={parsed.ok ? undefined : parsed.error}>
                  <Input
                    className="mp-num"
                    inputMode="decimal"
                    value={texts[f]}
                    onChange={(e) => setText(f, e.target.value)}
                    placeholder={`${samplingValueText(f, inherited[f])} · ${inheritedFrom}`}
                    invalid={!parsed.ok}
                    data-testid={`samp-${f}`}
                    suffix={
                      f === 'seed' ? (
                        <Tooltip content="Roll a random seed">
                          <IconButton label="Roll a random seed" size="sm" variant="ghost" onClick={() => setText('seed', String(Math.floor(Math.random() * 1_000_000)))}>
                            <Dices size={14} />
                          </IconButton>
                        </Tooltip>
                      ) : set ? (
                        <Tooltip content={`Use ${inheritedFrom}'s value`}>
                          <IconButton label={`Clear ${info.label}`} size="sm" variant="ghost" onClick={() => setText(f, '')}>
                            <RotateCcw size={13} />
                          </IconButton>
                        </Tooltip>
                      ) : undefined
                    }
                  />
                </Field>
              );
            })}
          </div>
          {g.note && <p className="samp__note">{g.note}</p>}
        </section>
      ))}
    </div>
  );
}

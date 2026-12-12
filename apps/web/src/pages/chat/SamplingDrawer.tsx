import { useEffect, useState, type ReactNode } from 'react';
import { Dices, Gauge, Repeat, RotateCcw, ShieldCheck, Thermometer, Wrench } from 'lucide-react';
import { Button, Callout, Drawer, Field, IconButton, IconThinking, IconTile, Input, Slider, Switch, Textarea, Tooltip, type AccentTone, type IconLike } from '@moonpie/ui';
import { DEFAULT_SAMPLING, SAMPLING_LIMITS, normalizeSampling, type Sampling } from './lib/request';

function Group({ icon, tone, title, children }: { icon: IconLike | ReactNode; tone: AccentTone; title: string; children: ReactNode }) {
  return (
    <section className="chat-samp__group">
      <h3 className="chat-samp__title"><IconTile icon={icon} tone={tone} size="sm" className="chat-samp__icon" />{title}</h3>
      {children}
    </section>
  );
}

/** The slider's top: 256k. A stored value above it shows as 256k and is kept until moved. */
// Up to a million: the 1M-context Qwen 4 entry is pointless if chats compact at a quarter of it.
const COMPACT_SLIDER_MAX = 1_048_576;

export interface SamplingDrawerProps {
  open: boolean;
  onClose: () => void;
  value: Sampling;
  onApply: (s: Sampling) => void;
  modelLabel: string;
}

/**
 * Sampling for this chat page. Every field maps to one request field of `POST /v1/chat/completions`; the router
 * hands the sampler fields to llama-server untouched. Nothing here is saved on the server: other clients set their
 * own values in their requests.
 */
export function SamplingDrawer({ open, onClose, value, onApply, modelLabel }: SamplingDrawerProps) {
  const [form, setForm] = useState<Sampling>(value);
  const [maxText, setMaxText] = useState('');
  const [seedText, setSeedText] = useState('');

  const load = (s: Sampling) => {
    setForm(s);
    setMaxText(s.maxTokens === null ? '' : String(s.maxTokens));
    setSeedText(s.seed === null ? '' : String(s.seed));
  };
  useEffect(() => {
    if (open) load(value);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const set = <K extends keyof Sampling>(k: K, v: Sampling[K]) => setForm((f) => ({ ...f, [k]: v }));
  const greedy = form.temperature === 0;
  const L = SAMPLING_LIMITS;
  const maxBad = maxText.trim() !== '' && !/^\d+$/.test(maxText.trim());
  const seedBad = seedText.trim() !== '' && !/^\d+$/.test(seedText.trim());

  const apply = () => {
    onApply(normalizeSampling({ ...form, maxTokens: maxText, seed: seedText }));
    onClose();
  };

  return (
    <Drawer
      open={open} onClose={onClose} title="Sampling" width={440} className="chat-samp"
      footer={
        <>
          <Button variant="ghost" icon={<RotateCcw size={15} />} onClick={() => load(DEFAULT_SAMPLING)}>Reset</Button>
          <span className="mp-grow" />
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={maxBad || seedBad} onClick={apply}>Apply</Button>
        </>
      }
    >
      <div className="chat-samp__body">
        <p className="chat-samp__scope">Used for messages you send from this page{modelLabel ? `, whichever model answers (now ${modelLabel})` : ''}. Kept in this browser.</p>

        <Group icon={<IconThinking size={16} />} tone="violet" title="Thinking">
          <Switch
            checked={form.thinking} onChange={(v) => set('thinking', v)} label="Think before answering"
            description={form.thinking ? 'The model reasons first, then answers. Better on hard problems, slower to the first word.' : 'No thinking step. Fastest, best for simple questions.'}
          />
          <Switch checked={form.showThinking} onChange={(v) => set('showThinking', v)} disabled={!form.thinking} label="Show thinking while it streams" description="Opens the thinking block as it is written. It folds away when the answer starts." />
          <p className="chat-samp__note">Thinking is either on or off here. Effort levels and thinking budgets have no effect on this server's models, so they are not offered.</p>
        </Group>

        <Group icon={Thermometer} tone="rose" title="Randomness">
          <Slider
            label="Temperature" value={form.temperature} onChange={(v) => set('temperature', v)} min={L.temperature.min} max={L.temperature.max} step={L.temperature.step}
            format={(v) => (v === 0 ? 'Greedy' : v.toFixed(2))}
          />
          <div className="chat-samp__scale" aria-hidden><span>Exact</span><span>Balanced</span><span>Wild</span></div>
          {greedy && <Callout tone="info">Greedy picks the most likely token every time, so top-p, top-k and min-p are not sent.</Callout>}
          <Slider label="Top-p" value={form.topP} onChange={(v) => set('topP', v)} min={L.topP.min} max={L.topP.max} step={L.topP.step} format={(v) => v.toFixed(2)} disabled={greedy} />
          <Slider label="Top-k" value={form.topK} onChange={(v) => set('topK', v)} min={L.topK.min} max={L.topK.max} step={L.topK.step} disabled={greedy} />
          <Slider label="Min-p" value={form.minP} onChange={(v) => set('minP', v)} min={L.minP.min} max={L.minP.max} step={L.minP.step} format={(v) => (v === 0 ? 'Off' : v.toFixed(2))} disabled={greedy} />
          <p className="chat-samp__note">Min-p drops tokens less likely than this share of the top token. 0.05 to 0.1 trims nonsense without flattening the answer.</p>
        </Group>

        <Group icon={Repeat} tone="ice" title="Repetition">
          <Slider label="Repeat penalty" value={form.repeatPenalty} onChange={(v) => set('repeatPenalty', v)} min={L.repeatPenalty.min} max={L.repeatPenalty.max} step={L.repeatPenalty.step} format={(v) => (v === 1 ? 'Off' : v.toFixed(2))} />
          <Slider label="Presence penalty" value={form.presencePenalty} onChange={(v) => set('presencePenalty', v)} min={L.presencePenalty.min} max={L.presencePenalty.max} step={L.presencePenalty.step} format={(v) => (v === 0 ? 'Off' : v.toFixed(2))} />
          <Slider label="Frequency penalty" value={form.frequencyPenalty} onChange={(v) => set('frequencyPenalty', v)} min={L.frequencyPenalty.min} max={L.frequencyPenalty.max} step={L.frequencyPenalty.step} format={(v) => (v === 0 ? 'Off' : v.toFixed(2))} />
          <p className="chat-samp__note">Leave these off unless the model loops. A penalty that is off is not sent.</p>
        </Group>

        <Group icon={Wrench} tone="gold" title="Tools">
          <Slider
            label="Tool steps per answer" value={form.toolRounds} onChange={(v) => set('toolRounds', v)}
            min={L.toolRounds.min} max={L.toolRounds.max} step={L.toolRounds.step}
            format={(v) => (v === 1 ? '1 step' : `${v} steps`)}
          />
          <div className="chat-samp__scale" aria-hidden><span>Quick</span><span>Thorough</span></div>
          <p className="chat-samp__note">
            <ShieldCheck size={13} aria-hidden className="chat-samp__inline-ico" /> How many times one answer may search, read a page or make media before it has to reply. Broken tool
            calls are fixed automatically; if one cannot be fixed, the model is told what to correct and gets a free retry.
          </p>
        </Group>

        <Group icon={Gauge} tone="mint" title="Limits and prompt">
          <div className="chat-samp__pair">
            <Field label="Max tokens" optional error={maxBad ? 'Whole numbers only.' : undefined} hint="Longest reply, thinking included. Blank: the server's default (96k unless changed in Settings, Models).">
              <Input inputMode="numeric" value={maxText} onChange={(e) => setMaxText(e.target.value)} placeholder="Server default" invalid={maxBad} />
            </Field>
            <Field label="Seed" optional error={seedBad ? 'Whole numbers only.' : undefined} hint="Same seed, same answer.">
              <Input
                inputMode="numeric" value={seedText} onChange={(e) => setSeedText(e.target.value)} placeholder="Random" invalid={seedBad}
                suffix={
                  <Tooltip content="Roll a seed">
                    <IconButton label="Roll a random seed" size="sm" variant="ghost" onClick={() => setSeedText(String(Math.floor(Math.random() * 1_000_000)))}><Dices size={15} /></IconButton>
                  </Tooltip>
                }
              />
            </Field>
          </div>
          <Slider
            label="Compact at" value={Math.min(form.compactAt, COMPACT_SLIDER_MAX)} onChange={(v) => set('compactAt', v)}
            min={0} max={COMPACT_SLIDER_MAX} step={8192}
            format={(v) => (v === 0 ? 'Off' : `${Math.round(v / 1024)}k tokens`)}
          />
          <p className="chat-samp__note">
            When a chat fills this much of the model's context, older messages are summarised before the next answer, so a long
            chat never runs out of room. At most three quarters of the model's context. Off: the chat stops when the context is full.
          </p>
          <Switch
            checked={form.useMemory}
            onChange={(v) => set('useMemory', v)}
            label="Use my memories"
            description={<>Send what the assistant remembers about you (the <a href="/memory">Memory</a> page) with every message. Never in incognito chats.</>}
          />
          <Field label="System prompt" optional hint="Sent first in every request from this chat page.">
            <Textarea value={form.systemPrompt} onChange={(e) => set('systemPrompt', e.target.value)} rows={4} placeholder="You are a patient baker who explains things step by step." />
          </Field>
        </Group>
      </div>
    </Drawer>
  );
}

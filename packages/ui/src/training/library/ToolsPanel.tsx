/** Split, dedupe and filter a dataset (dry run first, then apply). Text and image datasets share it. */
import { useState } from 'react';
import { Eraser, Filter, Scissors } from 'lucide-react';
import { IMAGE_FLAGS, IMAGE_FLAG_LABEL, type Dataset, type DatasetDedupeRequest, type DatasetFilterRequest, type ImageFlag } from '@moonpie/shared';
import { Button, Callout, Checkbox, Field, Input, Select, Slider, Switch } from '../../components/core';
import { SectionHeader } from '../../visual/SectionHeader';
import { Knob, NumberInput } from '../parts';
import { useBusy, type LibCtx } from './common';
import { rebalance } from './lib';

type Result = { removed: number; kept: number; dry: boolean };

export function ToolsPanel({ ds, ctx, image, onOpen }: { ds: Dataset; ctx: LibCtx; image?: boolean; onOpen?: (id: string) => void }) {
  return (
    <div className="tr-lib-stack" data-testid="ds-tools">
      <SplitTool ds={ds} ctx={ctx} image={image} onOpen={onOpen} />
      <DedupeTool ds={ds} ctx={ctx} image={image} />
      <FilterTool ds={ds} ctx={ctx} image={image} />
    </div>
  );
}

function SplitTool({ ds, ctx, image, onOpen }: { ds: Dataset; ctx: LibCtx; image?: boolean; onOpen?: (id: string) => void }) {
  const [shares, setShares] = useState({ train: 0.9, val: 0.1, test: 0 });
  const [seed, setSeed] = useState(42);
  const [inPlace, setInPlace] = useState(Boolean(image));
  const [made, setMade] = useState<Dataset[] | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const { busy, run } = useBusy(ctx.onError);
  const go = () => void run('split', async () => {
    if (!ctx.lib) return;
    const r = await ctx.lib.split(ds.id, { ...shares, seed, in_place: Boolean(image && inPlace) });
    for (const d of r.datasets) ctx.onChanged(d);
    if (image && inPlace) {
      setNote('Every image now carries its split (see the split badges).');
      setMade(null);
    } else setMade(r.datasets);
  });
  const pct = (v: number) => `${Math.round(v * 100)}%`;
  const n = image ? (ds.library?.images ?? 0) : ds.rows;
  return (
    <section className="tr-card">
      <SectionHeader icon={Scissors} tone="mint" size="sm" as="h4" title="Split" subtitle={image ? 'Mark images as train / validation / test, or make new datasets of each.' : 'Make new train / validation / test datasets from this one (this one stays as it is).'} />
      <div className="tr-knobs">
        {(['train', 'val', 'test'] as const).map((k) => (
          <Knob key={k} label={k === 'train' ? 'Train' : k === 'val' ? 'Validation' : 'Test'} value={`${pct(shares[k])} · ${Math.round(shares[k] * n).toLocaleString('en-US')}`} showHint={false}>
            <Slider aria-label={`${k} share`} min={0} max={1} step={0.01} value={shares[k]} onChange={(v) => setShares((s) => rebalance(s, k, v))} />
          </Knob>
        ))}
        <Knob label="Seed" showHint={false}>
          <NumberInput label="Seed" value={seed} min={0} max={2 ** 31} onChange={(v) => setSeed(Math.round(v))} />
        </Knob>
      </div>
      {image && <Switch checked={inPlace} onChange={setInPlace} label="Mark the images instead of making new datasets" />}
      <div className="tr-row">
        <Button size="sm" variant="primary" icon={<Scissors size={14} />} disabled={!ctx.lib || ds.state !== 'ready'} loading={busy === 'split'} onClick={go} data-testid="ds-split">Split</Button>
      </div>
      {note && <Callout tone="ok">{note}</Callout>}
      {made && (
        <Callout tone="ok" title={`${made.length} new dataset${made.length === 1 ? '' : 's'}`}>
          <ul className="tr-plain">
            {made.map((d) => (
              <li key={d.id}>
                {onOpen ? <button type="button" className="tr-lib-link" onClick={() => onOpen(d.id)}>{d.name}</button> : d.name} · {d.rows.toLocaleString('en-US')} rows
              </li>
            ))}
          </ul>
        </Callout>
      )}
    </section>
  );
}

function DedupeTool({ ds, ctx, image }: { ds: Dataset; ctx: LibCtx; image?: boolean }) {
  const [req, setReq] = useState<DatasetDedupeRequest>({ mode: 'normalized', distance: 4, dry_run: true });
  const [result, setResult] = useState<Result | null>(null);
  const { busy, run } = useBusy(ctx.onError);
  const go = (dry: boolean) => void run(dry ? 'dry' : 'apply', async () => {
    if (!ctx.lib) return;
    const r = await ctx.lib.dedupe(ds.id, { ...(image ? { distance: req.distance } : { mode: req.mode }), dry_run: dry });
    setResult({ removed: r.removed, kept: r.kept, dry });
    if (!dry) ctx.onChanged(r.dataset);
  });
  return (
    <section className="tr-card">
      <SectionHeader icon={Eraser} tone="gold" size="sm" as="h4" title="Remove duplicates" subtitle={image ? 'Pictures that look the same (by perceptual hash). The first copy stays.' : 'Rows that repeat. The first copy stays.'} />
      <div className="tr-formgrid">
        {image ? (
          <Knob label="How alike" value={`${req.distance} of 64 bits`} hintText="0 only drops identical pictures; 4 also catches resized or re-saved copies; above 10 starts to catch merely similar pictures." showHint>
            <Slider aria-label="Hash distance" min={0} max={20} value={req.distance} onChange={(v) => setReq((r) => ({ ...r, distance: v }))} />
          </Knob>
        ) : (
          <Field label="Same when">
            <Select value={req.mode} onChange={(v) => setReq((r) => ({ ...r, mode: v as DatasetDedupeRequest['mode'] }))} options={[
              { value: 'exact', label: 'Exactly the same row' },
              { value: 'normalized', label: 'Same text, ignoring case and spaces' },
              { value: 'prompt', label: 'Same prompt (keep the first answer)' },
            ]} />
          </Field>
        )}
      </div>
      <DryApply result={result} busy={busy} onDry={() => go(true)} onApply={() => go(false)} disabled={!ctx.lib || ds.state !== 'ready'} what={image ? 'images' : 'rows'} />
    </section>
  );
}

function FilterTool({ ds, ctx, image }: { ds: Dataset; ctx: LibCtx; image?: boolean }) {
  const [req, setReq] = useState<{ min: string; max: string; contains: string; excludes: string; regex: string; drop_unusable: boolean; drop_flags: ImageFlag[] }>({ min: '', max: '', contains: '', excludes: '', regex: '', drop_unusable: true, drop_flags: [] });
  const [result, setResult] = useState<Result | null>(null);
  const { busy, run } = useBusy(ctx.onError);
  let regexError: string | null = null;
  if (req.regex) {
    try {
      new RegExp(req.regex);
    } catch (e) {
      regexError = e instanceof Error ? e.message : 'Not a valid pattern';
    }
  }
  const body = (): Partial<DatasetFilterRequest> => {
    const out: Partial<DatasetFilterRequest> = { drop_unusable: req.drop_unusable };
    if (req.min.trim()) out.min_chars = Math.max(0, Math.round(Number(req.min)));
    if (req.max.trim()) out.max_chars = Math.max(1, Math.round(Number(req.max)));
    if (req.contains.trim()) out.contains = req.contains.trim();
    if (req.excludes.trim()) out.excludes = req.excludes.trim();
    if (req.regex.trim()) out.regex = req.regex.trim();
    if (image) out.drop_flags = req.drop_flags;
    return out;
  };
  const go = (dry: boolean) => void run(dry ? 'dry' : 'apply', async () => {
    if (!ctx.lib) return;
    const r = await ctx.lib.filter(ds.id, { ...body(), dry_run: dry });
    setResult({ removed: r.removed, kept: r.kept, dry });
    if (!dry) ctx.onChanged(r.dataset);
  });
  const set = (p: Partial<typeof req>) => { setReq((r) => ({ ...r, ...p })); setResult(null); };
  return (
    <section className="tr-card">
      <SectionHeader icon={Filter} tone="violet" size="sm" as="h4" title="Filter" subtitle={image ? 'Keep images whose caption passes, and drop flagged ones.' : 'Keep rows whose text passes every rule.'} />
      <div className="tr-formgrid">
        <Field label="At least (characters)" optional><Input inputMode="numeric" value={req.min} onChange={(e) => set({ min: e.target.value.replace(/\D/g, '') })} /></Field>
        <Field label="At most (characters)" optional><Input inputMode="numeric" value={req.max} onChange={(e) => set({ max: e.target.value.replace(/\D/g, '') })} /></Field>
        <Field label="Must contain" optional><Input value={req.contains} onChange={(e) => set({ contains: e.target.value })} maxLength={500} /></Field>
        <Field label="Must not contain" optional><Input value={req.excludes} onChange={(e) => set({ excludes: e.target.value })} maxLength={500} /></Field>
        <Field label="Must match (regular expression)" optional error={regexError ?? undefined}><Input value={req.regex} onChange={(e) => set({ regex: e.target.value })} maxLength={500} className="tr-mono" /></Field>
      </div>
      {!image && <Checkbox checked={req.drop_unusable} onChange={(v) => set({ drop_unusable: v })} label="Drop rows the trainer cannot use" />}
      {image && (
        <div className="tr-chips" role="group" aria-label="Drop images flagged">
          {IMAGE_FLAGS.map((f) => {
            const on = req.drop_flags.includes(f);
            return <button key={f} type="button" className={`tr-chip${on ? ' is-on' : ''}`} aria-pressed={on} onClick={() => set({ drop_flags: on ? req.drop_flags.filter((x) => x !== f) : [...req.drop_flags, f] })}>Drop {IMAGE_FLAG_LABEL[f].toLowerCase()}</button>;
          })}
        </div>
      )}
      <DryApply result={result} busy={busy} onDry={() => go(true)} onApply={() => go(false)} disabled={!ctx.lib || ds.state !== 'ready' || Boolean(regexError)} what={image ? 'images' : 'rows'} />
    </section>
  );
}

function DryApply({ result, busy, onDry, onApply, disabled, what }: { result: Result | null; busy: string | null; onDry: () => void; onApply: () => void; disabled: boolean; what: string }) {
  return (
    <>
      <div className="tr-row">
        <Button size="sm" disabled={disabled} loading={busy === 'dry'} onClick={onDry}>Dry run</Button>
        <Button size="sm" variant="primary" disabled={disabled || !result?.dry || result.removed === 0} loading={busy === 'apply'} onClick={onApply}>
          Apply{result?.dry ? ` (remove ${result.removed.toLocaleString('en-US')})` : ''}
        </Button>
        <span className="tr-muted">A snapshot is taken before it applies.</span>
      </div>
      {result && (
        <Callout tone={result.dry ? 'info' : 'ok'}>
          {result.dry ? 'Would remove' : 'Removed'} {result.removed.toLocaleString('en-US')} {what}; {result.kept.toLocaleString('en-US')} {result.dry ? 'would stay' : 'stay'}.
        </Callout>
      )}
    </>
  );
}

/** Image dataset tools: the bulk edit bar, the auto-caption dialog, checks and aspect buckets. */
import { useEffect, useState } from 'react';
import { ArrowRightLeft, Ban, Bot, Crop as CropIcon, Replace, ShieldCheck, Sparkles, Tag, Trash2, Wand2 } from 'lucide-react';
import {
  CAPTION_STYLES, DIFFUSION_TARGETS, IMAGE_FLAGS, IMAGE_FLAG_LABEL, aspectBuckets, fillCaptionTemplate,
  type CaptionModel, type Dataset, type DatasetBucketRequest, type DatasetCaptionRequest, type DatasetCheckRequest, type DatasetImage, type DatasetImagesBulk, type ImageFlag,
} from '@moonpie/shared';
import { Badge, Button, Callout, Checkbox, ChipInput, Field, Input, Select, Slider, Switch, Textarea } from '../../components/core';
import { ConfirmDialog, Dialog } from '../../components/overlays';
import { SectionHeader } from '../../visual/SectionHeader';
import { Knob, NumberInput } from '../parts';
import { useBusy, type LibCtx } from './common';
import { errText } from './lib';

/** Which images a bulk edit touches: the selection, or all of them. */
export type BulkTarget = { ids: string[] } | { all: true };
export const targetCount = (t: BulkTarget, total: number): number => ('all' in t ? total : t.ids.length);

/* ------------------------------------------------------------------ bulk edit bar */

export function BulkBar({ ds, ctx, target, total, trigger: trigger0, template: template0, sample, onDone }: {
  ds: Dataset; ctx: LibCtx; target: BulkTarget; total: number; trigger: string; template: string; sample: DatasetImage | null; onDone: (changed: number, what: string) => void;
}) {
  const [trigger, setTrigger] = useState(trigger0);
  const [template, setTemplate] = useState(template0 || '{trigger}, {caption}');
  const [find, setFind] = useState('');
  const [replace, setReplace] = useState('');
  const [regex, setRegex] = useState(false);
  const [where, setWhere] = useState<DatasetImagesBulk['target']>('caption');
  const [addTags, setAddTags] = useState<string[]>([]);
  const [removeTags, setRemoveTags] = useState<string[]>([]);
  const [prefix, setPrefix] = useState('');
  const [suffix, setSuffix] = useState('');
  const [snapshot, setSnapshot] = useState(true);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const { busy, run } = useBusy(ctx.onError);
  useEffect(() => setTrigger(trigger0), [trigger0]);
  useEffect(() => { if (template0) setTemplate(template0); }, [template0]);
  const n = targetCount(target, total);
  const who = 'all' in target ? `all ${total.toLocaleString('en-US')} images` : `${n.toLocaleString('en-US')} selected`;
  const send = (key: string, body: Partial<DatasetImagesBulk>, what: string) => void run(key, async () => {
    if (!ctx.lib) return;
    const r = await ctx.lib.bulkImages(ds.id, { ...target, snapshot, ...body });
    ctx.onChanged(r.dataset);
    onDone(r.changed, what);
  });
  let regexError: string | null = null;
  if (regex && find) {
    try { new RegExp(find); } catch (e) { regexError = e instanceof Error ? e.message : 'Not a valid pattern'; }
  }
  const preview = fillCaptionTemplate(template, { trigger, caption: sample?.caption || 'a photo of a red bicycle by a wall', tags: sample?.tags ?? ['bicycle', 'red'], name: sample?.name ?? 'image.png' });
  const off = !ctx.lib || n === 0;

  return (
    <section className="tr-card tr-lib-bulk" data-testid="ds-image-bulk">
      <SectionHeader icon={Wand2} tone="orchid" size="sm" as="h4" title="Edit many at once" subtitle={<>Applies to <b>{who}</b>. Select images in the grid to narrow it.</>} actions={<Checkbox checked={snapshot} onChange={setSnapshot} label="Snapshot first" />} />

      <div className="tr-lib-bulkgrid">
        <div className="tr-lib-bulkbox">
          <b>Trigger word and caption template</b>
          <div className="tr-formgrid">
            <Field label="Trigger word" hint="A rare word the LoRA learns to tie to your subject, e.g. ohwx or mp_bike.">
              <Input value={trigger} onChange={(e) => setTrigger(e.target.value)} maxLength={100} spellCheck={false} data-testid="ds-trigger" />
            </Field>
            <Field label="Template" hint="{trigger} {caption} {tags} {name}">
              <Input value={template} onChange={(e) => setTemplate(e.target.value)} maxLength={2000} spellCheck={false} />
            </Field>
          </div>
          <p className="tr-lib-templatepreview" data-testid="ds-template-preview"><span className="tr-muted">Preview: </span>{preview || <em className="tr-muted">(empty)</em>}</p>
          <div className="tr-row">
            <Button size="sm" disabled={!ctx.lib} loading={busy === 'keep'} onClick={() => send('keep', { trigger, caption_template: template }, 'Saved the trigger word and template.')}>Save (exports use them)</Button>
            <Button size="sm" variant="primary" disabled={off} loading={busy === 'apply'} onClick={() => send('apply', { trigger, caption_template: template, apply_template: true }, 'Template applied.')}>Write into the captions</Button>
          </div>
        </div>

        <div className="tr-lib-bulkbox">
          <b>Find and replace</b>
          <div className="tr-formgrid">
            <Field label="Find" error={regexError ?? undefined}><Input value={find} onChange={(e) => setFind(e.target.value)} className={regex ? 'tr-mono' : undefined} /></Field>
            <Field label="Replace with"><Input value={replace} onChange={(e) => setReplace(e.target.value)} /></Field>
          </div>
          <div className="tr-row">
            <Select size="sm" value={where} onChange={(v) => setWhere(v as DatasetImagesBulk['target'])} aria-label="Where" options={[{ value: 'caption', label: 'In captions' }, { value: 'tags', label: 'In tags' }, { value: 'both', label: 'In both' }]} />
            <Checkbox checked={regex} onChange={setRegex} label="Regular expression" />
            <Button size="sm" icon={<Replace size={14} />} disabled={off || !find || Boolean(regexError)} loading={busy === 'find'} onClick={() => send('find', { find, replace, regex, target: where }, 'Replaced.')}>Replace</Button>
          </div>
        </div>

        <div className="tr-lib-bulkbox">
          <b>Tags</b>
          <Field label="Add tags"><ChipInput value={addTags} onChange={setAddTags} placeholder="1girl, red_hair…" aria-label="Tags to add" /></Field>
          <Field label="Remove tags"><ChipInput value={removeTags} onChange={setRemoveTags} placeholder="watermark…" aria-label="Tags to remove" /></Field>
          <div className="tr-row">
            <Button size="sm" icon={<Tag size={14} />} disabled={off || (!addTags.length && !removeTags.length)} loading={busy === 'tags'} onClick={() => send('tags', { add_tags: addTags, remove_tags: removeTags }, 'Tags updated.')}>Update tags</Button>
            <Button size="sm" variant="ghost" icon={<ArrowRightLeft size={14} />} disabled={off} loading={busy === 't2c'} onClick={() => send('t2c', { convert: 'tags_to_caption' }, 'Tags written as captions.')}>Tags → caption</Button>
            <Button size="sm" variant="ghost" icon={<ArrowRightLeft size={14} />} disabled={off} loading={busy === 'c2t'} onClick={() => send('c2t', { convert: 'caption_to_tags' }, 'Captions split into tags.')}>Caption → tags</Button>
          </div>
        </div>

        <div className="tr-lib-bulkbox">
          <b>Prefix, suffix, split</b>
          <div className="tr-formgrid">
            <Field label="Prefix"><Input value={prefix} onChange={(e) => setPrefix(e.target.value)} maxLength={500} /></Field>
            <Field label="Suffix"><Input value={suffix} onChange={(e) => setSuffix(e.target.value)} maxLength={500} /></Field>
          </div>
          <div className="tr-row">
            <Button size="sm" disabled={off || (!prefix && !suffix)} loading={busy === 'fix'} onClick={() => send('fix', { ...(prefix ? { prefix } : {}), ...(suffix ? { suffix } : {}) }, 'Captions changed.')}>Add to captions</Button>
            <Select size="sm" value="" onChange={(v) => { if (v) send('split', { split: v as 'train' | 'val' | 'test' }, `Moved to ${v}.`); }} aria-label="Set the split" options={[{ value: '', label: 'Set split…' }, { value: 'train', label: 'Train' }, { value: 'val', label: 'Validation' }, { value: 'test', label: 'Test' }]} disabled={off} />
          </div>
          <div className="tr-row">
            <Button size="sm" variant="ghost" icon={<Ban size={14} />} disabled={off} loading={busy === 'ex'} onClick={() => send('ex', { excluded: true }, 'Excluded from exports.')}>Exclude</Button>
            <Button size="sm" variant="ghost" disabled={off} loading={busy === 'in'} onClick={() => send('in', { excluded: false }, 'Included again.')}>Include</Button>
            <Button size="sm" variant="danger" icon={<Trash2 size={14} />} disabled={off || 'all' in target} onClick={() => setConfirmDelete(true)}>Delete selected</Button>
          </div>
        </div>
      </div>
      <ConfirmDialog
        open={confirmDelete}
        onClose={() => setConfirmDelete(false)}
        title={`Delete ${n.toLocaleString('en-US')} image${n === 1 ? '' : 's'}?`}
        description={snapshot ? 'A snapshot is taken first, so you can restore them from Versions.' : 'Without a snapshot this cannot be undone.'}
        confirmLabel="Delete"
        danger
        onConfirm={() => send('del', { delete: true }, 'Deleted.')}
      />
    </section>
  );
}

/* ------------------------------------------------------------------ auto-caption */

export function CaptionDialog({ open, onClose, ds, ctx, selected }: { open: boolean; onClose: () => void; ds: Dataset; ctx: LibCtx; selected: string[] }) {
  const [models, setModels] = useState<CaptionModel[] | null>(null);
  const [req, setReq] = useState<DatasetCaptionRequest>({ style: 'natural', overwrite: false, boxes: true, nsfw: true, concurrency: 2 });
  const [onlySelected, setOnlySelected] = useState(selected.length > 0);
  const [prompt, setPrompt] = useState('');
  const { busy, run } = useBusy(ctx.onError);
  useEffect(() => {
    if (!open || !ctx.lib) return;
    setOnlySelected(selected.length > 0);
    let live = true;
    ctx.lib.captionModels().then((m) => { if (!live) return; setModels(m); setReq((r) => ({ ...r, model: r.model ?? m.find((x) => x.loaded)?.id ?? m[0]?.id })); }, (e: unknown) => live && ctx.onError(errText(e)));
    return () => { live = false; };
  }, [open, ctx.lib]); // eslint-disable-line react-hooks/exhaustive-deps
  const set = (p: Partial<DatasetCaptionRequest>) => setReq((r) => ({ ...r, ...p }));
  const STYLE: Record<(typeof CAPTION_STYLES)[number], string> = { natural: 'Natural sentences (FLUX)', booru: 'Booru tags (SDXL anime / Pony)', both: 'Both: a sentence and tags', short: 'Short (a few words)' };
  const go = () => void run('go', async () => {
    if (!ctx.lib) return;
    const body: Partial<DatasetCaptionRequest> = { ...req };
    if (prompt.trim()) body.prompt = prompt.trim();
    if (onlySelected && selected.length) body.ids = selected;
    ctx.onChanged(await ctx.lib.caption(ds.id, body));
    onClose();
  });
  return (
    <Dialog open={open} onClose={onClose} title="Caption with a vision model" description="A vision model of the LLM library looks at each picture and writes its caption (and tags). It can also find faces for cropping and flag NSFW pictures." width={600}
      footer={<><Button variant="ghost" onClick={onClose}>Cancel</Button><Button variant="gold" icon={<Sparkles size={15} />} disabled={!ctx.lib || !models?.length} loading={busy === 'go'} onClick={go} data-testid="ds-caption-go">Start captioning</Button></>}
    >
      <div className="tr-lib-stack" data-testid="ds-caption-dialog">
        {models && models.length === 0 && <Callout tone="warn">No model with vision is in the LLM library. Add one (e.g. a Qwen VL or Gemma 3 model) under Models first.</Callout>}
        <div className="tr-formgrid">
          <Field label="Model">
            <Select value={req.model ?? ''} onChange={(v) => set({ model: v })} options={(models ?? []).map((m) => ({ value: m.id, label: `${m.label}${m.loaded ? ' (loaded)' : ''}` }))} />
          </Field>
          <Field label="Style">
            <Select value={req.style} onChange={(v) => set({ style: v as DatasetCaptionRequest['style'] })} options={CAPTION_STYLES.map((s) => ({ value: s, label: STYLE[s] }))} />
          </Field>
        </div>
        <Field label="Extra instructions" optional hint="What to stress or leave out, e.g. 'do not describe the face; mention the lighting'.">
          <Textarea rows={2} value={prompt} onChange={(e) => setPrompt(e.target.value)} maxLength={4000} />
        </Field>
        <Switch checked={req.overwrite} onChange={(v) => set({ overwrite: v })} label="Replace captions that already exist" />
        {selected.length > 0 && <Switch checked={onlySelected} onChange={setOnlySelected} label={`Only the ${selected.length} selected images`} />}
        <Switch checked={req.boxes} onChange={(v) => set({ boxes: v })} label="Find the face and main subject (for face-aware crops)" />
        <Switch checked={req.nsfw} onChange={(v) => set({ nsfw: v })} label="Flag NSFW pictures" />
      </div>
    </Dialog>
  );
}

/* ------------------------------------------------------------------ checks and buckets */

export function ChecksPanel({ ds, ctx, flags, onFilterFlag, onDone }: { ds: Dataset; ctx: LibCtx; flags: Partial<Record<ImageFlag, number>>; onFilterFlag: (f: ImageFlag) => void; onDone: () => void }) {
  const [check, setCheck] = useState<DatasetCheckRequest>({ min_side: 512, blur_threshold: 60, max_aspect: 2.5, dup_distance: 4 });
  const [bucket, setBucket] = useState<DatasetBucketRequest>({ target: 'flux', resolution: 1024, face_aware: true, keep_manual: true });
  const [bucketResult, setBucketResult] = useState<number | null>(null);
  const { busy, run } = useBusy(ctx.onError);
  const buckets = aspectBuckets(bucket.resolution);
  const total = Object.values(flags).reduce((n, v) => n + (v ?? 0), 0);
  return (
    <div className="tr-lib-stack" data-testid="ds-image-checks">
      <section className="tr-card">
        <SectionHeader icon={ShieldCheck} tone="mint" size="sm" as="h4" title="Checks" subtitle="Find pictures that hurt a LoRA: too small, blurry, broken, odd shapes and duplicates. Flagged pictures stay; exports can skip them." />
        <div className="tr-chips" role="group" aria-label="Flags found">
          {IMAGE_FLAGS.map((f) => (
            <button key={f} type="button" className="tr-chip" disabled={!flags[f]} onClick={() => onFilterFlag(f)} data-testid={`ds-flag-${f}`}>
              {IMAGE_FLAG_LABEL[f]} <Badge size="sm" tone={flags[f] ? (f === 'corrupt' || f === 'nsfw' ? 'danger' : 'warn') : 'neutral'}>{flags[f] ?? 0}</Badge>
            </button>
          ))}
        </div>
        {total === 0 && <p className="tr-muted">No flags. Run the checks after adding pictures.</p>}
        <div className="tr-knobs">
          <Knob label="Smallest side" value={`${check.min_side} px`} showHint={false}><Slider aria-label="Smallest side" min={64} max={2048} step={64} value={check.min_side} onChange={(v) => setCheck((c) => ({ ...c, min_side: v }))} /></Knob>
          <Knob label="Blur threshold" value={String(check.blur_threshold)} hintText="Sharpness (variance of the Laplacian) below this is blurry. 60 suits photos; lower it for soft art." showHint><Slider aria-label="Blur threshold" min={0} max={300} step={5} value={check.blur_threshold} onChange={(v) => setCheck((c) => ({ ...c, blur_threshold: v }))} /></Knob>
          <Knob label="Widest aspect" value={`${check.max_aspect.toFixed(1)} : 1`} showHint={false}><Slider aria-label="Widest aspect" min={1} max={6} step={0.1} value={check.max_aspect} onChange={(v) => setCheck((c) => ({ ...c, max_aspect: v }))} /></Knob>
          <Knob label="Duplicate distance" value={`${check.dup_distance} bits`} showHint={false}><Slider aria-label="Duplicate distance" min={0} max={20} value={check.dup_distance} onChange={(v) => setCheck((c) => ({ ...c, dup_distance: v }))} /></Knob>
        </div>
        <div className="tr-row">
          <Button size="sm" variant="primary" icon={<ShieldCheck size={14} />} disabled={!ctx.lib || ds.state !== 'ready'} loading={busy === 'check'} onClick={() => void run('check', async () => { ctx.onChanged(await ctx.lib!.check(ds.id, check)); onDone(); })} data-testid="ds-check-go">Run the checks</Button>
        </div>
      </section>

      <section className="tr-card">
        <SectionHeader icon={CropIcon} tone="gold" size="sm" as="h4" title="Crops and aspect buckets" subtitle="Pick the nearest bucket for every picture and crop it to that shape, centred on the face (else the subject) when known. Fix any crop by hand by opening the picture." />
        <div className="tr-formgrid">
          <Field label="Trainer">
            <Select value={bucket.target} onChange={(v) => setBucket((b) => ({ ...b, target: v as DatasetBucketRequest['target'], resolution: v === 'sd15' ? 512 : 1024 }))} options={DIFFUSION_TARGETS.map((t) => ({ value: t, label: t === 'flux' ? 'FLUX' : t === 'sdxl' ? 'SDXL' : 'SD 1.5' }))} />
          </Field>
          <Field label="Resolution">
            <NumberInput label="Resolution" value={bucket.resolution} min={256} max={2048} step={64} suffix="px" onChange={(v) => setBucket((b) => ({ ...b, resolution: Math.round(v / 64) * 64 }))} />
          </Field>
        </div>
        <div className="tr-row">
          <Switch checked={bucket.face_aware} onChange={(v) => setBucket((b) => ({ ...b, face_aware: v }))} label="Face-aware" />
          <Switch checked={bucket.keep_manual} onChange={(v) => setBucket((b) => ({ ...b, keep_manual: v }))} label="Keep crops I set by hand" />
        </div>
        <p className="tr-muted">{buckets.length} buckets: {buckets.map((b) => `${b.w}×${b.h}`).join(', ')}</p>
        <div className="tr-row">
          <Button size="sm" variant="primary" icon={<CropIcon size={14} />} disabled={!ctx.lib || ds.state !== 'ready'} loading={busy === 'bucket'} onClick={() => void run('bucket', async () => { const r = await ctx.lib!.buckets(ds.id, bucket); ctx.onChanged(r.dataset); setBucketResult(r.changed); onDone(); })} data-testid="ds-buckets-go">Auto buckets</Button>
          {bucketResult != null && <span className="tr-muted">{bucketResult.toLocaleString('en-US')} crops set.</span>}
        </div>
      </section>
    </div>
  );
}

export function CaptionButton({ onClick, disabled }: { onClick: () => void; disabled?: boolean }) {
  return <Button size="sm" variant="gold" icon={<Bot size={14} />} onClick={onClick} disabled={disabled} data-testid="ds-caption">Auto-caption</Button>;
}

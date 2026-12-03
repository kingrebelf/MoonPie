/**
 * Prop Shop (docs/PROP-SHOP.md): describe a set of props, approve the concept pictures, get a pack of game-ready 3D
 * models. One page: your packs and the box that starts a new one, or (with `?pack=<id>`) one pack with its style card,
 * contact sheet, pack settings, build progress and preview grid.
 */
import { useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router';
import { ArrowLeft, Ban, Box, Check, Dices, Download, Hammer, Moon, Package, Palette, PencilLine, Plus, Sparkles, Trash2, X } from 'lucide-react';
import { Badge, Button, Callout, Checkbox, ConfirmDialog, Dialog, EmptyState, ErrorBoundary, Field, Input, Meter, Segmented, Select, Skeleton, Switch, Textarea, formatBytes, formatRelativeTime, useToast } from '@moonpie/ui';
import { LazyGlbViewer } from '@moonpie/ui/media';
import { PROP_PRESETS, useQuery } from '../../../api';
import type { PropBuildSettings, PropFormat, PropItem, PropMaterial, PropPack, PropPresetId, PropShopInfo } from '../../../api';
import { Page } from '../../../components/Page';
import { AuthImg, useBlobUrl } from '../../studio/blobs';
import { errorText, saveBlob } from '../../studio/util';
import { ShareButton } from '../share-slices/ShareDialog';
import { ACTIVE_STATES, buildWord, packFraction, packProgress, packStateWords, propPicture, propShopApi, referencePicture } from './api';
import './prop-shop.css';

const EXAMPLES = ['twelve props for an abandoned subway station, chunky low-poly, muted colours', 'eight props for a cosy witch kitchen, soft clay look', 'six props for a sci-fi cargo bay, clean hard-surface, orange accents'];
const FORMAT_WORDS: Record<PropFormat, string> = { glb: 'GLB · Godot, web, Blender', fbx: 'FBX · Unity, Unreal', obj: 'OBJ · everything else', stl: 'STL · 3D printing' };
const MATERIAL_WORDS: Record<PropMaterial, string> = { colour: 'Colour, 1K texture', pbr: 'PBR, baked on the GPU', vertex: 'Vertex colours' };

function useAct(refresh: () => void) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const act = (run: () => Promise<unknown>, failed: string, after?: () => void) => {
    setBusy(true);
    run().then(() => { refresh(); after?.(); }, (e: unknown) => toast.toast({ tone: 'danger', title: failed, description: errorText(e) })).finally(() => setBusy(false));
  };
  return { busy, act };
}

function NewPack({ info, onCreated }: { info: PropShopInfo; onCreated(pack: PropPack): void }) {
  const toast = useToast();
  const [prompt, setPrompt] = useState('');
  const [count, setCount] = useState('auto');
  const [style, setStyle] = useState('');
  const [own, setOwn] = useState(!info.planner);
  const [list, setList] = useState('');
  const [busy, setBusy] = useState(false);
  const names = list.split('\n').map((line) => line.trim()).filter(Boolean);
  const counts = ['auto', ...[4, 6, 8, 12, 16, 24].filter((n) => n <= info.max_props).map(String)];
  const blocked = !info.enabled || info.problems.length > 0;
  const start = () => {
    setBusy(true);
    propShopApi
      .create({ prompt: prompt.trim(), ...(count !== 'auto' && !own ? { count: Number(count) } : {}), ...(style.trim() ? { style: style.trim() } : {}), ...(own ? { props: names.slice(0, info.max_props).map((name) => ({ name: name.slice(0, 60) })) } : {}) })
      .then(onCreated, (e: unknown) => toast.toast({ tone: 'danger', title: 'Could not start the pack', description: errorText(e) }))
      .finally(() => setBusy(false));
  };
  return (
    <section className="ps-new" aria-label="New pack">
      <Field label="What props do you need?" hint={`Say how many, what for and the look. Up to ${info.max_props} props in a pack.`}>
        <Textarea rows={2} value={prompt} maxLength={1000} onChange={(e) => setPrompt(e.target.value)} placeholder={EXAMPLES[0]} data-testid="ps-prompt" />
      </Field>
      <div className="ps-examples">{EXAMPLES.map((example) => <button key={example} type="button" className="ps-chip" onClick={() => setPrompt(example)}>{example}</button>)}</div>
      <div className="ps-new__row">
        {!own && <Field label="How many"><Select value={count} onChange={setCount} options={counts.map((value) => ({ value, label: value === 'auto' ? 'As the sentence says' : `${value} props` }))} /></Field>}
        <Field label="Style" optional hint="Leave empty and the planner writes one sentence for the whole set."><Input value={style} maxLength={300} onChange={(e) => setStyle(e.target.value)} placeholder="chunky low-poly, muted teal and rust" /></Field>
      </div>
      {info.planner && <Switch checked={own} onChange={setOwn} label="I will write the list myself" description="One prop per line; the language model is not used." />}
      {own && <Field label="Props" hint="One per line."><Textarea rows={5} value={list} onChange={(e) => setList(e.target.value)} placeholder={'Crate\nBarrel\nStation sign'} /></Field>}
      {info.problems.map((problem) => <Callout key={problem} tone="warn">{problem}</Callout>)}
      <div className="ps-new__row">
        <Button variant="primary" icon={<Sparkles size={16} />} loading={busy} disabled={blocked || prompt.trim().length < 3 || (own && names.length === 0)} onClick={start} data-testid="ps-start">Make concepts</Button>
        <small className="mp-dim">Concepts take a few seconds each. Nothing is built in 3D until you press Build pack.</small>
      </div>
    </section>
  );
}

function PackCard({ pack, onOpen }: { pack: PropPack; onOpen(): void }) {
  const words = packStateWords(pack.state);
  const shown = pack.items.filter((item) => item.concept.state === 'ready').slice(0, 4);
  return (
    <button type="button" className="ps-card" onClick={onOpen} data-testid={`ps-pack-${pack.id}`}>
      <span className="ps-card__pics">{shown.length ? shown.map((item) => <AuthImg key={item.n} src={propPicture(pack.id, item) ?? ''} alt="" lazy fallback={<span className="ps-card__ph" />} />) : <Package size={30} aria-hidden />}</span>
      <span className="ps-card__body">
        <strong className="mp-truncate">{pack.title}</strong>
        <span className="ps-card__meta"><Badge size="sm" tone={words.tone} dot pulse={ACTIVE_STATES.includes(pack.state)}>{words.label}</Badge> {packProgress(pack)}</span>
        <small className="mp-dim">{formatRelativeTime(pack.created_at * 1000)}</small>
      </span>
    </button>
  );
}

function EditProp({ pack, item, onClose, refresh }: { pack: PropPack; item: PropItem; onClose(): void; refresh(): void }) {
  const [name, setName] = useState(item.name);
  const [description, setDescription] = useState(item.description);
  const [height, setHeight] = useState(String(item.height_m));
  const { busy, act } = useAct(refresh);
  const h = Number(height);
  const heightOk = Number.isFinite(h) && h >= 0.01 && h <= 100;
  const canRename = pack.state === 'review' || pack.state === 'concepts';
  const changedText = description !== item.description;
  return (
    <Dialog open onClose={onClose} width={460} title={`Edit ${item.name}`} footer={
      <>
        <Button variant="ghost" onClick={onClose}>Cancel</Button>
        {canRename && <Button icon={<Dices size={15} />} disabled={busy} onClick={() => act(async () => { await propShopApi.updateItem(pack.id, item.n, { name: name.trim() || item.name, ...(heightOk ? { height_m: h } : {}) }); await propShopApi.reroll(pack.id, item.n, description); }, 'Could not paint it again', onClose)}>Save and paint again</Button>}
        <Button variant="primary" loading={busy} disabled={!heightOk || !name.trim() || (changedText && !canRename)} onClick={() => act(() => propShopApi.updateItem(pack.id, item.n, canRename ? { name: name.trim(), description, height_m: h } : { height_m: h }), 'Could not save', onClose)}>Save</Button>
      </>
    }>
      <div className="ps-form">
        <Field label="Name"><Input value={name} maxLength={60} disabled={!canRename} onChange={(e) => setName(e.target.value)} /></Field>
        <Field label="What it looks like" hint="Used when the concept is painted again."><Textarea rows={3} value={description} maxLength={300} disabled={!canRename} onChange={(e) => setDescription(e.target.value)} /></Field>
        <Field label="Height in metres" hint="The language model's guess. The model is scaled to it, with the pivot at the bottom." error={heightOk ? undefined : 'From 0.01 to 100'}><Input type="number" step="0.05" min={0.01} max={100} value={height} onChange={(e) => setHeight(e.target.value)} /></Field>
      </div>
    </Dialog>
  );
}

function ModelPreview({ pack, item, onClose }: { pack: PropPack; item: PropItem; onClose(): void }) {
  const glb = useBlobUrl(propShopApi.modelUrl(pack.id, item.n));
  return (
    <Dialog open onClose={onClose} width={720} title={item.name} description={`${item.build.faces ? `${item.build.faces.toLocaleString()} faces · ` : ''}${item.height_m} m tall · pivot at the bottom`}>
      {glb.blob ? (
        <ErrorBoundary fallback={(e) => <EmptyState compact title="The 3D viewer stopped" description={e.message} />}>
          <LazyGlbViewer src={glb.blob} height={420} autoRotate label={item.name} />
        </ErrorBoundary>
      ) : glb.error ? <Callout tone="danger">{glb.error.message}</Callout> : <Skeleton height={420} radius={14} />}
      <ul className="ps-files">{item.build.files.map((file) => <li key={file.name}><code>{file.name}</code> <span className="mp-dim">{formatBytes(file.bytes)}</span></li>)}</ul>
    </Dialog>
  );
}

function Tile({ pack, item, refresh, onEdit, onPreview }: { pack: PropPack; item: PropItem; refresh(): void; onEdit(): void; onPreview(): void }) {
  const { busy, act } = useAct(refresh);
  const picture = propPicture(pack.id, item);
  const review = pack.state === 'review' || pack.state === 'concepts';
  const frozen = pack.state === 'building' || pack.state === 'waiting' || pack.state === 'planning';
  const built = item.build.state === 'built';
  const working = !['none', 'built', 'failed'].includes(item.build.state);
  return (
    <li className="ps-tile" data-approved={item.approved} data-build={item.build.state} data-testid={`ps-prop-${item.n}`}>
      <button type="button" className="ps-tile__pic" disabled={!built} onClick={onPreview} aria-label={built ? `Look at the 3D model of ${item.name}` : item.name}>
        {picture ? <AuthImg src={picture} alt="" lazy fallback={<Skeleton height="100%" radius={0} />} /> : item.concept.state === 'failed' ? <span className="ps-tile__msg"><X size={18} aria-hidden /> {item.concept.error ?? 'Could not be painted'}</span> : <span className="ps-tile__msg"><span className="ps-spin" aria-hidden /> {item.concept.state === 'drawing' ? 'Painting…' : 'Waiting…'}</span>}
        {item.build.state !== 'none' && <span className="ps-tile__state" data-state={item.build.state}>{built ? <Check size={12} aria-hidden /> : working ? <span className="ps-spin ps-spin--sm" aria-hidden /> : null} {buildWord(item.build.state)}</span>}
        {built && <span className="ps-tile__cube" aria-hidden><Box size={14} /> 3D</span>}
      </button>
      <div className="ps-tile__foot">
        <Checkbox checked={item.approved} disabled={frozen || item.concept.state !== 'ready' || busy} onChange={(approved) => act(() => propShopApi.updateItem(pack.id, item.n, { approved }), 'Could not change it')} label={<span className="ps-tile__name"><strong className="mp-truncate">{item.name}</strong><small className="mp-dim">{item.height_m} m</small></span>} />
      </div>
      {!frozen && (
        <div className="ps-tile__acts">
          {review && <Button size="sm" variant="ghost" icon={<Dices size={14} />} disabled={busy || item.concept.state === 'drawing' || item.concept.state === 'pending'} title="Paint this concept again" onClick={() => act(() => propShopApi.reroll(pack.id, item.n), 'Could not paint it again')} data-testid={`ps-again-${item.n}`}>Again</Button>}
          <span className="mp-grow" />
          <Button size="sm" variant="ghost" icon={<PencilLine size={14} />} aria-label={`Edit ${item.name}`} onClick={onEdit} />
          {review && <Button size="sm" variant="ghost" icon={<Trash2 size={14} />} aria-label={`Remove ${item.name}`} disabled={busy} onClick={() => act(() => propShopApi.removeItem(pack.id, item.n), 'Could not remove it')} />}
        </div>
      )}
      {item.build.state === 'failed' && (
        <p className="ps-tile__err">{item.build.error ?? 'It could not be built.'} {!frozen && <button type="button" className="ps-link" disabled={busy} onClick={() => act(() => propShopApi.rebuild(pack.id, item.n), 'Could not build it again')}>Build again</button>}</p>
      )}
    </li>
  );
}

function PackSettings({ pack, info, refresh }: { pack: PropPack; info: PropShopInfo; refresh(): void }) {
  const last = pack.settings;
  const [preset, setPreset] = useState<PropPresetId>(last?.preset ?? 'game');
  const [formats, setFormats] = useState<PropFormat[]>(last?.formats ?? ['glb']);
  const [material, setMaterial] = useState<PropMaterial>(last?.material ?? 'colour');
  const [multiview, setMultiview] = useState(last?.multiview ?? false);
  const [start, setStart] = useState<PropBuildSettings['start']>('now');
  const { busy, act } = useAct(refresh);
  const todo = pack.items.filter((item) => item.approved && item.concept.state === 'ready' && item.build.state !== 'built').length;
  const active = pack.state === 'building' || pack.state === 'waiting';
  const faces = PROP_PRESETS.find((p) => p.id === preset)?.faces ?? 8000;
  const toggle = (format: PropFormat, on: boolean) => setFormats((now) => (format === 'glb' ? now : on ? [...new Set([...now, format])] : now.filter((f) => f !== format)));
  return (
    <aside className="ps-side" aria-label="Pack settings">
      <h3>Pack settings</h3>
      <Field label="Mesh" hint={`${PROP_PRESETS.find((p) => p.id === preset)?.hint}: about ${faces.toLocaleString()} faces each.`}>
        <Segmented aria-label="Mesh" value={preset} onChange={setPreset} options={PROP_PRESETS.map((p) => ({ value: p.id, label: p.label }))} />
      </Field>
      <Field label="Formats">
        <div className="ps-checks">{info.formats.map((format) => <Checkbox key={format} checked={format === 'glb' || formats.includes(format)} disabled={format === 'glb'} onChange={(on) => toggle(format, on)} label={FORMAT_WORDS[format]} />)}</div>
      </Field>
      <Field label="Materials"><Select<PropMaterial> value={material} onChange={setMaterial} options={info.materials.map((value) => ({ value, label: MATERIAL_WORDS[value] }))} /></Field>
      <Switch checked={multiview} onChange={setMultiview} label="Draw side and back views first" description="Better backs. About three times slower per prop." />
      <Field label="When" hint={start === 'night' ? `Starts at ${info.night_start}, when people are done for the day.` : 'Starts now, behind everybody else in the queue.'}>
        <Segmented aria-label="When" value={start} onChange={setStart} options={[{ value: 'now', label: 'Now' }, { value: 'night', label: 'Tonight', icon: <Moon size={13} /> }]} />
      </Field>
      <p className="ps-side__note">Placement: pivot at the bottom, real height, Y up. Building runs in the batch class: it never slows anyone down.</p>
      {active ? (
        <Button variant="outline" icon={<Ban size={15} />} block loading={busy} onClick={() => act(() => propShopApi.cancel(pack.id), 'Could not stop the build')}>Stop the build</Button>
      ) : (
        <Button variant="primary" icon={<Hammer size={16} />} block loading={busy} disabled={!info.enabled || todo === 0 || pack.state === 'concepts' || pack.state === 'planning'} onClick={() => act(() => propShopApi.build(pack.id, { preset, formats, material, multiview, start }), 'Could not start the build')} data-testid="ps-build">
          {todo === 0 ? 'Nothing to build' : `Build pack · ${todo} ${todo === 1 ? 'prop' : 'props'}`}
        </Button>
      )}
      <div className="ps-zip"><strong>In the zip</strong><code>models/*.glb</code><code>icons/ concepts/</code><code>pack.json LICENCES.txt</code></div>
    </aside>
  );
}

function PackView({ id, info, onBack }: { id: string; info: PropShopInfo; onBack(): void }) {
  const toast = useToast();
  const [active, setActive] = useState(true);
  const query = useQuery(['prop-pack', id], (signal) => propShopApi.get(id, signal), { refreshMs: active ? 1500 : 15_000 });
  const pack = query.data;
  useEffect(() => setActive(pack ? ACTIVE_STATES.includes(pack.state) : true), [pack]);
  const refresh = () => void query.refetch();
  const { busy, act } = useAct(refresh);
  const [editing, setEditing] = useState<number | null>(null);
  const [preview, setPreview] = useState<number | null>(null);
  const [restyle, setRestyle] = useState<string | null>(null);
  const [adding, setAdding] = useState('');
  const [dropping, setDropping] = useState(false);
  const [saving, setSaving] = useState(false);
  const reference = pack ? referencePicture(pack) : null;

  if (query.error && !pack) return <EmptyState title="This pack is gone" description={query.error.message} action={<Button onClick={onBack}>All packs</Button>} />;
  if (!pack) return <Skeleton height={420} radius={18} />;
  const words = packStateWords(pack.state);
  const review = pack.state === 'review' || pack.state === 'concepts';
  const download = () => {
    setSaving(true);
    propShopApi.download(pack.id).then((blob) => saveBlob(blob, `${pack.title}-props`, 'zip'), (e: unknown) => toast.toast({ tone: 'danger', title: 'Download failed', description: errorText(e) })).finally(() => setSaving(false));
  };
  const edited = editing === null ? undefined : pack.items[editing];
  const previewed = preview === null ? undefined : pack.items[preview];

  return (
    <div className="ps-pack" data-testid="ps-pack">
      <header className="ps-head">
        <button type="button" className="ps-back" onClick={onBack}><ArrowLeft size={15} aria-hidden /> All packs</button>
        <div className="ps-head__title">
          <h2>Prop Shop · {pack.title}</h2>
          <Badge tone={words.tone} dot pulse={active}>{words.label}</Badge>
          <span className="ps-head__count" data-testid="ps-progress">{packProgress(pack)}</span>
          <span className="mp-grow" />
          {pack.collection_id && pack.counts.built > 0 && <ShareButton size="sm" target={{ type: 'collection', id: pack.collection_id, title: `Props: ${pack.title}` }} />}
          {pack.counts.built > 0 && <Button variant="primary" icon={<Download size={15} />} loading={saving} onClick={download} data-testid="ps-download">Download pack{pack.bytes ? ` · ${formatBytes(pack.bytes)}` : ''}</Button>}
          <Button variant="ghost" icon={<Trash2 size={15} />} aria-label="Delete this pack" onClick={() => setDropping(true)} />
        </div>
        {(pack.state === 'concepts' || pack.state === 'building') && <Meter value={packFraction(pack)} label={pack.message ?? words.label} />}
        {pack.message && pack.state !== 'concepts' && pack.state !== 'building' && <p className="ps-head__msg">{pack.message}</p>}
        {pack.error && <Callout tone="danger" title="This pack stopped">{pack.error}</Callout>}
        {(pack.state === 'planning' || pack.state === 'concepts') && <Button size="sm" variant="ghost" icon={<Ban size={14} />} disabled={busy} onClick={() => act(() => propShopApi.cancel(pack.id), 'Could not stop it')}>Stop</Button>}
      </header>

      <section className="ps-style" aria-label="Style">
        <div className="ps-style__ref">{reference ? <AuthImg src={reference} alt="The style reference picture" fallback={<Skeleton height="100%" radius={0} />} /> : <Palette size={26} aria-hidden />}</div>
        <div className="ps-style__text">
          <small className="ps-eyebrow">Style · one shared reference</small>
          <p>{pack.style.sentence || 'The planner is choosing a style…'}</p>
          <div className="ps-swatches">{pack.style.palette.map((colour) => <span key={colour} style={{ background: colour }} title={colour} />)}</div>
        </div>
        {review && <Button size="sm" variant="outline" icon={<Palette size={14} />} onClick={() => setRestyle(pack.style.sentence)}>Change the style</Button>}
      </section>

      <div className="ps-body">
        <section aria-label="Props">
          {pack.state === 'planning' ? <div className="ps-wait"><span className="ps-spin" aria-hidden /> Writing the prop list…</div> : (
            <ul className="ps-sheet">
              {pack.items.map((item) => <Tile key={`${item.n}-${item.name}`} pack={pack} item={item} refresh={refresh} onEdit={() => setEditing(item.n)} onPreview={() => setPreview(item.n)} />)}
              {review && pack.items.length < info.max_props && (
                <li className="ps-tile ps-tile--add">
                  <form onSubmit={(e) => { e.preventDefault(); if (adding.trim()) act(() => propShopApi.addItem(pack.id, { name: adding.trim() }), 'Could not add it', () => setAdding('')); }}>
                    <Plus size={22} aria-hidden />
                    <Input size="sm" value={adding} maxLength={60} onChange={(e) => setAdding(e.target.value)} placeholder="Add a prop" aria-label="Add a prop" />
                    <Button size="sm" type="submit" disabled={busy || !adding.trim()}>Add</Button>
                  </form>
                </li>
              )}
            </ul>
          )}
          {pack.state === 'review' && <p className="ps-hint">Untick what you do not want, press <strong>Again</strong> for a different picture, then build the pack.</p>}
        </section>
        {pack.state !== 'planning' && pack.items.length > 0 && <PackSettings pack={pack} info={info} refresh={refresh} />}
      </div>

      {edited && <EditProp pack={pack} item={edited} onClose={() => setEditing(null)} refresh={refresh} />}
      {previewed && previewed.build.state === 'built' && <ModelPreview pack={pack} item={previewed} onClose={() => setPreview(null)} />}
      {restyle !== null && (
        <Dialog open onClose={() => setRestyle(null)} width={480} title="Change the style" description="The reference picture and every concept are painted again." footer={<><Button variant="ghost" onClick={() => setRestyle(null)}>Cancel</Button><Button variant="primary" loading={busy} disabled={restyle.trim().length < 3} onClick={() => act(() => propShopApi.restyle(pack.id, restyle.trim()), 'Could not change the style', () => setRestyle(null))}>Paint everything again</Button></>}>
          <Field label="Style sentence"><Textarea rows={3} value={restyle} maxLength={300} onChange={(e) => setRestyle(e.target.value)} /></Field>
        </Dialog>
      )}
      <ConfirmDialog open={dropping} onClose={() => setDropping(false)} danger title={`Delete ${pack.title}?`} description="The pack and its exported model files are deleted. The concept pictures and 3D jobs stay in your Library." confirmLabel="Delete pack" onConfirm={() => propShopApi.remove(pack.id).then(onBack, (e: unknown) => { toast.toast({ tone: 'danger', title: 'Could not delete the pack', description: errorText(e) }); })} />
    </div>
  );
}

export default function PropShopPage() {
  const [params, setParams] = useSearchParams();
  const open = params.get('pack');
  const info = useQuery(['prop-shop-info'], (signal) => propShopApi.info(signal));
  const packs = useQuery(['prop-packs'], (signal) => propShopApi.list(signal), { refreshMs: 5000, enabled: !open });
  const show = (id: string | null) => setParams(id ? { pack: id } : {});
  const list = useMemo(() => packs.data?.packs ?? [], [packs.data]);

  return (
    <Page title="Prop Shop" icon={<Package size={20} />} width="wide" description="Describe a set of props and get a ready-to-import pack: matching 3D models you approved as pictures first.">
      {!info.data ? (info.error ? <Callout tone="danger" title="Prop Shop did not load">{info.error.message}</Callout> : <Skeleton height={260} radius={18} />) : open ? (
        <PackView key={open} id={open} info={info.data} onBack={() => show(null)} />
      ) : (
        <>
          <NewPack info={info.data} onCreated={(pack) => show(pack.id)} />
          <h3 className="ps-h">Your packs</h3>
          {packs.loading && !packs.data ? <Skeleton height={140} radius={14} /> : list.length === 0 ? (
            <EmptyState compact icon={<Package size={22} />} title="No packs yet" description="Write what you need above. A pack starts as a sheet of concept pictures; you choose which become 3D models." />
          ) : (
            <div className="ps-cards">{list.map((pack) => <PackCard key={pack.id} pack={pack} onOpen={() => show(pack.id)} />)}</div>
          )}
        </>
      )}
    </Page>
  );
}

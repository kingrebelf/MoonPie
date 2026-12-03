/**
 * The 3D workbench under a model on the turntable: export in every format the server offers (icons per format), the
 * material mode (vertex colours, baked atlas, PBR up to 4096 px), decimation to a face target, debris removal,
 * pivot, up axis and real-world height, and part detection with per-part visibility, colour and name.
 * A preview with the same settings opens next to the original, with the face and vertex counts it ended up with.
 *
 * Rules (which format takes which texture, what each choice sends) live in workbench3d.ts; calls in
 * `api.assets3d` (preview, export with polling, segment, parts).
 */
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { LucideIcon } from 'lucide-react';
import {
  Anchor, ArrowDownToLine, Axis3d, Binary, Blend, Box, CircleCheck, Crosshair, Download, Eye, EyeOff, FileArchive, FileCode, Gamepad2, Gem, Image,
  Layers3, LoaderCircle, Palette, Printer, Puzzle, RefreshCw, Ruler, Scissors, ChartScatter, SlidersHorizontal, Smartphone, Sparkles, Trash2, TriangleAlert, Undo2, Wand2, X,
} from 'lucide-react';
import { Button, Callout, IconButton, IconTile, Input, LogoLoader, Segmented, Select, Slider, Switch, Tooltip, formatInt, useToast } from '@moonpie/ui';
import { FACE_PRESETS_3D, TEXTURE_SIZES_3D } from '@moonpie/shared';
import type { ExportFormat3d, ExportStatus3d, MeshPart, MeshPreviewStats, Pivot3d, SegmentMethod, TextureMode3d, TextureSize3d, UpAxis3d } from '@moonpie/shared';
import { api, useQuery } from '../../api';
import { errorText, num, saveBlob, titleOf } from './util';
import type { Job } from './util';
import {
  PREVIEW_MAX_TEXTURE, buildOptions, exportExt, facesWord, formatBlocked, initialWorkbench, offeredFormats, partsState, problems,
} from './workbench3d';
import type { WorkbenchState } from './workbench3d';
import './workbench3d.css';

const GlbViewer = lazy(() => import('@moonpie/ui/media/glb'));

/** One icon per export format, so the grid reads at a glance. */
const FORMAT_ICONS: Record<ExportFormat3d, LucideIcon> = {
  glb: Box, gltf: FileCode, fbx: Gamepad2, obj: Layers3, usdz: Smartphone, blend: Blend, stl: Printer, ply: ChartScatter, npz: Binary,
};

const TEXTURE_OPTIONS: { value: TextureMode3d; label: string; icon: ReactNode; title: string }[] = [
  { value: 'vertex', label: 'Vertex colours', icon: <Palette size={14} />, title: 'Colours stored on the mesh points. Fast, no texture file.' },
  { value: 'baked', label: 'Baked texture', icon: <Image size={14} />, title: 'Colours baked into one texture image (400 000 faces at most).' },
  { value: 'pbr', label: 'PBR materials', icon: <Gem size={14} />, title: 'Colour, roughness and metal maps baked on a GPU. Best look, takes longest.' },
];

const PIVOT_OPTIONS: { value: Pivot3d; label: string; icon: ReactNode; title: string }[] = [
  { value: 'keep', label: 'As made', icon: <Undo2 size={14} />, title: 'Keep the origin where the generator put it' },
  { value: 'center', label: 'Centre', icon: <Crosshair size={14} />, title: 'Origin at the middle of the model' },
  { value: 'bottom', label: 'Bottom', icon: <Anchor size={14} />, title: 'Origin under the model, so it stands on the floor' },
];

const METHOD_OPTIONS: { value: SegmentMethod; label: string }[] = [
  { value: 'vehicle', label: 'Vehicle (body, wheels, glass…)' },
  { value: 'cluster', label: 'By shape and colour' },
  { value: 'components', label: 'Loose pieces' },
];

type PreviewState =
  | { phase: 'idle' }
  | { phase: 'loading'; message: string }
  | { phase: 'ready'; glb: Blob; stats: MeshPreviewStats }
  | { phase: 'error'; message: string };

type ExportState =
  | { phase: 'idle' }
  | { phase: 'working'; format: ExportFormat3d; message: string }
  | { phase: 'done'; format: ExportFormat3d }
  | { phase: 'error'; message: string };

const sleep = (ms: number, signal: AbortSignal): Promise<void> => new Promise((resolve, reject) => {
  const t = setTimeout(resolve, ms);
  signal.addEventListener('abort', () => { clearTimeout(t); reject(new DOMException('aborted', 'AbortError')); }, { once: true });
});
const aborted = (e: unknown): boolean => e instanceof DOMException && e.name === 'AbortError';
/** How long a preview keeps asking while its PBR bake runs. */
const PREVIEW_BAKE_WAIT_MS = 20 * 60_000;

function Section({ icon, title, hint, children }: { icon: ReactNode; title: string; hint?: string; children: ReactNode }) {
  return (
    <section className="wb-sec">
      <header className="wb-sec__head">
        <IconTile icon={icon} size="sm" tone="var(--st-kind, var(--mp-accent))" className="wb-sec__icon" />
        <div>
          <h4>{title}</h4>
          {hint && <p>{hint}</p>}
        </div>
      </header>
      {children}
    </section>
  );
}

export function ExportPanel({ job, canWrite, onClose }: { job: Job; canWrite: boolean; onClose?: () => void }) {
  const toast = useToast();
  const [s, setS] = useState<WorkbenchState>(() => initialWorkbench(job.params['smooth_shading'] !== false));
  const set = useCallback(<K extends keyof WorkbenchState>(key: K, value: WorkbenchState[K]) => setS((prev) => ({ ...prev, [key]: value })), []);
  const engines = useQuery('studio-engines', (signal) => api.studio.engines({ signal }));
  const formats = useMemo(() => offeredFormats(engines.data?.formats), [engines.data]);
  const sourceFaces = num(job.metadata['faces']);
  const issues = problems(s, sourceFaces);

  // ---- parts
  const [parts, setParts] = useState<MeshPart[] | null>(null);
  const [method, setMethod] = useState<SegmentMethod>('cluster');
  const [count, setCount] = useState(8);
  const [segmenting, setSegmenting] = useState(false);
  const partsQ = useQuery(['studio-3d-parts', job.id], (signal) => api.assets3d.parts(job.id, { signal }));
  useEffect(() => {
    if (partsQ.data) {
      setParts(partsQ.data.parts);
      setS((prev) => ({ ...prev, parts: partsState(partsQ.data?.parts, prev.parts) }));
    }
  }, [partsQ.data]);
  const segment = async () => {
    setSegmenting(true);
    try {
      const answer = await api.assets3d.segment(job.id, { method, ...(method === 'cluster' ? { count } : {}) });
      setParts(answer.parts);
      setS((prev) => ({ ...prev, parts: partsState(answer.parts) }));
      toast.toast({ tone: 'ok', title: answer.parts?.length ? `Found ${answer.parts.length} parts` : 'No separate parts found' });
    } catch (e) {
      toast.toast({ tone: 'danger', title: 'Could not detect parts', description: errorText(e) });
    } finally {
      setSegmenting(false);
    }
  };
  const clearParts = async () => {
    try {
      await api.assets3d.clearParts(job.id);
      setParts(null);
      setS((prev) => ({ ...prev, parts: {} }));
      toast.toast({ title: 'Parts cleared', description: 'The model is one piece again.' });
    } catch (e) {
      toast.toast({ tone: 'danger', title: 'Could not clear the parts', description: errorText(e) });
    }
  };
  const setPart = (id: number, patch: Partial<{ visible: boolean; color: string | null; name: string | null }>) =>
    setS((prev) => ({ ...prev, parts: { ...prev.parts, [String(id)]: { ...prev.parts[String(id)], ...patch } } }));
  const allParts = (visible: boolean) => setS((prev) => ({ ...prev, parts: Object.fromEntries(Object.entries(prev.parts).map(([id, p]) => [id, { ...p, visible }])) }));
  const hiddenCount = Object.values(s.parts).filter((p) => p.visible === false).length;

  // ---- preview
  const [preview, setPreview] = useState<PreviewState>({ phase: 'idle' });
  const previewAbort = useRef<AbortController | null>(null);
  const exportAbort = useRef<AbortController | null>(null);
  useEffect(() => () => { previewAbort.current?.abort(); exportAbort.current?.abort(); }, []);
  const runPreview = async () => {
    previewAbort.current?.abort();
    const ctl = new AbortController();
    previewAbort.current = ctl;
    setPreview({ phase: 'loading', message: 'Building the preview…' });
    const started = Date.now();
    try {
      for (;;) {
        const answer = await api.assets3d.preview(job.id, buildOptions(s, 'preview'), { signal: ctl.signal });
        if (answer.kind === 'glb') {
          setPreview({ phase: 'ready', glb: answer.glb, stats: answer.stats });
          return;
        }
        // A PBR bake runs on a GPU first: the server never blocks on it, so ask again in a few seconds. A bake that
        // failed is started again by the next ask, so stop asking after a while rather than re-baking forever.
        if (Date.now() - started > PREVIEW_BAKE_WAIT_MS) {
          setPreview({ phase: 'error', message: 'The PBR bake is taking too long. Try again later, or preview with vertex colours.' });
          return;
        }
        setPreview({ phase: 'loading', message: answer.baking.message });
        await sleep(5000, ctl.signal);
      }
    } catch (e) {
      if (!aborted(e)) setPreview({ phase: 'error', message: errorText(e) });
    }
  };

  // ---- export
  const [exp, setExp] = useState<ExportState>({ phase: 'idle' });
  const baseName = s.filename.trim() || titleOf(job);
  const runExport = async () => {
    exportAbort.current?.abort();
    const ctl = new AbortController();
    exportAbort.current = ctl;
    const format = s.format;
    const ext = exportExt(format, s.texture);
    setExp({ phase: 'working', format, message: 'Starting the export…' });
    try {
      const answer = await api.assets3d.export(job.id, format, buildOptions(s, 'export'), s.filename.trim() || undefined, { signal: ctl.signal });
      let file: Blob;
      if (answer.kind === 'file') file = answer.file;
      else {
        let status: ExportStatus3d = answer.export;
        // Slow exports (PBR bakes, Blender conversions) run on the server: poll until the file is ready.
        while (status.status !== 'succeeded') {
          if (status.status === 'failed') throw new Error(status.error ?? status.message);
          setExp({ phase: 'working', format, message: status.queue?.message ?? status.message });
          await sleep(2000, ctl.signal);
          status = await api.assets3d.exportStatus(status.id, { signal: ctl.signal });
        }
        setExp({ phase: 'working', format, message: 'Downloading…' });
        file = await api.assets3d.exportFile(status.id, { signal: ctl.signal });
      }
      saveBlob(file, baseName, ext);
      setExp({ phase: 'done', format });
    } catch (e) {
      if (!aborted(e)) setExp({ phase: 'error', message: errorText(e) });
    }
  };
  const cancelExport = () => {
    exportAbort.current?.abort();
    setExp({ phase: 'idle' });
  };

  const current = formats.find((f) => f.id === s.format);
  const busy = exp.phase === 'working';
  const presetValue = FACE_PRESETS_3D.find((p) => p.faces === s.targetFaces)?.label ?? 'Custom';

  return (
    <div className="wb" data-testid="export-panel">
      <div className="wb__top">
        <div className="wb__title">
          <IconTile icon={Wand2} size="lg" variant="solid" tone="var(--st-kind, var(--mp-accent))" />
          <div>
            <div className="mp-eyebrow">3D workbench</div>
            <h3>Export, clean up and split into parts</h3>
          </div>
        </div>
        {onClose && <IconButton label="Close the workbench" size="sm" variant="ghost" onClick={onClose}><X size={16} /></IconButton>}
      </div>

      <div className="wb__grid">
        <div className="wb__col">
          <Section icon={<Download size={16} />} title="Format" hint="Pick where the model is going. Formats that cannot carry the chosen materials are greyed out.">
            <div className="wb-formats" role="radiogroup" aria-label="Export format">
              {formats.map((f) => {
                const Icon = FORMAT_ICONS[f.id];
                const blocked = formatBlocked(f, s.texture);
                const tile = (
                  <button
                    key={f.id}
                    type="button"
                    role="radio"
                    aria-checked={s.format === f.id}
                    aria-disabled={blocked !== null}
                    data-format={f.id}
                    className={`wb-fmt${s.format === f.id ? ' is-on' : ''}${blocked ? ' is-blocked' : ''}`}
                    onClick={() => { if (!blocked) set('format', f.id); }}
                  >
                    <Icon size={22} strokeWidth={1.6} aria-hidden />
                    <b>{f.label}</b>
                    <small>.{exportExt(f.id, s.texture)}</small>
                  </button>
                );
                return <Tooltip key={f.id} content={blocked ?? f.hint}>{tile}</Tooltip>;
              })}
            </div>
            {current && <p className="wb-note">{current.hint}{!current.colour && ' Colours and part colours are dropped.'}</p>}
          </Section>

          <Section icon={<Sparkles size={16} />} title="Materials" hint="How the colours travel with the mesh.">
            <Segmented<TextureMode3d> aria-label="Texture mode" size="sm" value={s.texture} onChange={(v) => setS((prev) => ({ ...prev, texture: v, format: v === 'pbr' && formats.some((f) => f.id === prev.format && formatBlocked(f, 'pbr') !== null) ? 'glb' : prev.format }))} options={TEXTURE_OPTIONS} />
            {s.texture !== 'vertex' && (
              <div className="wb-row">
                <span className="wb-label">Texture size</span>
                <Segmented<string>
                  aria-label="Texture size"
                  size="sm"
                  value={String(s.textureSize)}
                  onChange={(v) => set('textureSize', Number(v) as TextureSize3d)}
                  options={TEXTURE_SIZES_3D.map((n) => ({ value: String(n), label: n >= 1024 ? `${n / 1024}K` : String(n), title: `${n} × ${n} pixels` }))}
                />
              </div>
            )}
            {s.texture === 'pbr' && (
              <p className="wb-note"><Gem size={12} aria-hidden /> PBR is baked on a GPU the first time for each face target and size, then reused. The preview bakes at {PREVIEW_MAX_TEXTURE} px at most; the export uses {s.textureSize} px.</p>
            )}
          </Section>

          <Section icon={<SlidersHorizontal size={16} />} title="Mesh" hint="Fewer faces make smaller, faster files.">
            <div className="wb-chips" role="group" aria-label="Face target presets">
              {FACE_PRESETS_3D.map((p) => (
                <Tooltip key={p.label} content={p.hint}>
                  <button type="button" className={`wb-chip${presetValue === p.label ? ' is-on' : ''}`} onClick={() => set('targetFaces', p.faces)}>
                    {p.label}{p.faces ? <small>{formatInt(p.faces)}</small> : null}
                  </button>
                </Tooltip>
              ))}
            </div>
            <div className="wb-row">
              <label className="wb-label" htmlFor={`wb-faces-${job.id}`}>Face target</label>
              <Input
                id={`wb-faces-${job.id}`}
                size="sm"
                type="number"
                min={100}
                max={5_000_000}
                step={1000}
                placeholder={sourceFaces ? `${formatInt(sourceFaces)} (all)` : 'All faces'}
                value={s.targetFaces ?? ''}
                onChange={(e) => set('targetFaces', e.target.value === '' ? null : Math.round(Number(e.target.value)))}
              />
              <span className="wb-pill">{facesWord(s.targetFaces)}</span>
            </div>
            {sourceFaces !== null && s.targetFaces !== null && s.targetFaces < sourceFaces && (
              <div className="wb-bar" aria-label={`Keeps ${Math.round((s.targetFaces / sourceFaces) * 100)} % of the faces`}>
                <span style={{ width: `${Math.max(2, Math.min(100, (s.targetFaces / sourceFaces) * 100))}%` }} />
              </div>
            )}
            <Slider label="Remove loose debris" min={0} max={0.2} step={0.005} value={s.removeDebris} onChange={(v) => set('removeDebris', v)} format={(v) => (v === 0 ? 'Off' : `< ${(v * 100).toFixed(1)} % of the largest piece`)} />
            <Switch checked={s.smooth} onChange={(v) => set('smooth', v)} label="Smooth shading" description="Off gives a faceted, low-poly look." />
          </Section>

          <Section icon={<Axis3d size={16} />} title="Placement" hint="Where the origin sits and how big the model is in the file.">
            <div className="wb-row">
              <span className="wb-label">Pivot</span>
              <Segmented<Pivot3d> aria-label="Pivot" size="sm" value={s.pivot} onChange={(v) => set('pivot', v)} options={PIVOT_OPTIONS} />
            </div>
            <div className="wb-row">
              <span className="wb-label">Up axis</span>
              <Segmented<UpAxis3d>
                aria-label="Up axis"
                size="sm"
                value={s.upAxis}
                onChange={(v) => set('upAxis', v)}
                options={[
                  { value: 'Y', label: 'Y up', title: 'glTF, Unity, Maya, three.js' },
                  { value: 'Z', label: 'Z up', title: 'Blender, Unreal, 3D printers (rotates obj, ply and stl only)' },
                ]}
              />
            </div>
            <div className="wb-row">
              <label className="wb-label" htmlFor={`wb-height-${job.id}`}><Ruler size={13} aria-hidden /> Height</label>
              <Input id={`wb-height-${job.id}`} size="sm" type="number" min={0} max={100000} step={0.1} placeholder="Keep size" value={s.height || ''} onChange={(e) => set('height', e.target.value === '' ? 0 : Number(e.target.value))} suffix="units" />
            </div>
            <p className="wb-note">Height scales the model so it is this tall along the up axis (1 unit is 1 metre in most engines). Placement applies to the export only.</p>
          </Section>
        </div>

        <div className="wb__col">
          <Section icon={<Puzzle size={16} />} title="Parts" hint="Split the model into parts, then hide or recolour any of them in the export.">
            <div className="wb-row wb-row--wrap">
              <Select<SegmentMethod> size="sm" aria-label="How to find parts" value={method} onChange={setMethod} options={METHOD_OPTIONS} />
              {method === 'cluster' && (
                <Input size="sm" type="number" min={2} max={40} aria-label="Number of parts" value={count} onChange={(e) => setCount(Math.max(2, Math.min(40, Math.round(Number(e.target.value) || 2))))} suffix="parts" style={{ width: 110 }} />
              )}
              <Button size="sm" variant="outline" icon={<Scissors size={14} />} loading={segmenting} disabled={!canWrite || segmenting} onClick={() => void segment()}>
                {parts?.length ? 'Detect again' : 'Detect parts'}
              </Button>
            </div>
            {partsQ.loading && !parts && <p className="wb-note"><LoaderCircle size={12} className="wb-spin" aria-hidden /> Checking for stored parts…</p>}
            {parts && parts.length > 0 ? (
              <>
                <div className="wb-parts__bar" aria-hidden>
                  {parts.map((p) => <span key={p.id} style={{ flexGrow: Math.max(0.01, p.share), background: s.parts[String(p.id)]?.color ?? p.color, opacity: s.parts[String(p.id)]?.visible === false ? 0.18 : 1 }} />)}
                </div>
                <ul className="wb-parts" aria-label="Parts">
                  {parts.map((p) => {
                    const st = s.parts[String(p.id)] ?? {};
                    const visible = st.visible !== false;
                    const colour = st.color ?? p.color;
                    return (
                      <li key={p.id} className={visible ? '' : 'is-hidden'}>
                        <Tooltip content={visible ? 'Included in the export (click to leave out)' : 'Left out of the export (click to include)'}>
                          <IconButton size="sm" variant="ghost" label={`${visible ? 'Hide' : 'Show'} ${st.name || p.name}`} onClick={() => setPart(p.id, { visible: !visible })}>
                            {visible ? <Eye size={15} /> : <EyeOff size={15} />}
                          </IconButton>
                        </Tooltip>
                        <label className="wb-swatch" style={{ background: colour }} title="Pick a colour for this part">
                          <input type="color" value={colour} aria-label={`Colour of ${st.name || p.name}`} onChange={(e) => setPart(p.id, { color: e.target.value })} />
                        </label>
                        <input className="wb-pname" maxLength={48} value={st.name ?? p.name} aria-label={`Name of part ${p.id}`} onChange={(e) => setPart(p.id, { name: e.target.value === p.name ? null : e.target.value })} />
                        <span className="wb-share mp-num">{(p.share * 100).toFixed(p.share < 0.1 ? 1 : 0)} %</span>
                        {st.color && (
                          <Tooltip content="Back to its own colours">
                            <IconButton size="sm" variant="ghost" label={`Reset the colour of ${st.name || p.name}`} onClick={() => setPart(p.id, { color: null })}><RefreshCw size={13} /></IconButton>
                          </Tooltip>
                        )}
                      </li>
                    );
                  })}
                </ul>
                <div className="wb-row wb-row--wrap">
                  <Button size="sm" variant="ghost" icon={<Eye size={14} />} onClick={() => allParts(true)}>Show all</Button>
                  <Button size="sm" variant="ghost" icon={<EyeOff size={14} />} onClick={() => allParts(false)}>Hide all</Button>
                  <Button size="sm" variant="ghost" icon={<Trash2 size={14} />} disabled={!canWrite} onClick={() => void clearParts()}>Clear parts</Button>
                  {hiddenCount > 0 && <span className="wb-pill wb-pill--warn">{hiddenCount} hidden</span>}
                </div>
                <p className="wb-note">Hidden parts and colour changes apply to the exported file; the preview shows every part.</p>
              </>
            ) : (
              !partsQ.loading && <div className="wb-empty"><Puzzle size={28} strokeWidth={1.4} aria-hidden /><span>One piece so far. Detect parts to hide or recolour wheels, glass, handles and the like.</span></div>
            )}
          </Section>

          <Section icon={<Eye size={16} />} title="Preview" hint="See the cleaned-up mesh before you export it.">
            <div className="wb-preview">
              {preview.phase === 'ready' ? (
                <Suspense fallback={<div className="wb-preview__wait"><LogoLoader size={40} label="Opening the viewer…" /></div>}>
                  <GlbViewer src={preview.glb} height={240} label={`Preview of ${titleOf(job)}`} />
                </Suspense>
              ) : preview.phase === 'loading' ? (
                <div className="wb-preview__wait">
                  <LogoLoader size={40} label={preview.message} />
                  <Button size="sm" variant="ghost" icon={<X size={14} />} onClick={() => { previewAbort.current?.abort(); setPreview({ phase: 'idle' }); }}>Stop waiting</Button>
                </div>
              ) : (
                <div className="wb-preview__wait">
                  <Box size={30} strokeWidth={1.3} aria-hidden />
                  <span>{preview.phase === 'error' ? preview.message : 'No preview yet'}</span>
                </div>
              )}
            </div>
            {preview.phase === 'ready' && (
              <dl className="wb-stats">
                <div><dt>Faces</dt><dd className="mp-num">{formatInt(preview.stats.faces)}</dd></div>
                <div><dt>Vertices</dt><dd className="mp-num">{formatInt(preview.stats.vertices)}</dd></div>
                <div><dt>Parts</dt><dd className="mp-num">{formatInt(preview.stats.parts)}</dd></div>
                <div><dt>Of the original</dt><dd className="mp-num">{preview.stats.faces && preview.stats.source_faces ? `${Math.round((preview.stats.faces / preview.stats.source_faces) * 100)} %` : '—'}</dd></div>
              </dl>
            )}
            <Button size="sm" variant="outline" icon={<RefreshCw size={14} />} disabled={issues.length > 0 || preview.phase === 'loading'} onClick={() => void runPreview()}>
              {preview.phase === 'ready' ? 'Update preview' : 'Preview these settings'}
            </Button>
          </Section>

          <Section icon={<FileArchive size={16} />} title="Download">
            <div className="wb-row">
              <label className="wb-label" htmlFor={`wb-name-${job.id}`}>File name</label>
              <Input id={`wb-name-${job.id}`} size="sm" maxLength={80} placeholder={titleOf(job)} value={s.filename} onChange={(e) => set('filename', e.target.value)} suffix={`.${exportExt(s.format, s.texture)}`} />
            </div>
            {issues.length > 0 && (
              <Callout tone="warn" icon={<TriangleAlert size={16} />} title="Fix this first">
                <ul className="wb-issues">{issues.map((i) => <li key={i}>{i}</li>)}</ul>
              </Callout>
            )}
            {exp.phase === 'working' && (
              <div className="wb-progress" role="status">
                <LoaderCircle size={16} className="wb-spin" aria-hidden />
                <span>{exp.message}</span>
                <Button size="sm" variant="ghost" onClick={cancelExport}>Stop waiting</Button>
              </div>
            )}
            {exp.phase === 'done' && <p className="wb-ok" role="status"><CircleCheck size={15} aria-hidden /> Saved as {exp.format.toUpperCase()}.</p>}
            {exp.phase === 'error' && <p className="wb-err" role="alert"><TriangleAlert size={15} aria-hidden /> {exp.message}</p>}
            <Button variant="primary" block icon={<ArrowDownToLine size={16} />} loading={busy} disabled={busy || issues.length > 0} onClick={() => void runExport()}>
              Export {current?.label ?? s.format.toUpperCase()}
            </Button>
            <p className="wb-note">Quick exports download straight away. PBR bakes and Blender conversions run on the server first; keep this open and the file arrives when it is ready.</p>
          </Section>
        </div>
      </div>
    </div>
  );
}

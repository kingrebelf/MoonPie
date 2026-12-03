/** One Hugging Face dataset: card, splits, features, a preview of rows (with images), and the download form. */
import { useEffect, useMemo, useState } from 'react';
import { CheckCircle2, CloudDownload, ExternalLink, Lock } from 'lucide-react';
import {
  DATASET_FORMATS, DATASET_FORMAT_LABEL, HUB_FORMAT_LABEL, HUB_TASK_LABEL, IMAGE_DATASET_KINDS, IMAGE_KIND_LABEL, SUITED_LABEL,
  type Dataset, type DatasetDownloadRequest, type DatasetFormat, type HubDatasetCard, type HubDatasetDetail, type HubPreview, type ImageDatasetKind,
} from '@moonpie/shared';
import { Badge, Button, Callout, ChipInput, Field, Input, Select, Skeleton, Spinner } from '../../components/core';
import { Drawer } from '../../components/overlays';
import { formatBytes, formatInt } from '../../lib/format';
import { FORMAT_FIELDS, guessMapping, mappingProblems } from '../model';
import { NumberInput } from '../parts';
import { Img, MakerLogo, type LibCtx } from './common';
import { cleanTags, errText } from './lib';

export function HubDetailDrawer({ card, ctx, onClose, onDownloaded, onOpenDataset, inLibrary, initial }: {
  card: HubDatasetCard | null; ctx: LibCtx; onClose: () => void; onDownloaded: (ds: Dataset) => void; onOpenDataset: (id: string) => void; inLibrary: string[];
  initial?: { detail: HubDatasetDetail; preview?: HubPreview };
}) {
  return (
    <Drawer open={card != null} onClose={onClose} title={card?.title ?? 'Dataset'} width={760} className="tr-lib-drawer">
      {card && <HubDetailBody key={card.id} card={card} ctx={ctx} onDownloaded={onDownloaded} onOpenDataset={onOpenDataset} inLibrary={inLibrary} initial={initial?.detail.id === card.id ? initial : undefined} />}
    </Drawer>
  );
}

export function HubDetailBody({ card, ctx, onDownloaded, onOpenDataset, inLibrary, initial }: {
  card: HubDatasetCard; ctx: LibCtx; onDownloaded: (ds: Dataset) => void; onOpenDataset: (id: string) => void; inLibrary: string[]; initial?: { detail: HubDatasetDetail; preview?: HubPreview };
}) {
  const { lib } = ctx;
  const [detail, setDetail] = useState<HubDatasetDetail | null>(initial?.detail ?? null);
  const [preview, setPreview] = useState<HubPreview | null>(initial?.preview ?? null);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [config, setConfig] = useState(card.config ?? '');
  const [split, setSplit] = useState(card.split ?? 'train');
  const [format, setFormat] = useState<DatasetFormat | ''>('');
  const [imageKind, setImageKind] = useState<ImageDatasetKind>('caption');
  const [mapping, setMapping] = useState<Record<string, string>>(card.mapping ?? {});
  const [maxRows, setMaxRows] = useState(0);
  const [name, setName] = useState('');
  const [tags, setTags] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!lib) return;
    let live = true;
    lib.hub.dataset(card.id).then((d) => {
      if (!live) return;
      setDetail(d);
    }, (e: unknown) => live && ctx.onError(errText(e)));
    return () => { live = false; };
  }, [lib, card.id]); // eslint-disable-line react-hooks/exhaustive-deps

  // Defaults from the detail: the curated split, else the first train split; the guessed format and mapping.
  useEffect(() => {
    if (!detail) return;
    const first = detail.splits.find((s) => s.config === (card.config ?? s.config) && s.split === (card.split ?? 'train')) ?? detail.splits.find((s) => s.split === 'train') ?? detail.splits[0];
    if (first) {
      setConfig(first.config);
      setSplit(first.split);
    }
    if (detail.guess.format) setFormat(detail.guess.format);
    if (detail.guess.image_kind) setImageKind(detail.guess.image_kind);
    setMapping({ ...detail.guess.mapping, ...(card.mapping ?? {}) });
  }, [detail]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!lib || !detail || !split) return;
    let live = true;
    setLoadingPreview(true);
    lib.hub.preview(card.id, config, split).then((p) => live && setPreview(p), () => live && setPreview(null)).finally(() => live && setLoadingPreview(false));
    return () => { live = false; };
  }, [lib, detail, card.id, config, split]);

  const modality = detail?.guess.modality ?? card.modality;
  const columns = useMemo(() => (detail?.features.map((f) => f.name) ?? preview?.columns.map((c) => c.name) ?? []), [detail, preview]);
  const problems = modality === 'text' && format ? mappingProblems(format, mapping, columns) : [];
  const splitInfo = detail?.splits.find((s) => s.config === config && s.split === split);
  const configs = [...new Set(detail?.splits.map((s) => s.config) ?? [])];
  const splits = detail?.splits.filter((s) => s.config === config).map((s) => s.split) ?? [];

  const download = async () => {
    if (!lib) return;
    setBusy(true);
    try {
      const req: Partial<DatasetDownloadRequest> & { repo: string } = { repo: card.id, split, max_rows: Math.max(0, Math.round(maxRows)), tags: cleanTags(tags) };
      if (config) req.config = config;
      if (name.trim()) req.name = name.trim();
      if (modality === 'text') {
        if (format) req.format = format;
        if (Object.keys(mapping).length) req.mapping = mapping;
      } else req.image_kind = imageKind;
      onDownloaded(await lib.download(req));
    } catch (e) {
      ctx.onError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="tr-lib-stack" data-testid="hub-detail">
      <div className="tr-row">
        <MakerLogo lib={lib} author={card.author} size={44} />
        <div className="tr-grow">
          <div className="tr-mono">{card.id}</div>
          <div className="tr-lib-card__badges">
            {card.task && <Badge size="sm" tone="accent">{HUB_TASK_LABEL[card.task]}</Badge>}
            {card.format && <Badge size="sm" outline>{HUB_FORMAT_LABEL[card.format]}</Badge>}
            {card.license && <Badge size="sm" outline>{card.license}</Badge>}
            {card.gated && <Badge size="sm" tone="warn" icon={<Lock size={11} aria-hidden />}>Gated</Badge>}
            {card.suited.map((s) => <Badge key={s} size="sm">{SUITED_LABEL[s]}</Badge>)}
          </div>
        </div>
        <a className="mp-btn mp-btn--ghost mp-btn--sm" href={`https://huggingface.co/datasets/${card.id}`} target="_blank" rel="noreferrer noopener">
          <ExternalLink size={14} aria-hidden /> Hub page
        </a>
      </div>
      {card.note && <Callout tone="info">{card.note}</Callout>}
      {card.gated && detail && !detail.token && <Callout tone="warn" title="Gated dataset">The server has no Hugging Face token, so this download will fail. Add one in the server settings and accept the dataset's terms on its Hub page.</Callout>}
      {inLibrary.length > 0 && (
        <Callout tone="ok" icon={<CheckCircle2 size={17} aria-hidden />} action={<Button size="sm" onClick={() => onOpenDataset(inLibrary[0]!)}>Open it</Button>}>
          Already in your library{inLibrary.length > 1 ? ` (${inLibrary.length} copies)` : ''}. Downloading again makes another copy.
        </Callout>
      )}

      {!detail ? (
        <div className="tr-lib-stack"><Skeleton height={14} /><Skeleton height={14} width="80%" /><Skeleton height={120} /></div>
      ) : (
        <>
          {detail.readme && (
            <details className="tr-lib-readme">
              <summary>Dataset card</summary>
              <pre>{detail.readme.length > 6000 ? `${detail.readme.slice(0, 6000)}…` : detail.readme}</pre>
            </details>
          )}
          {!detail.readme && card.blurb && <p className="tr-muted">{card.blurb}</p>}

          <div className="tr-tablewrap">
            <table className="tr-table" data-testid="hub-splits">
              <caption className="tr-lib-caption">Subsets and splits</caption>
              <thead><tr><th scope="col">Subset</th><th scope="col">Split</th><th scope="col">Rows</th><th scope="col">Size</th><th scope="col"><span className="mp-sr-only">Pick</span></th></tr></thead>
              <tbody>
                {detail.splits.map((s) => {
                  const on = s.config === config && s.split === split;
                  return (
                    <tr key={`${s.config}/${s.split}`} className={on ? 'is-on' : undefined}>
                      <td className="tr-mono">{s.config}</td>
                      <td className="tr-mono">{s.split}</td>
                      <td>{s.rows != null ? formatInt(s.rows) : '–'}</td>
                      <td>{s.bytes != null ? formatBytes(s.bytes) : '–'}</td>
                      <td><Button size="sm" variant={on ? 'outline' : 'ghost'} aria-pressed={on} onClick={() => { setConfig(s.config); setSplit(s.split); }}>{on ? 'Picked' : 'Pick'}</Button></td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {detail.features.length > 0 && (
            <div className="tr-lib-features" aria-label="Columns">
              {detail.features.map((f) => (
                <span key={f.name} className="tr-lib-feature"><b>{f.name}</b> <span className="tr-muted">{f.type}</span></span>
              ))}
            </div>
          )}

          <div>
            <div className="tr-row"><b>Preview</b> <span className="tr-muted tr-mono">{config} · {split}</span>{loadingPreview && <Spinner size={14} />}</div>
            {preview && preview.rows.length > 0 ? <PreviewGrid preview={preview} ctx={ctx} /> : !loadingPreview && <p className="tr-muted">No preview for this split.</p>}
          </div>
        </>
      )}

      <section className="tr-card" data-testid="ds-download">
        <b>Download into the library</b>
        <div className="tr-formgrid">
          <Field label="Name" optional>
            <Input value={name} onChange={(e) => setName(e.target.value)} placeholder={card.title} maxLength={120} />
          </Field>
          {configs.length > 1 && (
            <Field label="Subset">
              <Select value={config} onChange={(v) => { setConfig(v); const sp = detail?.splits.find((s) => s.config === v); if (sp) setSplit(sp.split); }} options={configs} />
            </Field>
          )}
          <Field label="Split">
            {splits.length ? <Select value={split} onChange={setSplit} options={splits} /> : <Input value={split} onChange={(e) => setSplit(e.target.value)} spellCheck={false} />}
          </Field>
          <Field label="Rows to keep" hint={splitInfo?.rows ? `0 keeps all ${formatInt(splitInfo.rows)}${splitInfo.bytes ? ` (${formatBytes(splitInfo.bytes)})` : ''}` : '0 keeps them all'}>
            <NumberInput label="Rows to keep" value={maxRows} min={0} max={10_000_000} step={1000} onChange={setMaxRows} />
          </Field>
          {modality === 'image' ? (
            <Field label="Read it as">
              <Select<ImageDatasetKind> value={imageKind} onChange={setImageKind} options={IMAGE_DATASET_KINDS.map((k) => ({ value: k, label: IMAGE_KIND_LABEL[k] }))} />
            </Field>
          ) : (
            <Field label="Training format">
              <Select value={format} onChange={(v) => { setFormat(v as DatasetFormat | ''); if (v) setMapping(guessMapping(columns, v as DatasetFormat, mapping)); }} options={[{ value: '', label: 'Guess on the server' }, ...DATASET_FORMATS.map((f) => ({ value: f, label: DATASET_FORMAT_LABEL[f] }))]} />
            </Field>
          )}
        </div>
        {modality === 'text' && format && columns.length > 0 && (
          <div className="tr-formgrid">
            {FORMAT_FIELDS[format].map((f) => (
              <Field key={f.field} label={f.label} optional={!f.required}>
                <Select
                  value={mapping[f.field] ?? ''}
                  onChange={(v) => setMapping((m) => { const n = { ...m }; if (v) n[f.field] = v; else delete n[f.field]; return n; })}
                  options={[{ value: '', label: f.required ? 'Pick a column…' : '(none)' }, ...columns.map((c) => ({ value: c, label: c }))]}
                  aria-label={`Column for ${f.label}`}
                />
              </Field>
            ))}
          </div>
        )}
        {problems.length > 0 && <p className="tr-problem">{problems.join(' ')} (You can also fix it after the download.)</p>}
        <Field label="Tags" optional>
          <ChipInput value={tags} onChange={setTags} placeholder="Add a tag and press Enter" aria-label="Tags" />
        </Field>
        <div className="tr-row">
          <Button variant="gold" icon={<CloudDownload size={15} />} disabled={!lib || !split} loading={busy} onClick={() => void download()} data-testid="ds-download-go">
            Download
          </Button>
          <span className="tr-muted">Downloads are throttled and can be paused and resumed.</span>
        </div>
      </section>
    </div>
  );
}

const isImageCell = (v: unknown): v is { image: string } => Boolean(v && typeof v === 'object' && typeof (v as { image?: unknown }).image === 'string');

function cellText(v: unknown): string {
  if (v == null) return '';
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  return s.length > 300 ? `${s.slice(0, 300)}…` : s;
}

/** The first rows; image cells as thumbnails through `assetSrc`. */
export function PreviewGrid({ preview, ctx }: { preview: HubPreview; ctx: LibCtx }) {
  const cols = preview.columns.slice(0, 6);
  return (
    <div className="tr-tablewrap tr-lib-preview" data-testid="hub-preview">
      <table className="tr-table">
        <thead><tr>{cols.map((c) => <th key={c.name} scope="col">{c.name}</th>)}</tr></thead>
        <tbody>
          {preview.rows.map((r, i) => (
            <tr key={i}>
              {cols.map((c) => {
                const v = r[c.name];
                return (
                  <td key={c.name}>
                    {isImageCell(v) ? (
                      <Img className="tr-lib-previewimg" get={() => (ctx.lib ? ctx.lib.hub.assetSrc(v.image) : v.image)} deps={[ctx.lib, v.image]} alt={`${c.name} of row ${i + 1}`} />
                    ) : Array.isArray(v) && v.some(isImageCell) ? (
                      <span className="tr-row">{v.filter(isImageCell).slice(0, 3).map((x, j) => <Img key={j} className="tr-lib-previewimg" get={() => (ctx.lib ? ctx.lib.hub.assetSrc(x.image) : x.image)} deps={[ctx.lib, x.image]} />)}</span>
                    ) : (
                      <span className="tr-cell">{cellText(v)}</span>
                    )}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
      {preview.truncated && <p className="tr-muted">Long values are cut short in the preview.</p>}
    </div>
  );
}

/** The image grid: thumbnails with crop overlays and badges, caption and tags under each, multi-select, filters, pages. */
import { memo, useEffect, useState, type MouseEvent } from 'react';
import clsx from 'clsx';
import { Ban, ChevronLeft, ChevronRight, Crop as CropIcon, Layers, Search, SquareDashed, X } from 'lucide-react';
import { IMAGE_FLAGS, IMAGE_FLAG_LABEL, type DatasetImage, type DatasetImagePatch, type DatasetImagesPage, type ImageDatasetKind } from '@moonpie/shared';
import { Badge, Button, Checkbox, IconButton, Input, Select, Spinner, Textarea } from '../../components/core';
import { Img, type LibCtx } from './common';
import { bucketText, cropBox } from './lib';

export const IMAGE_PAGE = 60;

export interface ImageFilter { q: string; flag: string; split: string }

export function ImageGrid(props: {
  dsId: string; ctx: LibCtx; page: DatasetImagesPage | null; loading: boolean; kind: ImageDatasetKind;
  filter: ImageFilter; onFilter: (f: ImageFilter) => void; offset: number; onOffset: (o: number) => void;
  selected: Set<string>; allSelected: boolean; onSelectClick: (id: string, e: { shiftKey: boolean }) => void; onSelectPage: (on: boolean) => void; onSelectAll: () => void; onClear: () => void;
  onPatch: (image: DatasetImage, patch: DatasetImagePatch) => void; onOpen: (image: DatasetImage) => void;
}) {
  const { page, filter, onFilter, offset, onOffset, selected, allSelected } = props;
  const [q, setQ] = useState(filter.q);
  useEffect(() => {
    const t = setTimeout(() => { if (q !== filter.q) onFilter({ ...filter, q }); }, 350);
    return () => clearTimeout(t);
  }, [q]); // eslint-disable-line react-hooks/exhaustive-deps
  const total = page?.total ?? 0;
  const ids = page?.images.map((i) => i.id) ?? [];
  const pageOn = ids.length > 0 && ids.every((id) => selected.has(id));
  const filtered = Boolean(filter.q || filter.flag || filter.split);
  return (
    <div className="tr-lib-stack" data-testid="ds-image-grid">
      <div className="tr-lib-filters">
        <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search captions, tags, file names" aria-label="Search images" prefix={<Search size={14} aria-hidden />} className="tr-grow" />
        <Select value={filter.flag} onChange={(v) => onFilter({ ...filter, flag: v })} aria-label="Flag" options={[{ value: '', label: 'Any flag' }, ...IMAGE_FLAGS.map((f) => ({ value: f, label: `${IMAGE_FLAG_LABEL[f]}${page?.flags[f] ? ` (${page.flags[f]})` : ''}` }))]} />
        <Select value={filter.split} onChange={(v) => onFilter({ ...filter, split: v })} aria-label="Split" options={[{ value: '', label: 'Any split' }, { value: 'train', label: 'Train' }, { value: 'val', label: 'Validation' }, { value: 'test', label: 'Test' }]} />
      </div>
      <div className="tr-row tr-lib-toolbar">
        <Checkbox checked={pageOn} onChange={props.onSelectPage} label="Select page" />
        {!filtered && total > ids.length && <Button size="sm" variant="ghost" onClick={props.onSelectAll} aria-pressed={allSelected}>Select all {total.toLocaleString('en-US')}</Button>}
        {(selected.size > 0 || allSelected) && (
          <>
            <Badge tone="accent">{allSelected ? `All ${total.toLocaleString('en-US')}` : selected.size.toLocaleString('en-US')} selected</Badge>
            <IconButton label="Clear the selection" size="sm" onClick={props.onClear}><X size={14} /></IconButton>
          </>
        )}
        <span className="tr-grow" />
        {props.loading && <Spinner size={14} />}
        <span className="tr-muted">{total ? `${offset + 1}–${Math.min(total, offset + ids.length)} of ${total.toLocaleString('en-US')}` : '0 images'}</span>
        <IconButton label="Previous page" size="sm" disabled={offset === 0} onClick={() => onOffset(Math.max(0, offset - IMAGE_PAGE))}><ChevronLeft size={15} /></IconButton>
        <IconButton label="Next page" size="sm" disabled={offset + IMAGE_PAGE >= total} onClick={() => onOffset(offset + IMAGE_PAGE)}><ChevronRight size={15} /></IconButton>
      </div>
      {page && page.images.length === 0 ? (
        <p className="tr-muted">{filtered ? 'No image matches the filters.' : 'No images yet: add some under "Add images".'}</p>
      ) : (
        <ul className="tr-lib-images">
          {(page?.images ?? []).map((img) => (
            <li key={img.id}>
              <ImageCard dsId={props.dsId} ctx={props.ctx} img={img} kind={props.kind} selected={allSelected || selected.has(img.id)} onSelect={(e) => props.onSelectClick(img.id, e)} onPatch={(p) => props.onPatch(img, p)} onOpen={() => props.onOpen(img)} />
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export const ImageCard = memo(function ImageCard({ dsId, ctx, img, kind, selected, onSelect, onPatch, onOpen }: {
  dsId: string; ctx: LibCtx; img: DatasetImage; kind: ImageDatasetKind; selected: boolean; onSelect: (e: { shiftKey: boolean }) => void; onPatch: (p: DatasetImagePatch) => void; onOpen: () => void;
}) {
  const [caption, setCaption] = useState(img.caption);
  const [tag, setTag] = useState('');
  const q0 = String(img.extra['question'] ?? '');
  const [question, setQuestion] = useState(q0);
  useEffect(() => setCaption(img.caption), [img.caption]);
  useEffect(() => setQuestion(q0), [q0]);
  const box = cropBox(img.crop, img.width, img.height);
  const v = img.updated_at;
  const addTag = () => {
    const t = tag.trim().replace(/,$/, '');
    if (t && !img.tags.includes(t)) onPatch({ tags: [...img.tags, t] });
    setTag('');
  };
  return (
    <article className={clsx('tr-lib-image', selected && 'is-selected', img.excluded && 'is-excluded')} data-testid={`ds-image-${img.id}`}>
      <div className="tr-lib-image__pic">
        <button type="button" className="tr-lib-image__open" onClick={onOpen} aria-label={`Open ${img.name}: crop, mask and control image`}>
          <Img get={() => (ctx.lib ? ctx.lib.imageSrc(dsId, img.id, 'thumb', v) : img.thumb_url)} deps={[ctx.lib, dsId, img.id, v]} alt={img.caption || img.name} className="tr-lib-image__img" />
          {box && <span className="tr-lib-image__crop" style={box} aria-hidden />}
        </button>
        <span className="tr-lib-image__check" onClick={(e: MouseEvent) => { e.preventDefault(); onSelect({ shiftKey: e.shiftKey }); }}>
          <Checkbox checked={selected} onChange={() => {}} aria-label={`Select ${img.name}`} />
        </span>
        <span className="tr-lib-image__badges">
          {img.split !== 'train' && <Badge size="sm" tone="info">{img.split === 'val' ? 'val' : 'test'}</Badge>}
          {img.excluded && <Badge size="sm" tone="neutral" icon={<Ban size={10} aria-hidden />}>excluded</Badge>}
          {img.crop && <Badge size="sm" outline icon={<CropIcon size={10} aria-hidden />}>{bucketText(img.bucket) || 'crop'}</Badge>}
          {img.has_mask && <Badge size="sm" outline icon={<SquareDashed size={10} aria-hidden />}>mask</Badge>}
          {img.has_control && <Badge size="sm" outline icon={<Layers size={10} aria-hidden />}>{kind === 'paired' ? 'pair' : 'control'}</Badge>}
        </span>
        {img.flags.length > 0 && (
          <span className="tr-lib-image__flags">
            {img.flags.map((f) => <Badge key={f} size="sm" tone={f === 'corrupt' || f === 'nsfw' ? 'danger' : 'warn'} title={IMAGE_FLAG_LABEL[f]}>{IMAGE_FLAG_LABEL[f]}</Badge>)}
          </span>
        )}
      </div>
      {kind === 'paired' && img.has_control && (
        <div className="tr-lib-image__pair">
          <Img get={() => (ctx.lib ? ctx.lib.imageSrc(dsId, img.id, 'control', v) : null)} deps={[ctx.lib, dsId, img.id, v]} alt={`Control image of ${img.name}`} className="tr-lib-image__ctl" />
          <span className="tr-muted">control → target</span>
        </div>
      )}
      <div className="tr-lib-image__meta tr-muted">
        <span className="mp-truncate" title={img.name}>{img.name}</span>
        <span>{img.width}×{img.height}</span>
      </div>
      {kind === 'vqa' ? (
        <div className="tr-lib-image__vqa">
          <Textarea rows={2} value={question} onChange={(e) => setQuestion(e.target.value)} onBlur={() => { if (question !== q0) onPatch({ extra: { ...img.extra, question } }); }} aria-label={`Question about ${img.name}`} placeholder="Question" />
          <Textarea rows={2} value={caption} onChange={(e) => setCaption(e.target.value)} onBlur={() => { if (caption !== img.caption) onPatch({ caption }); }} aria-label={`Answer for ${img.name}`} placeholder="Answer" />
        </div>
      ) : (
        <Textarea rows={3} value={caption} onChange={(e) => setCaption(e.target.value)} onBlur={() => { if (caption !== img.caption) onPatch({ caption }); }} aria-label={`Caption of ${img.name}`} placeholder="Caption" className="tr-lib-image__caption" />
      )}
      <div className="tr-lib-image__tags">
        {img.tags.map((t) => (
          <span key={t} className="mp-chip tr-lib-booru">
            {t}
            <button type="button" aria-label={`Remove tag ${t}`} onClick={() => onPatch({ tags: img.tags.filter((x) => x !== t) })}><X size={10} /></button>
          </span>
        ))}
        <input className="tr-lib-taginput" value={tag} onChange={(e) => setTag(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ',') { e.preventDefault(); addTag(); } }} onBlur={addTag} placeholder="+ tag" aria-label={`Add a tag to ${img.name}`} />
      </div>
    </article>
  );
});

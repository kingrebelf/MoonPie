/** New dataset: start from a template (text formats, image sets), or one of the other ways (upload, Hub repo, teacher, mix). */
import { useEffect, useState } from 'react';
import { CloudDownload, GraduationCap, Image as ImageIcon, MessagesSquare, PenLine, Shuffle, Upload } from 'lucide-react';
import { DATASET_FORMAT_LABEL, DATASET_TEMPLATES, IMAGE_KIND_LABEL, type Dataset, type DatasetTemplate, type TrainingInfo } from '@moonpie/shared';
import { Badge, Button, ChipInput, Field, Input, Textarea } from '../../components/core';
import { IconTile } from '../../visual/IconTile';
import { SectionHeader } from '../../visual/SectionHeader';
import { HubDialog, MixDialog, TeacherDialog, UploadDialog } from '../Datasets';
import { useBusy, type LibCtx } from './common';
import { cleanTags, templateGroups } from './lib';

type Creator = 'upload' | 'hub' | 'teacher' | 'mix';

export function NewDataset({ ctx, info, datasets, onOpen, initialTemplates }: { ctx: LibCtx; info: TrainingInfo | null; datasets: Dataset[]; onOpen: (id: string) => void; initialTemplates?: DatasetTemplate[] }) {
  const [templates, setTemplates] = useState<DatasetTemplate[]>(initialTemplates ?? [...DATASET_TEMPLATES]);
  const [picked, setPicked] = useState<DatasetTemplate | null>(null);
  const [name, setName] = useState('');
  const [tags, setTags] = useState<string[]>([]);
  const [description, setDescription] = useState('');
  const [keepExamples, setKeepExamples] = useState(true);
  const [creator, setCreator] = useState<Creator | null>(null);
  const { busy, run } = useBusy(ctx.onError);
  useEffect(() => {
    if (!ctx.lib) return;
    let live = true;
    ctx.lib.templates().then((t) => live && t.length > 0 && setTemplates(t), () => {});
    return () => { live = false; };
  }, [ctx.lib]);
  const groups = templateGroups(templates);
  const pick = (t: DatasetTemplate) => {
    setPicked(t);
    if (!name.trim()) setName(t.title.replace(/\s*\(.*\)$/, ''));
  };
  const create = () => void run('create', async () => {
    if (!ctx.lib || !picked) return;
    const ds = await ctx.lib.create({
      name: name.trim(), modality: picked.modality, format: picked.format, ...(picked.image_kind ? { image_kind: picked.image_kind } : {}),
      description, tags: cleanTags(tags), ...(keepExamples || picked.rows.length === 0 ? { template: picked.id } : {}),
    });
    ctx.onChanged(ds);
    onOpen(ds.id);
  });
  const done = (d: Dataset) => { setCreator(null); ctx.onChanged(d); onOpen(d.id); };

  const card = (t: DatasetTemplate) => {
    const on = picked?.id === t.id;
    return (
      <button key={t.id} type="button" className={`tr-choice${on ? ' is-on' : ''}`} aria-pressed={on} onClick={() => pick(t)} data-testid={`ds-template-${t.id}`}>
        <span className="tr-choice__icon"><IconTile icon={t.modality === 'image' ? ImageIcon : t.format === 'chat' ? MessagesSquare : PenLine} tone={t.modality === 'image' ? 'orchid' : 'ice'} size="md" /></span>
        <span className="tr-choice__text">
          <span className="tr-choice__title">{t.title}</span>
          <span className="tr-choice__body">{t.description}</span>
          <span className="tr-choice__badges"><Badge size="sm" outline>{t.modality === 'image' ? IMAGE_KIND_LABEL[t.image_kind ?? 'caption'] : DATASET_FORMAT_LABEL[t.format]}</Badge></span>
        </span>
      </button>
    );
  };

  return (
    <section className="tr-lib-section" data-testid="ds-new">
      <SectionHeader icon={PenLine} tone="ice" size="sm" as="h3" title="Make a dataset by hand" subtitle="Pick what it holds. You add rows (or images) on its page: type them, paste a table, add chats or drop a folder of pictures." />
      <div className="tr-lib-section">
        <b className="tr-lib-grouptitle">Text</b>
        <div className="tr-choices">{groups.text.map(card)}</div>
        <b className="tr-lib-grouptitle">Images</b>
        <div className="tr-choices">{groups.image.map(card)}</div>
      </div>
      {picked && (
        <div className="tr-card" data-testid="ds-new-form">
          <div className="tr-formgrid">
            <Field label="Name">
              <Input value={name} onChange={(e) => setName(e.target.value)} maxLength={120} autoFocus />
            </Field>
            <Field label="Tags" optional>
              <ChipInput value={tags} onChange={setTags} placeholder="Add a tag and press Enter" aria-label="Tags" />
            </Field>
          </div>
          <Field label="Description" optional>
            <Textarea rows={2} value={description} onChange={(e) => setDescription(e.target.value)} maxLength={4000} />
          </Field>
          {picked.rows.length > 0 && (
            <label className="tr-row tr-muted">
              <input type="checkbox" checked={keepExamples} onChange={(e) => setKeepExamples(e.target.checked)} /> Start with the template's example row{picked.rows.length === 1 ? '' : 's'}
            </label>
          )}
          <div className="tr-row">
            <Button variant="primary" icon={<PenLine size={15} />} disabled={!ctx.lib || !name.trim()} loading={busy === 'create'} onClick={create} data-testid="ds-new-create">Create and open</Button>
          </div>
        </div>
      )}

      <SectionHeader icon={Upload} tone="gold" size="sm" as="h3" title="Other ways" subtitle="From a file, any Hugging Face repo by name, a teacher model, or a mix of datasets you have." />
      <div className="tr-create" role="group" aria-label="Other ways to make a dataset">
        <Other icon={Upload} tone="ice" title="Upload a file" body="JSONL, CSV, Parquet, JSON, text or a zip of text" onClick={() => setCreator('upload')} testId="tr-ds-upload" />
        <Other icon={CloudDownload} tone="gold" title="Hub repo by name" body="Any public dataset by its owner/name" onClick={() => setCreator('hub')} testId="tr-ds-hub" />
        <Other icon={GraduationCap} tone="orchid" title="Have a teacher write it" body="A big model writes examples for a small one" onClick={() => setCreator('teacher')} testId="tr-ds-teacher" />
        <Other icon={Shuffle} tone="mint" title="Mix" body="Join and shuffle datasets of one format" onClick={() => setCreator('mix')} testId="tr-ds-mix" disabled={datasets.length < 2} />
      </div>
      {ctx.host && (
        <>
          <UploadDialog open={creator === 'upload'} host={ctx.host} onClose={() => setCreator(null)} onDone={done} onError={ctx.onError} />
          <HubDialog open={creator === 'hub'} host={ctx.host} onClose={() => setCreator(null)} onDone={done} onError={ctx.onError} />
          <TeacherDialog open={creator === 'teacher'} host={ctx.host} info={info} datasets={datasets} onClose={() => setCreator(null)} onDone={done} onError={ctx.onError} />
          <MixDialog open={creator === 'mix'} host={ctx.host} datasets={datasets.filter((d) => d.library?.modality !== 'image')} onClose={() => setCreator(null)} onDone={done} onError={ctx.onError} />
        </>
      )}
    </section>
  );
}

function Other({ icon, tone, title, body, onClick, testId, disabled }: { icon: typeof Upload; tone: string; title: string; body: string; onClick: () => void; testId: string; disabled?: boolean }) {
  return (
    <button type="button" className="tr-createcard" onClick={onClick} data-testid={testId} disabled={disabled}>
      <IconTile icon={icon} tone={tone} size="md" />
      <span><b>{title}</b><span>{body}</span></span>
    </button>
  );
}

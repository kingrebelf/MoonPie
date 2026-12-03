/** One text dataset: header, then tabs for rows, import, chats, columns, versions, tools and exports. */
import { useState } from 'react';
import { ChevronLeft, ChevronRight, Columns3, MessagesSquare, Rocket, Save } from 'lucide-react';
import { DATASET_FORMATS, DATASET_FORMAT_LABEL, TEXT_EXPORTS, type Dataset, type DatasetFormat } from '@moonpie/shared';
import { Button, Callout, Field, IconButton, Select, Spinner } from '../../components/core';
import { Tabs, tabPanelProps } from '../../components/data';
import { formatBytes, formatTokens } from '../../lib/format';
import { SectionHeader } from '../../visual/SectionHeader';
import { FORMAT_FIELDS, guessMapping, mappingProblems, previewTurns } from '../model';
import { ChatPreview } from '../parts';
import { DatasetHeader, ExportsPanel, TaskLine, VersionsPanel, useBusy, type LibCtx } from './common';
import { FromChatsPanel, ImportPanel } from './ImportPanel';
import { downloadFraction, etaText, libOf, speedText } from './lib';
import type { LibraryInitial } from './LibraryScreen';
import { RowEditor } from './RowEditor';
import { ToolsPanel } from './ToolsPanel';

type TextTab = 'rows' | 'import' | 'chats' | 'columns' | 'versions' | 'tools' | 'export';
const TEXT_TABS: readonly TextTab[] = ['rows', 'import', 'chats', 'columns', 'versions', 'tools', 'export'];

export function TextDetail({ ds, ctx, onBack, datasets, onSelect, onUseInRun, tagSuggestions, initial }: {
  ds: Dataset; ctx: LibCtx; onBack: () => void; datasets: Dataset[]; onSelect: (id: string) => void; onUseInRun?: (ds: Dataset) => void; tagSuggestions?: string[]; initial?: LibraryInitial;
}) {
  const [tab, setTab] = useState<TextTab>(TEXT_TABS.includes(initial?.detailTab as TextTab) ? (initial!.detailTab as TextTab) : 'rows');
  const lib = libOf(ds);
  const dl = lib.download;
  void datasets;
  const tabs = [
    { id: 'rows' as const, label: 'Rows', count: ds.rows },
    { id: 'import' as const, label: 'Import' },
    { id: 'chats' as const, label: 'From chats' },
    { id: 'columns' as const, label: 'Columns' },
    { id: 'versions' as const, label: 'Versions' },
    { id: 'tools' as const, label: 'Tools' },
    { id: 'export' as const, label: 'Export' },
  ];
  return (
    <div className="tr-lib-detail">
      <DatasetHeader
        ds={ds}
        ctx={ctx}
        onBack={onBack}
        tagSuggestions={tagSuggestions}
        actions={onUseInRun && (
          <Button variant="gold" size="sm" icon={<Rocket size={14} />} disabled={ds.state !== 'ready' || ds.rows === 0} onClick={() => onUseInRun(ds)} data-testid="ds-use-in-run">
            Use in a run
          </Button>
        )}
      />
      {dl && dl.state !== 'done' ? (
        <Callout tone={dl.state === 'failed' ? 'danger' : 'info'} title={dl.state === 'paused' ? 'Download paused' : dl.state === 'failed' ? 'The download failed' : 'Downloading from Hugging Face…'} icon={dl.state === 'downloading' ? <Spinner size={16} /> : undefined}
          action={ctx.lib && (dl.state === 'paused' || dl.state === 'failed'
            ? <Button size="sm" onClick={() => void ctx.lib!.resume(ds.id).then(ctx.onChanged, (e: unknown) => ctx.onError(String(e)))}>Resume</Button>
            : <Button size="sm" variant="ghost" onClick={() => void ctx.lib!.cancel(ds.id).then(ctx.onChanged, (e: unknown) => ctx.onError(String(e)))}>Pause</Button>)}
        >
          {formatBytes(dl.bytes)}{dl.total ? ` of ${formatBytes(dl.total)}` : ''}
          {downloadFraction(dl) != null ? ` (${Math.round(downloadFraction(dl)! * 100)}%)` : ''}
          {dl.state === 'downloading' ? ` · ${speedText(dl.speed_bps)} · ${etaText(dl.eta_s)}` : ''}
          {dl.error ? ` · ${dl.error}` : ''}
        </Callout>
      ) : ds.state !== 'ready' && (
        <Callout tone={ds.state === 'failed' ? 'danger' : 'info'} title={ds.state === 'failed' ? 'This dataset could not be made' : 'Working on it…'} icon={ds.state === 'failed' ? undefined : <Spinner size={16} />}>
          {ds.error ?? 'This page updates by itself.'}
        </Callout>
      )}
      <TaskLine ds={ds} />
      <div className="tr-dsdetail__stats">
        <span><b>{ds.rows.toLocaleString('en-US')}</b> rows</span>
        <span><b>{formatTokens(ds.tokens_est)}</b> tokens</span>
        <span><b>{formatBytes(lib.disk_bytes || ds.bytes)}</b> on disk</span>
        <span><b>{DATASET_FORMAT_LABEL[ds.format]}</b></span>
      </div>
      <Tabs<TextTab> id="ds-text-tabs" aria-label="Dataset" tabs={tabs} value={tab} onChange={setTab} />
      <div {...tabPanelProps('ds-text-tabs', tab)} className="tr-lib-tabpanel">
        {tab === 'rows' && <RowEditor key={`${ds.format}:${JSON.stringify(ds.mapping)}`} ds={ds} ctx={ctx} initial={initial?.rows} />}
        {tab === 'import' && <ImportPanel ds={ds} ctx={ctx} />}
        {tab === 'chats' && <FromChatsPanel ds={ds} ctx={ctx} />}
        {tab === 'columns' && <ColumnsPanel ds={ds} ctx={ctx} />}
        {tab === 'versions' && <VersionsPanel ds={ds} ctx={ctx} initial={initial?.versions} />}
        {tab === 'tools' && <ToolsPanel ds={ds} ctx={ctx} onOpen={onSelect} />}
        {tab === 'export' && <ExportsPanel ds={ds} ctx={ctx} formats={TEXT_EXPORTS} initial={initial?.exports} />}
      </div>
    </div>
  );
}

/** The format and which column holds each part (the studio's mapping editor), with one row as the trainer sees it. */
export function ColumnsPanel({ ds, ctx }: { ds: Dataset; ctx: LibCtx }) {
  const [format, setFormat] = useState<DatasetFormat>(ds.format);
  const [mapping, setMapping] = useState<Record<string, string>>(() => guessMapping(ds.columns, ds.format, ds.mapping));
  const [idx, setIdx] = useState(0);
  const { busy, run } = useBusy(ctx.onError);
  const problems = mappingProblems(format, mapping, ds.columns);
  const dirty = format !== ds.format || JSON.stringify(mapping) !== JSON.stringify(guessMapping(ds.columns, ds.format, ds.mapping));
  return (
    <section className="tr-card" data-testid="ds-columns">
      <SectionHeader icon={Columns3} tone="violet" size="sm" as="h4" title="How the trainer reads it" subtitle="Pick the format, then which column holds each part." />
      <div className="tr-mapping">
        <div className="tr-mapping__form">
          <Field label="Format">
            <Select<DatasetFormat> value={format} onChange={(f) => { setFormat(f); setMapping(guessMapping(ds.columns, f, mapping)); }} options={DATASET_FORMATS.map((f) => ({ value: f, label: DATASET_FORMAT_LABEL[f] }))} />
          </Field>
          {FORMAT_FIELDS[format].map((f) => (
            <Field key={f.field} label={f.label} optional={!f.required}>
              <Select
                value={mapping[f.field] ?? ''}
                onChange={(v) => setMapping((m) => { const n = { ...m }; if (v) n[f.field] = v; else delete n[f.field]; return n; })}
                options={[{ value: '', label: f.required ? 'Pick a column…' : '(none)' }, ...ds.columns.map((c) => ({ value: c, label: c }))]}
                aria-label={`Column for ${f.label}`}
              />
            </Field>
          ))}
          {problems.map((p) => <p key={p} className="tr-problem">{p}</p>)}
          <div className="tr-row">
            <Button variant="primary" size="sm" icon={<Save size={14} />} disabled={!dirty || problems.length > 0 || !ctx.lib} loading={busy === 'save'} onClick={() => void run('save', async () => ctx.onChanged(await ctx.lib!.patch(ds.id, { format, mapping })))}>Save</Button>
            {dirty && <span className="tr-muted">Unsaved changes</span>}
          </div>
        </div>
        <div className="tr-mapping__preview">
          <div className="tr-mapping__previewhead">
            <MessagesSquare size={14} aria-hidden />
            <span>Row {ds.preview.length ? idx + 1 : 0} of {ds.preview.length} as the trainer sees it</span>
            <IconButton label="Previous row" size="sm" disabled={idx === 0} onClick={() => setIdx((i) => i - 1)}><ChevronLeft size={14} /></IconButton>
            <IconButton label="Next row" size="sm" disabled={idx >= ds.preview.length - 1} onClick={() => setIdx((i) => i + 1)}><ChevronRight size={14} /></IconButton>
          </div>
          <ChatPreview turns={previewTurns(ds.preview[idx], format, mapping)} />
        </div>
      </div>
    </section>
  );
}

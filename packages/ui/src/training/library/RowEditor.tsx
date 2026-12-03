/** The row editor of a text dataset: the format's fields as editable cells, 50 rows a page, saved as one edit. */
import { useEffect, useMemo, useState, type CSSProperties } from 'react';
import clsx from 'clsx';
import { AlertTriangle, ChevronLeft, ChevronRight, Plus, RefreshCw, Save, ThumbsDown, ThumbsUp, Trash2, X } from 'lucide-react';
import type { Dataset, DatasetFormat } from '@moonpie/shared';
import { Button, Callout, Checkbox, IconButton, Select, Spinner, Textarea } from '../../components/core';
import { SectionHeader } from '../../visual/SectionHeader';
import { FORMAT_FIELDS, type DatasetRowsPage } from '../model';
import type { LibCtx } from './common';
import { columnOf, emptyRow, errText, isConflict, libOf, readTurns, rowProblem, rowsEdit, usableNote, writeTurns, type ChatTurn } from './lib';

export const ROW_PAGE = 50;
const ROLES = ['system', 'user', 'assistant', 'tool'];

export function RowEditor({ ds, ctx, initial }: { ds: Dataset; ctx: LibCtx; initial?: DatasetRowsPage }) {
  const { lib } = ctx;
  const format = ds.format;
  const mapping = ds.mapping ?? {};
  const [offset, setOffset] = useState(0);
  const [page, setPage] = useState<DatasetRowsPage | null>(initial ?? null);
  const [loading, setLoading] = useState(false);
  const [edited, setEdited] = useState<Map<number, Record<string, unknown>>>(new Map());
  const [deleted, setDeleted] = useState<Set<number>>(new Set());
  const [appended, setAppended] = useState<Record<string, unknown>[]>([]);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [snapshot, setSnapshot] = useState(false);
  const [saving, setSaving] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [reload, setReload] = useState(0);
  const version = libOf(ds).version;

  useEffect(() => {
    if (!lib || ds.state !== 'ready') return;
    let live = true;
    setLoading(true);
    lib.rawRows(ds.id, offset, ROW_PAGE).then((p) => live && setPage(p), (e: unknown) => live && ctx.onError(errText(e))).finally(() => live && setLoading(false));
    return () => { live = false; };
  }, [lib, ds.id, ds.state, offset, reload]); // eslint-disable-line react-hooks/exhaustive-deps

  const dirty = edited.size > 0 || deleted.size > 0 || appended.length > 0;
  const rowAt = (i: number): Record<string, unknown> | undefined => edited.get(i) ?? page?.rows[i - (page?.offset ?? 0)];
  const setRow = (i: number, row: Record<string, unknown>) => setEdited((m) => new Map(m).set(i, row));
  const indices = useMemo(() => (page ? page.rows.map((_r, k) => page.offset + k) : []), [page]);
  const total = page?.total ?? ds.rows;

  const discard = () => {
    setEdited(new Map());
    setDeleted(new Set());
    setAppended([]);
    setSelected(new Set());
    setConflict(false);
  };
  const save = async (force = false) => {
    if (!lib) return;
    setSaving(true);
    try {
      const base = force ? (await ctx.host!.datasets.get(ds.id)).library?.version : version;
      const next = await lib.editRows(ds.id, rowsEdit(edited, deleted, appended, { snapshot, ...(base ? { base_version: base } : {}) }));
      ctx.onChanged(next);
      discard();
      setReload((n) => n + 1);
    } catch (e) {
      if (isConflict(e)) {
        setConflict(true);
        if (ctx.host) ctx.host.datasets.get(ds.id).then(ctx.onChanged, () => {});
      } else ctx.onError(errText(e));
    } finally {
      setSaving(false);
    }
  };
  const toggleDelete = () => {
    setDeleted((d) => {
      const n = new Set(d);
      const all = [...selected].every((i) => n.has(i));
      for (const i of selected) if (all) n.delete(i); else n.add(i);
      return n;
    });
    setSelected(new Set());
  };
  const allOnPage = indices.length > 0 && indices.every((i) => selected.has(i));

  return (
    <section className="tr-card" data-testid="ds-row-editor">
      <SectionHeader
        icon={Save}
        tone="ice"
        size="sm"
        as="h4"
        title="Rows"
        subtitle={page ? `${total ? page.offset + 1 : 0}–${Math.min(total, page.offset + page.rows.length)} of ${total.toLocaleString('en-US')}` : undefined}
        actions={
          <div className="tr-row">
            {loading && <Spinner size={14} />}
            <IconButton label="Previous page" size="sm" disabled={offset === 0} onClick={() => setOffset((o) => Math.max(0, o - ROW_PAGE))}><ChevronLeft size={15} /></IconButton>
            <IconButton label="Next page" size="sm" disabled={!page || offset + ROW_PAGE >= total} onClick={() => setOffset((o) => o + ROW_PAGE)}><ChevronRight size={15} /></IconButton>
          </div>
        }
      />
      {conflict && (
        <Callout tone="warn" title="This dataset changed since you opened it" action={<div className="tr-row"><Button size="sm" icon={<RefreshCw size={14} />} onClick={() => { discard(); setReload((n) => n + 1); }}>Reload</Button><Button size="sm" variant="ghost" onClick={() => void save(true)}>Save anyway</Button></div>}>
          Someone (or a tool) saved a newer version. Reload to see it (your unsaved edits are dropped), or save anyway to write your edits over it.
        </Callout>
      )}
      <div className="tr-row tr-lib-toolbar">
        <Checkbox checked={allOnPage} onChange={(v) => setSelected(v ? new Set(indices) : new Set())} label="Select page" />
        <Button size="sm" variant="ghost" icon={<Trash2 size={14} />} disabled={selected.size === 0} onClick={toggleDelete}>
          {selected.size && [...selected].every((i) => deleted.has(i)) ? 'Keep' : 'Delete'} {selected.size || ''}
        </Button>
        <Button size="sm" icon={<Plus size={14} />} onClick={() => setAppended((a) => [...a, emptyRow(format, mapping)])} data-testid="ds-row-add">Add row</Button>
        <span className="tr-grow" />
        <Checkbox checked={snapshot} onChange={setSnapshot} label="Snapshot before saving" />
        {dirty && <Button size="sm" variant="ghost" onClick={discard}>Discard</Button>}
        <Button size="sm" variant="primary" icon={<Save size={14} />} disabled={!dirty || !lib} loading={saving} onClick={() => void save()} data-testid="ds-row-save">
          Save{dirty ? ` (${edited.size + deleted.size + appended.length})` : ''}
        </Button>
      </div>
      {ds.state !== 'ready' ? (
        <p className="tr-muted">Rows can be edited when the dataset is ready.</p>
      ) : (
        <ol className="tr-lib-rows">
          {indices.map((i) => {
            const row = rowAt(i);
            if (!row) return null;
            const isEdited = edited.has(i);
            const note = isEdited ? rowProblem(format, mapping, row) : usableNote(row) ?? rowProblem(format, mapping, row);
            return (
              <li key={i} className={clsx('tr-lib-rowcard', deleted.has(i) && 'is-deleted', isEdited && 'is-edited', selected.has(i) && 'is-selected')} data-testid={`ds-row-${i}`}>
                <div className="tr-lib-rowcard__side">
                  <Checkbox checked={selected.has(i)} onChange={(v) => setSelected((s) => { const n = new Set(s); if (v) n.add(i); else n.delete(i); return n; })} aria-label={`Select row ${i + 1}`} />
                  <span className="tr-table__n">{i + 1}</span>
                </div>
                <RowFields format={format} mapping={mapping} row={row} onChange={(r) => setRow(i, r)} disabled={deleted.has(i)} label={`Row ${i + 1}`} />
                {note && <p className="tr-lib-rowcard__warn"><AlertTriangle size={12} aria-hidden /> {note}</p>}
              </li>
            );
          })}
          {appended.map((row, k) => (
            <li key={`new${k}`} className="tr-lib-rowcard is-new" data-testid={`ds-row-new-${k}`}>
              <div className="tr-lib-rowcard__side">
                <IconButton label="Remove this new row" size="sm" onClick={() => setAppended((a) => a.filter((_x, j) => j !== k))}><X size={14} /></IconButton>
                <span className="tr-table__n">new</span>
              </div>
              <RowFields format={format} mapping={mapping} row={row} onChange={(r) => setAppended((a) => a.map((x, j) => (j === k ? r : x)))} label={`New row ${k + 1}`} />
              {rowProblem(format, mapping, row) && <p className="tr-lib-rowcard__warn"><AlertTriangle size={12} aria-hidden /> {rowProblem(format, mapping, row)}</p>}
            </li>
          ))}
          {indices.length === 0 && appended.length === 0 && <p className="tr-muted">{loading ? 'Loading rows…' : 'No rows yet. Add one, or import a table or chats.'}</p>}
        </ol>
      )}
    </section>
  );
}

/** One row's cells for the format; edits keep the row's other columns. */
export function RowFields({ format, mapping, row, onChange, disabled, label }: { format: DatasetFormat; mapping: Record<string, string>; row: Record<string, unknown>; onChange: (row: Record<string, unknown>) => void; disabled?: boolean; label: string }) {
  const fields = FORMAT_FIELDS[format];
  return (
    <div className={clsx('tr-lib-rowcard__cells', `is-${format}`)} style={{ '--tr-lib-cols': fields.length } as CSSProperties}>
      {fields.map((f) => {
        const col = columnOf(mapping, f.field);
        const v = row[col];
        const set = (nv: unknown) => onChange({ ...row, [col]: nv });
        if (f.field === 'messages') {
          const { turns, style } = readTurns(v);
          return <TurnsEditor key={f.field} turns={turns} onChange={(t) => set(writeTurns(t, style))} disabled={disabled} label={label} />;
        }
        if (f.field === 'label') {
          const good = v === true || v === 'true' || v === 1;
          return (
            <div key={f.field} className="tr-lib-cell tr-lib-cell--label">
              <span className="tr-lib-cell__name">{f.label}</span>
              <div className="tr-row" role="group" aria-label={`${label}: good or bad`}>
                <Button size="sm" variant={good ? 'primary' : 'ghost'} aria-pressed={good} icon={<ThumbsUp size={13} />} disabled={disabled} onClick={() => set(true)}>Good</Button>
                <Button size="sm" variant={!good ? 'danger' : 'ghost'} aria-pressed={!good} icon={<ThumbsDown size={13} />} disabled={disabled} onClick={() => set(false)}>Bad</Button>
              </div>
            </div>
          );
        }
        const text = v == null ? '' : typeof v === 'string' ? v : JSON.stringify(v);
        return (
          <label key={f.field} className="tr-lib-cell">
            <span className="tr-lib-cell__name">{f.label}{!f.required && <span className="tr-muted"> (optional)</span>}</span>
            <Textarea rows={Math.min(8, Math.max(2, Math.ceil(text.length / 70)))} value={text} disabled={disabled} onChange={(e) => set(e.target.value)} aria-label={`${label}: ${f.label}`} />
          </label>
        );
      })}
    </div>
  );
}

export function TurnsEditor({ turns, onChange, disabled, label }: { turns: ChatTurn[]; onChange: (t: ChatTurn[]) => void; disabled?: boolean; label: string }) {
  const set = (i: number, p: Partial<ChatTurn>) => onChange(turns.map((t, j) => (j === i ? { ...t, ...p } : t)));
  const nextRole = turns.length && turns[turns.length - 1]!.role === 'user' ? 'assistant' : 'user';
  return (
    <div className="tr-lib-turns" role="group" aria-label={`${label}: messages`}>
      {turns.map((t, i) => (
        <div key={i} className={`tr-lib-turn tr-lib-turn--${t.role}`}>
          <Select size="sm" value={ROLES.includes(t.role) ? t.role : 'user'} onChange={(r) => set(i, { role: r })} options={ROLES} aria-label={`Message ${i + 1} role`} disabled={disabled} />
          <Textarea rows={Math.min(8, Math.max(1, Math.ceil(t.content.length / 80)))} value={t.content} onChange={(e) => set(i, { content: e.target.value })} aria-label={`Message ${i + 1}`} disabled={disabled} />
          <IconButton label={`Remove message ${i + 1}`} size="sm" disabled={disabled} onClick={() => onChange(turns.filter((_x, j) => j !== i))}><X size={13} /></IconButton>
        </div>
      ))}
      <Button size="sm" variant="ghost" icon={<Plus size={13} />} disabled={disabled} onClick={() => onChange([...turns, { role: nextRole, content: '' }])}>Add a {nextRole} turn</Button>
    </div>
  );
}

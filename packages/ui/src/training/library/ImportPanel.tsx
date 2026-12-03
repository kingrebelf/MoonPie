/** Add rows to a text dataset: paste or load a table (CSV, TSV, JSON, JSONL, Q/A text), or turn chats into rows. */
import { useEffect, useMemo, useRef, useState } from 'react';
import { ClipboardPaste, FileUp, MessagesSquare, Plus } from 'lucide-react';
import { DATASET_PARSE_KINDS, type Dataset, type DatasetParseResult } from '@moonpie/shared';
import { Badge, Button, Callout, Checkbox, Field, Select, Spinner, Switch, Textarea } from '../../components/core';
import { formatRelativeTime } from '../../lib/format';
import { SectionHeader } from '../../visual/SectionHeader';
import type { ChatSummary } from '../library-host';
import { FORMAT_FIELDS, guessMapping } from '../model';
import { NumberInput } from '../parts';
import { useBusy, type LibCtx } from './common';
import { applyImportMapping, errText, isConflict, libOf, rowProblem } from './lib';

const KIND_LABEL: Record<(typeof DATASET_PARSE_KINDS)[number], string> = {
  auto: 'Guess', jsonl: 'JSON lines', json: 'JSON', csv: 'CSV', tsv: 'TSV (tabs)', qa: 'Q: / A: text', text: 'Plain text (one row per paragraph)',
};
const MAX_TEXT = 20 * 1024 * 1024;

export function ImportPanel({ ds, ctx }: { ds: Dataset; ctx: LibCtx }) {
  const [text, setText] = useState('');
  const [kind, setKind] = useState<(typeof DATASET_PARSE_KINDS)[number]>('auto');
  const [header, setHeader] = useState(true);
  const [parsed, setParsed] = useState<DatasetParseResult | null>(null);
  const [pick, setPick] = useState<Record<string, string>>({});
  const [snapshot, setSnapshot] = useState(true);
  const [done, setDone] = useState<string | null>(null);
  const file = useRef<HTMLInputElement>(null);
  const { busy, run } = useBusy(ctx.onError);
  const format = ds.format;

  const parse = () => void run('parse', async () => {
    if (!ctx.lib) return;
    const r = await ctx.lib.parse({ text, kind, format, header });
    setParsed(r);
    setPick(guessMapping(r.columns, format));
    setDone(null);
  });
  const loadFile = async (f: File) => {
    if (f.size > MAX_TEXT) return ctx.onError('That file is larger than 20 MB: upload it as a new dataset instead.');
    setText(await f.text());
    const ext = f.name.toLowerCase().split('.').pop() ?? '';
    if ((DATASET_PARSE_KINDS as readonly string[]).includes(ext)) setKind(ext as typeof kind);
    setParsed(null);
  };
  const rows = useMemo(() => (parsed ? applyImportMapping(parsed.rows, format, pick, ds.mapping) : []), [parsed, pick, format, ds.mapping]);
  const usable = rows.filter((r) => !rowProblem(format, ds.mapping, r)).length;
  const append = () => void run('append', async () => {
    if (!ctx.lib) return;
    try {
      const next = await ctx.lib.editRows(ds.id, { append: rows, snapshot, base_version: libOf(ds).version });
      ctx.onChanged(next);
      setDone(`${rows.length.toLocaleString('en-US')} rows added.`);
      setParsed(null);
      setText('');
    } catch (e) {
      if (isConflict(e)) {
        // Appending does not depend on what changed: send it again on the new version.
        const fresh = await ctx.host!.datasets.get(ds.id);
        const next = await ctx.lib.editRows(ds.id, { append: rows, snapshot, ...(fresh.library?.version ? { base_version: fresh.library.version } : {}) });
        ctx.onChanged(next);
        setDone(`${rows.length.toLocaleString('en-US')} rows added.`);
        setParsed(null);
      } else throw e;
    }
  });

  return (
    <section className="tr-card" data-testid="ds-import">
      <SectionHeader icon={ClipboardPaste} tone="ice" size="sm" as="h4" title="Import rows" subtitle="Paste a table or load a file; check which column holds each part; then add the rows to the end." />
      {done && <Callout tone="ok">{done}</Callout>}
      <Textarea rows={8} value={text} onChange={(e) => { setText(e.target.value); setParsed(null); }} placeholder={'question,answer\n"Where is my order?","Send me the order number and I will look."\n\nor JSON lines, or\nQ: ...\nA: ...'} aria-label="Pasted rows" className="tr-mono" />
      <div className="tr-row">
        <Button size="sm" icon={<FileUp size={14} />} onClick={() => file.current?.click()}>Load a file</Button>
        <input ref={file} type="file" hidden accept=".csv,.tsv,.json,.jsonl,.txt,.md" onChange={(e) => { const f = e.target.files?.[0]; if (f) void loadFile(f); e.target.value = ''; }} />
        <Select value={kind} onChange={(v) => setKind(v as typeof kind)} options={DATASET_PARSE_KINDS.map((k) => ({ value: k, label: KIND_LABEL[k] }))} aria-label="What the text is" size="sm" />
        {(kind === 'csv' || kind === 'tsv' || kind === 'auto') && <Checkbox checked={header} onChange={setHeader} label="First line names the columns" />}
        <Button size="sm" variant="primary" disabled={!text.trim() || !ctx.lib} loading={busy === 'parse'} onClick={parse} data-testid="ds-import-parse">Read it</Button>
      </div>
      {parsed && (
        <>
          <div className="tr-row">
            <Badge size="sm">{parsed.kind}</Badge>
            <span className="tr-muted">{parsed.rows.length.toLocaleString('en-US')} rows · {parsed.columns.length} columns · {usable.toLocaleString('en-US')} usable after the mapping</span>
          </div>
          {parsed.warnings.length > 0 && <Callout tone="warn"><ul className="tr-plain">{parsed.warnings.slice(0, 6).map((w) => <li key={w}>{w}</li>)}</ul></Callout>}
          <div className="tr-formgrid">
            {FORMAT_FIELDS[format].map((f) => (
              <Field key={f.field} label={f.label} optional={!f.required}>
                <Select
                  value={pick[f.field] ?? ''}
                  onChange={(v) => setPick((m) => { const n = { ...m }; if (v) n[f.field] = v; else delete n[f.field]; return n; })}
                  options={[{ value: '', label: f.required ? 'Pick a column…' : '(none)' }, ...parsed.columns.map((c) => ({ value: c, label: c }))]}
                  aria-label={`Column for ${f.label}`}
                />
              </Field>
            ))}
          </div>
          <div className="tr-tablewrap">
            <table className="tr-table" data-testid="ds-import-preview">
              <thead><tr><th scope="col">#</th>{FORMAT_FIELDS[format].map((f) => <th key={f.field} scope="col">{f.label}</th>)}<th scope="col"><span className="mp-sr-only">Problem</span></th></tr></thead>
              <tbody>
                {parsed.rows.slice(0, 10).map((r, i) => {
                  const mapped = rows[i] ?? {};
                  const problem = rowProblem(format, ds.mapping, mapped);
                  return (
                    <tr key={i}>
                      <td className="tr-table__n">{i + 1}</td>
                      {FORMAT_FIELDS[format].map((f) => {
                        const v = pick[f.field] ? r[pick[f.field]!] : undefined;
                        const s = v == null ? '' : typeof v === 'string' ? v : JSON.stringify(v);
                        return <td key={f.field}><span className="tr-cell">{s.length > 200 ? `${s.slice(0, 200)}…` : s}</span></td>;
                      })}
                      <td>{problem && <span className="tr-problem">{problem}</span>}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <div className="tr-row">
            <Checkbox checked={snapshot} onChange={setSnapshot} label="Snapshot before adding" />
            <Button variant="primary" icon={<Plus size={15} />} disabled={!rows.length || !ctx.lib || ds.state !== 'ready'} loading={busy === 'append'} onClick={append} data-testid="ds-import-append">
              Append {rows.length.toLocaleString('en-US')} rows
            </Button>
          </div>
        </>
      )}
    </section>
  );
}

export function FromChatsPanel({ ds, ctx, initial }: { ds: Dataset; ctx: LibCtx; initial?: ChatSummary[] }) {
  const [chats, setChats] = useState<ChatSummary[] | null>(initial ?? null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [includeSystem, setIncludeSystem] = useState(true);
  const [lastTurns, setLastTurns] = useState(0);
  const [done, setDone] = useState<string | null>(null);
  const { busy, run } = useBusy(ctx.onError);
  const can = Boolean(ctx.lib?.chats);
  useEffect(() => {
    if (!ctx.lib?.chats) return;
    let live = true;
    ctx.lib.chats().then((c) => live && setChats(c), (e: unknown) => live && ctx.onError(errText(e)));
    return () => { live = false; };
  }, [ctx.lib]); // eslint-disable-line react-hooks/exhaustive-deps
  const add = () => void run('add', async () => {
    if (!ctx.lib) return;
    const before = ds.rows;
    const next = await ctx.lib.fromChats(ds.id, { conversations: [...picked], include_system: includeSystem, last_turns: lastTurns });
    ctx.onChanged(next);
    setDone(`${Math.max(0, next.rows - before).toLocaleString('en-US')} rows added from ${picked.size} chat${picked.size === 1 ? '' : 's'}.`);
    setPicked(new Set());
  });
  return (
    <section className="tr-card" data-testid="ds-from-chats">
      <SectionHeader icon={MessagesSquare} tone="orchid" size="sm" as="h4" title="From your chats" subtitle="Turn Moon-Pie conversations into chat rows: good answers you got (or fixed) become examples." />
      {ds.format !== 'chat' && <Callout tone="info">Chats become chat rows; this dataset is in another format, so the server converts them as best it can.</Callout>}
      {done && <Callout tone="ok">{done}</Callout>}
      {!can ? (
        <p className="tr-muted">This app cannot list chats.</p>
      ) : chats == null ? (
        <Spinner size={16} />
      ) : chats.length === 0 ? (
        <p className="tr-muted">No saved chats yet.</p>
      ) : (
        <>
          <div className="tr-row">
            <Checkbox checked={picked.size === chats.length} onChange={(v) => setPicked(v ? new Set(chats.map((c) => c.id)) : new Set())} label={`All ${chats.length}`} />
            <Switch checked={includeSystem} onChange={setIncludeSystem} label="Keep the system prompt" />
            <span className="tr-muted">Last</span>
            <span className="tr-lib-narrow"><NumberInput label="Last exchanges (0: all)" value={lastTurns} min={0} max={200} onChange={(v) => setLastTurns(Math.round(v))} /></span>
            <span className="tr-muted">exchanges (0: all)</span>
          </div>
          <ul className="tr-lib-list tr-lib-scroll">
            {chats.map((c) => (
              <li key={c.id} className="tr-lib-listrow">
                <Checkbox checked={picked.has(c.id)} onChange={(v) => setPicked((s) => { const n = new Set(s); if (v) n.add(c.id); else n.delete(c.id); return n; })} label={<span className="mp-truncate">{c.title || 'Untitled chat'}</span>} />
                <span className="tr-grow" />
                <span className="tr-muted">{c.messages} messages · {formatRelativeTime(c.updated_at)}</span>
              </li>
            ))}
          </ul>
          <div className="tr-row">
            <Button variant="primary" icon={<Plus size={15} />} disabled={!picked.size || ds.state !== 'ready'} loading={busy === 'add'} onClick={add} data-testid="ds-from-chats-add">Add {picked.size || ''} chat{picked.size === 1 ? '' : 's'}</Button>
          </div>
        </>
      )}
    </section>
  );
}

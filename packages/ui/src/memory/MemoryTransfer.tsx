/**
 * Memory import and export, shared by the web Memory page and the desktop Memory screen (docs/MEMORY-IMPORT-EXPORT.md).
 * Each host passes a `MemoryTransferHost`: the web app calls the server, the desktop app its own IPC.
 *
 * Imported text is shown as plain text (never rendered as Markdown or HTML) and nothing is saved before the user
 * picks what to keep.
 */
import { useEffect, useMemo, useRef, useState, type DragEvent } from 'react';
import clsx from 'clsx';
import { AlertTriangle, ClipboardCopy, Copy, FileJson, FileText, FileUp, Sparkles, Upload } from 'lucide-react';
import {
  AGENT_MEMORY_TYPES, MEMORY_EXPORT_PROMPT, MEMORY_IMPORT_FORMATS, MEMORY_IMPORT_FORMAT_LABELS, MEMORY_IMPORT_LIMITS,
  type AgentMemoryType, type MemoryCandidate, type MemoryImportConflict, type MemoryImportFormat, type MemoryImportPreview, type MemoryImportPreviewRequest,
  type MemoryImportResult, type PortableMemory,
} from '@moonpie/shared';
import { Badge, Button, Callout, Checkbox, Field, Segmented, Select, Textarea } from '../components/core';
import { Dialog } from '../components/overlays';
import { formatBytes } from '../lib/format';
import { copyText } from '../lib/clipboard';
import { MEMORY_IMPORT_MAX_FILE_BYTES, parseFileLocally } from './import-parse';
import './memory-transfer.css';

export interface MemoryTransferHost {
  /** Read an import into a preview; nothing is saved. */
  preview(input: MemoryImportPreviewRequest): Promise<MemoryImportPreview>;
  /** Let a local LLM split free text into memories (a preview). Absent where there is none. */
  extract?(text: string): Promise<MemoryImportPreview>;
  /** Save the chosen memories. */
  commit(items: PortableMemory[], onConflict: MemoryImportConflict): Promise<MemoryImportResult>;
  /** The export as text: Moon-Pie JSON or Markdown. */
  exportText(format: 'json' | 'markdown'): Promise<string>;
  /** Hand a file to the user (a browser download). Used with `exportText` when there is no `download`. */
  save?(filename: string, text: string, mime: string): void | Promise<void>;
  /** Export and save in one step (the desktop app's save dialog). False: the user cancelled. */
  download?(format: 'json' | 'markdown'): Promise<boolean>;
  /** Characters `preview` takes as text; a bigger file is read here and sent as items. Default the server limit. */
  maxText?: number;
}

/** Labels of the memory types, for people. */
export const MEMORY_TYPE_LABELS: Record<AgentMemoryType, string> = { user: 'About you', feedback: 'How you like answers', project: 'Project', reference: 'Reference' };

const DUP_WORDS: Record<NonNullable<MemoryCandidate['flags']['duplicate']>['kind'], string> = {
  same: 'Already saved',
  similar: 'Like a saved one',
  name: 'Name in use',
  repeat: 'Repeats an item above',
};

const ACCEPT = '.json,.md,.markdown,.txt,application/json,text/plain,text/markdown';

function message(e: unknown): string {
  return e instanceof Error && e.message ? e.message : String(e);
}

/* ------------------------------------------------------------------ export */

export interface MemoryExportButtonsProps {
  host: MemoryTransferHost;
  /** How many memories there are (the buttons are off at 0). */
  count: number;
  onError(message: string): void;
  onDone?(format: 'json' | 'markdown'): void;
  size?: 'sm' | 'md';
}

/** Two buttons: download every memory as Moon-Pie JSON (to import elsewhere) or Markdown (to read). */
export function MemoryExportButtons({ host, count, onError, onDone, size = 'sm' }: MemoryExportButtonsProps) {
  const [busy, setBusy] = useState<'json' | 'markdown' | null>(null);
  const go = async (format: 'json' | 'markdown') => {
    setBusy(format);
    try {
      if (host.download) {
        if (await host.download(format)) onDone?.(format);
        return;
      }
      const text = await host.exportText(format);
      const day = new Date().toISOString().slice(0, 10);
      await host.save?.(`moonpie-memories-${day}.${format === 'json' ? 'json' : 'md'}`, text, format === 'json' ? 'application/json' : 'text/markdown');
      onDone?.(format);
    } catch (e) {
      onError(message(e));
    } finally {
      setBusy(null);
    }
  };
  return (
    <>
      <Button size={size} icon={<FileJson size={15} />} disabled={!count || busy !== null} loading={busy === 'json'} onClick={() => void go('json')} title="Every memory in Moon-Pie's JSON format, to import into another Moon-Pie">
        Export JSON
      </Button>
      <Button size={size} icon={<FileText size={15} />} disabled={!count || busy !== null} loading={busy === 'markdown'} onClick={() => void go('markdown')} title="Every memory as a Markdown page to read">
        Export Markdown
      </Button>
    </>
  );
}

/* ------------------------------------------------------------------ import */

type Source = 'file' | 'paste' | 'llm';
type FormatChoice = 'auto' | MemoryImportFormat;

export interface MemoryImportDialogProps {
  open: boolean;
  host: MemoryTransferHost;
  onClose(): void;
  /** The import is saved and the person closed its result (Done): reload the list. */
  onDone(result: MemoryImportResult): void;
}

/** "3 added, 1 replaced, 40 skipped" (or "Nothing changed"). */
export function importSummary(r: MemoryImportResult): string {
  return [r.created.length && `${r.created.length} added`, r.replaced.length && `${r.replaced.length} replaced`, r.skipped.length && `${r.skipped.length} skipped`].filter(Boolean).join(', ') || 'Nothing changed';
}

/** The result as plain text, for "Copy list". */
export function importResultText(r: MemoryImportResult): string {
  return [
    ...r.created.map((n) => `Added: ${n}`),
    ...r.replaced.map((n) => `Replaced: ${n}`),
    ...r.skipped.map((s) => `Skipped: ${s.name} (${s.reason})`),
  ].join('\n');
}

/** The last step of an import: what was saved, and every memory that was not, with the reason. */
export function MemoryImportResultView({ result }: { result: MemoryImportResult }) {
  const [copied, setCopied] = useState(false);
  const total = result.created.length + result.replaced.length + result.skipped.length;
  return (
    <div className="mt-result" data-testid="memory-import-result">
      {result.skipped.length > 0 ? (
        <Callout tone="warn" icon={<AlertTriangle size={16} />} title={`${result.skipped.length} of ${total} not imported`}>
          {importSummary(result)}. The skipped ones are listed with the reason.
        </Callout>
      ) : (
        <Callout tone="ok" title="Imported">{importSummary(result)}.</Callout>
      )}
      {total > 0 && (
        <>
          <ul className="mt-list mt-result__list">
            {result.created.map((n) => <li key={`c:${n}`}><Badge size="sm" tone="ok">added</Badge> {n}</li>)}
            {result.replaced.map((n) => <li key={`r:${n}`}><Badge size="sm" tone="info">replaced</Badge> {n}</li>)}
            {result.skipped.map((s, i) => <li key={`s:${i}:${s.name}`}><Badge size="sm" tone="warn">skipped</Badge> {s.name}: <span className="mt-date">{s.reason}</span></li>)}
          </ul>
          <Button size="sm" variant="ghost" icon={<Copy size={14} />} onClick={() => void copyText(importResultText(result)).then((ok) => { if (ok) { setCopied(true); setTimeout(() => setCopied(false), 1800); } })}>
            {copied ? 'Copied' : 'Copy list'}
          </Button>
        </>
      )}
    </div>
  );
}

interface Row extends MemoryCandidate {
  checked: boolean;
}

/** Where to find each export, for the help list. */
const HOW_TO: { title: string; text: string }[] = [
  { title: 'ChatGPT', text: 'Settings → Personalization → Manage memories: select the list and paste it here. Or Settings → Data controls → Export data and choose conversations.json from the zip: memory updates and custom instructions are read from it.' },
  { title: 'Claude', text: 'Settings → memory: copy what Claude remembers and paste it. Or Settings → Privacy → Export data and choose memories.json from the zip.' },
  { title: 'Gemini and others', text: 'Copy the prompt below into the other assistant and paste its answer here.' },
  { title: 'Moon-Pie', text: 'The JSON or Markdown export of another Moon-Pie server or the desktop app.' },
];

export function MemoryImportDialog({ open, host, onClose, onDone }: MemoryImportDialogProps) {
  const [source, setSource] = useState<Source>('file');
  const [format, setFormat] = useState<FormatChoice>('auto');
  const [text, setText] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [over, setOver] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<MemoryImportPreview | null>(null);
  const [rows, setRows] = useState<Row[]>([]);
  const [conflict, setConflict] = useState<MemoryImportConflict>('rename');
  const [copied, setCopied] = useState(false);
  const [stage, setStage] = useState<string | null>(null);
  const [result, setResult] = useState<MemoryImportResult | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const maxText = host.maxText ?? MEMORY_IMPORT_LIMITS.text;

  useEffect(() => {
    if (!open) return;
    setSource('file');
    setFormat('auto');
    setText('');
    setFile(null);
    setError(null);
    setPreview(null);
    setRows([]);
    setConflict('rename');
    setResult(null);
    setStage(null);
  }, [open]);

  const formatOptions = useMemo(
    () => [{ value: 'auto' as FormatChoice, label: 'Find out from the content' }, ...MEMORY_IMPORT_FORMATS.filter((f) => f !== 'llm').map((f) => ({ value: f as FormatChoice, label: MEMORY_IMPORT_FORMAT_LABELS[f] }))],
    [],
  );

  const show = (p: MemoryImportPreview) => {
    setPreview(p);
    setRows(p.candidates.map((c) => ({ ...c, checked: c.keep })));
  };

  const read = async () => {
    setBusy(true);
    setError(null);
    try {
      const forced = format === 'auto' ? {} : { format };
      if (source === 'llm') {
        if (!host.extract) throw new Error('There is no language model to split the text here.');
        show(await host.extract(text.slice(0, MEMORY_IMPORT_LIMITS.extract)));
      } else if (source === 'paste') {
        show(await host.preview({ text, ...forced }));
      } else if (file) {
        if (file.size > MEMORY_IMPORT_MAX_FILE_BYTES) throw new Error(`${file.name} is ${formatBytes(file.size)}; at most ${formatBytes(MEMORY_IMPORT_MAX_FILE_BYTES)} can be read here. For a ChatGPT export, choose conversations.json from the zip, not the whole zip.`);
        if (file.size <= maxText) {
          show(await host.preview({ text: await file.text(), filename: file.name, ...forced }));
        } else {
          // Too big to send (a ChatGPT conversations.json can be hundreds of MB): read it here, off the main thread
          // where the page allows a worker, and send what it holds.
          const parsed = await parseFileLocally(file, { filename: file.name, ...forced }, (s) => setStage(s === 'reading' ? `Reading ${file.name}…` : 'Finding the memories in it…'));
          setStage(null);
          show(await host.preview({ items: parsed.items, format: parsed.format, warnings: [`${file.name} (${formatBytes(file.size)}) was read in this window.`, ...parsed.warnings].slice(0, 50) }));
        }
      }
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
      setStage(null);
    }
  };

  const chosen = rows.filter((r) => r.checked);
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      const items: PortableMemory[] = chosen.map((r) => ({
        name: r.name.trim() || 'Imported memory',
        description: r.description,
        type: r.type,
        content: r.content.trim(),
        ...(r.updated ? { updated: r.updated } : {}),
      }));
      // The dialog stays open on the result: what was added, replaced and skipped, with each reason.
      setResult(await host.commit(items.filter((i) => i.content), conflict));
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  };

  const edit = (index: number, patch: Partial<Row>) => setRows((rs) => rs.map((r) => (r.index === index ? { ...r, ...patch } : r)));
  const tick = (which: 'all' | 'none' | 'new') => setRows((rs) => rs.map((r) => ({ ...r, checked: which === 'all' ? true : which === 'none' ? false : r.keep })));

  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setOver(false);
    const f = e.dataTransfer.files[0];
    if (f) setFile(f);
  };

  const copyPrompt = async () => {
    if (await copyText(MEMORY_EXPORT_PROMPT)) {
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } else {
      setError('The clipboard is not available here: select the prompt and copy it.');
    }
  };

  const canRead = !busy && (source === 'file' ? !!file : text.trim().length > 0);
  const overLimit = preview ? chosen.length > preview.room && conflict !== 'replace' : false;

  const finish = () => {
    if (result) onDone(result);
    else onClose();
  };

  const footer = result ? (
    <>
      <span className="mt-grow" />
      <Button variant="primary" onClick={finish} data-testid="memory-import-done">
        Done
      </Button>
    </>
  ) : preview ? (
    <>
      <Button variant="ghost" onClick={() => setPreview(null)} disabled={busy}>
        Back
      </Button>
      <span className="mt-grow" />
      <Button variant="primary" icon={<Upload size={15} />} loading={busy} disabled={!chosen.length} onClick={() => void save()}>
        {chosen.length ? `Import ${chosen.length} ${chosen.length === 1 ? 'memory' : 'memories'}` : 'Import'}
      </Button>
    </>
  ) : (
    <>
      <Button variant="ghost" onClick={onClose}>
        Cancel
      </Button>
      <span className="mt-grow" />
      <Button variant="primary" icon={source === 'llm' ? <Sparkles size={15} /> : undefined} loading={busy} disabled={!canRead} onClick={() => void read()}>
        {source === 'llm' ? 'Split with the LLM' : 'Preview'}
      </Button>
    </>
  );

  return (
    <Dialog
      open={open}
      onClose={busy ? () => undefined : finish}
      title="Import memories"
      description={result ? 'The import is saved.' : preview ? `${preview.label}: ${rows.length} found. Tick the ones to keep; nothing is saved until you import.` : 'From another assistant, another Moon-Pie, or your own notes. You see every memory before anything is saved.'}
      width={preview ? 880 : 640}
      footer={footer}
      className="mt"
    >
      {error && (
        <Callout tone="danger" title="That did not work">
          {error}
        </Callout>
      )}
      {stage && <p className="mt-count" role="status">{stage}</p>}
      {result ? (
        <MemoryImportResultView result={result} />
      ) : !preview ? (
        <div className="mt-source">
          <Segmented<Source>
            value={source}
            onChange={setSource}
            aria-label="Where the memories come from"
            options={[
              { value: 'file', label: 'A file', icon: <FileUp size={14} /> },
              { value: 'paste', label: 'Paste text', icon: <ClipboardCopy size={14} /> },
              ...(host.extract ? [{ value: 'llm' as Source, label: 'Paste, split by the LLM', icon: <Sparkles size={14} /> }] : []),
            ]}
          />
          {source === 'file' && (
            <div
              className={clsx('mt-drop', over && 'mt-drop--over')}
              onDragOver={(e) => {
                e.preventDefault();
                setOver(true);
              }}
              onDragLeave={() => setOver(false)}
              onDrop={onDrop}
            >
              <FileUp size={22} aria-hidden />
              {file ? (
                <span>
                  <strong>{file.name}</strong> · {formatBytes(file.size)}
                </span>
              ) : (
                <span>Drop a .json, .md or .txt file here</span>
              )}
              <Button size="sm" onClick={() => input.current?.click()}>
                {file ? 'Choose another' : 'Choose a file'}
              </Button>
              <input
                ref={input}
                type="file"
                accept={ACCEPT}
                hidden
                onChange={(e) => {
                  setFile(e.target.files?.[0] ?? null);
                  e.target.value = '';
                }}
              />
            </div>
          )}
          {source !== 'file' && (
            <Field
              label={source === 'llm' ? 'What the other assistant says it remembers' : 'Memories, one per line or bullet'}
              hint={
                source === 'llm'
                  ? `Free text, up to ${MEMORY_IMPORT_LIMITS.extract.toLocaleString('en')} characters. The local language model reads it as data and lists the facts and preferences in it; check each one.`
                  : 'Plain text or Markdown. Headings are not memories; they help sort the ones under them.'
              }
            >
              <Textarea rows={9} value={text} onChange={(e) => setText(e.target.value)} placeholder={source === 'llm' ? 'Here is what I remember about you: you live in…' : '- Lives in Montreal\n- Prefers short answers with code examples'} spellCheck={false} />
            </Field>
          )}
          {source !== 'llm' && (
            <Field label="Format" hint="Leave it to find out unless a file is read the wrong way.">
              <Select<FormatChoice> value={format} onChange={setFormat} options={formatOptions} />
            </Field>
          )}
          <details className="mt-help">
            <summary>Where do I get my memories from other assistants?</summary>
            <dl>
              {HOW_TO.map((h) => (
                <div key={h.title}>
                  <dt>{h.title}</dt>
                  <dd>{h.text}</dd>
                </div>
              ))}
            </dl>
            <div className="mt-prompt">
              <code>{MEMORY_EXPORT_PROMPT}</code>
              <Button size="sm" icon={<Copy size={14} />} onClick={() => void copyPrompt()}>
                {copied ? 'Copied' : 'Copy prompt'}
              </Button>
            </div>
          </details>
        </div>
      ) : (
        <div className="mt-review">
          {preview.warnings.length > 0 && (
            <Callout tone="warn" icon={<AlertTriangle size={16} />}>
              <ul className="mt-list">
                {preview.warnings.map((w) => (
                  <li key={w}>{w}</li>
                ))}
              </ul>
            </Callout>
          )}
          <div className="mt-bar">
            <span className="mt-count">
              {chosen.length} of {rows.length} ticked · room for {preview.room}
            </span>
            <Button size="sm" variant="ghost" onClick={() => tick('new')}>
              Suggested
            </Button>
            <Button size="sm" variant="ghost" onClick={() => tick('all')}>
              All
            </Button>
            <Button size="sm" variant="ghost" onClick={() => tick('none')}>
              None
            </Button>
            <span className="mt-grow" />
            <label className="mt-conflict">
              <span>Same name as a saved memory:</span>
              <Select<MemoryImportConflict>
                size="sm"
                value={conflict}
                onChange={setConflict}
                options={[
                  { value: 'rename', label: 'Keep both (rename)' },
                  { value: 'replace', label: 'Replace the saved one' },
                  { value: 'skip', label: 'Skip it' },
                ]}
              />
            </label>
          </div>
          {overLimit && (
            <Callout tone="warn">
              Only {preview.room} more fit. Untick some, or delete saved memories first; the rest would be skipped.
            </Callout>
          )}
          {rows.length === 0 ? (
            <p className="mt-empty">Nothing to import was found. Go back and try another format or the LLM.</p>
          ) : (
            <ol className="mt-rows">
              {rows.map((r) => (
                <li key={r.index} className={clsx('mt-row', !r.checked && 'mt-row--off', r.flags.instruction && 'mt-row--warn')}>
                  <Checkbox checked={r.checked} onChange={(v) => edit(r.index, { checked: v })} aria-label={`Import ${r.name}`} />
                  <div className="mt-row__body">
                    <div className="mt-row__head">
                      <input className="mt-name" value={r.name} maxLength={120} onChange={(e) => edit(r.index, { name: e.target.value })} aria-label="Name" />
                      <Select<AgentMemoryType> size="sm" value={r.type} onChange={(t) => edit(r.index, { type: t })} options={AGENT_MEMORY_TYPES.map((t) => ({ value: t, label: MEMORY_TYPE_LABELS[t] }))} aria-label="Type" />
                    </div>
                    <textarea className="mt-text" value={r.content} rows={Math.min(6, Math.max(1, Math.ceil(r.content.length / 90), r.content.split('\n').length))} onChange={(e) => edit(r.index, { content: e.target.value })} aria-label="Memory text" spellCheck={false} />
                    <div className="mt-flags">
                      {r.flags.duplicate && (
                        <Badge size="sm" tone={r.flags.duplicate.kind === 'name' ? 'info' : 'warn'} title={`"${r.flags.duplicate.of}"`}>
                          {DUP_WORDS[r.flags.duplicate.kind]}: {r.flags.duplicate.of.length > 40 ? r.flags.duplicate.of.slice(0, 40) + '…' : r.flags.duplicate.of}
                        </Badge>
                      )}
                      {r.flags.instruction && (
                        <Badge size="sm" tone="danger" title="Imported text is kept as a note, never followed, but this one reads like an order to an assistant. Keep it only if you wrote it.">
                          Reads like an instruction: {r.flags.instruction}
                        </Badge>
                      )}
                      {r.flags.truncated && (
                        <Badge size="sm" tone="warn">
                          Cut to {MEMORY_IMPORT_LIMITS.itemChars.toLocaleString('en')} characters
                        </Badge>
                      )}
                      {r.updated && <span className="mt-date">{r.updated.slice(0, 10)}</span>}
                    </div>
                  </div>
                </li>
              ))}
            </ol>
          )}
        </div>
      )}
    </Dialog>
  );
}



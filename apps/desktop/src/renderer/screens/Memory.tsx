import { DesktopHelp } from '../components/HelpTip';
import { useEffect, useMemo, useState } from 'react';
import { Bookmark, BookOpenText, Brain, Clock, Eye, FilePlus2, FolderGit2, FolderOpen, Globe2, ListChecks, MessageSquareQuote, Pencil, Plus, RefreshCw, Save, Search, TextSearch, Trash2, Undo2, Upload, UserRound, X } from 'lucide-react';
import { Badge, Button, Callout, Checkbox, ConfirmDialog, EmptyScene, EmptySearch, EmptyState, Field, IconButton, IconTile, Input, Select, Spinner, Switch, Tabs, Textarea, Tooltip, formatRelativeTime, type AccentTone, type IconLike, type Tone } from '@moonpie/ui';
import { Markdown } from '@moonpie/ui/markdown';
import { MemoryExportButtons, MemoryImportDialog, type MemoryTransferHost } from '@moonpie/ui/memory';
import type { EnvSpec, InstructionsDoc, MemoryDoc, MemoryItem, MemoryScopeRef, MemorySearchHit } from '../../shared/types';
import { MemorySyncCard } from './MemorySyncCard';
import { call, errorMessage } from '../lib/ipc';
import { useApp, useSettings } from '../lib/store';
import { PageHeader, envIcon, envLabel, useAsync } from '../components/common';
import { EnvPicker } from '../components/EnvPicker';
import './memory.css';

type MemType = MemoryItem['type'];
const TYPES: { id: MemType; label: string; tone: Tone; accent: AccentTone; icon: IconLike; blurb: string }[] = [
  { id: 'user', label: 'User', tone: 'accent', accent: 'violet', icon: UserRound, blurb: 'Who you are and how you like to work' },
  { id: 'feedback', label: 'Feedback', tone: 'gold', accent: 'gold', icon: MessageSquareQuote, blurb: 'Corrections the agent should not need twice' },
  { id: 'project', label: 'Project', tone: 'ok', accent: 'mint', icon: FolderGit2, blurb: 'Facts about a codebase: commands, layout, decisions' },
  { id: 'reference', label: 'Reference', tone: 'info', accent: 'ice', icon: Bookmark, blurb: 'Where to look things up' },
];
const typeMeta = (t: string) => TYPES.find((x) => x.id === t) ?? TYPES[2]!;

const STARTER = `# Project instructions

Moon-Pie reads this file at the start of every session in this folder.

## What this project is

One or two sentences.

## Commands

- Build: \`...\`
- Test: \`...\`
- Lint: \`...\`

## Conventions

- Code style, naming, where new files go.

## Do not

- Things the agent must never change or run here.
`;

interface Form {
  previousName: string | null;
  name: string;
  description: string;
  type: MemType;
  content: string;
}
const blankForm = (type: MemType): Form => ({ previousName: null, name: '', description: '', type, content: '' });

/* --------------------------------------------------------------- memories */

function Memories({ scope, env, envText }: { scope: 'global' | 'project'; env: EnvSpec | null; envText: string }) {
  const toast = useApp((s) => s.toast);
  const fail = useApp((s) => s.fail);
  const ref: MemoryScopeRef | null = useMemo(() => (scope === 'global' ? { scope: 'global' } : env ? { scope: 'project', env } : null), [scope, env]);
  const refKey = JSON.stringify(ref);
  const list = useAsync(async () => (ref ? call('memory.list', ref) : null), [refKey]);
  const [importing, setImporting] = useState(false);
  /** The shared import and export UI, run against this scope on this computer (docs/MEMORY-IMPORT-EXPORT.md). */
  const transfer: MemoryTransferHost | null = useMemo(
    () =>
      ref && {
        preview: (input) => call('memory.import.preview', { ref, input }),
        commit: (items, onConflict) => call('memory.import.commit', { ref, items, onConflict }),
        exportText: async (format) => (await call('memory.export', { ref, format, save: false })).content,
        download: async (format) => (await call('memory.export', { ref, format, save: true })).path !== null,
      },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [refKey],
  );
  const [query, setQuery] = useState('');
  const [typeFilter, setTypeFilter] = useState<'all' | MemType>('all');
  const [selected, setSelected] = useState<string | null>(null);
  const [doc, setDoc] = useState<MemoryDoc | null>(null);
  const [docError, setDocError] = useState<string | null>(null);
  const [form, setForm] = useState<Form | null>(null);
  const [preview, setPreview] = useState(false);
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState<string | null>(null);
  /** Keyword search results (names, descriptions and bodies, best first); null while the query is too short. */
  const [hits, setHits] = useState<MemorySearchHit[] | null>(null);
  const [searching, setSearching] = useState(false);
  /** Select mode: tick memories, then delete them together. */
  const [selecting, setSelecting] = useState(false);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [bulkConfirm, setBulkConfirm] = useState(false);
  const [bulkBusy, setBulkBusy] = useState(false);

  useEffect(() => {
    setSelected(null);
    setDoc(null);
    setForm(null);
    setPicked(new Set());
    setSelecting(false);
  }, [refKey]);

  // Search the bodies too, not only what the list shows; a short pause so every key press does not search.
  const searchText = query.trim();
  const listVersion = list.data;
  useEffect(() => {
    if (!ref || searchText.length < 2) {
      setHits(null);
      return;
    }
    let live = true;
    setSearching(true);
    const timer = setTimeout(() => {
      call('memory.search', { ref, query: searchText, limit: 200 }).then(
        (res) => live && (setHits(res.hits), setSearching(false)),
        () => live && (setHits(null), setSearching(false)),
      );
    }, 180);
    return () => {
      live = false;
      clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refKey, searchText, listVersion]);

  useEffect(() => {
    if (!ref || !selected) return setDoc(null);
    let live = true;
    setDocError(null);
    call('memory.read', { ref, name: selected }).then(
      (d) => live && (d ? setDoc(d) : setDocError('This memory is no longer there.')),
      (err) => live && setDocError(errorMessage(err)),
    );
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refKey, selected]);

  const items = list.data?.items ?? [];
  const q = query.trim().toLowerCase();
  const visible: (MemoryItem & { hit?: MemorySearchHit })[] = hits
    ? hits.filter((h) => typeFilter === 'all' || h.type === typeFilter).map((h) => ({ ...h, hit: h }))
    : items.filter((m) => (typeFilter === 'all' || m.type === typeFilter) && (!q || `${m.name} ${m.description} ${m.type}`.toLowerCase().includes(q)));
  const topScore = hits?.[0]?.score ?? 1;
  const togglePick = (name: string, on: boolean) =>
    setPicked((prev) => {
      const next = new Set(prev);
      if (on) next.add(name);
      else next.delete(name);
      return next;
    });
  const allShownPicked = visible.length > 0 && visible.every((m) => picked.has(m.name));

  const removeMany = async () => {
    if (!ref || picked.size === 0) return;
    setBulkBusy(true);
    try {
      const res = await call('memory.deleteMany', { ref, names: [...picked] });
      if (res.failed.length) toast('warn', `Deleted ${res.deleted.length}, ${res.failed.length} could not be deleted`, res.failed.map((f) => `${f.name}: ${f.error}`).join('\n'));
      else toast('ok', `Deleted ${res.deleted.length} ${res.deleted.length === 1 ? 'memory' : 'memories'}`);
      if (selected && res.deleted.includes(selected)) setSelected(null);
      setPicked(new Set());
      setSelecting(false);
      list.reload();
    } catch (err) {
      fail(err, 'Could not delete the memories');
    } finally {
      setBulkBusy(false);
    }
  };

  const save = async () => {
    if (!ref || !form) return;
    setSaving(true);
    try {
      const entry = await call('memory.write', { ref, ...(form.previousName && form.previousName !== form.name.trim() ? { previousName: form.previousName } : {}), name: form.name.trim(), description: form.description.trim(), type: form.type, content: form.content });
      toast('ok', form.previousName ? 'Memory saved' : 'Memory created');
      setForm(null);
      setPreview(false);
      setDoc(null);
      setSelected(entry.name);
      list.reload();
    } catch (err) {
      fail(err, 'Could not save the memory');
    } finally {
      setSaving(false);
    }
  };

  const remove = async (name: string) => {
    if (!ref) return;
    try {
      await call('memory.delete', { ref, name });
      toast('ok', 'Memory deleted');
      if (selected === name) setSelected(null);
      setForm(null);
      list.reload();
    } catch (err) {
      fail(err, 'Could not delete the memory');
    }
  };

  if (!ref) {
    return <EmptyState illustration={<EmptySearch />} artWidth={170} title="Choose a workspace" description="Project memory lives inside a folder, an SSH host folder or a server project. Pick one above to see what agents remember there." />;
  }

  const error = list.error ?? list.data?.error;
  const nameClash = form ? items.some((m) => m.name.toLowerCase() === form.name.trim().toLowerCase() && m.name !== form.previousName) : false;

  return (
    <div className="memwrap" data-sync={scope === 'global'}>
    {scope === 'global' && <MemorySyncCard onSynced={list.reload} />}
    {transfer && (
      <MemoryImportDialog
        open={importing}
        host={transfer}
        onClose={() => setImporting(false)}
        onDone={(r) => {
          setImporting(false);
          list.reload();
          const parts = [r.created.length && `${r.created.length} added`, r.replaced.length && `${r.replaced.length} replaced`, r.skipped.length && `${r.skipped.length} skipped`].filter(Boolean).join(', ');
          toast('ok', 'Memories imported', parts || 'Nothing changed');
        }}
      />
    )}
    <div className="mem" data-testid="memory-browser" data-scope={scope}>
      <aside className="mem__side">
        <div className="mem__sidetop">
          <div className="row">
            <Input size="sm" className="grow" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search names, descriptions and text" prefix={searching ? <Spinner size={12} /> : hits ? <TextSearch size={14} /> : <Search size={14} />} data-testid="memory-search" />
            <Tooltip content={selecting ? 'Stop selecting' : 'Select several to delete them together'}>
              <IconButton label={selecting ? 'Stop selecting' : 'Select'} size="sm" onClick={() => (setSelecting((v) => !v), setPicked(new Set()))} data-testid="memory-select-mode" data-on={selecting}>
                <ListChecks size={14} />
              </IconButton>
            </Tooltip>
            <Tooltip content="Reload">
              <IconButton label="Reload" size="sm" onClick={list.reload}>
                <RefreshCw size={14} />
              </IconButton>
            </Tooltip>
          </div>
          {transfer && (
            <div className="row mem__transfer" data-testid="memory-transfer">
              <Button size="sm" icon={<Upload size={14} />} onClick={() => setImporting(true)} data-testid="memory-import">
                Import
              </Button>
              <MemoryExportButtons host={transfer} count={items.length} onError={(m) => toast('danger', 'Could not export', m)} onDone={() => toast('ok', 'Memories exported')} />
            </div>
          )}
          {selecting && (
            <div className="mem__bulk" data-testid="memory-bulk">
              <Checkbox checked={allShownPicked} onChange={(on) => setPicked(on ? new Set(visible.map((m) => m.name)) : new Set())} label={allShownPicked ? 'None' : `All shown (${visible.length})`} />
              <span className="grow muted tiny">{picked.size} selected</span>
              <Button size="sm" variant="danger" icon={<Trash2 size={14} />} disabled={picked.size === 0} loading={bulkBusy} onClick={() => setBulkConfirm(true)} data-testid="memory-bulk-delete">
                Delete {picked.size || ''}
              </Button>
            </div>
          )}
          {hits && (
            <div className="mem__searchnote muted tiny" data-testid="memory-search-note">
              <TextSearch size={12} /> {hits.length === 0 ? 'No memory contains these words.' : `${hits.length} found in names, descriptions and text, best match first`}
            </div>
          )}
          <div className="mem__types">
            <button type="button" className="mem__type" data-on={typeFilter === 'all'} onClick={() => setTypeFilter('all')}>
              All <span className="mp-num">{items.length}</span>
            </button>
            {TYPES.map((t) => {
              const n = items.filter((m) => m.type === t.id).length;
              return (
                <button key={t.id} type="button" className="mem__type" data-on={typeFilter === t.id} data-type={t.id} onClick={() => setTypeFilter(typeFilter === t.id ? 'all' : t.id)} title={t.blurb} data-testid={`memory-filter-${t.id}`}>
                  <t.icon size={12} aria-hidden /> {t.label} <span className="mp-num">{n}</span>
                </button>
              );
            })}
          </div>
          <Button
            variant="primary"
            block
            icon={<Plus size={15} />}
            onClick={() => {
              setSelected(null);
              setPreview(false);
              setForm(blankForm(scope === 'global' ? 'user' : 'project'));
            }}
            data-testid="memory-new"
          >
            New memory
          </Button>
        </div>
        <div className="mem__list" data-testid="memory-list" data-count={items.length}>
          {list.loading && !list.data ? (
            <div className="center" style={{ height: 120 }}>
              <Spinner />
            </div>
          ) : error ? (
            <div style={{ padding: 10 }}>
              <Callout tone="danger" title="Could not read the memory">
                {error}
              </Callout>
            </div>
          ) : visible.length === 0 ? (
            <div className="mem__none muted small">
              <IconTile icon={items.length === 0 ? Brain : Search} tone={items.length === 0 ? 'violet' : 'neutral'} size="lg" round />
              <span>{items.length === 0 ? 'Nothing remembered here yet.' : 'No memory matches.'}</span>
            </div>
          ) : (
            visible.map((m) => (
              <div key={m.file} className="mem__rowwrap" data-picked={picked.has(m.name)}>
                {selecting && <Checkbox checked={picked.has(m.name)} onChange={(on) => togglePick(m.name, on)} aria-label={`Select ${m.name}`} className="mem__pick" />}
                <button
                  type="button"
                  className="mem__row"
                  data-active={selected === m.name && !form}
                  onClick={() => {
                    if (selecting) return togglePick(m.name, !picked.has(m.name));
                    setForm(null);
                    setSelected(m.name);
                  }}
                  data-testid="memory-row"
                  data-name={m.name}
                >
                  <IconTile icon={typeMeta(m.type).icon} tone={typeMeta(m.type).accent} size="sm" className="mem__icon" />
                  <span className="grow" style={{ minWidth: 0 }}>
                    <span className="mem__name truncate">{m.name}</span>
                    <span className="mem__desc truncate">{m.description || 'No description'}</span>
                    {m.hit?.snippet && (
                      <span className="mem__snippet" data-testid="memory-snippet">
                        {m.hit.snippet}
                      </span>
                    )}
                    {m.hit && (
                      <span className="mem__score" title={`Matches: ${m.hit.matched.join(', ')}`} aria-hidden>
                        <span style={{ width: `${Math.max(8, Math.round((m.hit.score / topScore) * 100))}%` }} />
                      </span>
                    )}
                  </span>
                  <Badge size="sm" tone={typeMeta(m.type).tone}>
                    {typeMeta(m.type).label}
                  </Badge>
                </button>
              </div>
            ))
          )}
        </div>
        {list.data?.dir && (
          <div className="mem__dir" title={list.data.dir} data-testid="memory-dir">
            <FolderOpen size={13} />
            <span className="mono truncate">{list.data.dir}</span>
          </div>
        )}
      </aside>

      <section className="mem__main">
        {form ? (
          <div className="mem__editor" data-testid="memory-editor">
            <div className="row row--between">
              <h3>{form.previousName ? 'Edit memory' : 'New memory'}</h3>
              <div className="row">
                <Button variant="ghost" icon={<X size={15} />} onClick={() => (setForm(null), setPreview(false))}>
                  Cancel
                </Button>
                <Button variant="primary" icon={<Save size={15} />} loading={saving} disabled={!form.name.trim() || nameClash} onClick={() => void save()} data-testid="memory-save">
                  Save
                </Button>
              </div>
            </div>
            <div className="mem__fields">
              <Field label="Name" htmlFor="mem-name" error={nameClash ? 'Another memory already has this name.' : undefined}>
                <Input id="mem-name" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="Build commands" autoFocus data-testid="memory-name" />
              </Field>
              <Field label="Type" htmlFor="mem-type">
                <Select<MemType> id="mem-type" value={form.type} onChange={(type) => setForm({ ...form, type })} options={TYPES.map((t) => ({ value: t.id, label: `${t.label}: ${t.blurb.toLowerCase()}` }))} data-testid="memory-type" />
              </Field>
            </div>
            <Field label="Description" htmlFor="mem-desc" hint="One line. It is shown in the index the agent reads at the start of every session, so say when this memory matters.">
              <Input id="mem-desc" value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} placeholder="How to build and test this repository" data-testid="memory-description" />
            </Field>
            <Field
              label="Content"
              htmlFor="mem-content"
              action={
                <button type="button" className="mem__toggle" onClick={() => setPreview((v) => !v)} data-testid="memory-preview-toggle">
                  {preview ? <Pencil size={13} /> : <Eye size={13} />} {preview ? 'Edit' : 'Preview'}
                </button>
              }
            >
              {preview ? (
                <div className="mem__preview selectable" data-testid="memory-preview">
                  {form.content.trim() ? <Markdown source={form.content} /> : <span className="muted">Nothing to preview.</span>}
                </div>
              ) : (
                <Textarea id="mem-content" className="mono mem__content" rows={10} value={form.content} onChange={(e) => setForm({ ...form, content: e.target.value })} placeholder={'Markdown. For example:\n\nRun `npm run build`, then `npm test`.'} spellCheck={false} data-testid="memory-content" />
              )}
            </Field>
          </div>
        ) : selected ? (
          docError ? (
            <Callout tone="danger" title="Could not open this memory">
              {docError}
            </Callout>
          ) : !doc || doc.name !== selected ? (
            <div className="center" style={{ height: 200 }}>
              <Spinner />
            </div>
          ) : (
            <article className="mem__doc" data-testid="memory-view" data-name={doc.name}>
              <header className="mem__dochead">
                <IconTile icon={typeMeta(doc.type).icon} tone={typeMeta(doc.type).accent} size="lg" />
                <div className="grow" style={{ minWidth: 0 }}>
                  <div className="row">
                    <h3 className="truncate">{doc.name}</h3>
                    <Badge tone={typeMeta(doc.type).tone}>{typeMeta(doc.type).label}</Badge>
                  </div>
                  <p className="muted">{doc.description || 'No description'}</p>
                  <p className="muted tiny mono row" style={{ gap: 10 }}>
                    <span>{doc.file}</span>
                    {doc.updated && (
                      <span className="row" style={{ gap: 4 }} title={doc.updated} data-testid="memory-updated">
                        <Clock size={12} /> Updated {formatRelativeTime(Date.parse(doc.updated))}
                      </span>
                    )}
                  </p>
                </div>
                <Button
                  icon={<Pencil size={15} />}
                  onClick={() => {
                    setPreview(false);
                    setForm({ previousName: doc.name, name: doc.name, description: doc.description, type: doc.type, content: doc.content });
                  }}
                  data-testid="memory-edit"
                >
                  Edit
                </Button>
                <Button variant="ghost" icon={<Trash2 size={15} />} onClick={() => setDeleting(doc.name)} data-testid="memory-delete">
                  Delete
                </Button>
              </header>
              <div className="mem__body selectable">{doc.content.trim() ? <Markdown source={doc.content} /> : <span className="muted">This memory has no content.</span>}</div>
            </article>
          )
        ) : (
          <EmptyState
            illustration={items.length === 0 ? <EmptyScene name="agents" /> : <EmptySearch />}
            artWidth={180}
            title={items.length === 0 ? (scope === 'global' ? 'No global memories yet' : 'No memories in this workspace yet') : 'Pick a memory'}
            description={
              scope === 'global'
                ? 'Global memories follow you into every session: your preferences, how you like answers, things you corrected once.'
                : `Project memories stay with ${envText}: build commands, layout, decisions. Agents add them as they learn, and you can write them yourself.`
            }
          />
        )}
      </section>

      <ConfirmDialog
        open={deleting !== null}
        onClose={() => setDeleting(null)}
        title="Delete this memory?"
        description={deleting ? `"${deleting}" is removed from ${scope === 'global' ? 'global memory' : envText}. Agents will no longer see it.` : ''}
        confirmLabel="Delete"
        danger
        onConfirm={() => {
          const name = deleting!;
          setDeleting(null);
          void remove(name);
        }}
      />
      <ConfirmDialog
        open={bulkConfirm}
        onClose={() => setBulkConfirm(false)}
        title={`Delete ${picked.size} ${picked.size === 1 ? 'memory' : 'memories'}?`}
        description={`${[...picked].slice(0, 6).map((n) => `"${n}"`).join(', ')}${picked.size > 6 ? ` and ${picked.size - 6} more` : ''} ${picked.size === 1 ? 'is' : 'are'} removed from ${scope === 'global' ? 'global memory' : envText}. Agents will no longer see them.${scope === 'global' ? ' With sync on, the next sync removes them from the server too.' : ''}`}
        confirmLabel={`Delete ${picked.size}`}
        danger
        onConfirm={() => {
          setBulkConfirm(false);
          void removeMany();
        }}
      />
    </div>
    </div>
  );
}

/* ----------------------------------------------------------- instructions */

function Instructions({ env, envText }: { env: EnvSpec | null; envText: string }) {
  const toast = useApp((s) => s.toast);
  const fail = useApp((s) => s.fail);
  const key = JSON.stringify(env);
  const loaded = useAsync<InstructionsDoc | null>(async () => (env ? call('memory.instructions.get', { env }) : null), [key]);
  const [text, setText] = useState('');
  const [preview, setPreview] = useState(false);
  const [saving, setSaving] = useState(false);
  const doc = loaded.data;

  useEffect(() => {
    setText(doc?.content ?? '');
    setPreview(false);
  }, [doc]);

  if (!env) return <EmptyState illustration={<EmptySearch />} artWidth={170} title="Choose a workspace" description="Project instructions are a MOONPIE.md file in a working folder. Pick the workspace above." />;
  if (loaded.loading && !doc)
    return (
      <div className="center" style={{ height: 220 }}>
        <Spinner />
      </div>
    );
  if (loaded.error || !doc)
    return (
      <Callout tone="danger" title="Could not read the workspace" action={<Button onClick={loaded.reload}>Try again</Button>}>
        {loaded.error ?? 'No answer.'}
      </Callout>
    );

  const fallback = doc.exists && doc.file !== 'MOONPIE.md';
  const dirty = text !== doc.content;
  const save = async () => {
    setSaving(true);
    try {
      loaded.set(await call('memory.instructions.set', { env, content: text }));
      toast('ok', 'MOONPIE.md saved', 'New sessions in this workspace read it from their first message.');
    } catch (err) {
      fail(err, 'Could not save the instructions');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="instr" data-testid="instructions" data-exists={doc.exists} data-dirty={dirty}>
      <div className="instr__bar">
        <div className="row grow" style={{ minWidth: 0 }}>
          <BookOpenText size={17} className="muted" />
          <Badge tone={doc.exists ? (fallback ? 'gold' : 'ok') : 'neutral'} data-testid="instructions-file">
            {doc.exists ? doc.file : 'MOONPIE.md (new)'}
          </Badge>
          <span className="mono tiny muted truncate" title={doc.path}>
            {doc.path}
          </span>
          {dirty && (
            <Badge tone="gold" dot data-testid="instructions-dirty">
              Unsaved
            </Badge>
          )}
        </div>
        <div className="row">
          {!doc.exists && !text.trim() && (
            <Button icon={<FilePlus2 size={15} />} onClick={() => setText(STARTER)} data-testid="instructions-template">
              Start from a template
            </Button>
          )}
          <button type="button" className="mem__toggle" onClick={() => setPreview((v) => !v)} data-testid="instructions-preview-toggle">
            {preview ? <Pencil size={13} /> : <Eye size={13} />} {preview ? 'Edit' : 'Preview'}
          </button>
          <Button variant="ghost" icon={<Undo2 size={15} />} disabled={!dirty} onClick={() => setText(doc.content)}>
            Revert
          </Button>
          <Button variant="primary" icon={<Save size={15} />} disabled={!dirty && !fallback} loading={saving} onClick={() => void save()} data-testid="instructions-save">
            {fallback ? 'Save as MOONPIE.md' : 'Save'}
          </Button>
        </div>
      </div>
      {fallback && (
        <Callout tone="warn" title={`Reading ${doc.file}`}>
          There is no MOONPIE.md here, so agents read {doc.file} instead. Saving writes a new MOONPIE.md, which then takes precedence; {doc.file} is left untouched.
        </Callout>
      )}
      {!doc.exists && (
        <p className="muted small">
          {envText} has no instruction file yet. Whatever you write here is given to every agent that starts in this workspace: what the project is, the commands to build and test it, the conventions to follow.
        </p>
      )}
      {preview ? (
        <div className="instr__preview selectable" data-testid="instructions-preview">
          {text.trim() ? <Markdown source={text} /> : <span className="muted">Nothing to preview.</span>}
        </div>
      ) : (
        <Textarea className="mono instr__editor" value={text} onChange={(e) => setText(e.target.value)} placeholder="# Project instructions" spellCheck={false} data-testid="instructions-editor" />
      )}
      <p className="muted tiny">
        Files are read from the working folder up to the workspace root, MOONPIE.md first, then AGENTS.md, then CLAUDE.md. {text.length.toLocaleString('en-US')} characters.
      </p>
    </div>
  );
}

/* ----------------------------------------------------------------- screen */

export default function MemoryScreen() {
  const settings = useSettings();
  const home = useApp((s) => s.app?.homeDir ?? '');
  const updateSettings = useApp((s) => s.updateSettings);
  const draftEnv = useApp((s) => s.draftEnv);
  const setDraftEnv = useApp((s) => s.setDraftEnv);
  const sessionEnv = useApp((s) => (s.activeSessionId ? (s.sessions[s.activeSessionId]?.env ?? null) : null));
  const routeArg = useApp((s) => s.routeArg);
  const [env, setEnv] = useState<EnvSpec | null>(sessionEnv ?? draftEnv);
  const [scope, setScope] = useState<'global' | 'project'>(routeArg === 'project' && env ? 'project' : 'global');
  const [tab, setTab] = useState<'memories' | 'instructions'>(routeArg === 'instructions' ? 'instructions' : 'memories');
  const [picker, setPicker] = useState(false);
  const envText = env ? envLabel(env, settings, home) : '';
  const needsEnv = tab === 'instructions' || scope === 'project';

  return (
    <div className="page mempage" data-testid="memory-screen">
      <div className="page__inner mempage__inner">
        <PageHeader
          icon={<Brain size={24} />}
          tone="violet"
          title="Memory"
          description="What agents know before you say a word: memories they keep between sessions, and the instructions file of each project."
          actions={
            <div className="mempage__auto" data-testid="memory-auto-toggle" data-on={settings.memory.auto}>
              <Switch checked={settings.memory.auto} onChange={(auto) => void updateSettings({ memory: { auto } })} label="Auto-memory" description={settings.memory.auto ? 'Agents may save and update memories.' : 'Agents read memories but cannot write them.'} />
              <div className="mempage__auto-more" data-testid="memory-extra-toggles">
                <Switch checked={settings.memory.saveBeforeCompaction} disabled={!settings.memory.auto} onChange={(saveBeforeCompaction) => void updateSettings({ memory: { saveBeforeCompaction } })} label="Save before compacting" description="One memory-only turn before old messages are summarised." />
                <DesktopHelp helpKey="ui.desktop.memory.save_before_compaction" label="Save before compacting" chip />
                <Switch checked={settings.memory.sessionRecall} disabled={!settings.memory.auto} onChange={(sessionRecall) => void updateSettings({ memory: { sessionRecall } })} label="Recall past sessions" description="Agents can search earlier sessions of the same folder." />
                <DesktopHelp helpKey="ui.desktop.memory.session_recall" label="Recall past sessions" chip />
              </div>
            </div>
          }
        />

        <div className="mempage__bar">
          <Tabs
            value={tab}
            onChange={setTab}
            aria-label="Memory"
            tabs={[
              { id: 'memories', label: 'Memories', icon: <Brain size={15} /> },
              { id: 'instructions', label: 'Project instructions', icon: <BookOpenText size={15} /> },
            ]}
          />
          <div className="row">
            {tab === 'memories' && (
              <div className="mempage__scope" role="radiogroup" aria-label="Scope">
                <button type="button" role="radio" aria-checked={scope === 'global'} onClick={() => setScope('global')} data-testid="memory-scope-global">
                  <Globe2 size={14} /> Global
                </button>
                <button type="button" role="radio" aria-checked={scope === 'project'} onClick={() => (env ? setScope('project') : (setScope('project'), setPicker(true)))} data-testid="memory-scope-project">
                  <FolderOpen size={14} /> Project
                </button>
              </div>
            )}
            {needsEnv && (
              <Tooltip content="Choose another workspace">
                <button type="button" className="cchip mempage__env" data-tone={env ? undefined : 'warn'} onClick={() => setPicker(true)} data-testid="memory-env">
                  {env ? envIcon(env, 14) : <FolderOpen size={14} />}
                  <span className="truncate">{env ? envText : 'Choose a workspace'}</span>
                </button>
              </Tooltip>
            )}
          </div>
        </div>

        {tab === 'memories' ? <Memories scope={scope} env={env} envText={envText} /> : <Instructions env={env} envText={envText} />}
      </div>
      <EnvPicker
        open={picker}
        onClose={() => setPicker(false)}
        value={env}
        title="Which workspace?"
        onPick={(e) => {
          setEnv(e);
          setDraftEnv(e);
        }}
      />
    </div>
  );
}

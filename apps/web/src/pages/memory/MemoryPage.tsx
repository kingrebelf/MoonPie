/**
 * Memory: what the assistant remembers about you (docs/MEMORY-IMPORT-EXPORT.md). The same per-owner memory your agent
 * sessions read (`/api/agents/memory*`); the web chat uses it too, unless it is turned off in the chat settings. View,
 * add, edit and delete memories, import them from another assistant or a file, export them as JSON or Markdown.
 */
import { useMemo, useState } from 'react';
import clsx from 'clsx';
import { Brain, Pencil, Plus, Search, Trash2, Upload } from 'lucide-react';
import { AGENT_MEMORY_LIMITS, AGENT_MEMORY_TYPES, MEMORY_IMPORT_LIMITS, type AgentMemoryItem, type AgentMemoryType } from '@moonpie/shared';
import { Badge, Button, Callout, ConfirmDialog, Dialog, EmptyState, Field, Input, Select, Skeleton, Textarea, formatRelativeTime, useToast } from '@moonpie/ui';
import { MEMORY_TYPE_LABELS, MemoryExportButtons, MemoryImportDialog, importSummary, type MemoryTransferHost } from '@moonpie/ui/memory';
import { ApiError, invalidateQueries, useQuery } from '../../api';
import { Page } from '../../components/Page';
import { clearChatMemoryCache } from '../chat/lib/memory';
import { downloadText, memoryApi, saveMemory } from './memory-api';
import './memory.css';

export const MEMORY_QUERY = 'agent-memory';

const said = (e: unknown): string => (e instanceof ApiError && e.isNetwork ? 'The server did not answer.' : e instanceof Error && e.message ? e.message : String(e));

/** The host the shared import and export UI calls: this server. */
export const webMemoryHost: MemoryTransferHost = {
  preview: (input) => memoryApi.preview(input),
  extract: (text) => memoryApi.extract(text),
  commit: (items, onConflict) => memoryApi.commit(items, onConflict),
  exportText: async (format) => (format === 'json' ? JSON.stringify(await memoryApi.exportJson(), null, 2) + '\n' : memoryApi.exportMarkdown()),
  save: (filename, text, mime) => downloadText(filename, text, mime),
  maxText: Math.min(MEMORY_IMPORT_LIMITS.text, 8_000_000),
};

interface Draft {
  previous: string | null;
  name: string;
  description: string;
  type: AgentMemoryType;
  content: string;
}

const EMPTY: Draft = { previous: null, name: '', description: '', type: 'user', content: '' };

export default function MemoryPage() {
  const toast = useToast();
  const list = useQuery(MEMORY_QUERY, (signal) => memoryApi.list(signal));
  const [filter, setFilter] = useState('');
  const [type, setType] = useState<'all' | AgentMemoryType>('all');
  const [draft, setDraft] = useState<Draft | null>(null);
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState<AgentMemoryItem | null>(null);
  const [importing, setImporting] = useState(false);
  const items = list.data?.items ?? [];
  const reload = () => {
    invalidateQueries(MEMORY_QUERY);
    clearChatMemoryCache();
  };

  const shown = useMemo(() => {
    const words = filter.toLowerCase().split(/\s+/).filter(Boolean);
    return items.filter((m) => (type === 'all' || m.type === type) && words.every((w) => `${m.name} ${m.description} ${m.content ?? ''}`.toLowerCase().includes(w)));
  }, [items, filter, type]);

  const save = async () => {
    if (!draft) return;
    setSaving(true);
    try {
      // A rename: the old one is dropped after the new one is saved (saveMemory).
      const before = draft.previous ? items.find((m) => m.name === draft.previous) : undefined;
      const done = await saveMemory(memoryApi, { name: draft.name.trim(), description: draft.description.trim(), type: draft.type, content: draft.content }, before);
      if (done.status === 'old-kept') toast.toast({ tone: 'warn', title: 'Saved, but the old name could not be removed', description: `“${before?.name}” is still there: delete it by hand. ${said(done.error)}` });
      else toast.ok(draft.previous ? 'Memory saved' : 'Memory added');
      setDraft(null);
      reload();
    } catch (e) {
      toast.error('Could not save it', said(e));
      reload();
    } finally {
      setSaving(false);
    }
  };

  const remove = async () => {
    if (!deleting) return;
    try {
      await memoryApi.remove(deleting.name);
      toast.ok('Memory deleted');
      reload();
    } catch (e) {
      toast.error('Could not delete it', said(e));
    } finally {
      setDeleting(null);
    }
  };

  const noAccess = list.error instanceof ApiError && list.error.status === 403;
  const draftProblem = draft && (!draft.name.trim() ? 'Give it a name.' : !draft.content.trim() ? 'Write what to remember.' : null);

  return (
    <Page
      className="mem-page"
      eyebrow="Run"
      title="Memory"
      icon={<Brain size={22} />}
      description="What the assistant remembers about you: facts and preferences used in chat and by your agents. Bring memories in from ChatGPT, Claude or a file, or take them with you."
      actions={
        <div className="mem-actions">
          <MemoryExportButtons host={webMemoryHost} count={items.length} onError={(m) => toast.error('Could not export', m)} />
          <Button icon={<Upload size={15} />} size="sm" onClick={() => setImporting(true)} disabled={noAccess}>
            Import
          </Button>
          <Button variant="primary" icon={<Plus size={15} />} size="sm" onClick={() => setDraft({ ...EMPTY })} disabled={noAccess}>
            New memory
          </Button>
        </div>
      }
    >
      {noAccess && <Callout tone="info" title="Memory needs the agents permission">Ask the owner of this server for it.</Callout>}
      {list.error && !noAccess && (
        <Callout tone="danger" title="Could not load your memories" action={<Button size="sm" onClick={() => void list.refetch()}>Retry</Button>}>
          {said(list.error)}
        </Callout>
      )}
      {list.loading && !list.data && <Skeleton height={220} radius={18} />}

      {list.data && items.length === 0 && (
        <EmptyState
          icon={<Brain size={26} />}
          title="Nothing remembered yet"
          description="Add a fact or a preference, or import what ChatGPT, Claude or another assistant remembers about you."
          action={
            <div className="mem-actions">
              <Button icon={<Upload size={15} />} onClick={() => setImporting(true)}>
                Import memories
              </Button>
              <Button variant="primary" icon={<Plus size={15} />} onClick={() => setDraft({ ...EMPTY })}>
                New memory
              </Button>
            </div>
          }
        />
      )}

      {items.length > 0 && (
        <>
          <div className="mem-toolbar">
            <Input className="mem-search" prefix={<Search size={15} />} placeholder="Search memories" value={filter} onChange={(e) => setFilter(e.target.value)} aria-label="Search memories" />
            <Select<'all' | AgentMemoryType>
              size="sm"
              value={type}
              onChange={setType}
              aria-label="Type"
              options={[{ value: 'all', label: 'All types' }, ...AGENT_MEMORY_TYPES.map((t) => ({ value: t, label: MEMORY_TYPE_LABELS[t] }))]}
            />
            <span className="mem-count">
              {shown.length === items.length ? `${items.length} of ${AGENT_MEMORY_LIMITS.count}` : `${shown.length} of ${items.length} shown`}
            </span>
          </div>
          <ul className="mem-list">
            {shown.map((m) => (
              <li key={m.name} className={clsx('mem-item', `mem-item--${m.type}`)}>
                <div className="mem-item__head">
                  <strong className="mem-item__name">{m.name}</strong>
                  <Badge size="sm" tone={m.type === 'feedback' ? 'accent' : m.type === 'project' ? 'info' : m.type === 'reference' ? 'gold' : 'neutral'}>
                    {MEMORY_TYPE_LABELS[m.type]}
                  </Badge>
                  <span className="mem-grow" />
                  {m.updated && <span className="mem-date" title={m.updated}>{formatRelativeTime(Date.parse(m.updated))}</span>}
                  <Button size="sm" variant="ghost" icon={<Pencil size={14} />} aria-label={`Edit ${m.name}`} onClick={() => setDraft({ previous: m.name, name: m.name, description: m.description, type: m.type, content: m.content ?? '' })} />
                  <Button size="sm" variant="ghost" icon={<Trash2 size={14} />} aria-label={`Delete ${m.name}`} onClick={() => setDeleting(m)} />
                </div>
                {m.description && !(m.content ?? '').startsWith(m.description) && <p className="mem-item__desc">{m.description}</p>}
                <p className="mem-item__text">{m.content}</p>
              </li>
            ))}
          </ul>
          {shown.length === 0 && <p className="mem-none">No memory matches.</p>}
        </>
      )}

      <Dialog
        open={!!draft}
        onClose={() => !saving && setDraft(null)}
        title={draft?.previous ? 'Edit memory' : 'New memory'}
        width={560}
        footer={
          <>
            <Button variant="ghost" onClick={() => setDraft(null)} disabled={saving}>
              Cancel
            </Button>
            <Button variant="primary" loading={saving} disabled={!!draftProblem} title={draftProblem ?? undefined} onClick={() => void save()}>
              Save
            </Button>
          </>
        }
      >
        {draft && (
          <div className="mem-form">
            <Field label="Name">
              <Input value={draft.name} maxLength={AGENT_MEMORY_LIMITS.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} placeholder="Editor" />
            </Field>
            <Field label="Type">
              <Select<AgentMemoryType> value={draft.type} onChange={(t) => setDraft({ ...draft, type: t })} options={AGENT_MEMORY_TYPES.map((t) => ({ value: t, label: MEMORY_TYPE_LABELS[t] }))} />
            </Field>
            <Field label="Short description" optional hint="One line; agents see it in their memory index.">
              <Input value={draft.description} maxLength={AGENT_MEMORY_LIMITS.description} onChange={(e) => setDraft({ ...draft, description: e.target.value })} />
            </Field>
            <Field label="What to remember">
              <Textarea rows={6} value={draft.content} onChange={(e) => setDraft({ ...draft, content: e.target.value })} placeholder="Uses vim keys in every editor." />
            </Field>
          </div>
        )}
      </Dialog>

      <ConfirmDialog open={!!deleting} onClose={() => setDeleting(null)} onConfirm={remove} danger confirmLabel="Delete" title={`Delete “${deleting?.name ?? ''}”?`} description="The assistant forgets it in new chats and agent sessions." />

      <MemoryImportDialog
        open={importing}
        host={webMemoryHost}
        onClose={() => setImporting(false)}
        onDone={(r) => {
          setImporting(false);
          reload();
          if (r.skipped.length) toast.toast({ tone: 'warn', title: `${r.skipped.length} ${r.skipped.length === 1 ? 'memory was' : 'memories were'} not imported`, description: importSummary(r) });
          else toast.ok('Memories imported', importSummary(r));
        }}
      />
    </Page>
  );
}

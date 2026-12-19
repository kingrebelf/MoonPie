import { LiveHistory, type LiveHistoryProps } from '@moonpie/ui/live';
import { forwardRef, useImperativeHandle, useMemo, useRef, useState } from 'react';
import clsx from 'clsx';
import { AnimatePresence, motion } from 'motion/react';
import { CheckSquare, CloudUpload, Download, EyeOff, FileDown, FileUp, HardDrive, ListChecks, MessageSquarePlus, MoreHorizontal, Pencil, Pin, PinOff, Search, Square, Trash2, X } from 'lucide-react';
import { Button, Checkbox, EmptySearch, IconButton, IconTile, Input, Menu, SparkleAccent, Tooltip, formatRelativeTime } from '@moonpie/ui';
import { ImportCard, SyncChip, type HistorySyncView } from './HistorySync';
import { groupConversations, previewOf, searchConversations, searchSnippet, type Conversation } from './lib/model';

export interface ConversationListProps {
  liveHistory?: LiveHistoryProps;
  conversations: readonly Conversation[];
  activeId: string | null;
  /** Conversations being answered right now. */
  runningIds: ReadonlySet<string>;
  onOpen: (id: string) => void;
  onNew: () => void;
  onRename: (id: string, title: string) => void;
  onPin: (id: string, pinned: boolean) => void;
  onDelete: (id: string) => void;
  onExportOne: (id: string) => void;
  onExportAll: () => void;
  onImport: (file: File) => void;
  /** Incognito chats of this tab (memory only): shown apart, above the saved ones, and gone when the tab closes. */
  incognito?: readonly Conversation[];
  onNewIncognito?: () => void;
  /** End an incognito chat: it is dropped and its media deleted on the server. */
  onEndIncognito?: (id: string) => void;
  /** Delete several saved chats at once (select mode). */
  onDeleteMany?: (ids: string[]) => void;
  /** Server chat history: status, the import question and per-chat upload. Null or absent: chats are in this browser only. */
  sync?: HistorySyncView | null;
}

export interface ConversationListHandle {
  focusSearch: () => void;
}

export const ConversationList = forwardRef<ConversationListHandle, ConversationListProps>(function ConversationList(
  { liveHistory, conversations, activeId, runningIds, onOpen, onNew, onRename, onPin, onDelete, onExportOne, onExportAll, onImport, incognito = [], onNewIncognito, onEndIncognito, onDeleteMany, sync = null }, ref,
) {
  const [query, setQuery] = useState('');
  const search = useRef<HTMLInputElement>(null);
  useImperativeHandle(ref, () => ({ focusSearch: () => { search.current?.focus(); search.current?.select(); } }), []);
  const matches = useMemo(() => searchConversations(conversations, query), [conversations, query]);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const file = useRef<HTMLInputElement>(null);
  const groups = useMemo(() => groupConversations(matches), [matches]);
  const searching = query.trim() !== '';
  // Select mode: tick chats, then delete them together.
  const [selecting, setSelecting] = useState(false);
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const deviceOnly = useMemo(() => new Set(sync?.status.deviceOnly ?? []), [sync?.status.deviceOnly]);
  const synced = sync !== null && sync.status.phase !== 'off';
  const toggle = (id: string) => setPicked((p) => { const n = new Set(p); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const visibleIds = matches.map((c) => c.id);
  const allPicked = visibleIds.length > 0 && visibleIds.every((id) => picked.has(id));
  const endSelect = () => { setSelecting(false); setPicked(new Set()); };
  const deletePicked = () => {
    const ids = [...picked].filter((id) => conversations.some((c) => c.id === id));
    if (ids.length && onDeleteMany) onDeleteMany(ids);
    endSelect();
  };
  const commit = () => {
    if (renaming && draft.trim()) onRename(renaming, draft.trim());
    setRenaming(null);
  };

  return (
    <div className="chat-list">
      <div className="chat-list__top">
        <Button variant="primary" block icon={<MessageSquarePlus size={16} />} onClick={onNew}>New chat</Button>
        {onNewIncognito && (
          <Tooltip content="Kept in this tab only: nothing is saved in the browser or on the server, and its pictures and sounds are deleted when it ends.">
            <Button variant="outline" size="sm" block icon={<EyeOff size={15} />} onClick={onNewIncognito} className="chat-list__incognito-new" data-testid="chat-new-incognito">New incognito chat</Button>
          </Tooltip>
        )}
        <Input
          ref={search} data-testid="chat-search" size="sm" type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search chats" aria-label="Search chats: titles and messages"
          onKeyDown={(e) => {
            if (e.key === 'Escape' && query) { e.stopPropagation(); setQuery(''); }
            // Enter opens the first match.
            if (e.key === 'Enter' && searching && matches[0]) onOpen(matches[0].id);
          }}
          prefix={<Search size={14} />}
          suffix={query ? <button type="button" className="chat-list__clear" aria-label="Clear search" onClick={() => setQuery('')}><X size={13} /></button> : undefined}
        />
      </div>

      <ImportCard view={sync} />
      {selecting && (
        <div className="chat-select" role="toolbar" aria-label="Selected chats" data-testid="chat-select-bar">
          <Tooltip content={allPicked ? 'Untick every chat shown' : searching ? 'Tick every chat that matches the search' : 'Tick every saved chat'}>
            <IconButton label={allPicked ? 'Select none' : 'Select all'} size="sm" variant="ghost" onClick={() => setPicked(allPicked ? new Set() : new Set(visibleIds))} data-testid="chat-select-all">
              {allPicked ? <CheckSquare size={16} /> : <Square size={16} />}
            </IconButton>
          </Tooltip>
          <span className="chat-select__count mp-num">{picked.size} selected</span>
          <Button size="sm" variant="danger" icon={<Trash2 size={14} />} disabled={picked.size === 0} onClick={deletePicked} data-testid="chat-select-delete">Delete</Button>
          <Tooltip content="Leave select mode">
            <IconButton label="Done selecting" size="sm" variant="ghost" onClick={endSelect}><X size={15} /></IconButton>
          </Tooltip>
        </div>
      )}
      <p className="mp-sr-only" role="status" aria-live="polite">{searching ? `${matches.length} ${matches.length === 1 ? 'chat matches' : 'chats match'}` : ''}</p>
      <div className="chat-list__scroll">
        {liveHistory && !selecting && <LiveHistory {...liveHistory} query={query} />}
        {incognito.length > 0 && !searching && (
          <section className="chat-list__group chat-list__group--incognito" aria-label="Incognito, this tab only" data-testid="chat-incognito-group">
            <h3 className="chat-list__label"><EyeOff size={11} /> Incognito · this tab only</h3>
            {incognito.map((c) => {
              const active = c.id === activeId;
              return (
                <div key={c.id} className={clsx('chat-item', 'chat-item--incognito', active && 'chat-item--active')} data-testid="chat-item-incognito">
                  <button type="button" className="chat-item__main" aria-current={active ? 'page' : undefined} onClick={() => onOpen(c.id)}>
                    <span className="chat-item__title">
                      {runningIds.has(c.id) && <span className="chat-item__live" role="img" aria-label="Answering" />}
                      <span className="mp-truncate">{c.title}</span>
                    </span>
                    <span className="chat-item__sub"><span className="mp-truncate">{previewOf(c) || 'Nothing is kept'}</span></span>
                  </button>
                  {onEndIncognito && (
                    <span className="chat-item__menu chat-item__menu--shown">
                      <Tooltip content="End this incognito chat">
                        <IconButton label={`End the incognito chat ${c.title}`} size="sm" variant="ghost" onClick={() => onEndIncognito(c.id)}><X size={15} /></IconButton>
                      </Tooltip>
                    </span>
                  )}
                </div>
              );
            })}
          </section>
        )}
        {conversations.length === 0 ? (
          <div className="chat-list__empty">
            <span className="chat-list__emptyart" aria-hidden><IconTile icon={MessageSquarePlus} tone="violet" size="lg" /><SparkleAccent className="mp-sparkle" style={{ width: 44 }} /></span>
            <strong>No chats yet</strong>
            <span>{synced ? 'Your conversations are saved on the server for you alone, and follow you to any browser you sign in on.' : 'Conversations are kept in this browser only. Nothing is stored on the server.'}</span>
          </div>
        ) : groups.length === 0 ? (
          <div className="chat-list__empty">
            <EmptySearch width={132} />
            <strong>Nothing matches “{query.trim()}”</strong>
            <span>Search looks at titles and message text.</span>
          </div>
        ) : (
          groups.map((g) => (
            <section key={g.id} className="chat-list__group" aria-label={g.label}>
              <h3 className="chat-list__label">{g.id === 'pinned' && <Pin size={11} />} {g.label}</h3>
              <AnimatePresence initial={false}>
                {g.items.map((c) => {
                  const active = c.id === activeId;
                  const ticked = picked.has(c.id);
                  return (
                    <motion.div
                      key={c.id} layout="position" className={clsx('chat-item', active && 'chat-item--active', selecting && 'chat-item--selecting', ticked && 'chat-item--ticked')} data-testid="chat-item"
                      initial={{ opacity: 0, x: -10 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, height: 0, marginBottom: 0 }} transition={{ type: 'spring', stiffness: 420, damping: 36 }}
                    >
                      {active && !selecting && <motion.span layoutId="chat-item-pill" className="chat-item__pill" transition={{ type: 'spring', stiffness: 480, damping: 38 }} />}
                      {selecting && <Checkbox className="chat-item__check" checked={ticked} onChange={() => toggle(c.id)} aria-label={`Select ${c.title}`} />}
                      {renaming === c.id ? (
                        <input
                          className="chat-item__rename" value={draft} autoFocus aria-label="Chat title" maxLength={120}
                          onChange={(e) => setDraft(e.target.value)} onBlur={commit}
                          onKeyDown={(e) => { if (e.key === 'Enter') commit(); if (e.key === 'Escape') setRenaming(null); }}
                        />
                      ) : (
                        <button type="button" className="chat-item__main" aria-current={active ? 'page' : undefined} aria-pressed={selecting ? ticked : undefined} onClick={() => (selecting ? toggle(c.id) : onOpen(c.id))}>
                          <span className="chat-item__title">
                            {runningIds.has(c.id) && <span className="chat-item__live" role="img" aria-label="Answering" />}
                            <span className="mp-truncate">{c.title}</span>
                            {synced && deviceOnly.has(c.id) && <span className="chat-item__local" title="Kept in this browser only" aria-label="Kept in this browser only"><HardDrive size={11} /></span>}
                          </span>
                          <span className="chat-item__sub">
                            <span className="mp-truncate">{searching ? <Snippet conv={c} query={query} /> : previewOf(c)}</span>
                            <span className="chat-item__time">{formatRelativeTime(c.updatedAt)}</span>
                          </span>
                        </button>
                      )}
                      {renaming !== c.id && !selecting && (
                        <span className="chat-item__menu">
                          <Menu
                            label={`Actions for ${c.title}`}
                            trigger={<IconButton label={`Actions for ${c.title}`} size="sm" variant="ghost"><MoreHorizontal size={16} /></IconButton>}
                            items={[
                              { id: 'rename', label: 'Rename', icon: <Pencil size={15} />, onSelect: () => { setDraft(c.title); setRenaming(c.id); } },
                              { id: 'pin', label: c.pinned ? 'Unpin' : 'Pin to top', icon: c.pinned ? <PinOff size={15} /> : <Pin size={15} />, onSelect: () => onPin(c.id, !c.pinned) },
                              { id: 'export', label: 'Save as Markdown', icon: <FileDown size={15} />, onSelect: () => onExportOne(c.id) },
                              ...(synced && deviceOnly.has(c.id) ? [{ id: 'upload', label: 'Save on the server', icon: <CloudUpload size={15} />, onSelect: () => sync?.onUpload(c.id) }] : []),
                              ...(onDeleteMany ? [{ id: 'select', label: 'Select several…', icon: <ListChecks size={15} />, onSelect: () => { setSelecting(true); setPicked(new Set([c.id])); } }] : []),
                              { separator: true },
                              { id: 'delete', label: 'Delete', icon: <Trash2 size={15} />, danger: true, onSelect: () => onDelete(c.id) },
                            ]}
                          />
                        </span>
                      )}
                    </motion.div>
                  );
                })}
              </AnimatePresence>
            </section>
          ))
        )}
      </div>

      <div className="chat-list__foot">
        <SyncChip view={sync} count={conversations.length} />
        {onDeleteMany && (
          <Tooltip content={selecting ? 'Leave select mode' : 'Select several chats to delete them together'}>
            <IconButton label={selecting ? 'Done selecting' : 'Select chats'} size="sm" variant="ghost" aria-pressed={selecting} disabled={conversations.length === 0} onClick={() => (selecting ? endSelect() : setSelecting(true))} data-testid="chat-select">
              <ListChecks size={16} />
            </IconButton>
          </Tooltip>
        )}
        <input ref={file} type="file" accept="application/json,.json" hidden tabIndex={-1} aria-hidden onChange={(e) => { const f = e.target.files?.[0]; if (f) onImport(f); e.target.value = ''; }} />
        <Tooltip content="Import chats from a JSON export">
          <IconButton label="Import chats" size="sm" variant="ghost" onClick={() => file.current?.click()}><FileUp size={16} /></IconButton>
        </Tooltip>
        <Tooltip content="Export all chats as JSON">
          <IconButton label="Export all chats" size="sm" variant="ghost" disabled={conversations.length === 0} onClick={onExportAll}><Download size={16} /></IconButton>
        </Tooltip>
      </div>
    </div>
  );
});

/** Where the search words were found in the messages, with the match marked; the usual preview when only the title matched. */
function Snippet({ conv, query }: { conv: Conversation; query: string }) {
  const hit = searchSnippet(conv, query);
  if (!hit) return <>{previewOf(conv)}</>;
  return <>{hit.before}<mark className="chat-item__hit">{hit.match}</mark>{hit.after}</>;
}

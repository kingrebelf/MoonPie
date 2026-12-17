import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type DragEvent } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import clsx from 'clsx';
import { AnimatePresence, motion } from 'motion/react';
import {
  BookOpenText, Bug, Cloud, Download, EyeOff, FileDown, FileJson, FileUp, Globe, HardDrive, ImagePlus, Keyboard, Lightbulb, MessageSquarePlus, MoreHorizontal, PanelLeft, PanelLeftClose, PanelRight, Pencil, Pin, PinOff,
  FoldVertical, ScrollText, Search, SlidersHorizontal, Sparkles, Trash2, Undo2, X,
} from 'lucide-react';
import { Drawer, EmptyChat, EmptyState, IconButton, Menu, PageTransition, Stagger, StaggerItem, Tooltip, useToast } from '@moonpie/ui';
import { ROLE_SCOPES, api, endIncognitoSession, openIncognitoSession, useQuery } from '../../api';
import { useAuth } from '../../app/auth';
import { Composer, type ComposerHandle } from './Composer';
import { chatSlot, forgetChatDraft } from './lib/drafts';
import { ChatVoiceProvider } from './ChatVoice';
import { browserCanRecord, voiceAccess } from './lib/voice';
import { InstructionsDialog, ShortcutsDialog } from './ChatDialogs';
import { ConversationList, type ConversationListHandle } from './ConversationList';
import { ModelPicker, liveByModel } from './ModelPicker';
import { SamplingDrawer } from './SamplingDrawer';
import { Transcript } from './Transcript';
import { useToolAccess } from './lib/capabilities';
import { ChatMediaProvider, useMediaAccess } from './ChatMedia';
import { canStartAnother, compactNow, undoCompaction, runLimitFor, setRunLimit, startRun, stopRun, useLiveRun, useLiveRuns } from './lib/engine';
import { appendMessage, newConversation, newId, removeConversation, updateConversation, upsertConversation, type ChatAttachment, type ChatMsg, type Conversation } from './lib/model';
import { useHistorySync, useSyncStatus } from './lib/history-sync';
import type { HistorySyncView } from './HistorySync';
import { compactionPoint, effectiveSystemPrompt, samplingChanges, summaryStart } from './lib/request';
import { ContextMeter, contextView } from '@moonpie/ui/context-meter';
import { useInfoPanel } from '../../app/infoPanel';
import { ChatInfo } from './ChatInfo';
import { chatContext, manualBoundary } from './lib/context';
import { loadChatMemory } from './lib/memory';
import { WEB_TOOLS } from './lib/tools';
import { matchShortcut } from './lib/shortcuts';
import { bindChatUser, chatStore, modelChoice, samplingStore, storageNotice, updateChats, useChats, useModelChoice, useSampling } from './lib/store';
import './chat.css';
import { useDocumentTitle } from '../../components/Page';
import { ExplainerButton } from '../../components/ExplainerVideo';
import { explainerFor } from '../../explainers/registry';
import { LivePane } from '../live/LivePane';
import { serverCallStore } from '../live/backend';
import { useChatActions } from './useChatActions';

function useCompact(): boolean {
  const query = '(max-width: 1100px)';
  const [compact, setCompact] = useState(() => typeof matchMedia === 'function' && matchMedia(query).matches);
  useEffect(() => {
    const mq = matchMedia(query);
    const on = () => setCompact(mq.matches);
    mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, []);
  return compact;
}

const SIDE_KEY = 'moonpie.chat.side';
function readSideHidden(): boolean {
  try {
    return localStorage.getItem(SIDE_KEY) === 'hidden';
  } catch {
    return false;
  }
}

/** Settings chosen before the first message; they go with the conversation that message starts. */
interface DraftSettings {
  systemPrompt: string;
  tools: boolean;
  mediaTools?: boolean;
  /** The chat the first message starts is incognito. */
  incognito?: boolean;
}
const NO_DRAFT: DraftSettings = { systemPrompt: '', tools: false };

function greeting(name: string | undefined): string {
  const h = new Date().getHours();
  const part = h < 5 ? 'Up late' : h < 12 ? 'Good morning' : h < 18 ? 'Good afternoon' : 'Good evening';
  return name ? `${part}, ${name}` : part;
}

const SUGGESTIONS = [
  { icon: <Lightbulb size={18} />, tone: 'gold', title: 'Explain something', text: 'Explain how a GPU scheduler decides which model to keep loaded, in plain words.' },
  { icon: <Bug size={18} />, tone: 'rose', title: 'Fix my code', text: 'Here is a function that sometimes returns the wrong result. Find the bug and show the fix:\n\n' },
  { icon: <BookOpenText size={18} />, tone: 'violet', title: 'Summarise a file', text: 'Summarise the attached file in five bullet points, then list anything that looks wrong.' },
  { icon: <ImagePlus size={18} />, tone: 'aurora', title: 'Describe an image', text: 'Describe what is in the attached image and read out any text you can see.', vision: true },
] as const;

export default function ChatPage({ liveMode = false }: { liveMode?: boolean } = {}) {
  const { conversationId } = useParams();
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const toast = useToast();
  const { user, has } = useAuth();
  const liveCalls = useMemo(() => serverCallStore(user?.id ?? 'anon'), [user?.id]);
  const selectedCall = liveMode ? params.get('call') : null;
  const fresh = liveMode ? params.get('fresh') : null;
  const [savedCall, setSavedCall] = useState<string | null>(null);
  const liveKey = JSON.stringify([user?.id, selectedCall, fresh]);
  useEffect(() => setSavedCall(null), [liveKey]);
  const allowed = has('llm');
  // Chats are kept per user in this browser: load the signed-in user's before the store is read (idempotent).
  bindChatUser(user?.id ?? null);
  const data = useChats();
  const sampling = useSampling();
  const chosen = useModelChoice();
  // Several chats can be answered at once (UI-F04): this chat's answer, and every answer in flight for the list.
  const run = useLiveRun(conversationId);
  const runs = useLiveRuns();
  const composer = useRef<ComposerHandle>(null);
  const [listOpen, setListOpen] = useState(false);
  const [samplingOpen, setSamplingOpen] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [instructionsOpen, setInstructionsOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  // Find in this chat (UI-F06); `findFocus` re-focuses the field when Ctrl+F is pressed with the bar open.
  const [findOpen, setFindOpen] = useState(false);
  const [findFocus, setFindFocus] = useState(0);
  const [sideHidden, setSideHidden] = useState(readSideHidden);
  const [draft, setDraft] = useState<DraftSettings>(NO_DRAFT);
  const listRef = useRef<ConversationListHandle>(null);
  // Saved chats follow the user to other browsers through the server (docs/CHAT-HISTORY.md); this browser keeps the working copy.
  const historySync = useHistorySync(allowed && user ? user.id : null);
  const syncStatus = useSyncStatus(historySync);
  const syncView = useMemo<HistorySyncView | null>(() => historySync && {
    status: syncStatus,
    onImport: () => void historySync.importLocal(),
    onKeepLocal: () => historySync.keepLocal(),
    onSyncNow: () => void historySync.syncNow(),
    onUpload: (id) => void historySync.upload(id),
  }, [historySync, syncStatus]);
  const compact = useCompact();
  const dragDepth = useRef(0);
  const dock = useRef<HTMLDivElement>(null);
  const [dockH, setDockH] = useState(150);

  // `/v1/models` needs the `llm` scope; the default model and the live replica state come from their own routes.
  const models = useQuery('chat:models', (signal) => api.models.list({ signal }), { enabled: allowed, refreshMs: 30_000 });
  const active = useQuery('chat:active-model', (signal) => api.models.active({ signal }), { enabled: allowed, refreshMs: 30_000 });
  const llm = useQuery('chat:llm-status', (signal) => api.llm.status({ signal }), { enabled: allowed && has('monitor:read'), refreshMs: 5000 });
  const live = useMemo(() => liveByModel(llm.data), [llm.data]);
  const defaultId = active.data?.name ?? null;
  const model = useMemo(() => {
    const activeCall = liveMode ? savedCall ?? selectedCall : null;
  const openLive = (id: string | null) => {
    setListOpen(false);
    if (id && id === activeCall) return;
    navigate(id ? `/live?call=${encodeURIComponent(id)}` : `/live?fresh=${Date.now()}`);
  };
  const list = (models.data ?? []).filter((m) => m.capabilities.chat);
    return list.find((m) => m.id === chosen) ?? list.find((m) => m.id === defaultId) ?? list[0] ?? null;
  }, [models.data, chosen, defaultId]);
  const chatModels = useMemo(() => models.data?.filter((m) => m.capabilities.chat), [models.data]);
  const vision = model?.capabilities.vision ?? false;
  const modelName = model ? model.label || model.id : '';
  const modelLabel = useCallback((id: string | undefined) => (id ? (models.data?.find((m) => m.id === id)?.label || id) : ''), [models.data]);

  const conv = conversationId ? (data.conversations.find((c) => c.id === conversationId) ?? null) : null;
  // Incognito chats are listed apart and never among the saved ones (nor in "Export all"). Chats another user of this
  // browser saved on the server are theirs: hidden from this user's list (docs/CHAT-HISTORY.md).
  const saved = useMemo(() => {
    const foreign = new Set(syncStatus.foreign);
    return data.conversations.filter((c) => !c.incognito && !foreign.has(c.id));
  }, [data.conversations, syncStatus.foreign]);
  const incognitoChats = useMemo(() => data.conversations.filter((c) => c.incognito), [data.conversations]);
  const incognito = conv ? !!conv.incognito : draft.incognito === true;
  // The tab says which chat this is, but never an incognito chat's title (UI-36).
  useDocumentTitle(liveMode ? 'Live' : incognito ? 'Incognito chat' : (conv?.title || 'Chat'));
  // A link to a chat that is not in this browser: fall back to a new one.
  useEffect(() => {
    if (conversationId && !conv) navigate('/chat', { replace: true });
  }, [conversationId, conv, navigate]);

  const runHere = run && conv && run.convId === conv.id ? run : null;
  // As many answers at once as the server has chat slots (from the live status; a default when it is not known).
  const slots = useMemo(() => (llm.data ? Object.values(live).reduce((n, m) => n + m.slots, 0) : null), [llm.data, live]);
  const runLimit = runLimitFor(slots);
  useEffect(() => setRunLimit(runLimit), [runLimit]);
  const full = runHere === null && runs.size >= runLimit;
  /** This chat cannot start an answer now: it has one in flight, or the others use every slot. */
  const busy = runHere !== null || full;
  const runningIds = useMemo(() => new Set(runs.keys()), [runs]);

  // Web tools: only for a credential with the `agents` scope, and only while the server has them on.
  const access = useToolAccess(user ? ROLE_SCOPES[user.role] : null, allowed);
  const toolsOn = (conv ? conv.tools === true : draft.tools) && access.allowed;
  const ownPrompt = conv ? (conv.systemPrompt ?? '') : draft.systemPrompt;
  const toolsUsable = access.usable;
  // Media tools: only the generators `/v1/capabilities` lists as installed and allowed for this credential.
  const media = useMediaAccess(allowed);
  const mediaOn = (conv ? conv.mediaTools === true : draft.mediaTools === true) && media.available;
  // Dictation and read aloud: the voice worker, allowed for this credential (`voice` scope).
  const voice = useMemo(() => voiceAccess(media.kinds, browserCanRecord()), [media.kinds]);

  // The context meter and the info panel (right side; a drawer below 1280 px, where the chat list also needs room).
  const panel = useInfoPanel('chat', 1280);
  const memoryOn = sampling.useMemory && !incognito;
  const memoryText = useQuery('chat:memory-estimate', (signal) => loadChatMemory(signal), { enabled: allowed && memoryOn, refreshMs: 60_000 });
  const offeredTools = useMemo(() => [...(toolsOn ? WEB_TOOLS : []), ...(mediaOn ? media.tools : [])], [toolsOn, mediaOn, media.tools]);
  const ctxView = useMemo(() => {
    const limit = model ? (model.max_context_length ?? model.context_length) : 0;
    if (!(limit > 0)) return null;
    const compactAt = compactionPoint(sampling.autoCompact, limit);
    return contextView({
      ...chatContext({
        messages: conv?.messages ?? [],
        systemPrompt: effectiveSystemPrompt(sampling, ownPrompt),
        memory: memoryOn ? (memoryText.data ?? '') : '',
        tools: offeredTools,
        vision,
        limit,
      }),
      compactAt: compactAt > 0 ? compactAt : null,
    });
  }, [model, conv, sampling, ownPrompt, memoryOn, memoryText.data, offeredTools, vision]);

  const canCompact = !!conv && !!model && !busy && manualBoundary(conv.messages) !== null;
  const hasSummary = !!conv && summaryStart(conv.messages) !== null;
  const compactChat = async () => {
    if (!conv || !model || !canCompact) return;
    const result = await compactNow({ convId: conv.id, model: model.id, vision, contextLimit: model.max_context_length ?? model.context_length ?? null });
    if (result === 'saved') toast.toast({ title: 'Chat compacted', description: 'Earlier messages remain in your transcript. You can undo this in Chat actions.' });
    if (result === 'failed') toast.toast({ tone: 'warn', title: 'Could not complete the summary', description: 'Your chat is unchanged. Try again when the model is available.' });
    if (result === 'cancelled') toast.toast({ title: 'Compaction stopped', description: 'Your chat is unchanged.' });
  };
  const undoCompact = () => {
    if (conv && undoCompaction(conv.id)) toast.toast({ title: 'Compaction undone', description: 'The earlier messages are back in context.' });
  };

  // Keep the transcript clear of the floating composer, whatever its height.
  useEffect(() => {
    const el = dock.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => setDockH(el.offsetHeight));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    return storageNotice.subscribe(() => {
      const n = storageNotice.get();
      if (!n) return;
      if (n.failed) toast.toast({ tone: 'warn', title: 'This browser is out of storage', description: 'New chats stay for this session only. Export and delete older chats to make room.' });
      else toast.toast({ tone: 'info', title: 'Large attachments were not kept', description: 'Their names stay in the chat, but the files themselves are too big to store in this browser.' });
    });
  }, [toast]);

  const begin = useCallback((convId: string) => {
    if (!model) return;
    const c = chatStore.get().conversations.find((x) => x.id === convId);
    const mediaTools = c?.mediaTools === true && media.available && media.caps ? { tools: media.tools, caps: media.caps } : null;
    void startRun({ convId, model: model.id, vision: model.capabilities.vision, tools: c?.tools === true && toolsUsable, media: mediaTools, contextLimit: model.max_context_length ?? model.context_length ?? null });
  }, [model, toolsUsable, media]);

  const send = useCallback((text: string, attachments: ChatAttachment[]) => {
    if (!model) return;
    const msg: ChatMsg = { id: newId('m'), role: 'user', content: text, createdAt: Date.now() };
    if (attachments.length) msg.attachments = attachments;
    let base: Conversation;
    if (conv) base = conv;
    else {
      base = newConversation();
      if (draft.systemPrompt.trim()) base.systemPrompt = draft.systemPrompt.trim();
      if (draft.tools) base.tools = true;
      if (draft.mediaTools) base.mediaTools = true;
      if (draft.incognito) base.incognito = openIncognitoSession();
      setDraft(NO_DRAFT);
    }
    updateChats((d) => upsertConversation(d, appendMessage(d.conversations.find((c) => c.id === base.id) ?? base, msg)));
    if (!conv) navigate(`/chat/${base.id}`);
    begin(base.id);
  }, [conv, model, navigate, begin, draft]);

  // ?new=1 starts fresh; ?q=<text> sends that text as the first message of a new chat.
  const handledQuery = useRef<string | null>(null);
  useEffect(() => {
    if (liveMode) return;
    const q = params.get('q');
    const isNew = params.get('new');
    if (q === null && isNew === null) return;
    if (q !== null && q.trim() !== '') {
      if (!model || !canStartAnother()) return; // wait for the model list (or for a free slot)
      if (handledQuery.current === q) return;
      handledQuery.current = q;
      const c = newConversation();
      const msg: ChatMsg = { id: newId('m'), role: 'user', content: q.trim(), createdAt: Date.now() };
      updateChats((d) => upsertConversation(d, appendMessage(c, msg)));
      navigate(`/chat/${c.id}`, { replace: true });
      void startRun({ convId: c.id, model: model.id, vision: model.capabilities.vision, contextLimit: model.max_context_length ?? model.context_length ?? null });
      return;
    }
    const next = new URLSearchParams(params);
    next.delete('q');
    next.delete('new');
    if (conversationId) navigate({ pathname: '/chat', search: next.toString() }, { replace: true });
    else setParams(next, { replace: true });
    composer.current?.focus();
  }, [liveMode, params, model, runs, conversationId, navigate, setParams]);

  const openConv = useCallback((id: string) => {
    setListOpen(false);
    navigate(`/chat/${id}`);
  }, [navigate]);
  const newChat = useCallback(() => {
    setListOpen(false);
    setDraft(NO_DRAFT);
    navigate('/chat');
    requestAnimationFrame(() => composer.current?.focus());
  }, [navigate]);
  const newIncognitoChat = useCallback(() => {
    setListOpen(false);
    setDraft({ ...NO_DRAFT, incognito: true });
    navigate('/chat');
    requestAnimationFrame(() => composer.current?.focus());
  }, [navigate]);
  /** Drop an incognito chat and end its session on the server (its pictures and sounds are deleted). */
  const endIncognito = useCallback((id: string, quiet = false) => {
    const gone = chatStore.get().conversations.find((c) => c.id === id);
    if (!gone?.incognito) return;
    stopRun(id);
    updateChats((d) => removeConversation(d, id));
    forgetChatDraft(id);
    // A branch of the chat shares its session: the session ends with the last of them.
    if (!chatStore.get().conversations.some((c) => c.incognito === gone.incognito)) void endIncognitoSession(gone.incognito);
    if (id === conversationId) navigate('/chat', { replace: true });
    if (!quiet) toast.toast({ title: 'Incognito chat ended', description: 'Nothing of it was kept, here or on the server.' });
  }, [conversationId, navigate, toast]);
  const toggleSide = useCallback(() => {
    if (compact) {
      setListOpen((o) => !o);
      return;
    }
    setSideHidden((hidden) => {
      try {
        localStorage.setItem(SIDE_KEY, hidden ? 'shown' : 'hidden');
      } catch {
        /* storage unavailable */
      }
      return !hidden;
    });
  }, [compact]);
  const focusSearch = useCallback(() => {
    if (compact) setListOpen(true);
    else setSideHidden(false);
    // The list may only just have been shown: wait for it to be in the page.
    window.setTimeout(() => listRef.current?.focusSearch(), compact ? 220 : 30);
  }, [compact]);
  const setTools = useCallback((on: boolean) => {
    if (conv) updateChats((d) => updateConversation(d, conv.id, (c) => { const { tools: _t, ...rest } = c; return on ? { ...rest, tools: true } : rest; }));
    else setDraft((cur) => ({ ...cur, tools: on }));
  }, [conv]);
  const setMediaTools = useCallback((on: boolean) => {
    if (conv) updateChats((d) => updateConversation(d, conv.id, (c) => { const { mediaTools: _m, ...rest } = c; return on ? { ...rest, mediaTools: true } : rest; }));
    else setDraft((cur) => ({ ...cur, mediaTools: on }));
  }, [conv]);
  const setInstructions = useCallback((text: string) => {
    if (conv) updateChats((d) => updateConversation(d, conv.id, (c) => { const { systemPrompt: _s, ...rest } = c; return text ? { ...rest, systemPrompt: text } : rest; }));
    else setDraft((cur) => ({ ...cur, systemPrompt: text }));
    toast.ok(text ? 'Instructions saved' : 'Instructions cleared', text ? 'They apply to this chat from the next message on.' : 'This chat uses the default system prompt again.');
  }, [conv, toast]);

  // Page shortcuts (the table is in lib/shortcuts.ts; "?" opens the list).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      const t = e.target as HTMLElement | null;
      const typing = !!t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable);
      const overlay = document.querySelector('[role="dialog"], [role="menu"], [role="listbox"]') !== null;
      // Esc inside a field that handles it itself (rename, edit a message, search with text) is not "stop".
      const escapable = typing && t !== null && t.dataset['testid'] !== 'chat-input';
      const id = matchShortcut(e, { typing, running: runHere !== null && !(e.key === 'Escape' && !e.shiftKey && escapable), overlay });
      if (!id) return;
      // Ctrl+F in the find field itself, or with nothing to search, is the browser's find.
      if (id === 'find' && (t?.hasAttribute('data-find-input') || !conversationId)) return;
      e.preventDefault();
      if (id === 'new') newChat();
      else if (id === 'find') { setFindOpen(true); setFindFocus((n) => n + 1); }
      else if (id === 'incognito') newIncognitoChat();
      else if (id === 'focus') composer.current?.focus();
      else if (id === 'search') focusSearch();
      else if (id === 'stop' && runHere) stopRun(runHere.convId);
      else if (id === 'sidebar') toggleSide();
      else if (id === 'instructions') setInstructionsOpen(true);
      else if (id === 'help') setShortcutsOpen(true);
      else if (id === 'info') panel.toggle();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [newChat, newIncognitoChat, focusSearch, toggleSide, runHere, panel, conversationId]);
  useEffect(() => setFindOpen(false), [conversationId]);

  // The list, message, branch, export and import actions (useChatActions.ts).
  const { rename, pin, remove, removeMany, exportOne, exportOneJson, exportAll, importFile, editMessage, regenerate, delMessage, pickBranch, branchOut, retry } = useChatActions({ conversationId, conv, busy, begin, endIncognito, modelLabel, foreign: syncStatus.foreign, composer });

  // Drag files anywhere over the chat.
  const hasFiles = (e: DragEvent) => [...e.dataTransfer.types].includes('Files');
  const onDragEnter = (e: DragEvent) => {
    if (!hasFiles(e)) return;
    dragDepth.current++;
    setDragging(true);
  };
  const onDragLeave = (e: DragEvent) => {
    if (!hasFiles(e)) return;
    dragDepth.current = Math.max(0, dragDepth.current - 1);
    if (dragDepth.current === 0) setDragging(false);
  };
  const onDrop = (e: DragEvent) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragDepth.current = 0;
    setDragging(false);
    composer.current?.addFiles([...e.dataTransfer.files]);
  };

  const blocked = !model
    ? (models.error ? `The model list could not be loaded. ${models.error.message}` : models.data ? (has('admin') ? 'This server has no chat model yet.' : 'This server has no chat model yet. Ask the owner to add one.') : 'Loading the models…')
    : full ? `${runs.size === 1 ? 'Another chat is' : `${runs.size} other chats are`} still being answered, as many as this server answers at once. Stop one or wait for one to finish.` : null;
  const changes = samplingChanges(sampling);
  const empty = !conv || conv.messages.length === 0;

  if (!allowed) {
    return (
      <PageTransition className="chat-root chat-root--denied">
        <EmptyState
          illustration={<EmptyChat />} artWidth={280} title="Chat is not available for your role"
          description="Talking to the language models needs the operator or owner role. Your role can read the monitor. Ask the owner if you need more."
        />
      </PageTransition>
    );
  }

  const activeCall = liveMode ? savedCall ?? selectedCall : null;
  const openLive = (id: string | null) => {
    setListOpen(false);
    if (id && id === activeCall) return;
    navigate(id ? `/live?call=${encodeURIComponent(id)}` : `/live?fresh=${Date.now()}`);
  };
  const list = (
    <ConversationList
      {...(has('agents') ? { liveHistory: { store: liveCalls, active: activeCall, open: openLive } } : {})}
      ref={listRef} conversations={saved} activeId={conv?.id ?? null} runningIds={runningIds}
      incognito={incognitoChats} onNewIncognito={newIncognitoChat} onEndIncognito={endIncognito}
      onOpen={openConv} onNew={newChat} onRename={rename} onPin={pin} onDelete={remove} onDeleteMany={removeMany} sync={syncView} onExportOne={exportOne} onExportAll={exportAll} onImport={(f) => void importFile(f)}
    />
  );


  const info = (
    <ChatInfo
      compact={{ enabled: sampling.autoCompact, canCompact, canUndo: hasSummary && !runHere, hasSummary, busy, pending: runHere?.manualCompact === true, onCompact: () => void compactChat(), onUndo: undoCompact }}
      conv={conv} model={model} status={llm.data} view={ctxView} panel={panel} thinking={sampling.thinking} incognito={incognito}
      synced={!!syncView && syncView.status.phase !== 'off'} web={{ available: access.allowed, on: toolsOn }}
      media={{ available: media.available, on: mediaOn, tools: mediaOn ? media.tools : [] }} memory={{ on: memoryOn, chars: memoryText.data?.length ?? 0 }}
    />
  );
  return (
    <PageTransition className={clsx('chat-root', compact && 'chat-root--compact', !compact && sideHidden && 'chat-root--noside', !liveMode && !panel.narrow && panel.open && 'chat-root--info', incognito && 'chat-root--incognito')}>
      {compact ? (
        <Drawer open={listOpen} onClose={() => setListOpen(false)} side="left" title="Chats" width={340} className="chat-listdrawer">{list}</Drawer>
      ) : !sideHidden ? (
        <aside className="chat-side" aria-label="Chats">{list}</aside>
      ) : null}

      {liveMode ? (
        <section className="chat-main">
          <header className="chat-head">
            <IconButton label={compact ? 'Open the chat list' : sideHidden ? 'Show the chat list' : 'Hide the chat list'} variant="ghost" onClick={toggleSide}>
              {compact || sideHidden ? <PanelLeft size={18} /> : <PanelLeftClose size={18} />}
            </IconButton>
            <strong>Live</strong>
            <IconButton label="Start another Live chat" variant="ghost" onClick={() => openLive(null)}><MessageSquarePlus size={17} /></IconButton>
          </header>
          <LivePane key={liveKey} callId={selectedCall} onSaved={setSavedCall} models={chatModels ?? []} active={defaultId} />
        </section>
      ) : <>
      <section className={clsx('chat-main', dragging && 'chat-main--drag')} onDragEnter={onDragEnter} onDragLeave={onDragLeave} onDragOver={(e) => { if (hasFiles(e)) e.preventDefault(); }} onDrop={onDrop} style={{ '--chat-dock-h': `${dockH}px` } as CSSProperties}>
        <header className="chat-head">
          <span className="chat-head__menu">
            <Tooltip content={compact ? 'Chats' : sideHidden ? 'Show the chat list' : 'Hide the chat list'}>
              <IconButton label={compact ? 'Open the chat list' : sideHidden ? 'Show the chat list' : 'Hide the chat list'} aria-expanded={compact ? listOpen : !sideHidden} variant="ghost" onClick={toggleSide}>
                {compact || sideHidden ? <PanelLeft size={18} /> : <PanelLeftClose size={18} />}
              </IconButton>
            </Tooltip>
          </span>
          <div className="chat-head__titles">
            {renaming && conv ? (
              <input
                className="chat-head__rename" defaultValue={conv.title} autoFocus aria-label="Chat title" maxLength={120}
                onBlur={(e) => { if (e.target.value.trim()) rename(conv.id, e.target.value.trim()); setRenaming(false); }}
                onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); if (e.key === 'Escape') setRenaming(false); }}
              />
            ) : (
              <h1 className="chat-head__title" title={conv?.title} onDoubleClick={() => conv && setRenaming(true)}>
                {conv?.pinned && <Pin size={13} className="chat-head__pin" />}
                <span className="mp-truncate">{conv?.title ?? (incognito ? 'New incognito chat' : 'New chat')}</span>
              </h1>
            )}
          </div>
          {incognito && (
            <Tooltip content="Incognito: this chat lives in this tab only. Nothing is saved in the browser, the server keeps no prompt or answer, and its pictures and sounds are deleted when it ends.">
              <span className="mp-incognito-badge" data-testid="chat-incognito-badge"><EyeOff size={13} aria-hidden /> <span>Incognito</span></span>
            </Tooltip>
          )}
          {ownPrompt.trim() !== '' && (
            <Tooltip content="This chat has its own instructions. Click to read or change them.">
              <button type="button" className="chat-head__flag" data-testid="chat-instructions-flag" onClick={() => setInstructionsOpen(true)}>
                <ScrollText size={14} aria-hidden /> <span>Instructions</span>
              </button>
            </Tooltip>
          )}
          <ModelPicker models={chatModels} value={model?.id ?? null} onChange={(id) => modelChoice.set(id)} loading={models.loading} error={models.error !== null} defaultId={defaultId} live={live} />
          <ContextMeter view={ctxView} onClick={() => panel.show('context')} tipSide="bottom" className="chat-head__ctx" data-testid="chat-context-meter" />
          <Tooltip content="Sampling: thinking, temperature, limits">
            <IconButton label="Sampling settings" variant="ghost" onClick={() => setSamplingOpen(true)} className="chat-head__samp">
              <SlidersHorizontal size={18} />
              {changes > 0 && <span className="chat-head__badge" role="img" aria-label={`${changes} changed`} />}
            </IconButton>
          </Tooltip>
          <Tooltip content={`${panel.shown ? 'Hide' : 'Show'} the chat info (Ctrl+.)`}>
            <IconButton label={panel.shown ? 'Hide the chat info' : 'Show the chat info'} aria-expanded={panel.shown} variant="ghost" onClick={panel.toggle} data-testid="chat-info-toggle">
              <PanelRight size={18} />
            </IconButton>
          </Tooltip>
          <span className="chat-head__new">
            <Tooltip content="New chat">
              <IconButton label="New chat" variant="ghost" onClick={newChat}><MessageSquarePlus size={18} /></IconButton>
            </Tooltip>
            <Tooltip content="New incognito chat: nothing is kept">
              <IconButton label="New incognito chat" variant="ghost" onClick={newIncognitoChat} data-testid="chat-head-incognito"><EyeOff size={18} /></IconButton>
            </Tooltip>
          </span>
          <Menu
            label="Chat actions"
            trigger={<IconButton label="Chat actions" variant="ghost"><MoreHorizontal size={18} /></IconButton>}
            items={[
              { id: 'rename', label: 'Rename', icon: <Pencil size={15} />, disabled: !conv, onSelect: () => setRenaming(true) },
              { id: 'pin', label: conv?.pinned ? 'Unpin' : 'Pin to top', icon: conv?.pinned ? <PinOff size={15} /> : <Pin size={15} />, disabled: !conv || incognito, onSelect: () => conv && pin(conv.id, !conv.pinned) },
              { id: 'compact', label: 'Compact now', icon: <FoldVertical size={15} />, disabled: !canCompact, onSelect: () => void compactChat() },
              ...(hasSummary ? [{ id: 'undo-compact', label: 'Undo compaction', icon: <Undo2 size={15} />, disabled: !!runHere, onSelect: undoCompact }] : []),
              { id: 'instructions', label: ownPrompt.trim() ? 'Edit instructions…' : 'Instructions for this chat…', icon: <ScrollText size={15} />, onSelect: () => setInstructionsOpen(true) },
              ...(media.available ? [{ id: 'media', label: mediaOn ? 'Turn media tools off' : 'Turn media tools on', icon: <Sparkles size={15} />, onSelect: () => setMediaTools(!mediaOn) }] : []),
              ...(access.allowed ? [{ id: 'tools', label: toolsOn ? 'Turn web tools off' : 'Turn web tools on', icon: <Globe size={15} />, disabled: !toolsOn && !toolsUsable, onSelect: () => setTools(!toolsOn) }] : []),
              { separator: true },
              { id: 'md', label: 'Save chat as Markdown', icon: <FileDown size={15} />, disabled: empty, onSelect: () => conv && exportOne(conv.id) },
              { id: 'onejson', label: 'Save chat as JSON', icon: <FileJson size={15} />, disabled: empty, onSelect: () => conv && exportOneJson(conv.id) },
              { id: 'json', label: 'Export all chats (JSON)', icon: <Download size={15} />, disabled: saved.length === 0, onSelect: exportAll },
              { id: 'import', label: 'Import chats…', icon: <FileUp size={15} />, onSelect: () => document.getElementById('chat-import-input')?.click() },
              { id: 'find', label: 'Find in this chat', icon: <Search size={15} />, disabled: empty, onSelect: () => { setFindOpen(true); setFindFocus((n) => n + 1); } },
              { id: 'keys', label: 'Keyboard shortcuts', icon: <Keyboard size={15} />, onSelect: () => setShortcutsOpen(true) },
              { separator: true },
              { id: 'incognito', label: 'New incognito chat', icon: <EyeOff size={15} />, onSelect: newIncognitoChat },
              ...(conv?.incognito ? [{ id: 'end', label: 'End incognito chat', icon: <X size={15} />, danger: true, onSelect: () => endIncognito(conv.id) }] : []),
              { id: 'delete', label: 'Delete chat', icon: <Trash2 size={15} />, danger: true, disabled: !conv, onSelect: () => conv && remove(conv.id) },
            ]}
          />
          <input id="chat-import-input" type="file" accept="application/json,.json" hidden tabIndex={-1} aria-hidden onChange={(e) => { const f = e.target.files?.[0]; if (f) void importFile(f); e.target.value = ''; }} />
        </header>

        {empty ? (
          <div className="chat-empty" style={{ paddingBottom: dockH + 8 }}>
            <Stagger className="chat-empty__in" key={conv?.id ?? 'new'}>
              <StaggerItem className="chat-empty__art"><EmptyChat width="100%" /></StaggerItem>
              <StaggerItem>
                <h2 className="chat-empty__hello mp-display">{greeting(user?.username)}<span className="mp-grad-text">.</span></h2>
                <p className="chat-empty__sub">Fresh out of the oven and ready to talk. Ask a question, drop in a file, or start from one of these.</p>
                {incognito ? (
                  <p className="chat-empty__local chat-empty__local--incognito" data-testid="chat-incognito-empty"><EyeOff size={13} aria-hidden /> Incognito: this chat stays in this tab only. Nothing is saved in the browser, the server keeps no prompt or answer, and what it makes is deleted when you end it or close the tab.</p>
                ) : (
                  syncView && syncView.status.phase !== 'off' ? (
                    <p className="chat-empty__local"><Cloud size={13} aria-hidden /> Chats are saved on the server for you alone and follow you to any browser you sign in on.</p>
                  ) : (
                    <p className="chat-empty__local"><HardDrive size={13} aria-hidden /> Chats are stored in this browser, not on the server. Export them to keep a copy.</p>
                  )
                )}
                {(() => {
                  // Chat has no page header: its explainer (explainers/registry.ts) sits under the greeting.
                  const how = explainerFor('/chat');
                  return how ? <div className="chat-empty__how"><ExplainerButton title={how.title} tagline={how.tagline} video={how.video} poster={how.poster} label="How chat works" /></div> : null;
                })()}
              </StaggerItem>
              <div className="chat-empty__cards">
                {SUGGESTIONS.filter((s) => !('vision' in s) || vision).map((s) => (
                  <StaggerItem key={s.title}>
                    <button type="button" className={clsx('chat-sugg', `chat-sugg--${s.tone}`)} onClick={() => composer.current?.setText(s.text)}>
                      <span className="chat-sugg__icon">{s.icon}</span>
                      <span className="chat-sugg__title">{s.title}</span>
                      <span className="chat-sugg__text">{s.text.trim().replace(/:$/, '.')}</span>
                      <Sparkles size={14} className="chat-sugg__spark" />
                    </button>
                  </StaggerItem>
                ))}
              </div>
            </Stagger>
          </div>
        ) : (
          <ChatMediaProvider {...(!busy && !blocked ? { send: (text: string) => send(text, []) } : {})}>
            <ChatVoiceProvider readAloud={voice.readAloud}>
              <Transcript
                convId={conv.id} messages={conv.messages} forks={conv.forks} run={runHere} busy={busy} showThinking={sampling.showThinking} modelLabel={modelLabel}
                onEdit={editMessage} onRegenerate={regenerate} onDelete={delMessage} onRetry={retry} onSwitchBranch={pickBranch} onBranch={branchOut} bottomPad={dockH + 20}
                find={{ open: findOpen, focusKey: findFocus, onClose: () => setFindOpen(false) }}
              />
            </ChatVoiceProvider>
          </ChatMediaProvider>
        )}

        <div className="chat-dockwrap" ref={dock}>
          {incognito && (
            <div className="chat-incognito-bar" role="note" data-testid="chat-incognito-bar">
              <EyeOff size={14} aria-hidden />
              <span>Incognito. Nothing from this chat is kept: it is gone when you end it or close the tab.</span>
              {conv?.incognito && <button type="button" className="chat-incognito-bar__end" onClick={() => endIncognito(conv.id)}>End</button>}
            </div>
          )}
          <Composer
            key={`${incognito ? 'incognito:' : ''}${chatSlot(conv?.id)}`} conversationId={conv?.id ?? null} incognito={incognito}
            ref={composer} blocked={blocked} blockedAction={!model && models.data && !models.error && has('admin') ? <Link to="/models">Add one in the Models page</Link> : undefined} running={runHere !== null} vision={vision} modelLabel={modelName || 'This model'}
            thinking={sampling.thinking} onToggleThinking={() => samplingStore.set({ ...sampling, thinking: !sampling.thinking })}
            tools={{ available: access.allowed, on: toolsOn, reason: access.reason }} onToggleTools={() => setTools(!toolsOn)}
            media={{ available: media.available, on: mediaOn, kinds: media.kinds }} onToggleMedia={() => setMediaTools(!mediaOn)}
            dictation={voice.readAloud ? { available: voice.dictate, reason: voice.reason } : undefined}
            onTasteTest={incognito ? undefined : (text) => navigate(`/workflows/taste-test${text ? `?prompt=${encodeURIComponent(text.slice(0, 4000))}` : ''}`)}
            onOpenSampling={() => setSamplingOpen(true)} onSend={send} onStop={() => { if (runHere) stopRun(runHere.convId); }}
            placeholder={model ? `Message ${modelName}` : 'Ask anything'}
          />
        </div>

        <AnimatePresence>
          {dragging && (
            <motion.div className="chat-drop" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} aria-hidden>
              <motion.div className="chat-drop__card" initial={{ scale: 0.92 }} animate={{ scale: 1 }} transition={{ type: 'spring', stiffness: 420, damping: 26 }}>
                <ImagePlus size={28} />
                <strong>Drop to attach</strong>
                <span>{vision ? 'Images and text files' : `Text files only: ${modelName || 'this model'} cannot read images`}</span>
              </motion.div>
            </motion.div>
          )}
        </AnimatePresence>
      </section>

      {!panel.narrow && panel.open && <div className="chat-info">{info}</div>}
      <Drawer open={panel.narrow && panel.shown} onClose={panel.close} title="Chat info" width={380} className="chat-infodrawer">{info}</Drawer>

      <SamplingDrawer
        open={samplingOpen} onClose={() => setSamplingOpen(false)} value={sampling} onApply={(s) => samplingStore.set(s)}
        modelLabel={modelName}
      />
      <InstructionsDialog open={instructionsOpen} onClose={() => setInstructionsOpen(false)} value={ownPrompt} fallback={sampling.systemPrompt} isNew={!conv} onSave={setInstructions} />
      <ShortcutsDialog open={shortcutsOpen} onClose={() => setShortcutsOpen(false)} />
      </>}
    </PageTransition>
  );
}

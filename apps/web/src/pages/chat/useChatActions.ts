/**
 * The chat page's actions on chats and messages (ChatPage.tsx): rename, pin, delete with undo, export and import, and
 * the message actions (edit, regenerate, delete, branches, retry). Moved out of ChatPage unchanged (UI-41).
 */
import { useCallback, type RefObject } from 'react';
import { useNavigate } from 'react-router';
import { useToast } from '@moonpie/ui';
import type { ComposerHandle } from './Composer';
import { stopRun } from './lib/engine';
import { forgetChatDraft } from './lib/drafts';
import {
  appendMessage, branchConversation, conversationToMarkdown, deleteMessage, exportFileName, forkAt, mergeImport, newId, parseStore, removeConversation, storeToJson,
  switchBranch, updateConversation, upsertConversation, withoutIncognito, type ChatMsg, type Conversation,
} from './lib/model';
import { chatStore, updateChats } from './lib/store';

function download(name: string, text: string, type: string): void {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 2000);
}

/** True when the chat list lives in a drawer instead of the left column. */

export interface ChatActionsInput {
  conversationId: string | undefined;
  conv: Conversation | null;
  /** This chat cannot start an answer now (it has one in flight, or every slot is taken). */
  busy: boolean;
  begin: (convId: string) => void;
  endIncognito: (id: string, quiet?: boolean) => void;
  modelLabel: (id: string | undefined) => string;
  /** Chats another user of this browser saved on the server: never exported. */
  foreign: readonly string[];
  composer: RefObject<ComposerHandle | null>;
}

export function useChatActions({ conversationId, conv, busy, begin, endIncognito, modelLabel, foreign, composer }: ChatActionsInput) {
  const navigate = useNavigate();
  const toast = useToast();
  const rename = useCallback((id: string, title: string) => updateChats((d) => updateConversation(d, id, (c) => ({ ...c, title, titleEdited: true }))), []);
  const pin = useCallback((id: string, pinned: boolean) => updateChats((d) => updateConversation(d, id, (c) => ({ ...c, pinned }))), []);
  const remove = useCallback((id: string) => {
    const gone = chatStore.get().conversations.find((c) => c.id === id);
    if (!gone) return;
    // Deleting an incognito chat ends it: there is no undo, its media is gone from the server.
    if (gone.incognito) {
      endIncognito(id);
      return;
    }
    stopRun(id);
    updateChats((d) => removeConversation(d, id));
    forgetChatDraft(id);
    if (id === conversationId) navigate('/chat', { replace: true });
    toast.toast({
      title: 'Chat deleted', description: gone.title, duration: 6000,
      action: { label: 'Undo', onClick: () => updateChats((d) => upsertConversation(d, gone)) },
    });
  }, [conversationId, navigate, toast, endIncognito]);

  const removeMany = useCallback((ids: string[]) => {
    const wanted = new Set(ids);
    const gone = chatStore.get().conversations.filter((c) => wanted.has(c.id) && !c.incognito);
    if (gone.length === 0) return;
    for (const id of wanted) stopRun(id);
    const goneIds = new Set(gone.map((c) => c.id));
    updateChats((d) => ({ ...d, conversations: d.conversations.filter((c) => !goneIds.has(c.id)) }));
    for (const id of goneIds) forgetChatDraft(id);
    if (conversationId && goneIds.has(conversationId)) navigate('/chat', { replace: true });
    toast.toast({
      title: `${gone.length} ${gone.length === 1 ? 'chat' : 'chats'} deleted`, description: gone.length === 1 ? gone[0]!.title : 'Undo brings them all back.', duration: 8000,
      action: { label: 'Undo', onClick: () => updateChats((d) => gone.reduce((acc, c) => upsertConversation(acc, c), d)) },
    });
  }, [conversationId, navigate, toast]);

  const exportOne = useCallback((id: string) => {
    const c = chatStore.get().conversations.find((x) => x.id === id);
    if (!c) return;
    download(exportFileName('md'), conversationToMarkdown(c, { modelLabel: (m) => modelLabel(m), includeThinking: true }), 'text/markdown;charset=utf-8');
    toast.ok('Saved as Markdown', c.title);
  }, [modelLabel, toast]);
  const exportOneJson = useCallback((id: string) => {
    const c = chatStore.get().conversations.find((x) => x.id === id);
    if (!c) return;
    download(exportFileName('json'), storeToJson({ version: 1, conversations: [c] }), 'application/json');
    toast.ok('Saved as JSON', `${c.title}: every branch and attachment included. Import it in any Moon-Pie chat.`);
  }, [toast]);
  const exportAll = useCallback(() => {
    const others = new Set(foreign);
    const all = withoutIncognito(chatStore.get());
    const d = { ...all, conversations: all.conversations.filter((c) => !others.has(c.id)) };
    download(exportFileName('json'), storeToJson(d), 'application/json');
    toast.ok('Export ready', `${d.conversations.length} ${d.conversations.length === 1 ? 'chat' : 'chats'} saved as JSON, attachments included.`);
  }, [toast, foreign]);
  const importFile = useCallback(async (file: File) => {
    try {
      if (file.size > 64 * 1024 * 1024) throw new Error('That file is larger than 64 MB.');
      const incoming = parseStore(await file.text());
      const res = mergeImport(chatStore.get(), incoming);
      chatStore.set(res.data);
      toast.ok(
        res.added === 0 ? 'Nothing new to import' : `Imported ${res.added} ${res.added === 1 ? 'chat' : 'chats'}`,
        res.skipped > 0 ? `${res.skipped} already here and up to date.` : undefined,
      );
    } catch (e) {
      toast.toast({ tone: 'danger', title: 'Import failed', description: e instanceof Error ? e.message : 'The file could not be read.' });
    }
  }, [toast]);

  // Message actions. Each leaves the store consistent before a new answer starts.
  const convId = conv?.id ?? null;
  const editMessage = useCallback((id: string, text: string) => {
    if (!convId || busy) return;
    updateChats((d) => updateConversation(d, convId, (c) => {
      const old = c.messages.find((m) => m.id === id);
      if (!old) return c;
      const next: ChatMsg = { id: newId('m'), role: 'user', content: text, createdAt: Date.now() };
      if (old.attachments) next.attachments = old.attachments;
      // The old text and everything after it stay reachable as a branch.
      return appendMessage(forkAt(c, id), next);
    }));
    begin(convId);
  }, [convId, busy, begin]);
  const regenerate = useCallback((id: string) => {
    if (!convId || busy) return;
    updateChats((d) => updateConversation(d, convId, (c) => forkAt(c, id)));
    const after = chatStore.get().conversations.find((c) => c.id === convId);
    if (after && after.messages[after.messages.length - 1]?.role === 'user') begin(convId);
  }, [convId, busy, begin]);
  const delMessage = useCallback((id: string) => {
    if (!convId || busy) return;
    const before = chatStore.get().conversations.find((c) => c.id === convId);
    updateChats((d) => updateConversation(d, convId, (c) => deleteMessage(c, id)));
    if (before) toast.toast({ title: 'Message deleted', duration: 6000, action: { label: 'Undo', onClick: () => updateChats((d) => upsertConversation(d, before)) } });
  }, [convId, busy, toast]);
  const pickBranch = useCallback((key: string, index: number) => {
    if (!convId || busy) return;
    updateChats((d) => updateConversation(d, convId, (c) => switchBranch(c, key, index)));
  }, [convId, busy]);
  const branchOut = useCallback((id: string) => {
    const src = convId ? chatStore.get().conversations.find((c) => c.id === convId) : null;
    const copy = src ? branchConversation(src, id) : null;
    if (!copy) return;
    updateChats((d) => upsertConversation(d, copy));
    navigate(`/chat/${copy.id}`);
    toast.ok('Branched into a new chat', 'It holds the conversation up to that answer. The original is unchanged.');
    requestAnimationFrame(() => composer.current?.focus());
  }, [convId, navigate, toast]);
  const retry = useCallback(() => {
    if (convId && !busy) begin(convId);
  }, [convId, busy, begin]);

  return { rename, pin, remove, removeMany, exportOne, exportOneJson, exportAll, importFile, editMessage, regenerate, delMessage, pickBranch, branchOut, retry };
}

/**
 * Half-written messages, one per conversation: switching chats no longer carries the text (and attached files) into
 * another chat, and leaving /chat or reloading no longer drops it. Text of normal chats is kept in sessionStorage
 * (this tab only); incognito chats never touch storage, their drafts stay in memory. Attachments are never stored:
 * they live in memory, per conversation, until the message is sent or the page is closed.
 */
import { clearDraft } from '@moonpie/ui';
import type { ChatAttachment } from './model';

/** The draft slot of a conversation (`new` for the chat not started yet). */
export const chatSlot = (convId: string | null | undefined): string => convId ?? 'new';
export const chatDraftKey = (convId: string | null | undefined): string => `chat:${chatSlot(convId)}`;

const memory = new Map<string, string>();
/** sessionStorage stand-in for incognito chats: same API, nothing written anywhere. */
export const memoryDraftStorage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> = {
  getItem: (k) => memory.get(k) ?? null,
  setItem: (k, v) => { memory.set(k, v); },
  removeItem: (k) => { memory.delete(k); },
};

const attachments = new Map<string, ChatAttachment[]>();
export const attachmentDrafts = {
  get: (slot: string): ChatAttachment[] => attachments.get(slot) ?? [],
  set(slot: string, list: ChatAttachment[]): void {
    if (list.length) attachments.set(slot, list);
    else attachments.delete(slot);
  },
};

/** Forget everything drafted for a conversation (it was deleted). */
export function forgetChatDraft(convId: string): void {
  clearDraft(chatDraftKey(convId));
  clearDraft(chatDraftKey(convId), memoryDraftStorage);
  attachments.delete(chatSlot(convId));
  attachments.delete(`incognito:${chatSlot(convId)}`);
}

/**
 * Calls of the server's chat history (`/api/chat/conversations*`, docs/CHAT-HISTORY.md). Every call is sent as an
 * ordinary request (`incognito: null`): it never carries an incognito session, even while one is active on the page,
 * and an incognito chat is never handed to these functions in the first place.
 */
import {
  CHAT_HISTORY_ROUTES, type ChatConversationList, type ChatConversationOne, type ChatConversationSummary,
} from '@moonpie/shared';
import { request } from '../../../api';
import type { Conversation } from './model';

const one = (id: string): string => CHAT_HISTORY_ROUTES.one.replace(':id', encodeURIComponent(id));

export interface HistoryApi {
  list(signal?: AbortSignal): Promise<ChatConversationList>;
  get(id: string, signal?: AbortSignal): Promise<ChatConversationOne>;
  put(conversation: Conversation, force?: boolean): Promise<{ summary: ChatConversationSummary }>;
  remove(ids: readonly string[]): Promise<{ deleted: number }>;
}

export const historyApi: HistoryApi = {
  list: (signal) => request<ChatConversationList>('GET', CHAT_HISTORY_ROUTES.list, { signal, incognito: null }),
  get: (id, signal) => request<ChatConversationOne>('GET', one(id), { signal, incognito: null }),
  put: (conversation, force) => request('PUT', one(conversation.id), { body: force ? { conversation, force: true } : { conversation }, incognito: null }),
  remove: (ids) =>
    ids.length === 1
      ? request<{ deleted: number }>('DELETE', one(ids[0]!), { incognito: null })
      : request<{ deleted: number }>('POST', CHAT_HISTORY_ROUTES.bulkDelete, { body: { ids }, incognito: null }),
};

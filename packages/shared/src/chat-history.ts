import { z } from 'zod';

/**
 * Web chat history kept on the server (docs/CHAT-HISTORY.md). Each signed-in user has their own list; nobody else,
 * admins included, can read it through these routes. The conversation itself is the web chat's own JSON (opaque to
 * the server apart from a few checks). Incognito chats are never sent and are refused if they are.
 */
export const CHAT_HISTORY_ROUTES = {
  /** GET: summaries of every conversation (and recent deletions) of the signed-in user. */
  list: '/api/chat/conversations',
  /** GET / PUT / DELETE one conversation. */
  one: '/api/chat/conversations/:id',
  /** POST `{ ids }`: delete several at once. */
  bulkDelete: '/api/chat/conversations/delete',
} as const;

/** Largest stored conversation (JSON bytes). Bigger ones are sent with their attachment payloads left out. */
export const CHAT_CONVERSATION_MAX_BYTES = 8 * 1024 * 1024;
/** Total stored per user (JSON bytes). */
export const CHAT_HISTORY_USER_MAX_BYTES = 256 * 1024 * 1024;
/** Conversations per user. */
export const CHAT_HISTORY_USER_MAX_COUNT = 5000;
/** How long a deletion is remembered, so other devices drop their copy too (seconds). */
export const CHAT_TOMBSTONE_TTL_S = 90 * 24 * 3600;
/** Ids per bulk delete. */
export const CHAT_BULK_DELETE_MAX = 500;

/** Conversation ids as the web chat makes them (`c_...`), or any short safe id. */
export const ChatConversationIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,80}$/, 'a conversation id is 1-80 letters, digits, _ or -');

export const ChatConversationSummarySchema = z.object({
  id: z.string(),
  title: z.string(),
  pinned: z.boolean(),
  /** Epoch milliseconds, as the web chat keeps them. */
  created_at: z.number(),
  updated_at: z.number(),
  messages: z.number().int(),
  bytes: z.number().int(),
  /** True for a deletion remembered for other devices; title and sizes are empty. */
  deleted: z.boolean(),
  /** Goes up on every write or deletion: a device that saw a lower one fetches the conversation again. */
  rev: z.number().int(),
});
export type ChatConversationSummary = z.infer<typeof ChatConversationSummarySchema>;

export const ChatConversationListSchema = z.object({
  conversations: z.array(ChatConversationSummarySchema),
  usage: z.object({ bytes: z.number().int(), count: z.number().int(), max_bytes: z.number().int(), max_count: z.number().int() }),
});
export type ChatConversationList = z.infer<typeof ChatConversationListSchema>;

/** `PUT /api/chat/conversations/:id`. `conversation.id` must match the path; `incognito` must be absent. */
export const ChatConversationPutSchema = z.object({
  conversation: z
    .object({
      id: ChatConversationIdSchema,
      title: z.string().max(400),
      pinned: z.boolean().optional(),
      createdAt: z.number(),
      updatedAt: z.number(),
      messages: z.array(z.unknown()),
    })
    .loose(),
  /**
   * Write even when the stored copy is newer (the person chose this copy). Without it a newer stored copy answers
   * 409 `conflict` and the client takes the server's.
   */
  force: z.boolean().optional(),
});
export type ChatConversationPut = z.infer<typeof ChatConversationPutSchema>;

export const ChatConversationOneSchema = z.object({ conversation: z.record(z.string(), z.unknown()), summary: ChatConversationSummarySchema });
export type ChatConversationOne = z.infer<typeof ChatConversationOneSchema>;

export const ChatBulkDeleteSchema = z.object({ ids: z.array(ChatConversationIdSchema).min(1).max(CHAT_BULK_DELETE_MAX) });
export type ChatBulkDelete = z.infer<typeof ChatBulkDeleteSchema>;
export const ChatBulkDeleteResultSchema = z.object({ deleted: z.number().int() });

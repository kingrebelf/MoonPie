/**
 * Per-owner global agent memory on the server (`/api/agents/memory*`, scope `agents`): the memories every
 * server-side session of an API key or user sees, readable and writable over HTTP so the desktop app can show,
 * edit and sync them (docs/MEMORY-SYNC.md).
 */
import { z } from 'zod';

export const AGENT_MEMORY_ROUTES = {
  /** GET: list (`?content=1` adds bodies, `?q=` searches). */
  list: '/api/agents/memory',
  /** GET one (`?name=`), PUT create/replace (`name` in the body), DELETE (`?name=`). */
  one: '/api/agents/memory/item',
} as const;

export const AGENT_MEMORY_TYPES = ['user', 'feedback', 'project', 'reference'] as const;
export type AgentMemoryType = (typeof AGENT_MEMORY_TYPES)[number];

export const AGENT_MEMORY_LIMITS = { name: 120, description: 500, content: 200_000, count: 2000 } as const;

export interface AgentMemoryItem {
  name: string;
  description: string;
  type: AgentMemoryType;
  file: string;
  /** ISO 8601; missing on memories written by hand. */
  updated?: string;
  /** Optional end of validity (ISO 8601): after it the memory is old (docs/MEMORY-RECALL.md, "Facts that expire"). */
  valid_until?: string;
  /** Optional name of the memory that replaced this one; the memory is then old. */
  superseded_by?: string;
  /** Content hash (name, description, type, body, and the two fields above when set), the same the sync uses. */
  hash: string;
  /** With `?content=1` only. */
  content?: string;
}

export interface AgentMemoryList {
  items: AgentMemoryItem[];
}

export interface AgentMemorySearchHit {
  name: string;
  description: string;
  type: AgentMemoryType;
  file: string;
  updated?: string;
  score: number;
  matched: string[];
  snippet: string;
}

export interface AgentMemorySearchResult {
  query: string;
  hits: AgentMemorySearchHit[];
}

export const AgentMemoryNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(AGENT_MEMORY_LIMITS.name)
  .refine((s) => !/[\u0000-\u001f]/.test(s), 'control characters are not allowed');

export const AgentMemoryPutSchema = z.object({
  name: AgentMemoryNameSchema,
  description: z.string().max(AGENT_MEMORY_LIMITS.description).default(''),
  type: z.enum(AGENT_MEMORY_TYPES).default('project'),
  content: z.string().max(AGENT_MEMORY_LIMITS.content),
  /** Keep this time instead of "now" (sync); must not be in the future by more than a day. */
  updated: z.string().datetime({ offset: true }).optional(),
  /** End of validity (ISO 8601 time or YYYY-MM-DD); '' clears it, absent keeps what the memory has. */
  valid_until: z.union([z.literal(''), z.string().datetime({ offset: true }), z.string().regex(/^\d{4}-\d{2}-\d{2}$/)]).optional(),
  /** Name of the memory that replaced this one; '' clears it, absent keeps what the memory has. */
  superseded_by: z.union([z.literal(''), AgentMemoryNameSchema]).optional(),
});
export type AgentMemoryPut = z.input<typeof AgentMemoryPutSchema>;

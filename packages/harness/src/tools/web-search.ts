import { z } from 'zod';
import { errorMessage } from '../util/async.js';
import { clip } from '../util/truncate.js';
import { defineTool, type ToolResult } from './types.js';

export interface WebSearchResult {
  title: string;
  url: string;
  snippet?: string;
}

/** Pluggable search backend. */
export interface WebSearchProvider {
  search(query: string, options: { maxResults: number; signal?: AbortSignal }): Promise<WebSearchResult[]>;
}

export interface ServerWebSearchOptions {
  /** Moon-Pie server base URL, with or without a trailing `/v1`. */
  serverBaseUrl: string;
  apiKey?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

/**
 * Default provider: POST `${serverBaseUrl}/v1/tools/web-search` with
 * `{ query, max_results }`; expects `{ results: [{ title, url, snippet }] }`.
 */
export function createServerWebSearch(options: ServerWebSearchOptions): WebSearchProvider {
  const base = options.serverBaseUrl.replace(/\/+$/, '').replace(/\/v1$/, '');
  const fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
  return {
    async search(query, { maxResults, signal }) {
      const timeout = AbortSignal.timeout(options.timeoutMs ?? 30_000);
      const res = await fetchImpl(`${base}/v1/tools/web-search`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(options.apiKey ? { authorization: `Bearer ${options.apiKey}` } : {}) },
        body: JSON.stringify({ query, max_results: maxResults }),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      if (!res.ok) throw new Error(`search service returned ${res.status}${res.status === 404 ? ' (web search is not enabled on the server)' : ''}`);
      const json = (await res.json()) as { results?: unknown };
      const list = Array.isArray(json.results) ? json.results : Array.isArray(json) ? (json as unknown[]) : [];
      return list
        .map((r) => r as Record<string, unknown>)
        .filter((r) => typeof r?.url === 'string')
        .map((r) => ({ title: String(r.title ?? r.url), url: String(r.url), snippet: typeof r.snippet === 'string' ? r.snippet : typeof r.content === 'string' ? r.content : typeof r.description === 'string' ? r.description : undefined }));
    },
  };
}

export const webSearchTool = defineTool({
  name: 'web_search',
  description: 'Search the web. Returns titles, URLs and snippets. Use web_fetch to read a result.',
  schema: z.object({
    query: z.string().min(1).describe('Search query'),
    max_results: z.number().int().min(1).max(20).optional().describe('Default 8'),
  }),
  aliases: { q: 'query', search: 'query', limit: 'max_results', num_results: 'max_results' },
  risk: 'network',
  concurrencySafe: true,
  summarize: (a) => `Search the web for "${clip(a.query, 100)}"`,
  permission: (a) => ({ key: a.query }),
  async execute(args, ctx): Promise<ToolResult> {
    const provider = ctx.services.webSearch;
    if (!provider) return { isError: true, content: 'Web search is unavailable: no search provider is configured. Do not retry; continue without searching or ask the user.' };
    try {
      const results = await provider.search(args.query, { maxResults: args.max_results ?? 8, signal: ctx.signal });
      if (results.length === 0) return { content: `No results for "${args.query}".`, meta: { count: 0 } };
      const body = results.map((r, i) => `${i + 1}. ${r.title}\n   ${r.url}${r.snippet ? `\n   ${clip(r.snippet.replace(/\s+/g, ' '), 400)}` : ''}`).join('\n');
      return { content: body, meta: { count: results.length, results } };
    } catch (err) {
      return { isError: true, content: `Web search failed: ${errorMessage(err)}` };
    }
  },
});

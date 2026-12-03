import { z } from 'zod';
import type { Settings } from '@moonpie/shared';
import { ApiError } from '../http/errors.js';
import { errorMessage } from '../util/misc.js';
import { SsrfError, guardedFetch, type GuardedFetchOptions } from '../util/ssrf.js';

export interface SearchResult {
  title: string;
  url: string;
  snippet: string;
}

/** A web search backend. Register more with `WebTools.registerProvider`; `settings.web_tools.search_provider` picks one. */
export interface SearchProvider {
  name: string;
  search(query: string, options: { maxResults: number; fetch: (url: string, init?: Partial<GuardedFetchOptions>) => ReturnType<typeof guardedFetch> }): Promise<SearchResult[]>;
}

function decodeEntities(text: string): string {
  return text
    .replace(/&#(\d+);/g, (_, code: string) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code: string) => String.fromCodePoint(parseInt(code, 16)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&');
}

function stripTags(html: string): string {
  return decodeEntities(html.replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim();
}

/** Readable text of an HTML page: scripts, styles and markup removed, block elements turned into line breaks. */
export function htmlToText(html: string): string {
  const body = html
    .replace(/<(script|style|noscript|svg|template)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<\/(p|div|section|article|li|tr|h[1-6]|br|header|footer)>|<br\s*\/?>/gi, '\n')
    .replace(/<[^>]*>/g, ' ');
  return decodeEntities(body)
    .split('\n')
    .map((line) => line.replace(/[ \t\r\f\v]+/g, ' ').trim())
    .filter((line) => line.length > 0)
    .join('\n');
}

/** Parse the result list of DuckDuckGo's HTML endpoint. */
export function parseDuckDuckGo(html: string, maxResults: number): SearchResult[] {
  const results: SearchResult[] = [];
  const anchor = /<a[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  const snippets = [...html.matchAll(/<a[^>]*class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/a>/gi)].map((match) => stripTags(match[1] ?? ''));
  let match: RegExpExecArray | null;
  while ((match = anchor.exec(html)) !== null && results.length < maxResults) {
    let url = decodeEntities(match[1] ?? '');
    // Result links go through a redirector that carries the real target in `uddg`.
    const redirect = /[?&]uddg=([^&]+)/.exec(url);
    if (redirect?.[1]) url = decodeURIComponent(redirect[1]);
    if (url.startsWith('//')) url = `https:${url}`;
    if (!/^https?:\/\//i.test(url)) continue;
    results.push({ title: stripTags(match[2] ?? ''), url, snippet: snippets[results.length] ?? '' });
  }
  return results;
}

const duckDuckGo: SearchProvider = {
  name: 'duckduckgo',
  async search(query, { maxResults, fetch }) {
    const response = await fetch(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`, {
      headers: { accept: 'text/html', 'accept-language': 'en' },
    });
    if (response.status !== 200) throw new Error(`search provider answered HTTP ${response.status}`);
    return parseDuckDuckGo(response.body.toString('utf8'), maxResults);
  },
};

export const WebSearchRequestSchema = z.object({
  query: z.string().trim().min(1).max(500),
  max_results: z.number().int().min(1).max(25).default(8),
});

export const WebFetchRequestSchema = z.object({
  url: z.string().min(1).max(4000),
  max_bytes: z.number().int().min(1).optional(),
  /** `text` strips HTML to readable text; `raw` returns the body as received. */
  format: z.enum(['text', 'raw']).default('text'),
});

/** Server-side web helpers for agents. Every outbound request goes through the SSRF guard. */
export class WebTools {
  private readonly providers = new Map<string, SearchProvider>([[duckDuckGo.name, duckDuckGo]]);

  constructor(
    private readonly settings: () => Settings,
    /** Test hook: extra options merged into every guarded fetch. */
    private readonly fetchOverrides: Partial<GuardedFetchOptions> = {},
  ) {}

  registerProvider(provider: SearchProvider): void {
    this.providers.set(provider.name, provider);
  }

  private requireEnabled(): Settings['web_tools'] {
    const settings = this.settings().web_tools;
    if (!settings.enabled) throw new ApiError(403, 'forbidden', 'web tools are turned off on this server (settings.web_tools.enabled)');
    return settings;
  }

  private async fetch(url: string, init: Partial<GuardedFetchOptions> = {}): ReturnType<typeof guardedFetch> {
    const settings = this.settings().web_tools;
    try {
      return await guardedFetch(url, { maxBytes: settings.max_fetch_bytes, timeoutMs: settings.timeout_s * 1000, ...init, ...this.fetchOverrides });
    } catch (error) {
      if (error instanceof SsrfError) throw new ApiError(400, 'invalid_request', `refused to fetch: ${error.message}`, { param: 'url' });
      throw new ApiError(502, 'upstream_error', `fetch failed: ${errorMessage(error)}`);
    }
  }

  async search(input: unknown): Promise<{ query: string; provider: string; results: SearchResult[] }> {
    const settings = this.requireEnabled();
    const request = WebSearchRequestSchema.parse(input);
    const provider = this.providers.get(settings.search_provider);
    if (!provider) throw new ApiError(503, 'model_unavailable', `search provider "${settings.search_provider}" is not installed`);
    try {
      const results = await provider.search(request.query, { maxResults: request.max_results, fetch: (url, init) => this.fetch(url, init) });
      return { query: request.query, provider: provider.name, results };
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new ApiError(502, 'upstream_error', `search failed: ${errorMessage(error)}`);
    }
  }

  async fetchPage(input: unknown): Promise<{ url: string; status: number; content_type: string; truncated: boolean; text: string }> {
    const settings = this.requireEnabled();
    const request = WebFetchRequestSchema.parse(input);
    const response = await this.fetch(request.url, { maxBytes: Math.min(request.max_bytes ?? settings.max_fetch_bytes, settings.max_fetch_bytes) });
    const contentType = response.headers['content-type'] ?? 'application/octet-stream';
    const textual = /^(text\/|application\/(json|xml|xhtml\+xml|javascript))/i.test(contentType);
    if (!textual) throw new ApiError(400, 'invalid_request', `refused to return ${contentType}: only text content can be fetched`);
    const body = response.body.toString('utf8');
    const text = request.format === 'text' && /html/i.test(contentType) ? htmlToText(body) : body;
    return { url: response.url, status: response.status, content_type: contentType, truncated: response.truncated, text };
  }
}

import { z } from 'zod';
import { guardedFetch } from '../net/fetch.js';
import { htmlToMarkdown, htmlToText } from '../net/html.js';
import { SsrfError } from '../net/ssrf.js';
import { errorMessage, isAbortError } from '../util/async.js';
import { clip, truncateMiddle } from '../util/truncate.js';
import { defineTool, type ToolResult } from './types.js';

function decodeBody(body: Buffer, contentType: string): string {
  const charset = /charset=["']?([\w-]+)/i.exec(contentType)?.[1]?.toLowerCase();
  if (charset && charset !== 'utf-8' && charset !== 'utf8') {
    try {
      return new TextDecoder(charset).decode(body);
    } catch {
      // fall back to utf-8
    }
  }
  return body.toString('utf8');
}

export const webFetchTool = defineTool({
  name: 'web_fetch',
  description: 'Fetch a public web page (http/https GET) and return its content as Markdown. Cannot reach localhost or private network addresses.',
  schema: z.object({
    url: z.string().min(1).describe('Full URL including https://'),
    format: z.enum(['markdown', 'text', 'raw']).optional().describe('markdown (default), text, or raw (unconverted body)'),
    max_chars: z.number().int().min(500).optional().describe('Max characters to return'),
  }),
  aliases: { uri: 'url', link: 'url', href: 'url' },
  risk: 'network',
  concurrencySafe: true,
  summarize: (a) => `Fetch ${clip(a.url, 200)}`,
  permission: (a) => ({ url: /^[a-z][a-z0-9+.-]*:\/\//i.test(a.url) ? a.url : `https://${a.url}` }),
  async execute(args, ctx): Promise<ToolResult> {
    const url = /^[a-z][a-z0-9+.-]*:\/\//i.test(args.url) ? args.url : `https://${args.url}`;
    let res;
    try {
      res = await guardedFetch(url, ctx.services.webFetch ?? {}, ctx.signal);
    } catch (err) {
      if (isAbortError(err)) throw err;
      if (err instanceof SsrfError) return { isError: true, content: `Blocked: ${err.message}. This tool only fetches public internet addresses.`, meta: { blocked: true } };
      return { isError: true, content: `Fetch failed: ${errorMessage(err)}` };
    }
    const type = res.contentType.toLowerCase();
    const isHtml = type.includes('html') || (!type && /^\s*<(!doctype|html)/i.test(res.body.subarray(0, 200).toString('utf8')));
    const isText = isHtml || /^text\/|json|xml|javascript|yaml|csv|x-www-form-urlencoded|markdown/.test(type) || type === '';
    if (!isText) return { isError: res.status >= 400, content: `Fetched ${res.url} (HTTP ${res.status}) but the content type "${res.contentType}" is not text (${res.body.length} bytes).`, meta: { status: res.status, contentType: res.contentType } };
    const raw = decodeBody(res.body, res.contentType);
    const format = args.format ?? 'markdown';
    let text = raw;
    if (isHtml && format === 'markdown') text = htmlToMarkdown(raw, res.url);
    else if (isHtml && format === 'text') text = htmlToText(raw);
    const max = Math.min(args.max_chars ?? ctx.maxOutputChars, ctx.maxOutputChars);
    const cut = truncateMiddle(text, max, { headRatio: 0.8, hint: 'The page is longer than the limit.' });
    const header = `URL: ${res.url}\nStatus: ${res.status}${res.redirects.length ? `\nRedirected: ${res.redirects.length} time(s)` : ''}${res.truncated ? '\nNote: the response body exceeded the size cap and was cut.' : ''}\n\n`;
    return {
      content: header + (cut.text.trim() || '(empty response body)'),
      isError: res.status >= 400,
      meta: { status: res.status, url: res.url, contentType: res.contentType, bytes: res.body.length, truncated: res.truncated || cut.truncated },
    };
  },
});

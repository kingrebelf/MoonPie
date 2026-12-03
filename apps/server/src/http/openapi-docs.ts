import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * Plain-English summaries for the OpenAPI document, read from the route tables of docs/API.md, so the hand-written
 * reference stays the one place a route is described. Rows look like `| GET | `/v1/jobs/{id}` | The job |`,
 * `| GET | `/api/pool` | `monitor:read` | Snapshot ... |` or `| Image | POST `/v1/images/generations` | ... |`.
 * A missing or unreadable file gives no summaries; the document is still complete without them.
 */

export interface RouteDoc {
  /** One short sentence. */
  summary: string;
  /** The whole table cell, with the Markdown taken out. */
  description: string;
  /** Query parameter names the reference writes into the path (`/v1/jobs?kind=&state=`). */
  query: string[];
}

const METHOD_LIST = /^(GET|POST|PUT|PATCH|DELETE)(\s*,\s*(GET|POST|PUT|PATCH|DELETE))*$/;
const INLINE = /^`?(GET|POST|PUT|PATCH|DELETE) `?(\/[^`\s|]*)`?$/;

/** `/v1/jobs/{id}`, `/v1/jobs/:id` and `/v1/jobs/*` all become `/v1/jobs/{}`: how a doc row and a route are matched. */
export function routeKey(method: string, path: string): string {
  const bare = path.split('?')[0] ?? path;
  const normal = bare
    .split('/')
    .map((segment) => (segment.startsWith(':') || /^\{[^}]*\}$/.test(segment) || segment === '*' ? '{}' : segment))
    .join('/');
  return `${method.toUpperCase()} ${normal}`;
}

/** Backticks, links, bold and escaped pipes out; spaces collapsed. */
export function plainText(markdown: string): string {
  return markdown
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\\\|/g, '|')
    .replace(/\*\*/g, '')
    .replace(/`/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** The first sentence, at most `max` characters. */
export function firstSentence(text: string, max = 120): string {
  const cut = /^(.+?[.;])(\s|$)/.exec(text);
  let sentence = (cut?.[1] ?? text).replace(/[.;:]$/, '');
  if (sentence.length > max) sentence = `${sentence.slice(0, max - 1).replace(/\s+\S*$/, '')}…`;
  return sentence;
}

/** Split a Markdown table row into cells, keeping `\|` inside a cell. */
function cells(line: string): string[] {
  const inner = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  return inner.split(/(?<!\\)\|/).map((cell) => cell.trim());
}

function queryNames(path: string): string[] {
  const query = path.split('?')[1];
  if (!query) return [];
  return query
    .split('&')
    .map((pair) => (pair.split('=')[0] ?? '').trim())
    .filter((name) => /^[a-z_][a-z0-9_]*$/i.test(name));
}

/** A cell that only names who may call (`admin`, `session`, `none`, `monitor:read`): not a description. */
function isAuthCell(cell: string): boolean {
  return /^(`[a-z0-9:_-]+`(\s*(,|or)\s*`[a-z0-9:_-]+`)*|none|session|setup token|any|-)$/i.test(cell.trim());
}

/** Every route row of a Markdown document, first mention of a route wins. */
export function parseRouteDocs(markdown: string): Map<string, RouteDoc> {
  const out = new Map<string, RouteDoc>();
  let fenced = false;
  const put = (method: string, path: string, text: string): void => {
    if (!path.startsWith('/')) return;
    const key = routeKey(method, path);
    if (out.has(key)) return;
    const description = plainText(text);
    out.set(key, { summary: description ? firstSentence(description) : '', description, query: queryNames(path) });
  };
  for (const line of markdown.split('\n')) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    if (fenced || !line.trim().startsWith('|')) continue;
    const row = cells(line);
    if (row.every((cell) => /^:?-+:?$/.test(cell) || cell === '')) continue;
    const methodAt = row.findIndex((cell) => METHOD_LIST.test(cell));
    if (methodAt >= 0) {
      const methods = (row[methodAt] ?? '').split(',').map((method) => method.trim());
      const pathCell = row[methodAt + 1] ?? '';
      const path = /`(\/[^`]+)`/.exec(pathCell)?.[1]?.trim();
      if (!path) continue;
      const rest = row.slice(methodAt + 2).filter((cell) => cell && !isAuthCell(cell));
      const text = rest[rest.length - 1] ?? '';
      for (const method of methods) put(method, path.split(/\s/)[0] ?? path, text);
      continue;
    }
    // `| Image | POST `/v1/images/generations` | images | fields |` or `| `GET /api/llm/capacity` | llm | ... |`.
    for (const [index, cell] of row.entries()) {
      const match = INLINE.exec(cell.trim());
      if (!match) continue;
      const others = row.filter((_, at) => at !== index && row[at] && !isAuthCell(row[at] ?? ''));
      const text = index > 0 ? (row[0] ?? '') : (others[others.length - 1] ?? '');
      put(match[1] as string, match[2] as string, text);
    }
  }
  return out;
}

let cached: Map<string, RouteDoc> | null = null;

/** docs/API.md of this checkout (or install), parsed once. Empty when the file is not there. */
export function apiReferenceDocs(file: string = fileURLToPath(new URL('../../../../docs/API.md', import.meta.url))): Map<string, RouteDoc> {
  if (cached) return cached;
  try {
    cached = parseRouteDocs(readFileSync(file, 'utf8'));
  } catch {
    cached = new Map();
  }
  return cached;
}

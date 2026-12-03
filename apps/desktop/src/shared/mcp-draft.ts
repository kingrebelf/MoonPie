/**
 * MCP servers of a server project as the settings form edits them: lists and maps as text, one entry per line.
 * Secret values read back from the server as `***`; sending `***` back keeps the stored value.
 */
import type { ProjectPatch, ServerProjectDetail } from './server-projects-api.js';

export type McpServerInput = NonNullable<ProjectPatch['mcp_servers']>[number];

export interface McpDraft {
  name: string;
  transport: 'stdio' | 'http';
  command: string;
  /** One argument per line. */
  args: string;
  url: string;
  /** `NAME=value` per line (env for stdio, headers for http). */
  pairs: string;
  enabled: boolean;
}

export function toDraft(s: ServerProjectDetail['mcp_servers'][number]): McpDraft {
  const pairs = s.transport === 'stdio' ? s.env : s.headers;
  return {
    name: s.name,
    transport: s.transport,
    command: s.command ?? '',
    args: (s.args ?? []).join('\n'),
    url: s.url ?? '',
    pairs: Object.entries(pairs ?? {}).map(([k, v]) => `${k}=${v}`).join('\n'),
    enabled: s.enabled !== false,
  };
}

// Headers are often written `Name: value`, env as `NAME=value`: whichever comes first splits the line.
const sep = (line: string) => (line.includes('=') && (!line.includes(':') || line.indexOf('=') < line.indexOf(':')) ? '=' : ':');

/** Parse `NAME=value` (or `Name: value`) lines; `bad` holds the first line that is neither. */
export function parsePairs(text: string): { ok: Record<string, string> } | { bad: string } {
  const out: Record<string, string> = {};
  for (const line of text.split('\n').map((l) => l.trim()).filter(Boolean)) {
    const at = line.indexOf(sep(line));
    if (at <= 0) return { bad: line };
    out[line.slice(0, at).trim()] = line.slice(at + 1).trim();
  }
  return { ok: out };
}

export function fromDraft(d: McpDraft): { server: McpServerInput } | { error: string } {
  if (!/^[A-Za-z0-9_-]{1,40}$/.test(d.name)) return { error: `"${d.name || '(no name)'}": a name of letters, digits, - and _ (at most 40).` };
  const pairs = parsePairs(d.pairs);
  if ('bad' in pairs) return { error: `${d.name}: "${pairs.bad}" is not NAME=value.` };
  const hasPairs = Object.keys(pairs.ok).length > 0;
  if (d.transport === 'stdio') {
    if (!d.command.trim()) return { error: `${d.name}: a stdio server needs a command.` };
    const args = d.args.split('\n').map((a) => a.trim()).filter(Boolean);
    return { server: { name: d.name, transport: 'stdio', command: d.command.trim(), ...(args.length ? { args } : {}), ...(hasPairs ? { env: pairs.ok } : {}), enabled: d.enabled } };
  }
  if (!/^https?:\/\//i.test(d.url.trim())) return { error: `${d.name}: an http server needs an http:// or https:// URL.` };
  return { server: { name: d.name, transport: 'http', url: d.url.trim(), ...(hasPairs ? { headers: pairs.ok } : {}), enabled: d.enabled } };
}

/** Turn every draft into a server entry, or the first problem in plain words. */
export function draftsToServers(drafts: McpDraft[]): { servers: McpServerInput[] } | { error: string } {
  const servers: McpServerInput[] = [];
  for (const d of drafts) {
    const r = fromDraft(d);
    if ('error' in r) return r;
    servers.push(r.server);
  }
  if (new Set(servers.map((s) => s.name)).size !== servers.length) return { error: 'Two MCP servers have the same name.' };
  return { servers };
}

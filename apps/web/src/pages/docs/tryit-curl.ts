import type { Scope } from '../../api';

/** The part of a try-it panel the curl form needs. */
export interface CurlSpec {
  method: 'GET' | 'POST';
  path: string;
  canStream?: boolean;
  scope: Scope | null;
}

/** The same request as a curl command, with the key read from the environment (the panel itself uses the session). */
export function tryItCurl(spec: CurlSpec, origin: string, query: string, body: string, stream: boolean): string {
  const q = spec.method === 'GET' && query.trim() ? `?${query.trim().replace(/^\?/, '')}` : '';
  const lines = [`curl -s${stream ? 'N' : ''} "${origin}${spec.path}${q}"`];
  if (spec.scope !== null) lines.push('  -H "Authorization: Bearer $MOONPIE_API_KEY"');
  if (spec.method === 'POST') {
    let payload = body.trim();
    try {
      const parsed = JSON.parse(body) as Record<string, unknown>;
      payload = JSON.stringify(spec.canStream ? { ...parsed, stream } : parsed);
    } catch {
      /* keep what is in the editor */
    }
    lines.push('  -H "Content-Type: application/json"', `  -d '${payload.replace(/'/g, `'\\''`)}'`);
  }
  return lines.join(' \\\n');
}

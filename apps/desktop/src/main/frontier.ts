/**
 * Approvals of the frontier CLIs (Claude Code, Codex, Antigravity) running on the Moon-Pie server
 * (docs/FRONTIER-CLIS.md): when one of them, driven from this app's chat or agents, asks before it acts, the
 * question waits on the server; the app shows it and sends the answer back.
 */
import type { FrontierApprovalsResponse } from '@moonpie/shared';
import type { ServerAuth } from './server-api.js';

function headersOf(auth: ServerAuth): Record<string, string> {
  return { ...(auth.apiKey ? { authorization: `Bearer ${auth.apiKey}` } : {}), accept: 'application/json', ...auth.headers };
}

/** Null when the server has no frontier CLIs, or this key may not use them. */
export async function frontierApprovals(auth: ServerAuth, since: number | null, wait: number): Promise<FrontierApprovalsResponse | null> {
  const url = new URL(`${auth.url.replace(/\/+$/, '')}/v1/frontier/approvals`);
  if (since !== null) url.searchParams.set('since', String(since));
  url.searchParams.set('wait', String(wait));
  const res = await fetch(url, { headers: headersOf(auth), signal: AbortSignal.timeout((wait + 15) * 1000) });
  if (res.status === 401 || res.status === 403 || res.status === 404) return null;
  if (!res.ok) throw new Error(`the server answered ${res.status}`);
  return (await res.json()) as FrontierApprovalsResponse;
}

export async function frontierAnswer(auth: ServerAuth, id: string, decision: 'allow_once' | 'allow_always' | 'deny', feedback?: string): Promise<boolean> {
  const res = await fetch(`${auth.url.replace(/\/+$/, '')}/v1/frontier/approvals/${encodeURIComponent(id)}`, {
    method: 'POST',
    headers: { ...headersOf(auth), 'content-type': 'application/json' },
    body: JSON.stringify({ decision, ...(feedback ? { feedback } : {}) }),
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
    throw new Error(body?.error?.message ?? `the server answered ${res.status}`);
  }
  return true;
}

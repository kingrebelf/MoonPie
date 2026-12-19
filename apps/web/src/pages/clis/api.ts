/** The frontier CLIs (`/v1/frontier*`, docs/FRONTIER-CLIS.md): one function per route. */
import { FRONTIER_ROUTES } from '@moonpie/shared';
import type { FrontierApproval, FrontierApprovalsResponse, FrontierImageRequest, FrontierImageResult, FrontierSessionInfo, FrontierStatus, FrontierTerminalCreate, FrontierTerminalInfo } from '@moonpie/shared';
import { del, get, path, post } from '../../api/endpoints/core';
import type { CallOptions } from '../../api/endpoints/core';
import { transportTarget } from '../../api/http';

export const frontierApi = {
  status: (o?: CallOptions & { refresh?: boolean }) => get<FrontierStatus>(FRONTIER_ROUTES.status, o, o?.refresh ? { refresh: '1' } : undefined),
  /** Waits up to `wait` seconds for a change after `since`. */
  approvals: (since: number | null, wait: number, o?: CallOptions) => get<FrontierApprovalsResponse>(FRONTIER_ROUTES.approvals, o, { ...(since !== null ? { since: String(since) } : {}), wait: String(wait) }),
  answer: (id: string, decision: 'allow_once' | 'allow_always' | 'deny', feedback?: string) => post<FrontierApproval>(path(FRONTIER_ROUTES.approval, { id }), { decision, ...(feedback ? { feedback } : {}) }),
  sessions: (o?: CallOptions) => get<{ data: FrontierSessionInfo[] }>(FRONTIER_ROUTES.sessions, o),
  closeSession: (id: string, forget = false) => del<{ id: string; closed: true }>(path(FRONTIER_ROUTES.session, { id }) + (forget ? '?forget=1' : '')),
  terminals: (o?: CallOptions) => get<{ data: FrontierTerminalInfo[] }>(FRONTIER_ROUTES.terminals, o),
  openTerminal: (body: FrontierTerminalCreate) => post<FrontierTerminalInfo>(FRONTIER_ROUTES.terminals, body),
  closeTerminal: (id: string) => del<{ id: string; closed: true }>(path(FRONTIER_ROUTES.terminal, { id })),
  images: (body: FrontierImageRequest, o?: CallOptions) => post<FrontierImageResult>(FRONTIER_ROUTES.images, body, o),
};

/**
 * The WebSocket of a terminal, with the page's credentials: the session cookie on the same origin, or the API key as
 * a subprotocol (a browser cannot set headers on a WebSocket).
 */
export function terminalSocket(id: string): WebSocket {
  const target = transportTarget(path(FRONTIER_ROUTES.terminalSocket, { id }), 'GET');
  const url = new URL(target.url, window.location.href);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  const auth = target.headers.get('Authorization');
  const socket = auth ? new WebSocket(url, ['moonpie', `moonpie-key.${auth.replace(/^Bearer\s+/i, '')}`]) : new WebSocket(url, ['moonpie']);
  socket.binaryType = 'arraybuffer';
  return socket;
}

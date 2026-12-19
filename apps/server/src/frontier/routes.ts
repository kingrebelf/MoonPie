import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type WebSocket } from 'ws';
import {
  FRONTIER_PROVIDER_IDS,
  FRONTIER_ROUTES,
  FrontierApprovalAnswerSchema,
  FrontierImageRequestSchema,
  FrontierRunSchema,
  FrontierTerminalCreateSchema,
  WS_KEY_PROTOCOL_PREFIX,
  WS_PROTOCOL,
  parseFrontierModel,
  type FrontierProviderId,
  type Profile,
  type Scope,
} from '@moonpie/shared';
import { authorize } from '../auth/guard.js';
import { principalActor, type Principal } from '../auth/principal.js';
import { credentialWatch, REVALIDATE_MS } from '../auth/revalidate.js';
import type { AppContext } from '../context.js';
import { sendFile } from '../generators/files.js';
import { clientAddress } from '../http/client-ip.js';
import { ApiError, badRequest, errorBody, notFound, toApiError } from '../http/errors.js';
import { API_PROFILES, type RouteContext, type RouteDef } from '../http/registry.js';
import type { FrontierService } from './service.js';

const SCOPE: Scope = 'llm';

/** Terminal frames from the browser: raw keystrokes, or `{"resize":[cols,rows]}` as a text frame. */
const MAX_TERMINAL_FRAME = 1024 * 1024;

export function disconnectSignal(rc: RouteContext): AbortSignal {
  const abort = new AbortController();
  rc.reply.raw.once('close', () => {
    if (!rc.reply.raw.writableFinished) abort.abort();
  });
  return abort.signal;
}

/** `claude`, `codex`, `gemini` or a model id (`claude-code:opus`) to a provider and its CLI model. */
export function frontierTarget(agent: string): { provider: FrontierProviderId; model: string | null } {
  const name = agent.trim().toLowerCase();
  const byProvider = FRONTIER_PROVIDER_IDS.find((id) => id === name || (id === 'gemini' && (name === 'antigravity' || name === 'google')) || (id === 'codex' && (name === 'chatgpt' || name === 'openai')) || (id === 'claude' && name === 'anthropic'));
  if (byProvider) return { provider: byProvider, model: null };
  const parsed = parseFrontierModel(agent.trim());
  if (!parsed) throw badRequest('agent: name claude, codex or gemini (or a model id such as claude-code:opus)');
  return parsed;
}

/**
 * `/v1/frontier*` (docs/FRONTIER-CLIS.md): the Claude Code, Codex and Antigravity CLIs signed in per Moon-Pie account,
 * their approvals, sessions, terminals and pictures. Chat goes through `/v1/chat/completions` like any model.
 */
export function frontierRoutes(ctx: AppContext, service: () => FrontierService | null): { routes: RouteDef[]; upgrade: (req: IncomingMessage, socket: Duplex, head: Buffer, profile: Profile) => void; close: () => void } {
  const svc = (): FrontierService => {
    const current = service();
    if (!current) throw notFound('the frontier CLIs are not available on this server');
    return current;
  };
  const who = (rc: RouteContext): Principal => {
    if (!rc.principal) throw new ApiError(401, 'unauthorized', 'missing or wrong API key');
    return rc.principal;
  };
  const p = (rc: RouteContext, name: string): string => ((rc.req.params ?? {}) as Record<string, string>)[name] ?? '';
  const q = (rc: RouteContext): Record<string, string> => (rc.req.query ?? {}) as Record<string, string>;
  const route = (method: RouteDef['method'], path: string, handler: RouteDef['handler'], extra: Partial<RouteDef> = {}): RouteDef => ({ method, path, profiles: API_PROFILES, auth: { scope: SCOPE }, handler, ...extra });
  const audit = (rc: RouteContext, action: string, target: string, detail: Record<string, unknown> = {}): void =>
    ctx.audit.record({ action, actor: rc.principal, target, ip: rc.client.ip, detail });

  const routes: RouteDef[] = [
    route('GET', FRONTIER_ROUTES.status, (rc) => svc().status(who(rc), q(rc).refresh === '1' || q(rc).refresh === 'true')),
    route('GET', FRONTIER_ROUTES.approvals, async (rc) => {
      const since = q(rc).since !== undefined && /^\d+$/.test(q(rc).since ?? '') ? Number(q(rc).since) : null;
      const wait = Math.max(0, Math.min(55, Number(q(rc).wait) || 0));
      return svc().listApprovals(who(rc), since, wait, disconnectSignal(rc));
    }),
    route('POST', FRONTIER_ROUTES.approval, (rc) => {
      const body = FrontierApprovalAnswerSchema.parse(rc.req.body ?? {});
      const answered = svc().answerApproval(who(rc), p(rc, 'id'), body.decision, body.feedback);
      audit(rc, 'frontier.approval', p(rc, 'id'), { decision: body.decision, title: answered.title });
      return answered;
    }),
    route('GET', FRONTIER_ROUTES.sessions, (rc) => ({ data: svc().listSessions(who(rc)) })),
    route('DELETE', FRONTIER_ROUTES.session, async (rc) => {
      await svc().closeSession(who(rc), p(rc, 'id'), q(rc).forget === '1' || q(rc).forget === 'true');
      return { id: p(rc, 'id'), closed: true };
    }),
    route('POST', FRONTIER_ROUTES.run, async (rc) => {
      const body = FrontierRunSchema.parse(rc.req.body ?? {});
      const target = frontierTarget(body.agent);
      // A person can send this with `X-MoonPie-Attended: true` (a script they run by hand); other callers are background.
      const attended = String(rc.req.headers['x-moonpie-attended'] ?? '').toLowerCase() === 'true';
      audit(rc, 'frontier.run', target.provider, { attended });
      return svc().runTask(who(rc), { provider: target.provider, model: target.model, task: body.task, session: body.session, attended, mode: body.mode === 'edits' ? 'auto' : body.mode, title: body.task.slice(0, 80) }, disconnectSignal(rc));
    }, { bodyLimit: 2 * 1024 * 1024 }),
    route('POST', FRONTIER_ROUTES.images, async (rc) => {
      const body = FrontierImageRequestSchema.parse(rc.req.body ?? {});
      audit(rc, 'frontier.images', body.provider, { count: body.count });
      return svc().images(who(rc), body, disconnectSignal(rc));
    }, { bodyLimit: 70 * 1024 * 1024 }),
    route('GET', FRONTIER_ROUTES.file, (rc) => {
      const file = svc().file(who(rc), p(rc, 'id'));
      sendFile(rc, file.path, { mime: file.mime, cacheControl: 'private, max-age=3600' });
      return rc.reply;
    }),
    route('GET', FRONTIER_ROUTES.terminals, (rc) => ({ data: svc().listTerminals(who(rc)) })),
    route('POST', FRONTIER_ROUTES.terminals, async (rc) => {
      const body = FrontierTerminalCreateSchema.parse(rc.req.body ?? {});
      const info = await svc().openTerminal(who(rc), body);
      audit(rc, 'frontier.terminal.open', info.id, { provider: body.provider, action: body.action });
      void rc.reply.code(201);
      return info;
    }),
    route('DELETE', FRONTIER_ROUTES.terminal, (rc) => {
      svc().closeTerminal(who(rc), p(rc, 'id'));
      return { id: p(rc, 'id'), closed: true };
    }),
  ];

  // ---- the terminal WebSocket ----

  const sockets = new Set<WebSocket>();
  // Only `moonpie` is echoed back: never the key a browser offered as a subprotocol.
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_TERMINAL_FRAME, handleProtocols: (protocols) => (protocols.has(WS_PROTOCOL) ? WS_PROTOCOL : false) });
  const { revalidate, watchCredential } = credentialWatch(ctx, REVALIDATE_MS);

  const refuse = (socket: Duplex, error: ApiError): void => {
    const body = JSON.stringify(errorBody('moonpie', error));
    const status = error.status === 499 ? 400 : error.status;
    socket.end(`HTTP/1.1 ${status} ${status === 401 ? 'Unauthorized' : status === 403 ? 'Forbidden' : status === 404 ? 'Not Found' : 'Error'}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
  };

  /** Like a `GET` on the same path. A browser cannot set headers on a WebSocket: a key may come as a subprotocol. */
  const authorizeUpgrade = (req: IncomingMessage, profile: Profile): Principal => {
    const client = clientAddress(req, ctx.proxyTrust);
    ctx.limits.checkIp(client.ip);
    const offered = String(req.headers['sec-websocket-protocol'] ?? '').split(',').map((value) => value.trim());
    const keyProtocol = offered.find((value) => value.startsWith(WS_KEY_PROTOCOL_PREFIX));
    if (keyProtocol && !req.headers.authorization && !req.headers['x-api-key']) req.headers['x-api-key'] = keyProtocol.slice(WS_KEY_PROTOCOL_PREFIX.length);
    if (!req.headers.authorization && !req.headers['x-api-key']) {
      // A cookie rides along on any cross-site WebSocket: only accept it from the UI's own origin.
      let sameOrigin = false;
      try {
        sameOrigin = req.headers.origin !== undefined && new URL(req.headers.origin).host === req.headers.host;
      } catch {
        sameOrigin = false;
      }
      if (!sameOrigin) throw new ApiError(403, 'forbidden', 'a WebSocket authenticated by the session cookie must come from the web UI itself; use an API key otherwise');
    }
    const def: RouteDef = { method: 'GET', path: FRONTIER_ROUTES.terminalSocket, profiles: API_PROFILES, auth: { scope: SCOPE }, handler: () => undefined };
    const principal = authorize(ctx, def, req, client, profile);
    if (!principal) throw new ApiError(401, 'unauthorized', 'missing or wrong API key');
    if (principal.kind === 'key') ctx.limits.checkKey(principal.key);
    return principal;
  };

  const upgrade = (req: IncomingMessage, socket: Duplex, head: Buffer, profile: Profile): void => {
    socket.on('error', () => undefined);
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      const match = /^\/api\/frontier\/terminals\/([^/]+)\/ws\/?$/.exec(url.pathname);
      if (!match) throw notFound('not found');
      const principal = authorizeUpgrade(req, profile);
      const terminal = svc().terminalFor(principal, match[1] ?? '');
      const release = ctx.streams.acquire(principalActor(principal), clientAddress(req, ctx.proxyTrust).ip);
      socket.once('close', release);
      if (socket.destroyed) release();
      ctx.audit.record({ action: 'frontier.terminal.attach', actor: principal, target: terminal.id, ip: clientAddress(req, ctx.proxyTrust).ip, detail: {} });
      wss.handleUpgrade(req, socket, head, (ws) => {
        sockets.add(ws);
        ws.on('error', () => undefined);
        const ping = setInterval(() => {
          if (ws.readyState === ws.OPEN) ws.ping();
        }, 25_000);
        ping.unref();
        const detach = terminal.attach(
          (chunk) => {
            if (ws.readyState === ws.OPEN) ws.send(chunk, { binary: true });
          },
          (code) => {
            if (ws.readyState === ws.OPEN) ws.close(1000, `exited${code === null ? '' : ` ${code}`}`);
          },
        );
        const stopWatch = watchCredential(principal, req, SCOPE, () => ws.close(4401, 'the credential of this connection is no longer valid'));
        ws.on('message', (data, isBinary) => {
          if (!revalidate(principal, req, SCOPE)) {
            ws.close(4401, 'the credential of this connection is no longer valid');
            return;
          }
          const buffer = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as ArrayBuffer);
          if (!isBinary) {
            const text = buffer.toString('utf8');
            if (text.startsWith('{"resize"')) {
              try {
                const parsed = JSON.parse(text) as { resize?: [number, number] };
                if (Array.isArray(parsed.resize)) terminal.resize(Number(parsed.resize[0]), Number(parsed.resize[1]));
              } catch {
                // not a command: type it
                terminal.write(buffer);
              }
              return;
            }
          }
          terminal.write(buffer);
        });
        ws.on('close', () => {
          sockets.delete(ws);
          clearInterval(ping);
          stopWatch();
          detach();
        });
      });
    } catch (error) {
      refuse(socket, toApiError(error));
    }
  };

  const close = (): void => {
    for (const ws of sockets) ws.close(1001, 'closing');
  };

  return { routes, upgrade, close };
}

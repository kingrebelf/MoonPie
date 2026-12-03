/**
 * The MCP server (docs/MCP.md): Moon-Pie's tools for coding agents (Claude Code, Codex, Antigravity, Cursor, VS Code...)
 * over the Model Context Protocol, Streamable HTTP transport, at `POST /mcp`.
 *
 * - Stateless: every request carries the credential (an API key as `Authorization: Bearer`, or a signed-in session),
 *   no `Mcp-Session-Id` is issued, and every answer is one JSON body (no server-sent events). `GET` and `DELETE` answer
 *   405, as the transport allows for a server without a stream.
 * - The tools are built per request for that credential (./tools.ts); each tool call is an ordinary request of the
 *   same listener (`ctx.dispatch`), so it passes the same scope, model allow-list, rate-limit and body checks.
 * - `settings.mcp.enabled` turns the endpoint off (404); without `settings.mcp.remote` it answers only requests made
 *   straight to a `full` listener, not ones through the tunnel, a proxy or a public listener.
 */
import { MCP_PATH, MCP_PROTOCOL_VERSIONS, MCP_SERVER_NAME } from '@moonpie/shared';
import type { AppContext, ServerExtension } from '../context.js';
import { ApiError, toApiError } from '../http/errors.js';
import { buildOpenApi } from '../http/openapi.js';
import { API_PROFILES, type RouteContext, type RouteDef } from '../http/registry.js';
import { Caller } from './caller.js';
import { generatorsFor, toolsFor, type McpTool, type ToolOutput } from './tools.js';

export { MCP_PATH };

/** What the server tells an agent when it connects (`initialize` → `instructions`); clients put it in the system prompt. */
export const MCP_INSTRUCTIONS = `Moon-Pie is a self-hosted AI studio running on its owner's own GPUs: local language models, and generators for images, background removal, 3D models, sound effects, music, video and speech, plus a media library, agents, recipes and admin tools.

How to work with it:
1. Call whoami first: it says what this key may do (its scopes). Tools for things the key may not do are not offered.
2. list_generators says what is installed, whether each model is loaded (cold ones take minutes to load: see wait_s) and its defaults and limits.
3. Generation is asynchronous. A generate_* tool (generate_image, image_to_3d, generate_video...) creates a job and waits up to wait_seconds; if the job is still running, call get_job with wait_seconds, or tell the user and come back. Never create the same job again just because it is slow: check list_jobs first.
4. Results: get_job returns the job with links to its files and a preview picture; get_job_file returns an image or audio inline (you can see or hear it), or a download link for big files (video, GLB). Links need the same API key as a Bearer token.
5. chat asks one of the local language models (private, no per-token cost).
6. Anything else (GPU pool, model library, media library and collections, Cast, Showrunner, recipes, agents and projects, schedules, settings...): search_api finds the route, describe_api gives its fields, call_api runs it.

The GPUs are shared with the owner: prefer the defaults, small previews and few retries, and do only what the user asked for.`;

/** Resources an agent may read: this guide, and the OpenAPI document of what the key may call. */
const RESOURCES = [
  { uri: 'moonpie://guide', name: 'guide', title: 'How to use Moon-Pie', description: 'How an agent should use Moon-Pie\'s tools.', mimeType: 'text/markdown' },
  { uri: 'moonpie://openapi', name: 'openapi', title: 'Moon-Pie API (OpenAPI 3.1)', description: 'Every route this key may call on this listener, with request and answer schemas.', mimeType: 'application/json' },
] as const;

interface JsonRpcRequest {
  jsonrpc?: unknown;
  id?: unknown;
  method?: unknown;
  params?: unknown;
  result?: unknown;
  error?: unknown;
}

type JsonRpcAnswer = { jsonrpc: '2.0'; id: unknown; result: unknown } | { jsonrpc: '2.0'; id: unknown; error: { code: number; message: string; data?: unknown } };

const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const INTERNAL_ERROR = -32603;

function rpcError(id: unknown, code: number, message: string, data?: unknown): JsonRpcAnswer {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message, ...(data !== undefined ? { data } : {}) } };
}

/** May this request use the endpoint? Off: 404. Not `remote`: only straight to a `full` listener, not forwarded. */
export function mcpAllowed(ctx: AppContext, rc: Pick<RouteContext, 'profile' | 'client'>): boolean {
  const settings = ctx.config.settings.mcp;
  if (!settings.enabled) return false;
  if (settings.remote) return true;
  return rc.profile === 'full' && !rc.client.forwarded;
}

export class McpEndpoint {
  constructor(
    private readonly ctx: AppContext,
    private readonly extensions: readonly ServerExtension[],
  ) {}

  /** One JSON-RPC message; null for a notification or a response (nothing to answer). */
  async message(message: unknown, caller: Caller, tools: () => McpTool[]): Promise<JsonRpcAnswer | null> {
    if (!message || typeof message !== 'object' || Array.isArray(message)) return rpcError(null, INVALID_REQUEST, 'a JSON-RPC 2.0 request object was expected');
    const request = message as JsonRpcRequest;
    if (request.jsonrpc !== '2.0') return rpcError(request.id, INVALID_REQUEST, 'jsonrpc must be "2.0"');
    // A response to a request of ours (we send none) or a notification: nothing to answer.
    if (request.method === undefined && ('result' in request || 'error' in request)) return null;
    if (typeof request.method !== 'string') return rpcError(request.id, INVALID_REQUEST, 'method must be a string');
    const isNotification = !('id' in request) || request.id === undefined;
    if (isNotification) return null;
    const id = request.id;
    const params = (request.params && typeof request.params === 'object' ? request.params : {}) as Record<string, unknown>;
    try {
      switch (request.method) {
        case 'initialize': {
          const asked = typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
          const protocolVersion = (MCP_PROTOCOL_VERSIONS as readonly string[]).includes(asked) ? asked : MCP_PROTOCOL_VERSIONS[0];
          return {
            jsonrpc: '2.0',
            id,
            result: {
              protocolVersion,
              capabilities: { tools: { listChanged: false }, resources: { listChanged: false, subscribe: false } },
              serverInfo: { name: MCP_SERVER_NAME, title: 'Moon-Pie', version: this.ctx.version, websiteUrl: 'https://github.com/kingrebelf/MoonPie' },
              instructions: MCP_INSTRUCTIONS,
            },
          };
        }
        case 'ping':
          return { jsonrpc: '2.0', id, result: {} };
        case 'tools/list':
          return {
            jsonrpc: '2.0',
            id,
            result: { tools: tools().map((tool) => ({ name: tool.name, title: tool.title, description: tool.description, inputSchema: tool.inputSchema, annotations: tool.annotations })) },
          };
        case 'tools/call': {
          const name = params.name;
          if (typeof name !== 'string') return rpcError(id, INVALID_PARAMS, 'params.name must be a tool name');
          const tool = tools().find((candidate) => candidate.name === name);
          if (!tool) return rpcError(id, INVALID_PARAMS, `unknown tool "${name}" (or this key may not use it); tools/list has the tools`);
          const args = params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments) ? (params.arguments as Record<string, unknown>) : {};
          return { jsonrpc: '2.0', id, result: await this.callTool(tool, args, caller) };
        }
        case 'resources/list':
          return { jsonrpc: '2.0', id, result: { resources: RESOURCES } };
        case 'resources/templates/list':
          return { jsonrpc: '2.0', id, result: { resourceTemplates: [] } };
        case 'resources/read': {
          const uri = params.uri;
          if (uri === 'moonpie://guide') {
            const names = tools().map((tool) => `- ${tool.name}: ${tool.description.split('. ')[0]}.`);
            return { jsonrpc: '2.0', id, result: { contents: [{ uri, mimeType: 'text/markdown', text: `# Moon-Pie for agents\n\n${MCP_INSTRUCTIONS}\n\n## Your tools\n\n${names.join('\n')}\n` }] } };
          }
          if (uri === 'moonpie://openapi') {
            const generators = generatorsFor(this.extensions, caller).filter((entry) => entry.allowed);
            const doc = buildOpenApi(caller.routes, { version: this.ctx.version, profile: caller.profile, generators, only: caller.principal });
            return { jsonrpc: '2.0', id, result: { contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(doc) }] } };
          }
          return rpcError(id, -32002, `resource not found: ${String(uri)}`);
        }
        case 'prompts/list':
          return { jsonrpc: '2.0', id, result: { prompts: [] } };
        case 'logging/setLevel':
          return { jsonrpc: '2.0', id, result: {} };
        default:
          return rpcError(id, METHOD_NOT_FOUND, `method not found: ${request.method}`);
      }
    } catch (error) {
      this.ctx.log.warn({ err: error, method: request.method }, 'MCP request failed');
      return rpcError(id, INTERNAL_ERROR, toApiError(error).message);
    }
  }

  /** A tool's failure is part of its result (`isError`), so the agent reads it and can fix its call. */
  private async callTool(tool: McpTool, args: Record<string, unknown>, caller: Caller): Promise<ToolOutput> {
    try {
      return await tool.run(args, caller);
    } catch (error) {
      const apiError = toApiError(error);
      if (apiError.status >= 500 && apiError.code === 'internal_error') this.ctx.log.error({ err: error, tool: tool.name }, 'MCP tool failed');
      return { content: [{ type: 'text', text: `${tool.name} failed: ${apiError.message}` }], isError: true };
    }
  }
}

export function mcpRoutes(ctx: AppContext, extensions: readonly ServerExtension[] = []): RouteDef[] {
  const endpoint = new McpEndpoint(ctx, extensions);
  const gate = (rc: RouteContext): void => {
    if (!mcpAllowed(ctx, rc)) throw new ApiError(404, 'not_found', `no route ${rc.req.method} ${MCP_PATH}`);
  };
  const noStream = (rc: RouteContext): unknown => {
    gate(rc);
    void rc.reply.code(405).header('Allow', 'POST');
    return { error: { code: 'invalid_request', message: 'this MCP server is stateless and has no event stream: send JSON-RPC requests with POST' } };
  };
  return [
    {
      method: 'POST',
      path: MCP_PATH,
      profiles: API_PROFILES,
      auth: 'authenticated',
      bodyLimit: 'llm',
      handler: async (rc) => {
        gate(rc);
        const controller = new AbortController();
        rc.reply.raw.once('close', () => controller.abort());
        const caller = new Caller(ctx, rc, controller.signal);
        let tools: McpTool[] | null = null;
        const toolList = (): McpTool[] => (tools ??= toolsFor(ctx, extensions, caller, { callApi: ctx.config.settings.mcp.call_api }));
        const body: unknown = rc.req.body;
        void rc.reply.header('Cache-Control', 'no-store');
        if (body === undefined || body === null || Buffer.isBuffer(body)) return rpcError(null, PARSE_ERROR, 'the body must be a JSON-RPC message (Content-Type: application/json)');
        const answers: JsonRpcAnswer[] = [];
        if (Array.isArray(body)) {
          if (body.length === 0) return rpcError(null, INVALID_REQUEST, 'an empty batch');
          for (const message of body) {
            const answer = await endpoint.message(message, caller, toolList);
            if (answer) answers.push(answer);
          }
        } else {
          const answer = await endpoint.message(body, caller, toolList);
          if (answer) answers.push(answer);
        }
        if (answers.length === 0) {
          // Only notifications or responses: 202 and no body.
          void rc.reply.code(202).send();
          return undefined;
        }
        return Array.isArray(body) ? answers : answers[0];
      },
    },
    { method: 'GET', path: MCP_PATH, profiles: API_PROFILES, auth: 'authenticated', handler: noStream },
    { method: 'DELETE', path: MCP_PATH, profiles: API_PROFILES, auth: 'authenticated', handler: noStream },
  ];
}

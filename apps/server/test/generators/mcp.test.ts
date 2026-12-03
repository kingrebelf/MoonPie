/**
 * The MCP server (`POST /mcp`, src/mcp/, docs/MCP.md) end to end: the official MCP SDK client connects with an API
 * key, sees only the tools its scopes allow, makes an image on the GPU-free fake workers, fetches it, and reaches the
 * rest of the API through search_api / describe_api / call_api, with every route check of a direct call.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MCP_PATH } from '@moonpie/shared';
import { pictureModels, startGenServer, type GenServer } from './helpers.js';

type Content = { type: string; text?: string; data?: string; mimeType?: string };
type ToolResult = { content: Content[]; isError?: boolean };

async function connect(port: number, key: string): Promise<Client> {
  const client = new Client({ name: 'mcp-test', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}${MCP_PATH}`), { requestInit: { headers: { Authorization: `Bearer ${key}` } } });
  await client.connect(transport);
  return client;
}

function textOf(result: ToolResult): string {
  return result.content.filter((part) => part.type === 'text').map((part) => part.text).join('\n');
}

describe('the MCP server', () => {
  let server: GenServer;

  beforeAll(async () => {
    const models = pictureModels() as Record<string, unknown>;
    delete models.avatar;
    server = await startGenServer({ workerPortBase: 9760, models });
  });
  afterAll(async () => {
    await server?.close();
  });

  const rpc = (body: unknown, key?: string, port?: number) =>
    server.call(MCP_PATH, { key, port, method: 'POST', body, headers: { accept: 'application/json, text/event-stream' } });

  it('needs a credential, and speaks plain JSON-RPC over POST only', async () => {
    expect((await rpc({ jsonrpc: '2.0', id: 1, method: 'ping' })).status).toBe(401);
    const { key } = server.createKey({ name: 'raw', scopes: ['images'] });
    const ping = await rpc({ jsonrpc: '2.0', id: 1, method: 'ping' }, key);
    expect(ping.status).toBe(200);
    expect(ping.json).toEqual({ jsonrpc: '2.0', id: 1, result: {} });
    // A notification has no answer.
    expect((await rpc({ jsonrpc: '2.0', method: 'notifications/initialized' }, key)).status).toBe(202);
    // A batch answers each request in it.
    const batch = await rpc([{ jsonrpc: '2.0', id: 'a', method: 'ping' }, { jsonrpc: '2.0', id: 'b', method: 'nope' }], key);
    expect(batch.json).toEqual([{ jsonrpc: '2.0', id: 'a', result: {} }, { jsonrpc: '2.0', id: 'b', error: { code: -32601, message: 'method not found: nope' } }]);
    // No event stream and no sessions.
    const get = await server.call(MCP_PATH, { key });
    expect(get.status).toBe(405);
    expect(get.headers.allow).toBe('POST');
  });

  it('introduces itself with instructions and offers only what the key may do', async () => {
    const { key } = server.createKey({ name: 'agent', scopes: ['images'] });
    const client = await connect(server.port, key);
    expect(client.getServerVersion()).toMatchObject({ name: 'moonpie' });
    expect(client.getInstructions()).toMatch(/Call whoami first/);
    const names = (await client.listTools()).tools.map((tool) => tool.name);
    expect(names).toEqual(expect.arrayContaining(['whoami', 'list_generators', 'generate_image', 'remove_background', 'get_job', 'list_jobs', 'get_job_file', 'cancel_job', 'search_api', 'describe_api', 'call_api']));
    // No llm, 3d, sound or video scope: no tools for them.
    for (const absent of ['chat', 'list_models', 'image_to_3d', 'generate_sound', 'generate_video', 'generate_speech']) expect(names).not.toContain(absent);
    const image = (await client.listTools()).tools.find((tool) => tool.name === 'generate_image')!;
    // The generator's own request schema, plus the wait.
    expect(Object.keys(image.inputSchema.properties ?? {})).toEqual(expect.arrayContaining(['prompt', 'width', 'wait_seconds']));
    expect(image.description).toMatch(/Make a picture/);
    await client.close();
  });

  it('makes an image, shows its preview and returns the file inline', async () => {
    const { key } = server.createKey({ name: 'maker', scopes: ['images'] });
    const client = await connect(server.port, key);
    const made = (await client.callTool({ name: 'generate_image', arguments: { prompt: 'a moon pie on a plate', wait_seconds: 60 } })) as ToolResult;
    expect(made.isError, textOf(made)).toBeFalsy();
    expect(textOf(made)).toMatch(/: succeeded/);
    expect(made.content.some((part) => part.type === 'image' && part.mimeType?.startsWith('image/'))).toBe(true);
    const id = /Job (img_[A-Za-z0-9]+)/.exec(textOf(made))?.[1];
    expect(id).toBeTruthy();
    const file = (await client.callTool({ name: 'get_job_file', arguments: { id } })) as ToolResult;
    expect(file.isError, textOf(file)).toBeFalsy();
    expect(file.content.find((part) => part.type === 'image')?.data?.length).toBeGreaterThan(10);
    const job = (await client.callTool({ name: 'get_job', arguments: { id } })) as ToolResult;
    expect(textOf(job)).toContain(`http://127.0.0.1:${server.port}/v1/jobs/${id}/files/`);
    expect(textOf((await client.callTool({ name: 'list_jobs', arguments: {} })) as ToolResult)).toContain(id!);
    // Another key's agent cannot see it.
    const other = await connect(server.port, server.createKey({ name: 'other', scopes: ['images'] }).key);
    const denied = (await other.callTool({ name: 'get_job', arguments: { id } })) as ToolResult;
    expect(denied.isError).toBe(true);
    expect(textOf(denied)).toMatch(/404/);
    await other.close();
    await client.close();
  });

  it('reports a bad call as a tool error the agent can read', async () => {
    const client = await connect(server.port, server.createKey({ name: 'bad', scopes: ['images'] }).key);
    const bad = (await client.callTool({ name: 'generate_image', arguments: { prompt: 'x', width: 'huge', wait_seconds: 0 } })) as ToolResult;
    expect(bad.isError).toBe(true);
    expect(textOf(bad)).toMatch(/generate_image failed: 4\d\d/);
    await expect(client.callTool({ name: 'no_such_tool', arguments: {} })).rejects.toThrow(/unknown tool/);
    await client.close();
  });

  it('reaches the rest of the API with the same checks as a direct call', async () => {
    const client = await connect(server.port, server.createKey({ name: 'explorer', scopes: ['images', 'monitor:read'] }).key);
    const sections = textOf((await client.callTool({ name: 'search_api', arguments: {} })) as ToolResult);
    expect(sections).toMatch(/Generators \(\d+\)/);
    const found = textOf((await client.callTool({ name: 'search_api', arguments: { query: 'jobs cancel' } })) as ToolResult);
    expect(found).toContain('POST /v1/jobs/{id}/cancel');
    // Admin routes are not listed for this key.
    expect(textOf((await client.callTool({ name: 'search_api', arguments: { query: 'settings' } })) as ToolResult)).not.toContain('PUT /api/settings');
    const described = textOf((await client.callTool({ name: 'describe_api', arguments: { method: 'GET', path: '/v1/jobs/{id}' } })) as ToolResult);
    expect(described).toContain('"operationId"');
    const called = (await client.callTool({ name: 'call_api', arguments: { method: 'GET', path: '/v1/jobs', query: { limit: 1 } } })) as ToolResult;
    expect(called.isError, textOf(called)).toBeFalsy();
    expect(textOf(called)).toMatch(/^200 GET \/v1\/jobs/);
    const settings = (await client.callTool({ name: 'call_api', arguments: { method: 'GET', path: '/api/settings' } })) as ToolResult;
    expect(settings.isError).toBe(true);
    expect(textOf(settings)).toMatch(/may not call/);
    const stream = (await client.callTool({ name: 'call_api', arguments: { method: 'GET', path: '/v1/jobs/img_x/events' } })) as ToolResult;
    expect(textOf(stream)).toMatch(/event stream/);
    const self = (await client.callTool({ name: 'call_api', arguments: { method: 'POST', path: '/mcp', body: {} } })) as ToolResult;
    expect(textOf(self)).toMatch(/MCP endpoint itself/);
    const guide = await client.readResource({ uri: 'moonpie://guide' });
    expect(JSON.stringify(guide)).toContain('search_api');
    await client.close();
  });

  it('answers only on full listeners until remote is on, and not at all when off', async () => {
    const { key } = server.createKey({ name: 'remote', scopes: ['images'] });
    expect((await rpc({ jsonrpc: '2.0', id: 1, method: 'ping' }, key, server.publicPort)).status).toBe(404);
    server.app.ctx.config.patch({ settings: { mcp: { remote: true } } });
    try {
      const client = await connect(server.publicPort, key);
      expect((await client.listTools()).tools.map((tool) => tool.name)).toContain('generate_image');
      await client.close();
    } finally {
      server.app.ctx.config.patch({ settings: { mcp: { remote: false } } });
    }
    server.app.ctx.config.patch({ settings: { mcp: { enabled: false } } });
    try {
      expect((await rpc({ jsonrpc: '2.0', id: 1, method: 'ping' }, key)).status).toBe(404);
    } finally {
      server.app.ctx.config.patch({ settings: { mcp: { enabled: true } } });
    }
  });
});

#!/usr/bin/env node
// Minimal stdio MCP server used by the tests.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { appendFileSync } from 'node:fs';
import { z } from 'zod';

const name = process.env.FIXTURE_NAME ?? 'fixture';
if (process.env.FIXTURE_STARTS_FILE) appendFileSync(process.env.FIXTURE_STARTS_FILE, `${process.pid}\n`);

const server = new McpServer({ name, version: '1.0.0' });

server.registerTool('echo', { description: 'Echo the text back.', inputSchema: { text: z.string(), repeat: z.number().int().optional() }, annotations: { readOnlyHint: true } }, async ({ text, repeat }) => ({
  content: [{ type: 'text', text: Array.from({ length: repeat ?? 1 }, () => text).join(' ') }],
}));

server.registerTool('add', { description: 'Add two numbers.', inputSchema: { a: z.number(), b: z.number() } }, async ({ a, b }) => ({
  content: [{ type: 'text', text: String(a + b) }],
  structuredContent: { sum: a + b },
}));

server.registerTool('fail', { description: 'Always fails.', inputSchema: {} }, async () => ({ content: [{ type: 'text', text: 'deliberate failure' }], isError: true }));

server.registerTool('slow', { description: 'Sleeps for the given time.', inputSchema: { ms: z.number() } }, async ({ ms }) => {
  await new Promise((r) => setTimeout(r, ms));
  return { content: [{ type: 'text', text: 'woke up' }] };
});

server.registerTool('image', { description: 'Returns a tiny PNG.', inputSchema: {}, annotations: { readOnlyHint: true } }, async () => ({
  content: [{ type: 'text', text: 'here is a pixel' }, { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' }],
}));

server.registerTool('crash', { description: 'Kills the server process.', inputSchema: {} }, async () => {
  setTimeout(() => process.exit(1), 10);
  return { content: [{ type: 'text', text: 'going down' }] };
});

await server.connect(new StdioServerTransport());

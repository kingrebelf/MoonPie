/**
 * The MCP server (docs/MCP.md): Moon-Pie's tools for coding agents (Claude Code, Codex, Antigravity, Cursor...) over
 * the Model Context Protocol, Streamable HTTP transport, at `POST /mcp`. Stateless: every request carries the API key,
 * no session id is issued, and answers are plain JSON (no server-sent events).
 */

/** The endpoint, on `full` listeners (and `public-api` ones when `settings.mcp.public_api` is on). */
export const MCP_PATH = '/mcp';

/** Protocol revisions the server speaks, newest first. A client asking for another one gets the newest. */
export const MCP_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'] as const;

/** Name the server gives in `initialize` (clients show it, and prefix tool names with what the user called it). */
export const MCP_SERVER_NAME = 'moonpie';

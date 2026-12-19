# MCP: Moon-Pie for coding agents

Moon-Pie is an [MCP](https://modelcontextprotocol.io) server. Point Claude Code, Codex, Google Antigravity, Cursor,
VS Code, Gemini CLI or any other MCP client at it with an API key, and the agent can chat with your local models,
make images, 3D models, sounds, music, video and speech on your GPUs, find and fetch the results, and reach every
other API route its key may call. The server tells the agent how to work with it when it connects, and every tool
describes itself, so you can just say what you want ("make three logo ideas for the radio show, pick the best").

- [Quick start](#quick-start)
- [Connect your client](#connect-your-client): Claude Code, Codex, Antigravity, Cursor, VS Code, Gemini CLI, stdio-only clients
- [The tools](#the-tools)
- [Security and settings](#security-and-settings)
- [Protocol details](#protocol-details)

## Quick start

1. Make a key for the agent (Keys page in the web UI, or on the server):

   ```sh
   apps/server/bin/moonpie-server create-key --name my-agent --scopes llm,images,3d,sound,video,voice
   ```

   Give it only the scopes the agent needs; tools for anything else are not offered. Avoid `admin` for agents.
   Keep the key in an environment variable on the agent's machine, not in a file you commit:

   ```sh
   export MOONPIE_API_KEY=mp_xxxxxxxx_...
   ```

2. The endpoint is `POST /mcp` on your server: `http://127.0.0.1:7700/mcp` on the machine itself, your LAN or
   Tailscale address, or `https://<your hostname>/mcp` from outside once you turn on `settings.mcp.remote`
   ([below](#security-and-settings)).

3. Add it to your client (next section) and ask the agent to call `whoami`.

Check it by hand:

```sh
curl -s $MOONPIE_URL/mcp -H "Authorization: Bearer $MOONPIE_API_KEY" -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

## Connect your client

Replace `https://moonpie.example.com` with your address. Every client below sends the key as
`Authorization: Bearer <key>`.

### Claude Code

```sh
claude mcp add --transport http moonpie https://moonpie.example.com/mcp --header "Authorization: Bearer $MOONPIE_API_KEY"
```

Or for a whole team, in the project's `.mcp.json` (Claude Code expands `${VAR}` from each person's environment, so
the key itself is not committed):

```json
{
  "mcpServers": {
    "moonpie": {
      "type": "http",
      "url": "https://moonpie.example.com/mcp",
      "headers": { "Authorization": "Bearer ${MOONPIE_API_KEY}" }
    }
  }
}
```

The tools appear as `mcp__moonpie__generate_image` and so on.

### Codex (CLI, IDE extension and app)

In `~/.codex/config.toml` (or a trusted project's `.codex/config.toml`):

```toml
[mcp_servers.moonpie]
url = "https://moonpie.example.com/mcp"
bearer_token_env_var = "MOONPIE_API_KEY"
# Generation can take a while; Codex stops a tool after 60 s by default.
tool_timeout_sec = 300
```

### Google Antigravity

In `~/.gemini/config/mcp_config.json` (or the workspace's `.agents/mcp_config.json`):

```json
{
  "mcpServers": {
    "moonpie": {
      "serverUrl": "https://moonpie.example.com/mcp",
      "headers": { "Authorization": "Bearer mp_xxxxxxxx_..." },
      "timeoutSeconds": 600
    }
  }
}
```

### Cursor

`~/.cursor/mcp.json` or the project's `.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "moonpie": {
      "url": "https://moonpie.example.com/mcp",
      "headers": { "Authorization": "Bearer ${env:MOONPIE_API_KEY}" }
    }
  }
}
```

### VS Code (Copilot agent mode)

`.vscode/mcp.json`:

```json
{
  "inputs": [{ "type": "promptString", "id": "moonpie-key", "description": "Moon-Pie API key", "password": true }],
  "servers": {
    "moonpie": {
      "type": "http",
      "url": "https://moonpie.example.com/mcp",
      "headers": { "Authorization": "Bearer ${input:moonpie-key}" }
    }
  }
}
```

### Gemini CLI

`~/.gemini/settings.json`:

```json
{
  "mcpServers": {
    "moonpie": {
      "httpUrl": "https://moonpie.example.com/mcp",
      "headers": { "Authorization": "Bearer $MOONPIE_API_KEY" },
      "timeout": 600000
    }
  }
}
```

### Clients that only start local (stdio) servers

Bridge with [`mcp-remote`](https://www.npmjs.com/package/mcp-remote):

```json
{
  "mcpServers": {
    "moonpie": {
      "command": "npx",
      "args": ["-y", "mcp-remote", "https://moonpie.example.com/mcp", "--header", "Authorization:${AUTH_HEADER}"],
      "env": { "AUTH_HEADER": "Bearer mp_xxxxxxxx_..." }
    }
  }
}
```

## The tools

The list is built for each key at connect time: a tool is there only when the listener has its route and the key
may call it, and there is one generator tool per installed generator, whose arguments are that generator's own
request schema (the `job_schema` of `GET /v1/capabilities`).

| Tool | What it does | Route |
|---|---|---|
| `whoami` | The credential, its scopes and limits. The agent is told to call it first | `GET /api/auth/whoami` |
| `chat` | Ask a local language model (`prompt` or `messages`, optional `model`, `system`, `json`) | `POST /v1/chat/completions` |
| `list_models` | The chat models this key may use | `GET /v1/models` |
| `run_local_agent` | Hand a task to a local agent in a project (default "Frontier hand-offs") and wait for its answer; `session` continues one | `POST /api/projects/{id}/sessions` |
| `ask_frontier_agent` | Hand a task to Claude Code, Codex or Antigravity on the server ([FRONTIER-CLIS.md](FRONTIER-CLIS.md)); offered only to credentials that may use them | `POST /v1/frontier/run` |
| `list_generators` | Installed generators: loaded or cold (`wait_s`), run time, defaults, limits, presets, engines | `GET /v1/capabilities` |
| `generate_image`, `remove_background`, `upscale_image`, `image_to_3d`, `generate_sound`, `generate_music`, `generate_video` | Create a job and wait up to `wait_seconds` (default 45) for it; answer with the job, links to its files and a preview picture | the generator's create route |
| `generate_speech` | Text to speech; the audio comes back inline | `POST /v1/audio/speech` |
| `get_job` | A job's state, progress, queue position, files and preview; `wait_seconds` waits for it to finish | `GET /v1/jobs/{id}` |
| `list_jobs` | Recent jobs, one line each; filters `kind`, `state`, `q`, `favorites` | `GET /v1/jobs` |
| `get_job_file` | An output file: images and audio up to 4 MB inline (the agent can look at or listen to them), text as text, anything bigger (video, GLB) as a download link | `GET /v1/jobs/{id}/files/{name}`, `/result` |
| `cancel_job` | Stop a queued or running job | `POST /v1/jobs/{id}/cancel` |
| `search_api` | Find any other feature: the routes this key may call, by words or section | the [OpenAPI document](API.md#openapi-document) |
| `describe_api` | One route's parameters, request and answer schemas | the OpenAPI document |
| `call_api` | Call any route this key may call (not event streams or WebSockets) | any |

New generators (and other modules' create routes added to `KIND_CREATE_ROUTES`) get their tool without any change
here. Two resources are there too: `moonpie://guide` (how to use the tools) and `moonpie://openapi` (the key's
OpenAPI document).

Download links need the same key: `curl -H "Authorization: Bearer $MOONPIE_API_KEY" -o out.mp4 <link>`.

## Security and settings

The endpoint adds no new credential and no new power: it takes the same API keys (or a signed-in browser session)
as the API, and **every tool call is an ordinary request of the listener the agent reached**, made with the agent's
key and client address. The route's scope rule, the key's model allow-list, `ip_allow`, rate limits, quotas, body
limits and ownership checks all apply, and the request log and usage show each call. Through a `public-api` listener
an agent reaches only what that listener serves (`/v1/*`), never the admin API.

| Setting | Default | Meaning |
|---|---|---|
| `settings.mcp.enabled` | `true` | Off: `/mcp` answers 404 everywhere |
| `settings.mcp.remote` | `false` | Off: `/mcp` answers only requests made straight to a `full` listener (this machine, LAN, Tailscale, VPN); a request through the tunnel or a reverse proxy, or on a `public-api` / `public-ui` listener, gets 404. On: agents anywhere can connect with a key |
| `settings.mcp.call_api` | `true` | Off: no `call_api` tool, only the named ones |

All three apply at once, without a restart. Before turning `remote` on, give each agent its own key with only the
scopes it needs, no `admin`, an expiry and a monthly token quota, so a leaked config costs little and is easy to
revoke. Behind Cloudflare Access, add a bypass (or a service token the client sends as extra headers) for `/mcp`.

## Protocol details

- Transport: Streamable HTTP, stateless. `POST /mcp` with one JSON-RPC message or a batch; the answer is
  `application/json` (no server-sent events, no `Mcp-Session-Id`). Notifications get 202. `GET` and `DELETE` answer
  405. Protocol revisions `2025-11-25`, `2025-06-18`, `2025-03-26` and `2024-11-05`.
- Methods: `initialize` (with `instructions`), `ping`, `tools/list`, `tools/call`, `resources/list`,
  `resources/read`, `resources/templates/list`, `prompts/list`, `logging/setLevel`.
- A tool that fails returns `isError: true` with the reason (the route's own error message), so the agent can fix
  its call. Tools carry `readOnlyHint` / `destructiveHint` annotations for clients that ask before changes.
- Code: `apps/server/src/mcp/`; tests: `apps/server/test/generators/mcp.test.ts` (the official MCP SDK client
  against fake GPU workers).

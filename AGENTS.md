# Notes for AI coding agents

This is Moon-Pie, a self-hosted AI server (`apps/server`: Fastify + the `moonpie-server` CLI; `apps/web`: the
React web UI; `installer/`: the `moonpie-setup` wizard; `docs/`).

## Asked to set up, harden or put an install online?

1. Read [docs/AI-SETUP-BRIEF.md](docs/AI-SETUP-BRIEF.md) first: architecture, the ways online (LAN, Tailscale,
   Cloudflare Tunnel, reverse proxy), step-by-step with Moon-Pie's own tools, verification, rollback, and what to
   ask the human before doing.
2. Run `apps/server/bin/moonpie-server setup-brief` (add `--home <data dir>` if it is not `~/moonpie-data`). It
   prints this install's current state, a ✔/✘ checklist and the next step, with no secrets in it.
3. Never ask for, print or store passwords, API keys, tunnel tokens or TOTP codes, and never read the data
   directory's `secrets/`. Ask before DNS, router, money, `sudo` or restarts.

## Working on the code?

[CONTRIBUTING.md](CONTRIBUTING.md) and [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md): build with `npm run build`,
test with `npm test`, typecheck with `npm run typecheck`. Every setting needs a help entry
(`packages/shared/src/help/settings/`); `docs/CONFIGURATION.md` is generated (`node docs/gen-config-reference.mjs`).

## Asked to use Moon-Pie (make images, video, 3D, music, chat with its models)?

Connect to its MCP server: `POST /mcp` with `Authorization: Bearer <key>`. Setup for Claude Code, Codex, Antigravity,
Cursor, VS Code and Gemini CLI, the tool list and the settings: [docs/MCP.md](docs/MCP.md). Once connected, call
`whoami`, then `list_generators`; anything without a named tool is reachable through `search_api` → `describe_api` →
`call_api`.

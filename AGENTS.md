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

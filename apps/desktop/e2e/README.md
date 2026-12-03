# End-to-end tests

Playwright drives the built Electron app (`out/`) through `_electron`, headless (`--ozone-platform=headless`),
against a real Moon-Pie gateway and a real model. See `apps/desktop/README.md`, "Testing".

`MOONPIE_E2E_UPSTREAM=scripted` puts the scripted model (`lib/scripted-llm.mjs`, no GPU) behind the gateway instead
of a llama-server: it answers the exact instructions the specs send with one tool call and a short reply.
`MOONPIE_E2E_TMP` moves the scratch folder (data folders, work folders, the gateway) out of `e2e/.tmp`.

## Screenshots

`scripts/screenshots.sh` retakes `screenshots/` (the specs that write them, `tour.spec.ts` for the extra screens,
and the theme contact sheet) inside a bubblewrap sandbox with a neutral identity: user `you`, host `demo-server`,
home `/home/you`, the repo at `/home/you/projects/moon-pie`, the scripted model. No real user name, host name, home
folder, SSH config or model shows up in the pictures. Needs `bwrap` and `sshd`. Look at every picture before
committing it.

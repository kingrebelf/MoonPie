# Moon-Pie desktop

A desktop app for Windows, macOS and Linux that runs agents on your own machines and uses a Moon-Pie server for the model.
You download it, start it, enter the server's address and an API key, and work. The agent loop
(`@moonpie/harness`) runs inside the app; only model calls, and optionally server projects, go to the server.

## What it does

| Area | What you get |
|---|---|
| Onboarding | Server address + API key, live connection test (reachability, key, scopes, models, queue, server projects), default model (Standard `qwen3.8-27b` / Uncensored `qwen3.8-27b-uncensored`), default permission mode. Several server profiles |
| Sessions | Sidebar grouped by workspace with search, pin, rename, archive, delete, fork, export. A hover toolbar on each message: edit and send again, regenerate, `‹ 2 / 3 ›` to switch between versions, fork from here, delete an exchange. Streaming Markdown, collapsible thinking, a card per tool (terminal with live output and exit code, diffs, file previews, search results, web cards, task list, sub-agents that open into their own transcript, screenshots), inline approvals (once / always for this pattern: session, workspace or everywhere / deny with a note), question cards, queue position, context meter with compaction notices, tokens per second, Esc to interrupt, steering while it runs, image and file attachments (drop, paste, pick), slash commands, `@` file mentions, per-session model, mode, environment and computer-control switches |
| Environments | This computer (folder, recent folders), SSH hosts (key file with passphrase, agent or password; jump host; keepalive; import from `~/.ssh/config`; trust-on-first-use host keys with a changed-key warning; remote folder browser), server projects (run the loop here with tools on the server, or start a session on the server with images, limits, a tool allow-list, a swarm or an orchestrator, and follow it; file tree and viewer, bulk delete, zip upload and download; network, sharing and MCP settings; trash and restore; open and bulk-manage server sessions started on the web, in Telegram or by schedules) |
| Swarm mode and orchestrator sessions | Settings → Swarm mode (Off / Auto / Always, parallel sessions, GPUs, isolation by file locks or git worktrees, budget, orchestrator and worker models) and a per-session switch; "New orchestrator session". A tab strip per team: the coordinator, one tab per worker (full transcript, its context, a composer that writes to it directly), Messages (every brief, relay, summary and question, with the exact text and tokens), Notes, and a Board with the server's GPUs and replicas. See `docs/SWARM.md` |
| Fleet | Many agents at once from a list of prompts, a template × inputs (lines, CSV, JSONL) or one task across many folders/hosts. Live board, throughput chart, open any agent to watch, steer or approve, cancel, retry failed, export Markdown / JSON. One approvals inbox for everything, with approve-by-pattern |
| Permissions | Ask, Auto, Don't ask (explicit confirmation, a red chip and window border while it is on). Rules per tool, global and per workspace. Decision log. Protected paths |
| Memory | Global and per-project memories, `MOONPIE.md` editor, auto-memory switch |
| Skills | Built-in, global and project skills; enable/disable, view, create from a template, import a folder or zip (validated, nothing is run), open folder |
| MCP | stdio and HTTP servers, live status, tools with per-tool switches, log |
| Computer control | Screenshots and mouse/keyboard for sessions that opt in; overlay border and a global panic hotkey |
| Agent browser | A `browser` tool in every session: a private, hidden Chromium window that opens pages, reads them (text plus numbered links and controls), clicks, fills, types, scrolls and takes screenshots. Asks before sending a form. Watch or close it from Settings → Tools or a chat step |
| Server panel | With `monitor:read`: replicas, queues, GPUs, own key and usage. With `keys:manage` / `admin`: key management, replica and pool controls |
| Models | With `admin`: installed models with size and GPU fit, set the default, switch on/off, test, remove; Discover (Hugging Face search and recommendations, quantisation chart, download with projector and drafter); Downloads with progress and mass cancel / resume / forget; add from a link, a file on the server or an upload from this computer (chunked, resumable, GGUF only). Other keys see the models they may use. `main/models.ts`, `shared/models-api.ts`, `renderer/screens/Models.tsx` |
| Appearance | The shared Moon-Pie theme system: light / dark / follow the system, 14 palettes, a custom-palette builder with import and export, background effects, motion, density, corner radius and text size. Saved in the app's settings, applied before the first paint, switchable from Ctrl+K |
| Server link | `moonpie://connect?server=<address>` from a server's Downloads page fills in that server's address (onboarding, or Settings → Servers → Add); a server address on the clipboard is offered as a suggestion. Nothing is saved without you |
| Shell | Custom title bar (traffic lights and an app menu on macOS), tray with the running-agents count, notifications, window and UI state restore, crash-safe sessions, single instance, automatic updates |

## Architecture

```
src/shared/    Bundled into all three parts. No Node, no Electron.
  api.ts         The IPC contract: one zod schema per channel + response types
  types.ts       Settings, sessions, fleets, events pushed to the window
  transcript.ts  HarnessEvent stream -> transcript (pure reducer; live, replay, fleet agents, sub-agents)
  settings.ts    Settings schema, defaults, migrations
  fleet-input.ts CSV / JSONL / template expansion     ssh-config.ts  ~/.ssh/config reader     redact.ts
src/main/      Electron main process. The harness runs here.
  index.ts       Start-up, services, the handler for every channel, shutdown
  ipc.ts         The one ipcMain handler: sender check, channel check, schema check
  shell.ts       app:// protocol + CSP, navigation lock-down, window state, tray, notifications
  secrets.ts     safeStorage wrapper            settings-store.ts   files.ts (atomic writes, JSONL)
  server-api.ts  Everything said to a Moon-Pie server (test, scopes, admin, projects, server sessions)
  env-manager.ts Local / SSH / server-project environments, host-key prompts, folder browsing, file search
  runtime.ts     Builds an agent's configuration from settings
  sessions.ts    Sessions: agents, event log, metadata      fleets.ts   AgentPool per fleet
  approvals.ts   Approvals inbox + decision log             rules.ts    Permission rules
  memory.ts  skills.ts  skill-import.ts  mcp.ts  updater.ts  diagnostics.ts
  computer/      keys.ts, linux.ts (xdotool / ydotool), windows.ts (PowerShell + SendInput), mac.ts (osascript +
                 CoreGraphics, or cliclick), controller.ts, service.ts
  menu.ts        The macOS application menu (Edit roles make Cmd+C/V/X/A/Z work)
src/preload/   index.ts (window bridge), overlay.ts
src/renderer/  React 19 + @moonpie/ui. lib/store.ts (zustand), screens/, components/
```

The main bundle contains the harness and every dependency (esbuild); nothing is loaded from `node_modules` at run
time, so the packaged app has no `node_modules` at all. The preload is CommonJS because a sandboxed renderer
requires it.

**Events.** The harness emits `HarnessEvent`s. The main process forwards them unchanged
(`{ type: 'session.event', sessionId, event }`), and appends every non-delta event to `events/<session>.jsonl`.
The renderer reduces events to a transcript; after a restart (or a crash) the same reducer replays the log, so
tool cards, diffs and approvals come back exactly, and anything that was in flight is shown as interrupted.
The conversation itself is the harness's own append-only session file, which is what the agent resumes from.

**Appearance.** `@moonpie/ui`'s theme store runs in the renderer with two homes for the choice: `localStorage`,
which `theme-boot.js` (a classic script next to the pages, allowed by `script-src 'self'`) reads before the first
paint, and `settings.json` (`appearance.theme`, plus the palette's page colours in `appearance.bg`). The main
process sets `nativeTheme.themeSource` to the chosen mode, so `system` follows the OS live, and creates and keeps
the window in the palette's page colour, so there is no flash on launch or resize. The computer-control overlay
loads the same boot script and tokens. Account sync (`/api/auth/preferences`) is not used: it needs a signed-in
session, and the desktop app authenticates with API keys only.

**Data folder** (`~/.config/Moon-Pie` on Linux, `%APPDATA%\Moon-Pie` on Windows, `~/Library/Application Support/Moon-Pie`
on macOS; changeable in Settings, where
"Copy my data there" copies and verifies every file by SHA-256 before switching and never deletes the old folder;
or set `MOONPIE_DESKTOP_HOME`):

```
settings.json        versioned; migrated on load; the previous version is kept as settings.json.v<N>.bak
secrets.json         ciphertext only (safeStorage)
session-index.json   the app's metadata per session
sessions/            harness transcripts (JSONL)      events/   replay logs (JSONL)
fleets/              one JSON per fleet + a replay log per agent
harness/             memory/, skills/, permissions.json (global rules)
known_hosts          SSH host keys trusted in the app (~/.ssh/known_hosts is read, never written)
logs/                app.log (redacted), permissions.jsonl
window-state.json, ui-state.json
```

## Security model

- **Renderer**: `contextIsolation`, `sandbox: true`, no `nodeIntegration`, no webviews. It is served from
  `moonpie-app://app/` with a strict CSP (`default-src 'none'; script-src 'self'; connect-src 'none'; …`): the page
  cannot reach the network at all, and a request filter refuses anything that is not the app's own files.
  Navigation and `window.open` are denied; links open in the system browser only for `https`, `http`, `mailto`
  without credentials. Permission requests are denied, except the microphone (audio only) for the app's own page,
  which the Studio's voice cloning and the dictation mic record with (`allowPermissionRequest` in `src/main/shell.ts`).
- **IPC**: one channel. Every call must come from the top frame of the app's page in the main window, name a
  channel of the contract, and carry a payload that passes that channel's zod schema; only then a handler runs.
  Errors return a code and a redacted message, never a stack.
- **Secrets**: API keys, SSH passwords and passphrases, MCP env values and headers are encrypted with Electron
  `safeStorage` (DPAPI on Windows; the Keychain on macOS; GNOME Keyring / KWallet on Linux) and never sent back to the window: the UI
  shows `••••` and the last four characters. On Linux without a keyring Electron only has `basic_text` (a key built
  into the binary); the app then keeps secrets in memory until you quit, unless you switch on "Save it anyway, with
  weak protection" in Settings. The title bar says "Keys not saved" in that state. A keychain that does not answer
  within 4 s is treated the same way and picked up when it does answer.
- **Agents** are as powerful as the permission mode allows. Ask and Auto prompt through the harness permission
  engine; rules are `tool(pattern)`; deny beats ask beats allow; protected paths (credentials, dotfiles, system
  folders, catastrophic commands) are refused in every mode, including Don't ask. Don't ask needs a ticked
  confirmation and stays visible (chip, window border, badge). The shell classifier is a convenience, not a sandbox.
- **Skill import** validates paths (no traversal, absolute paths or device names), sizes and `SKILL.md`, writes
  files without the executable bit and runs nothing.
- **Agent browser** (`browser` tool, `src/main/browser/`): one hidden Chromium window per session in its own
  in-memory partition (no shared cookies), sandboxed, no preload, no popups, downloads or permission prompts. Every
  request goes through the `web_fetch` address rules (public http/https only, DNS checked). Opening a page asks like
  `web_fetch`; a click or key press that would send a form asks in Ask and Auto mode (`browser(submit:<host>)`),
  and an unforeseen submit is stopped in the page. See docs/DESKTOP.md, "Agent browser".
- **Computer control** is off unless a session turns it on. In Ask mode every action asks, even when a rule allows
  it ("In Ask mode, confirm every action", on by default); in Auto mode an action asks unless a rule such as
  `computer(screenshot)` allows it. A gold border and chip cover the screen while an agent has control, and
  the panic hotkey (default `Ctrl+Alt+Esc`, global) stops every agent. Fleets never get computer control.
- **Telemetry: none.** The app talks to the Moon-Pie servers you add, SSH hosts you add, MCP servers you
  configure and pages an agent fetches. No analytics, no crash reports, update checks against your server and GitHub Releases (Settings → Updates; off there turns them off).
- Diagnostics export is redacted (keys, tokens, private keys, credential URLs, home paths).

## Server integration

`src/main/server-api.ts` is the only module that talks to a server.

- LLM: `POST {server}/v1/chat/completions` through the harness `LlmClient` with the API key; queue position
  from `X-MoonPie-Queue-Position` and `: queue N` comments is shown in the transcript and on fleet cards.
- Scopes: `GET /api/auth/whoami` tells the app who the key is (scopes, limits, usage, policy caps), and the app then
  only calls routes the key may use. Only when that route answers 404 (an older server) does it fall back to
  detecting scopes by which routes accept the key; each refused probe is an auth failure in that server's audit log.
- Projects and server sessions follow `packages/shared/src/agents.ts`: `GET /api/agents/info` (sandbox state,
  highest mode the key may use, templates), `GET|POST|DELETE /api/projects`, the remote workspace over
  `WS /api/projects/{id}/workspace` with a bearer header (falling back to `POST …/workspace/rpc`), sessions via
  `POST /api/projects/{id}/sessions`, `/messages`, `/interrupt`, `/permissions/{id}`, `/questions/{id}` and the SSE
  stream `/api/sessions/{id}/events` with its `{seq, kind: session | agent | run}` envelope, resumed with `?after=`.
  Fleets whose tasks all use one server project can run as server fleets (`POST /api/fleets`, followed through
  `/api/fleets/{id}/events`); their agents' approvals arrive in the same inbox.
  A server without these routes (404) shows "this server does not offer projects yet"; an insecure or missing
  sandbox is shown as such.

## Building

```sh
npm install                      # repo root
npm run build -w @moonpie/shared -w @moonpie/harness
cd apps/desktop
npm run build                    # out/main, out/preload, out/renderer, out/resources
npm start                        # needs a desktop session
npm run typecheck && npm test    # tsc, vitest (unit tests)
npm run test:e2e                 # Playwright against a real gateway and model (see Testing)
```

`MOONPIE_OUT=out-x node scripts/build.mjs [main|preload|renderer|resources]` builds into another folder.

## Packaging

```sh
npm run icons            # build/icons, build/icon.ico, build/icon.icns, resources/icons from brand/moonpie-mark.svg
npm run dist:linux       # release/Moon-Pie-<v>-linux-x64.AppImage, release/Moon-Pie-<v>-linux-amd64.deb
npm run dist:linux:rpm   # release/Moon-Pie-<v>-linux-x86_64.rpm (needs rpmbuild)
npm run dist:win         # release/Moon-Pie-<v>-win-x64-setup.exe, release/Moon-Pie-<v>-win-x64-portable.exe
npm run dist:linux:arm64 # release/Moon-Pie-<v>-linux-arm64.AppImage, release/Moon-Pie-<v>-linux-arm64.deb (ARM64, cross-built)
npm run dist:linux:all   # both of the above, one processor after the other (the AppImage is one processor per run)
npm run dist:win:all     # the Windows installer and portable app for x64 and arm64, both in latest.yml
npm run dist:mac         # release/Moon-Pie-<v>-mac-{arm64,x64}.{dmg,zip} (macOS only)
npm run smoke:appimage   # starts the AppImage headless and checks it (packaged: true, built-in skills found)
```

`pack:linux`, `pack:win`, `pack:win:portable`, `pack:mac` and `pack:dir` remain as aliases. Release builds for all
three systems come from `.github/workflows/desktop.yml` (a tag `v*`), which attaches every file and a `SHA256SUMS`
to the GitHub Release; a Moon-Pie server's installer fetches them from there into its own `/downloads/`.

Config: `electron-builder.config.cjs`. Builds are **unsigned** unless signing variables are present; every hook is
skipped without them:

| Variable | Effect |
|---|---|
| `CSC_LINK`, `CSC_KEY_PASSWORD` | macOS Developer ID certificate: real signature and the hardened runtime. Without it the app is ad-hoc signed (`identity: "-"`), which Apple silicon needs to run it |
| `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID` | Notarisation (or `APPLE_API_KEY`, `APPLE_API_KEY_ID`, `APPLE_API_ISSUER`) |
| `WIN_CSC_LINK`, `WIN_CSC_KEY_PASSWORD` | Windows Authenticode signature; without it SmartScreen warns |

Unsigned builds, for users: Windows SmartScreen → **More info** → **Run anyway**. macOS Gatekeeper → right-click
the app → **Open** → **Open**, or System Settings → Privacy & Security → **Open Anyway**, or
`xattr -dr com.apple.quarantine /Applications/Moon-Pie.app`.

Updates: see [Updates](#updates).

Building Windows targets on Linux: the portable exe and `win-unpacked` build without wine. The NSIS installer
does not (electron-builder runs the uninstaller stub under wine); build it on Windows or on Linux with wine. macOS
targets build only on macOS.

## Updates

Moon-Pie checks for a new version a few seconds after it starts and every six hours. Settings → Updates (also
"Check for Updates…" in the macOS app menu and "Check for updates" in the tray menu):

| Setting | Values | Default |
| --- | --- | --- |
| Get updates from | Automatic (your server, then GitHub) · My server only · GitHub only · Off | Automatic |
| Channel | Stable · Pre-release (GitHub pre-releases too) | Stable |
| Download updates in the background | on · off ("only tell me") | on |
| Update address | follows the active server: `<server address>/downloads/` (the same path as the installers), with a **Test** button that reads this system's `latest.yml` / `latest-mac.yml` / `latest-linux.yml` and shows the version it offers. Tick "Use a custom update address" to set another one for that server profile (https; plain http only for this computer and the local network: 127/8, ::1, localhost, 10/8, 172.16/12, 192.168/16, `*.local`) | derived |

Feeds, in order:

1. **Your server.** The server's installer publishes the desktop builds and their update files (`latest*.yml`) in
   its downloads folder; the server serves them at `/downloads/<file>`, next to the installers. It follows the server you are
   connected to and changes when you switch server profiles.
2. **GitHub Releases** of the repository the app was built from (`repository` in `apps/desktop/package.json`, or
   `MOONPIE_GITHUB_REPO` at build time). Works only when that repository is public: the app never carries a token.

A feed that answers 404 (nothing published) or cannot be reached is skipped and the next one tried; Settings lists
what was skipped and why.

What happens with a new version depends on how this copy was installed:

| Installed as | Updates itself | What you see |
| --- | --- | --- |
| Windows installer (`…-win-x64-setup.exe`) | Yes | Downloads in the background; "Update ready: Restart now / On next launch" |
| Windows portable (`…-win-x64-portable.exe`) | No | "Moon-Pie X is available" with a link to the new portable `.exe` |
| AppImage | Yes | Downloads in the background; on restart the AppImage file is replaced by the new one (its name carries the new version) |
| `.deb` (Ubuntu, Debian) | No | A link to the new `.deb` and the line to install it: `sudo apt install ./Moon-Pie-<v>-linux-amd64.deb` |
| `.rpm` | No | A link to the new `.rpm` and the `dnf install` line |
| macOS, signed with a Developer ID (`MOONPIE_SIGNED=1` at build) | Yes | Downloads in the background; installs on restart |
| macOS, unsigned (ad-hoc) | No: macOS lets only signed apps replace themselves | A link to the `.dmg` for this Mac's chip |

Rules: the app never restarts by itself. "Restart now" while agents run asks first (restarting stops them; their
sessions continue afterwards). "On next launch" installs when you quit Moon-Pie. Nothing is downloaded when
"Download updates in the background" is off; you get a Download button instead.

Status: on Linux the whole path was run for real: a 0.1.0 AppImage, pointed at a test Moon-Pie server that
published a 0.1.1 AppImage and its `latest-linux.yml`, found 0.1.1 eight seconds after start, downloaded it, and
replaced itself on quit; the new file started as 0.1.1 and reported "not available" on its next check. The
Windows installer, the signed-Mac path and the GitHub feed were not run (unit tests cover the feed choice and
the platform matrix).

## Platform notes

**Linux**
- AppImage on Ubuntu 23.10+ (and anything with `kernel.apparmor_restrict_unprivileged_userns=1`): Chromium's
  sandbox cannot start from an AppImage; run it with `--no-sandbox`, or install the `.deb`, whose
  `chrome-sandbox` helper is set up by the package.
- Secrets need GNOME Keyring or KWallet (see Security model).
- Computer control: X11 needs `xdotool`; Wayland needs `ydotool` with its daemon, screenshots go through the
  desktop portal, and the pointer position cannot be read. The Computer screen says what is missing.
- Tray needs a status-notifier host (GNOME: the AppIndicator extension). Without one, closing the window quits.

**macOS** (12 or newer; Apple silicon and Intel builds)
- Menu bar with the usual app, Edit, View and Window menus; Cmd shortcuts; traffic-light window buttons; closing
  the window keeps the app in the Dock.
- Secrets live in the Keychain.
- Computer control: screenshots need **Screen Recording**, mouse and keyboard need **Accessibility** (System
  Settings → Privacy & Security). The Computer screen shows both and opens the right page. Input is CoreGraphics
  events sent by `osascript -l JavaScript`; `cliclick` (Homebrew) is used for mouse and typing when installed.
  Coordinates are converted from screenshot pixels to points (÷ the display's scale factor).
- Panic hotkey default `Command+Shift+Escape` (Cmd+Option+Esc is Force Quit).

**Windows**
- Agents use PowerShell as their shell. Computer control uses a PowerShell helper (`Add-Type` + `SendInput`);
  input into elevated windows is blocked by Windows unless Moon-Pie is elevated too.
- SSH agent: the OpenSSH agent pipe `\\.\pipe\openssh-ssh-agent`.

## Testing

- **Unit** (`test/`, vitest): IPC schemas and hostile payloads, secret store, `~/.ssh/config` import, fleet input
  parsing, settings migration, computer-control builders for xdotool, ydotool, Windows and macOS (osascript programs,
  key codes, scroll direction, point conversion, cliclick), `moonpie://` link parsing, the macOS menu, the transcript reducer,
  redaction, skill-import planning, protocol path resolution, SSE reader, diagnostics.
- **End to end** (`e2e/`, Playwright `_electron`): the built app, headless
  (`--ozone-platform=headless --ozone-override-screen-size=…`; no X server, no xvfb needed), with its own data
  folder, against a real Moon-Pie server started from `apps/server` (temp `MOONPIE_HOME`, port 7784, the local
  llama-server at `127.0.0.1:18500` registered as an `external` model under both model ids, keys made with the
  CLI). Specs: onboarding and Ask mode (prompt, approve, deny with a note, edit, run), Auto and Don't ask,
  interrupt / resume after restart / hard kill, SSH against a private `sshd` (first-use dialog with the real
  fingerprint, changed-key warning), a 4-agent fleet and the approvals inbox, memory / skills / MCP (stdio
  fixture) with an agent calling an MCP tool, settings / permissions / computer / server screens, and server
  projects (tools on the server workspace, and a server-hosted session). The tests also write the files in
  `screenshots/`. Environment: `MOONPIE_E2E_OUT` (build folder), `MOONPIE_E2E_PORT`, `MOONPIE_E2E_UPSTREAM`
  (`scripted` = the scripted model in `e2e/lib/scripted-llm.mjs`, no GPU), `MOONPIE_E2E_TMP` (scratch folder).
  `scripts/screenshots.sh` retakes the pictures under a neutral identity (user `you`, host `demo-server`, home
  `/home/you`) in a bubblewrap sandbox, so they show no real user, host or folder (see `e2e/README.md`).

Not covered by any test on the build machine (no desktop session, no Windows, no Mac): real screenshots and input,
the overlay window, tray, notifications, native file dialogs, a real keychain, and everything on Windows and macOS.

### macOS smoke test checklist

1. The `.dmg` for the Mac's chip opens; the app runs after right-click → Open (and after `xattr -dr`).
2. App menu, Cmd+C/V/A in the message box, Cmd+, opens Settings, Cmd+K the palette; traffic lights do not cover
   the logo; closing the window keeps the Dock icon, clicking it reopens the window.
3. Onboarding saves the key; after a restart it is still there (Keychain) and the title bar does not say "Keys
   not saved".
4. Computer screen: both permissions reported; the buttons open the right System Settings page; a test screenshot
   works after allowing Screen Recording and restarting; click / type (incl. `é`, emoji, newline) / cmd+c / scroll /
   drag land in the right place on a Retina display, with and without cliclick.
5. `moonpie://connect?server=https%3A%2F%2Fai.example.com` from Safari opens the app with the address filled in.

### Windows smoke test checklist

1. Portable exe starts; NSIS installer installs per user and uninstalls.
2. Onboarding saves the key; after a restart it is still there (DPAPI) and `secrets.json` has no plaintext.
3. A session in a folder: PowerShell commands run, a long command is killed by Esc (process tree), file edits
   keep CRLF.
4. Custom title bar: drag, minimise, maximise, snap; window position restored.
5. Tray icon and count; notification when an approval is needed while the window is in the background.
6. Computer control: test screenshot, click / type / key / scroll / drag at 100 %, 125 % and 200 % scaling,
   overlay excluded from screenshots, panic hotkey.
7. SSH with key file, Windows OpenSSH agent and password; host-key dialog.
8. Skill import of a folder and a zip; MCP stdio server (`npx …`).
9. Auto-update against a generic feed (after signing).

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| "Keys not saved" in the title bar | No system keychain. Install/unlock GNOME Keyring or KWallet, or accept weak storage in Settings → Servers and keys |
| Start takes a few seconds, then "Keys not saved" | The keychain service did not answer; the app went on without it |
| AppImage exits at once with a sandbox error | Run with `--no-sandbox` or use the `.deb` (see Platform notes) |
| Connection test: "The server does not know this key" | Wrong key, or a key for another server |
| Connection test passes but projects say "not offered" | The server has no agents API, or exposes it only on its `full` listener |
| An agent stops with a context error | Set the model's real context size in Settings → Models and sampling |
| SSH: "The key file needs a passphrase" | Edit the host and enter the passphrase; it is stored in the keychain |
| Computer screen says headless | The app was started without a desktop session |
| Something else | Settings → Diagnostics → Export, and `logs/app.log` in the data folder |

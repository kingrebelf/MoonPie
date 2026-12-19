# Moon-Pie desktop app

Reference for the Electron app in `apps/desktop/` (package `@moonpie/desktop`, version 0.1.0).
It is written from the source code. Anything that could not be checked in the code, or that was
not run, is marked with a line that starts with "Status:" and is listed again in the last section.

Related documents: [ARCHITECTURE.md](ARCHITECTURE.md) (sections 11 and 14),
[AGENTS.md](AGENTS.md) (agents and projects on the server), [API.md](API.md),
[SECURITY.md](SECURITY.md), [INSTALL.md](INSTALL.md), [THEMES.md](THEMES.md) (appearance),
[the harness README](../packages/harness/README.md), [the server README](../apps/server/README.md).

## 1. What the app is and what runs where

The app is a window around `@moonpie/harness`, the agent engine. You give an agent a task. The
agent asks a model on a Moon-Pie server what to do, runs tools, and repeats until it is done.

| Part | Where it runs |
| --- | --- |
| Agent loop (prompt assembly, tool calls, permission checks, context compaction) | This computer, in the Electron main process |
| Model calls | The Moon-Pie server: `POST <server>/v1/chat/completions`, with your API key |
| Tools (`bash`, file tools, `grep`, ...) | The environment of the session: this computer, a Docker/Podman container on this computer, an SSH host, or a server project |
| `web_fetch` | This computer (the harness host), not the environment |
| `web_search` | The Moon-Pie server (`POST <server>/v1/tools/web-search`) |
| `notify_me` | The Moon-Pie server (`POST <server>/api/channels/notify`), which messages your linked chats |
| `schedule_task` | This app (a local schedule) for folder and SSH sessions; the server for server-project sessions |
| Global memory, global skills, settings, transcripts, secrets | This computer, in the app's data folder |
| Project memory, project skills, project instructions | Inside the environment (`<workspace>/.moonpie/`, `MOONPIE.md`) |
| Computer control (screen, mouse, keyboard) | This computer only |

There is one exception to "the loop runs here". For a server project you can also start a session
that the server runs itself. The app then only follows its event stream and sends messages. See
[section 4](#4-environments).

The window (renderer) has no network access. Its content security policy sets `connect-src 'none'`
and the main process blocks every request that is not the app's own `moonpie-app://` scheme. Every
connection is made by the main process. The app has no telemetry, no analytics and no crash
reporting code.

Only one instance runs at a time. Starting it again brings the existing window to the front.

## 2. Install

### Files

The names come from `apps/desktop/electron-builder.config.cjs`: `Moon-Pie-<version>-<os>-<arch>.<ext>` with os
`win`, `mac` or `linux`. The `.deb` and `.rpm` keep their distributions' own words for the architecture.

| System | Kind | Name | Who it is for |
| --- | --- | --- | --- |
| Windows | Installer (NSIS) | `Moon-Pie-0.1.0-win-x64-setup.exe` | Most Windows users: Start menu entry, uninstaller |
| Windows | Portable | `Moon-Pie-0.1.0-win-x64-portable.exe` | Run without installing (USB stick, no admin rights) |
| macOS | Disk image | `Moon-Pie-0.1.0-mac-arm64.dmg` | Macs with Apple silicon (M1 and later) |
| macOS | Disk image | `Moon-Pie-0.1.0-mac-x64.dmg` | Macs with an Intel processor |
| macOS | Zip | `Moon-Pie-0.1.0-mac-arm64.zip`, `…-mac-x64.zip` | The same app without the disk image (also what auto-update uses) |
| Linux | Debian package | `Moon-Pie-0.1.0-linux-amd64.deb` | Ubuntu, Debian, Mint, Pop!_OS |
| Linux | AppImage | `Moon-Pie-0.1.0-linux-x64.AppImage` | Any other x86-64 distribution |
| Linux | RPM | `Moon-Pie-0.1.0-linux-x86_64.rpm` | Fedora, openSUSE, RHEL (built only on request: `npm run dist:linux:rpm`) |
| Windows | Installer (NSIS), ARM64 | `Moon-Pie-0.1.0-win-arm64-setup.exe` | Windows on ARM laptops (Snapdragon and others) |
| Windows | Portable, ARM64 | `Moon-Pie-0.1.0-win-arm64-portable.exe` | The same, without installing |
| Linux | Debian package, ARM64 | `Moon-Pie-0.1.0-linux-arm64.deb` | Ubuntu or Debian on ARM64 (Raspberry Pi 4/5 with a 64-bit OS, ARM servers and laptops) |
| Linux | AppImage, ARM64 | `Moon-Pie-0.1.0-linux-arm64.AppImage` | Any other ARM64 distribution |

Windows and Linux are built for x86-64 (`x64`; the .deb says `amd64`) and ARM64 (`arm64`); macOS for Apple silicon
(`arm64`) and Intel (`x64`). The server's Desktop app page guesses your processor and has a **Processor** switch to
pick the other one. Which Mac do you have: Apple menu → About This Mac; "Chip: Apple M…" means `arm64`,
"Processor: Intel" means `x64`. Which Windows: Settings → System → About → "System type" says "ARM-based processor"
or "x64-based processor". Which Linux: `uname -m` prints `aarch64` (ARM64) or `x86_64`.

Status: the ARM64 targets are in `electron-builder.config.cjs` and the release workflow, but no ARM64 build has been
made or started on real ARM hardware for this document. There is no apt repository (it would need its own signing
key); the .deb is installed from the file.

Where to get them: from your own Moon-Pie server (web UI → Desktop app, served from `/downloads/`; the
installer puts them there, see [INSTALL.md](INSTALL.md)), or from the GitHub Release of the version, which also has
a `SHA256SUMS` file. The release builds are made by `.github/workflows/desktop.yml` on Windows, macOS and Ubuntu
runners. `release/` of a local build also holds the update feed files (`latest.yml`, `latest-mac.yml`,
`latest-linux.yml`), `*.blockmap`, `builder-debug.yml` and the unpacked folders.

**All builds are unsigned** unless the signing variables below were set when they were built. Each system warns
once; the steps are below. Release builds from GitHub Actions get a free Windows signature from SignPath Foundation
once the project is accepted there ([CODE-SIGNING.md](CODE-SIGNING.md) is the policy and how to check a file;
[Code signing (owner set-up)](#code-signing-owner-set-up) the steps).

### Windows

- Installer (`…-win-x64-setup.exe`): not one-click, installs per user by default, lets you choose the folder,
  creates desktop and Start menu shortcuts. Uninstalling keeps the app's data folder (`deleteAppDataOnUninstall:
  false`).
- Portable (`…-win-x64-portable.exe`): run it; nothing is installed. It stores its data in the same place as an
  installed one unless you set `MOONPIE_DESKTOP_HOME` (see [section 8](#8-sessions-and-data-on-disk)).
- **SmartScreen.** An unsigned file shows "Windows protected your PC" with "Unknown publisher". Click **More
  info**, then **Run anyway**. Check the SHA-256 first if you want to be sure the file is the one the server
  published (`(Get-FileHash .\Moon-Pie-0.1.0-win-x64-setup.exe).Hash`). A SignPath-signed release names "SignPath
  Foundation" as the publisher (`Get-AuthenticodeSignature <file>` shows `Valid`), and may still show the same
  dialog for its first days or weeks, until SmartScreen has seen enough downloads of it.

### macOS

Built by GitHub Actions on its Mac runners (`.github/workflows/desktop.yml`; no Mac of your own needed), for Apple
silicon (`arm64`) and Intel (`x64`). Each build is smoke-tested there: CPU type, ad-hoc signature, both disk images
open, and both apps start (the Intel one under Rosetta) and are screenshotted. Not yet tried by a person on a real
Mac. Publish the files to a server like the others ([How new versions get onto your server](#how-new-versions-get-onto-your-server)).

- Disk image: open the `.dmg` and drag Moon-Pie to Applications. Zip: unpack it and move `Moon-Pie.app` to
  Applications. macOS 12 (Monterey) or newer.
- **Gatekeeper.** The build is not notarised by Apple, so the first start says Moon-Pie "cannot be opened because
  Apple cannot check it for malicious software" (or, after a browser download, that it "is damaged"). Any one of:
  1. Try to open it once (choose **Done**), then System Settings → **Privacy & Security** → scroll to "Moon-Pie
     was blocked" → **Open Anyway**. This is the only way in the Finder on macOS 15 (Sequoia) and later.
  2. macOS 14 and older only: in Finder, **right-click** (or Control-click) Moon-Pie in Applications → **Open** →
     **Open**. Only needed once.
  3. In Terminal: `xattr -dr com.apple.quarantine /Applications/Moon-Pie.app` (removes the download mark).
- The app is ad-hoc signed (Apple silicon refuses to run code with no signature at all); that is not a Developer ID
  signature and does not satisfy Gatekeeper by itself.
- Keys are kept in the macOS Keychain (Electron `safeStorage`). The data folder is
  `~/Library/Application Support/Moon-Pie`.
- Mac conventions: the menu bar has Moon-Pie, File, Edit, View and Window menus; Cmd+C/V/X/A/Z work in every text
  field; Cmd+, opens Settings; Cmd+K the command palette; the red, yellow and green window buttons sit in the title
  bar. Closing the window keeps Moon-Pie in the Dock (Cmd+Q quits); clicking the Dock icon opens the window again.
- Computer control needs two permissions; see [Computer control](#computer-control).

### Linux

- Ubuntu and Debian: `sudo apt install ./Moon-Pie-0.1.0-linux-amd64.deb`. apt pulls in the dependencies. The
  executable is `moonpie`, the desktop entry `moonpie.desktop`; it also registers the `moonpie://` link type.
- Other distributions: `chmod +x Moon-Pie-0.1.0-linux-x64.AppImage` and run it. Nothing is installed. On Ubuntu
  23.10+ and other systems that restrict unprivileged user namespaces, Chromium's sandbox cannot start from an
  AppImage: use the `.deb`, or start it with `--no-sandbox`.
- Fedora, openSUSE: the `.rpm` when the server has one (`sudo dnf install ./Moon-Pie-0.1.0-linux-x86_64.rpm`),
  otherwise the AppImage.

The `.deb` declares these dependencies: `libgtk-3-0`, `libnotify4`, `libnss3`, `libxss1`,
`libxtst6`, `xdg-utils`, `libatspi2.0-0`, `libuuid1`, `libsecret-1-0`. It recommends
`libappindicator3-1` (tray icon).

### How new versions get onto your server

Your server publishes whatever is in its downloads folder (`web.downloads_dir`): the installers, `SHA256SUMS`,
and the update feeds `latest.yml` (Windows, both processors), `latest-linux.yml`, `latest-linux-arm64.yml`,
`latest-mac.yml`. Publishing keeps the newest two versions (the new one and the one before, for going back). Installed apps check
`<server>/downloads/latest*.yml` and offer the new version. Three ways to fill the folder:

1. **From a GitHub Release** (when GitHub Actions runs): `moonpie-setup update-desktop` fetches the release of the
   server's version and checks it against `SHA256SUMS`.
2. **Windows, from your own PC** (no GitHub needed). In PowerShell on the PC:

   ```powershell
   powershell -ExecutionPolicy Bypass -File .\build-desktop-windows.ps1 -RepoUrl https://github.com/kingrebelf/MoonPie.git -Server https://ai.example.com
   ```

   It checks Git and Node.js 22 (offers winget, asks first), clones or updates the repository with your own Git
   login, builds the installer and the portable exe, checks them, and uploads them (64 MiB chunks, resumable) with
   an API key that has the **Publish desktop builds** (`downloads:publish`) scope, asked with a hidden prompt.
   Make the key in the web UI: API keys → Create → tick only "Publish desktop builds".
3. **Linux, on the server itself:** `scripts/build-desktop-linux.sh --ref <tag or commit>` builds the AppImage and
   the .deb in a throwaway worktree and publishes them into this machine's data directory.

The server keeps the newest two versions (so you can go back), merges `SHA256SUMS` from all of them, and records
every publish in the audit log. `moonpie-server publish-desktop --dir <folder>` publishes a folder by hand.

**macOS:** run the "Desktop app" workflow on GitHub (Actions → Desktop app → Run workflow, "Also build for macOS"
ticked). The run's `desktop-macOS` artifact holds the `.dmg`, `.zip`, blockmaps and `latest-mac.yml`; unzip it on the
server and `moonpie-server publish-desktop --dir <folder> --keep 6` (keep enough that the Windows and Linux files
stay). A tag build attaches them to the GitHub Release as well. `scripts/build-desktop-mac.sh` does the same on a
Mac. Until Mac files are published, the Downloads page shows macOS as "Coming later".

### Opened from your server: `moonpie://connect`

The Downloads page of a Moon-Pie server shows its address (copy button and QR code) and an **Open in Moon-Pie**
link of the form

```
moonpie://connect?server=https%3A%2F%2Fai.example.com
```

Clicking it starts the app (or brings it to the front) with that server's address filled in: in onboarding on a
fresh install, otherwise in Settings → Servers → Add server. Only the address travels; you still paste an API key
and confirm. Nothing is saved or contacted by the link alone. The app accepts only `http` and `https` addresses
without a user name or password, and keeps only the origin (scheme, host, port). The installed app registers the
scheme (macOS: in `Info.plist`; Linux: the `.deb`'s desktop entry; Windows: at first start). The onboarding
screen also offers a server address it finds on the clipboard as a one-click suggestion; the clipboard is read
once, when that screen opens.

Status: the link was unit-tested (parsing, validation) on Linux; opening it from a browser was not tried on any
system.

### Links that start a session: `moonpie://new`

A web page, a note or a script can link to

```
moonpie://new?prompt=Summarise%20the%20README&cwd=%2Fhome%2Fme%2Fproject
```

Both parts are optional. `prompt` is the first message (up to 8,000 characters; invisible and control characters
are removed so the text you are shown is the text that runs). `cwd` is the folder on this computer the session
works in; it must be an absolute local path (`/home/me/x`, `C:\Users\me\x`) to a folder that exists. Network
paths are refused: `\\host\share`, `//host/share` and any other path that starts with two slashes (looking one up
would make Windows connect to that host and send your sign-in hash). Without `cwd`, the session uses the quick-ask
folder (Settings → Desktop), else the folder you used last, else your home folder.

Nothing runs by the link alone, and the folder is not even looked at until you answer. The app comes to the front
and shows a native dialog with the prompt, the folder and the permission mode, and three buttons: **Start session**
(runs it), **Open without running** (the default: makes the session and puts the prompt in its message box for you
to read and send) and **Cancel**. The dialog shows the first 600 characters of the prompt; a longer prompt offers
only **Open without running** and **Cancel**, so nothing you have not read in full can run. The session starts in
**Ask** mode (in **Plan** mode when that is your default), never in Auto or Don't ask, whatever your default is. The
app must be connected to a server first. Settings → Desktop has a button that copies an example link.

Status: parsing, validation and the dialog text are unit-tested; opening a link from a browser and the dialog
itself were not tried.

### System requirements seen in the code

| Need | Details |
| --- | --- |
| A Moon-Pie server and an API key | See [section 3](#3-first-run) |
| Keychain (optional, Linux) | A secret service such as GNOME Keyring or KWallet. Without one, keys are not saved to disk unless you accept weak storage |
| SSH client | Not needed. SSH is done inside the app by the `ssh2` library. An SSH agent is only needed for the "agent" sign-in method |
| `rg` (ripgrep, optional) | Used by `grep` when it is on the PATH of a local environment; otherwise a JavaScript fallback is used |
| Computer control, Linux X11 | `xdotool` on the PATH. The `.deb` lists it (and `ydotool`) under "Suggests", so apt shows it but does not install it: `sudo apt install xdotool`. The AppImage and `.rpm` do not mention it |
| Computer control, Linux Wayland | `ydotool` and a running `ydotoold` (socket at `$YDOTOOL_SOCKET`, `/run/user/<uid>/.ydotool_socket` or `/tmp/.ydotool_socket`) |
| Computer control, Windows | `powershell.exe`, which ships with Windows. No extra install |
| Computer control, macOS | `osascript`, which ships with macOS; `cliclick` (`brew install cliclick`) is used when present. The Screen Recording and Accessibility permissions |
| Screenshots | Taken by Electron's own screen capture. No `scrot` or similar tool is used |
| Window size | Minimum 980 x 640 |

### Build from source

The scripts are in `apps/desktop/package.json`. Run them from `apps/desktop/`, or from the
repository root with `-w @moonpie/desktop`.

| Script | What it does |
| --- | --- |
| `npm run build` | `node scripts/build.mjs`: bundles main (esbuild, ESM), preload (esbuild, CommonJS) and renderer (Vite) into `out/`, and copies the built-in skills from `packages/harness/skills` and the icons into `out/resources/` |
| `npm run start` | `electron .` on an existing `out/` |
| `npm run dev` | Build, then start |
| `npm run typecheck` | `tsc --noEmit` |
| `npm run icons` | Regenerates the icon files (`scripts/icons.mjs`) |
| `npm run dist:linux` | Build, then electron-builder for AppImage and deb, x64, `--publish never` |
| `npm run dist:linux:rpm` | The `.rpm` (needs `rpmbuild`: `sudo apt install rpm`) |
| `npm run dist:win` | NSIS installer and portable `.exe`, x64 (the NSIS installer needs Windows, or wine on Linux) |
| `npm run dist:mac` | `.dmg` and `.zip` for arm64 and x64 (needs macOS) |
| `npm run dist:dir` | Build, then an unpacked app folder only |
| `npm run pack:*` | Older names, kept as aliases of the `dist:*` scripts |
| `npm run smoke:appimage` | Starts the packaged AppImage headless and checks that it works (see [section 11](#11-tests)) |

Notes:

- Node 22.5 or newer (the `engines` field of the repository root).
- `@moonpie/harness` and `@moonpie/shared` resolve to their `dist/` folders, so build those two
  packages first (the root `npm run build` does that, among others). `@moonpie/ui` resolves to its
  source.
- The packaged app contains no `node_modules`. Everything is bundled into `out/`, which is why all
  dependencies are `devDependencies`.
- `MOONPIE_OUT=<folder>` builds into another folder than `out/`.
- `MOONPIE_WIN_NO_RCEDIT=1` is for building the Windows targets on Linux without wine. The `.exe`
  then keeps Electron's icon and version information.
- Output goes to `apps/desktop/release/`.

Signing hooks (all optional; electron-builder skips signing when they are absent):

| Variable | Used for |
| --- | --- |
| `CSC_LINK`, `CSC_KEY_PASSWORD` | macOS "Developer ID Application" certificate (.p12, base64 or path). Turns on the hardened runtime |
| `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID` | Notarisation (all three), or `APPLE_API_KEY`, `APPLE_API_KEY_ID`, `APPLE_API_ISSUER` |
| `WIN_CSC_LINK`, `WIN_CSC_KEY_PASSWORD` | Windows Authenticode certificate (falls back to `CSC_LINK` on a Windows runner) |

Windows signing through SignPath happens after the build, in the release workflow only
([Code signing (owner set-up)](#code-signing-owner-set-up)); local builds stay unsigned.

Electron fuses (`electronFuses` in `electron-builder.config.cjs`) are flipped in every packaged build: no
`ELECTRON_RUN_AS_NODE`, no `NODE_OPTIONS` / `NODE_EXTRA_CA_CERTS`, no `--inspect` or `SIGUSR1` inspector, code only
from `app.asar`, and the asar integrity check on (macOS and Windows; Electron has none on Linux yet); `file://` pages
get no extra privileges (the app's pages are `moonpie-app://`), and cookies on disk are encrypted with the system
key store (one way: a build without that fuse cannot read them back). The main window only ever navigates to the
app's own pages: a relative link in an answer (`[report](report.html)`) is not followed, and transcripts show such
links as text. The log `app.log` is created readable by you only (0600). Installing hooks, choosing the shell for
agent commands and turning on Don't ask for a session ask in a dialog of the app itself, which the window cannot
answer for you. Because the
inspector is off, Playwright cannot attach to a packaged build: `npm run smoke:appimage` then falls back to
watching the app's log. The packaged main window has no developer tools either (they are there in `npm run dev`).

### Signed update feeds

The update feed (`latest*.yml`) names each installer's sha512, and electron-updater checks the download against it.
Whoever can publish to the server (a `downloads:publish` key, an admin, the server itself or a proxy in front of it)
writes both, so on its own that proves nothing. A build that carries an **update key** checks more
(`src/main/feed-signature.ts`):

- Each `latest*.yml` is signed on the build machine with an Ed25519 private key that never leaves it; the detached
  signature is published next to it as `latest*.yml.sig` (base64). The server only stores it, and keeps each
  version's signed feed under `.feeds/<version>/` so going back a version is checked too
  (`<server>/downloads/releases/<version>/latest*.yml.sig`).
- Before downloading, the app fetches the feed and its `.sig`, checks the signature with the public key built into
  it, and checks that the version and every file's sha512 electron-updater read are the ones in the signed feed.
  Anything else (no `.sig`, a bad signature, a mismatch, a network error) is an error: nothing is downloaded, not
  even by clicking Download, and the message says why.
- A build without a key keeps working as before, except that an update from the **server** feed is never
  downloaded in the background or installed on quit: the person clicks Download and Restart now. GitHub Releases
  still update by themselves. The portable exe, .deb/.rpm and unsigned Mac apps only point at the file, as before.

**Turning it on (owner steps, on the build machine):**

1. `node scripts/sign-desktop-feed.mjs --new-key ~/moonpie-update-key` makes
   `moonpie-update-signing.pem` (private, mode 0600) and `moonpie-update-public.pem` in a folder outside any git
   checkout (the script refuses one inside). Back the private key up offline; never commit it or give it to the
   server.
2. Commit the public key as `apps/desktop/build/update-public-key.pem` (or pass it to builds as
   `MOONPIE_UPDATE_PUBLIC_KEY`; several keys, PEM or raw base64, are accepted for a key change). Every build made
   from then on verifies feeds.
3. Sign each release before publishing: `scripts/build-desktop-linux.sh` does it when
   `MOONPIE_UPDATE_SIGNING_KEY=<path to the private key>` is set; for other builds run
   `node scripts/sign-desktop-feed.mjs --key <private key> <release folder>`. `publish-desktop` (CLI and HTTP)
   publishes each `.sig` right after its feed; publishing a feed removes the previous signature.
4. Installed apps without the key need one ordinary (unverified) update to a build that has it. After that, an
   unsigned or wrongly signed release is refused by them, so keep signing every release; rolling back to a version
   published before signing then means downloading its file by hand.

### Code signing (owner set-up)

What is free, and what it costs you (checked December 2026):

| Option | Cost | Who it is for | Publisher Windows shows |
| --- | --- | --- | --- |
| [SignPath Foundation](https://signpath.org) open-source signing | Free | OSI-licensed projects with a public repository, built on GitHub Actions, already released, with some reputation; every release approved by hand | SignPath Foundation |
| Certum Open Source Code Signing (SimplySign, cloud) | About 49 EUR a year | Individuals; ID and proof of address checks | "Open Source Developer, <your name>" |
| Azure Artifact Signing (Trusted Signing) | 9.99 USD a month | Organisations in many countries; individuals only in the USA and Canada | Your verified name |
| Microsoft Store (individual developer account) | Free (MSIX only) | Store copies only; Microsoft signs the MSIX | Microsoft Store |
| Apple Developer Program (macOS notarisation) | 99 USD a year, no waiver for individuals | — | Your name |
| GPG for `SHA256SUMS` (all platforms) | Free | Anyone | — (checked by hand) |

No option skips SmartScreen's reputation period any more: since 2024 an EV certificate is treated like any other,
and a signed new release can still say "Windows protected your PC" until enough people have downloaded it.
Signing replaces "Unknown publisher" with a name and lets the reputation carry over from release to release.

The release workflow (`.github/workflows/desktop.yml`) is ready for SignPath and GPG. Without the secrets and
variables below it builds and publishes unsigned files exactly as before.

**How the Windows signing works.** electron-builder builds the NSIS installers and portable exes (x64 and ARM64)
and writes `latest.yml` and the `.blockmap` files from them. The workflow then uploads those four `.exe` files as the
`windows-unsigned` artifact; the SignPath action submits it, SignPath fetches it from GitHub (that is its origin
check), an approver approves the request in SignPath, and the signed files come back. They replace the unsigned ones,
and `scripts/rehash-desktop-feed.mjs` recomputes `sha512` and `size` in `latest.yml` and rebuilds the blockmaps with
electron-builder's own blockmap writer, then checks the result (`--check`). Without that step every auto-update to
the release would fail with "sha512 checksum mismatch", because Authenticode signing appends bytes to the file. The
alternative, electron-builder's `win.signtoolOptions.sign` hook, would sign the inner `Moon-Pie.exe` and the
uninstaller too, but it calls the hook once per file (each would be its own SignPath request and its own manual
approval, from inside the build), so the workflow signs the four finished files in one request instead. The
consequence is that the installed `Moon-Pie.exe` and the uninstaller are unsigned (SmartScreen checks only the
downloaded installer). Only tag builds are submitted; `-ci.` test tags and untagged runs stay unsigned. The
SignPath artifact configuration is kept in [`.signpath/artifact-configuration.xml`](../.signpath/artifact-configuration.xml)
and must be pasted into SignPath, which stores its own copy.

**Owner checklist.**

1. **Make the repository public** and the project releasable: SignPath Foundation signs only open-source projects
   whose code is public, that are already released (a GitHub Release with downloadable files and a description of
   what the program does), and actively maintained. Check the tracked tree for private data first (hostnames,
   addresses, personal paths). There must be no closed-source part.
2. **Turn on multi-factor authentication** on your GitHub account (and on every account with write access).
   SignPath requires it for everyone in the signing team.
3. **Publish the code signing policy.** [CODE-SIGNING.md](CODE-SIGNING.md) is written for this; replace
   `MAINTAINER_GITHUB_HANDLE` with your GitHub user name (and add other approvers if you have any). The README
   links to it under "Code signing policy", as SignPath requires on the home and download pages; add the same link
   to the GitHub Release notes template.
4. **Apply** at <https://signpath.org/apply> (read the terms at <https://signpath.org/terms.html> first). A draft
   for the form (fill in the bracketed parts yourself):

   > **Project name:** Moon-Pie
   > **Repository:** https://github.com/kingrebelf/MoonPie
   > **Home / download page:** https://github.com/kingrebelf/MoonPie/releases
   > **License:** MIT (OSI-approved; LICENSE at the repository root; all components open source)
   > **Description:** Moon-Pie is a self-hosted AI server (LLM, image, 3D, sound and video generation behind one
   > OpenAI/Anthropic-compatible API, with a GPU pool, API keys and a monitor) and an Electron desktop app that runs
   > coding and automation agents on the user's computer against that server. We would like to sign the Windows
   > desktop app: the NSIS installers and portable executables (x64 and ARM64) built by electron-builder.
   > **Build system:** GitHub Actions on GitHub-hosted runners (`.github/workflows/desktop.yml`), triggered by
   > release tags; the unsigned files are uploaded as a workflow artifact and submitted with
   > signpath/github-action-submit-signing-request.
   > **Code signing policy:** https://github.com/kingrebelf/MoonPie/blob/main/docs/CODE-SIGNING.md
   > **Maintainers / approvers:** [your name], GitHub [your GitHub user name]; MFA enabled on GitHub.
   > **Contact:** [your e-mail address]
   > **Releases so far:** [number of releases, first release date, download count if known]

5. **After acceptance**, in SignPath (the foundation sets up the organisation and project, or tells you to):
   - Link the project to the GitHub repository as a trusted build system (GitHub.com).
   - Create an artifact configuration from `.signpath/artifact-configuration.xml` (Custom XML) and note its slug,
     or make it the project's default.
   - Note the organisation ID, the project slug and the signing policy slug (`release-signing` or the name they
     give it), and create an API token for a CI user that may submit to that policy. Never paste the token
     anywhere but the GitHub secret below.
6. **GitHub settings** of the repository (Settings → Secrets and variables → Actions):

   | Kind | Name | Value |
   | --- | --- | --- |
   | Secret | `SIGNPATH_API_TOKEN` | The SignPath CI user's API token |
   | Variable | `SIGNPATH_ORGANIZATION_ID` | The organisation ID (a GUID) |
   | Variable | `SIGNPATH_PROJECT_SLUG` | The project slug |
   | Variable | `SIGNPATH_SIGNING_POLICY_SLUG` | The signing policy slug |
   | Variable | `SIGNPATH_ARTIFACT_CONFIGURATION_SLUG` | Optional: the artifact configuration slug (the project's default otherwise) |
   | Secret | `RELEASE_GPG_PRIVATE_KEY` | Optional: an ASCII-armoured secret key used only to sign `SHA256SUMS` |
   | Secret | `RELEASE_GPG_PASSPHRASE` | Optional: its passphrase |

   For the GPG key: `gpg --quick-generate-key "Moon-Pie release signing" ed25519 sign 2y` on a computer of yours,
   `gpg --armor --export-secret-keys <fingerprint>` into the secret, and publish the public key
   (`gpg --armor --export <fingerprint> > moonpie-release-key.asc`) in the repository and with each release; put its
   fingerprint in [CODE-SIGNING.md](CODE-SIGNING.md). Keep an offline backup and a revocation certificate.
7. **Cut a signed release:** set the version in `apps/desktop/package.json`, merge to `main`, then
   `git tag v1.2.3 && git push origin v1.2.3` (or Actions → Desktop app → Run workflow with the tag). The Windows
   leg waits (up to 90 minutes) for the request: SignPath e-mails the approver; open the request, check that it
   names this repository, the tag's commit and the workflow run, and approve it. The release then gets the signed
   installers, the rehashed `latest.yml`, `SHA256SUMS` and, with the key, `SHA256SUMS.asc`. If nobody approves in
   time the Windows leg fails and nothing is published; run the workflow again.
8. **Publish it on your server** from those files, not from a local wine build (only CI builds can be signed):
   download the release's files into an empty folder, check them (`sha256sum -c SHA256SUMS`), sign the feeds for
   the app's update key (`node scripts/sign-desktop-feed.mjs --key <private key> <folder>`; after any rehash,
   never before), then `moonpie-server publish-desktop --dir <folder>`. When the update key is on, also upload the
   `latest*.yml.sig` files to the GitHub Release (`gh release upload v1.2.3 <folder>/latest*.yml.sig`): apps built
   with the key check them for GitHub updates too.
9. **Check a signed file** on Windows: `Get-AuthenticodeSignature .\Moon-Pie-1.2.3-win-x64-setup.exe` (Status
   `Valid`, signer `SignPath Foundation`) or `signtool verify /pa /v <file>` from the Windows SDK. The workflow
   already refuses a file whose signature is not valid or not timestamped.

**Later, optional.** Once every published Windows build is signed, `win.signtoolOptions.publisherName:
['SignPath Foundation']` in `electron-builder.config.cjs` makes electron-updater refuse an installer that is not
signed by that name; turn it on only then, or updates to unsigned (locally built) versions stop working. Listing the
app in winget (`microsoft/winget-pkgs`), Scoop (Extras: needs a fairly well-known project) or Chocolatey makes
installing easier and their downloads usually carry no browser download mark, but they do not sign anything and do
not help people who download the installer in a browser. For macOS there is no free path to notarisation; the Mac
builds stay ad-hoc signed (see [macOS](#macos)). For Linux, `SHA256SUMS.asc` covers the AppImage, .deb and .rpm;
electron-builder 26 has no option to embed a signature in them.

`npm run icons` writes `build/icon.icns` (macOS), `build/icon.ico` (Windows) and `build/icons/` (Linux) from
`brand/moonpie-mark.svg` (48 px and smaller from the simplified `moonpie-mark-small.svg` / `-tiny.svg` in
`packages/ui/src/brand`). To change the mark, edit `packages/ui/src/brand/mark.ts`, run
`node apps/web/scripts/build-mark.mjs`, then `npm run icons` here and in `apps/web`. `build/entitlements.mac.plist` holds the macOS entitlements (JIT, library validation
off, Apple events).

Status: `npm run dist:linux` was run on Ubuntu (x86-64) for this version and produced
`Moon-Pie-0.1.0-linux-x64.AppImage` and `Moon-Pie-0.1.0-linux-amd64.deb`; `npm run smoke:appimage` passed.
`dist:mac` and `dist:win` run in CI only.

ARM64: `npm run dist:linux:arm64` builds the ARM64 AppImage and .deb (cross-built on an x86-64 machine: the app has
no native modules), `npm run dist:linux:all` both processors one after the other, and `npm run dist:win:all` the
Windows installers and portable apps for both processors in one run (one installer per processor, both listed in
`latest.yml`). The AppImage is built for one processor per run, because electron-builder would otherwise name the
x86-64 one `x86_64`; asking for both at once is refused with a message. The release workflow uses the `:all` scripts.

### Updates

Moon-Pie checks for a new version a few seconds after it starts and every six hours. Settings → Updates (also
"Check for Updates…" in the macOS app menu and "Check for updates" in the tray menu):

| Setting | Values | Default |
| --- | --- | --- |
| Get updates from | Automatic (your server, then GitHub) · My server only · GitHub only · Off | Automatic |
| Channel | Stable · Pre-release (GitHub pre-releases too) | Stable |
| Download updates in the background | on · off ("only tell me") | on |
| Update address | follows the active server: `<server address>/downloads/` (the same path as the installers), with a **Test** button that reads this system's `latest.yml` / `latest-mac.yml` / `latest-linux.yml` (`latest-linux-arm64.yml` on ARM64 Linux) and shows the version it offers. Tick "Use a custom update address" to set another one for that server profile (https; plain http only for this computer and the local network: 127/8, ::1, localhost, 10/8, 172.16/12, 192.168/16, `*.local`) | derived |

An install that cannot replace itself (the portable exe, a .deb or .rpm, an unsigned Mac app) checks by reading the
feed's `latest*.yml` directly and shows "Version X available" with a link to the right file on your server (or the
GitHub Release). When no feed is published anywhere yet (every address answers 404) Settings says "No updates
published yet", not an error.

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

Plain http. The server's own update address gets the same check as a typed one: over plain `http` it is used only
for this computer and the local network (the addresses listed in the table above); a server reached over plain
http on the public internet is not used as an update feed (Settings says why, and GitHub is tried instead in
Automatic). From a plain-http feed nothing is downloaded or installed by itself: you click **Download**, then
**Restart now** (it is not installed on quit either).

Rules: the app never restarts by itself. "Restart now" while agents run asks first (restarting stops them; their
sessions continue afterwards). "On next launch" installs when you quit Moon-Pie. Nothing is downloaded when
"Download updates in the background" is off; you get a Download button instead. Updates only ever go up: the
updater refuses older versions, except for the one explicit request below.

#### Reinstall the previous version

Settings → Updates (and Settings → Diagnostics → About) has a **Reinstall the previous version** card for when a new
version gives you trouble. **Find it** looks for the newest version below this one that has the file for this
computer; nothing is downloaded yet. Your settings, sessions and keys are not touched by going back.

Where it looks, in the order of "Get updates from":

1. **Your server.** The server keeps the newest two versions (publishing removes older ones) and lists them at
   `<server>/downloads/releases.json`. Each version is its own update feed at
   `<server>/downloads/releases/<version>/latest*.yml`, written by the server from the files it has (sha512 and
   size, like electron-builder writes them). A server from before this change answers 404 there, and the app goes
   on to GitHub.
2. **GitHub Releases**: the repository's release list (public repositories only); each release carries its own
   `latest*.yml`.

What happens then:

| Installed as | Going back |
| --- | --- |
| Windows installer, AppImage | **Reinstall X** asks first, then downloads X and installs it when you restart ("Restart now", or the next time you quit). The banner says "Ready to go back to Moon-Pie X". |
| Windows portable | A link to the older portable `.exe`; use it instead of this one |
| `.deb` | A link to the older `.deb` and `sudo apt install --allow-downgrades ./Moon-Pie-X-linux-amd64.deb` |
| `.rpm` | A link to the older `.rpm` and `sudo dnf downgrade ./Moon-Pie-X-linux-x86_64.rpm` |
| macOS | Not offered (no Mac to test it on). Download the older disk image by hand. |

After going back, the version you left is **skipped**: automatic checks still see it but do not download or
install it, and the update banner stays away (Settings → Updates shows "Skipped (you went back)"). A version newer
than the skipped one is offered as usual. **Allow it again** in the card clears the skip. (Settings file:
`updates.skipVersion`.) The skip is honoured by the version you went back to, so it only works when that version
already has this feature: going back to a build from before it, the older app does not know the setting and its
automatic updates bring the newer version straight back. Turn "Download updates in the background" off before
restarting into such an old build.

Status: the lookup, the feed choice, the commands and the server's version feeds are covered by unit and
integration tests. An actual downgrade of an installed Windows app or AppImage was not run for this document.

Status: on Linux the whole path was run for real: a 0.1.0 AppImage, pointed at a test Moon-Pie server that
published a 0.1.1 AppImage and its `latest-linux.yml`, found 0.1.1 eight seconds after start, downloaded it, and
replaced itself on quit; the new file started as 0.1.1 and reported "not available" on its next check. The
Windows installer, the signed-Mac path and the GitHub feed were not run (unit tests cover the feed choice and
the platform matrix).

## 3. First run

A fresh data folder starts in onboarding. It has four steps: Server, Model, Permissions, Ready.

### Connect to a server

You enter three things:

| Field | Meaning |
| --- | --- |
| Server address | The origin of the server, for example `https://moonpie.example.com` or `http://192.168.1.20:7700`. A trailing `/v1` is removed. Without a scheme, `http://` is assumed for `localhost`, `127.*`, `10.*` and `192.168.*`, and `https://` for everything else |
| API key | Created by the server owner |
| Name | Optional label for this server |

"Test" runs a connection test. You can only continue when it passes. It passes when the server is
reachable, the key is accepted, the key has the `llm` scope and the server lists at least one model.

| Check | What the app does |
| --- | --- |
| Server reachable | `GET /health` (no key). Any HTTP answer counts as reachable |
| API key | `GET /v1/models`. 401 means the key is unknown. 403 means the key is valid but lacks `llm` |
| Scopes | `GET /api/auth/whoami`: the server says who the key is. See [below](#what-the-app-reads-from-whoami). Only when that route does not exist (404, 405 or 501: an older server) does the app fall back to reading the key's own record (`GET /api/keys/{id}`) and probing routes; scopes found by probing are labelled "detected" |
| Models | The list from `/v1/models`, plus the default from `GET /v1/active-model` |
| Queue | `GET /api/llm` when the key may read it |
| Server projects | With `whoami`: the key needs `projects` (or `admin`), and the server must run agents (an `agents` block in `policy`; without one the app asks `GET /api/projects`). Without `whoami`: whether `GET /api/projects` answers |

Every request to the server has a 12 second timeout (longer for a few slow calls) and refuses
redirects.

### What the app reads from whoami

`GET /api/auth/whoami` (any valid key) describes the credential. The app reads these fields
(`whoAmI` in `src/main/server-api.ts`):

| Field | Used for |
| --- | --- |
| `id`, `name` | The key's own card on the Server screen |
| `scopes` | Which features are offered and which routes the app calls at all. With `admin` every feature is on |
| `priority`, `models`, `ip_allow`, `expires_at` | Shown on the key's card |
| `limits` (`rpm`, `tpm`, `max_concurrent`, `monthly_token_quota`, `daily_job_quota`) | Shown on the key's card |
| `usage` (`month_tokens`, `day_jobs`) | Shown on the key's card |
| `policy` | Caps by feature area. An `agents` entry means the server runs agents |
| The server version | Shown with the server profile |

Why this matters: with `whoami` the app calls only routes the key may use. Without it the app has
to try routes, and every refused attempt is an authentication failure in that server's audit log
and counts toward its failure limits. A key that the server refuses on `whoami` itself (401 or 403)
is treated like a server without the route.

The Server screen follows the same rule: `monitor:read` routes (`/api/llm`, `/api/system`,
`/api/monitor/snapshot`, `/api/pool`) are called only with that scope, and the key's full record
and usage (`/api/keys/{id}`) only with `keys:manage`. A key with neither still sees its own card,
filled from `whoami`.

The **API explorer** button at the top of the Server screen (also in the command palette) opens the server's API
explorer in your browser: every route of that server, read from its OpenAPI document (`GET /v1/openapi.json`,
[API.md](API.md#openapi-document)), with a runner. It uses your web sign-in, not the app's key.

### Scopes the key needs

The app calls these routes. Which scope the server asks for comes from
[ARCHITECTURE.md](ARCHITECTURE.md) and from `src/main/server-api.ts`. Every key can call
`GET /api/auth/whoami`.

| Scope | Needed for | Routes the app calls |
| --- | --- | --- |
| `llm` | Required. Every model call | `GET /v1/models`, `GET /v1/active-model`, `POST /v1/chat/completions` |
| `projects` | Server projects as an environment | `GET`, `POST /api/projects`, `DELETE /api/projects/{id}`, `WS /api/projects/{id}/workspace`, `POST /api/projects/{id}/workspace/rpc` |
| `agents` | Sandbox information, sessions and fleets hosted by the server, and `web_search` | `GET /api/agents/info`, `POST /api/projects/{id}/sessions`, `GET`, `PATCH`, `DELETE /api/sessions/{id}`, `POST /api/sessions/{id}/messages`, `.../interrupt`, `.../permissions/{reqId}`, `.../questions/{reqId}`, `GET /api/sessions/{id}/transcript`, `GET /api/sessions/{id}/events` (SSE), `POST /api/fleets`, `GET`, `DELETE /api/fleets/{id}`, `POST /api/fleets/{id}/cancel`, `.../retry`, `GET /api/fleets/{id}/results`, `GET /api/fleets/{id}/events` (SSE), `POST /v1/tools/web-search` |
| `voice` | Optional. Dictation (mic button) and **Read aloud** ([Talk and listen](#talk-and-listen-dictation-and-read-aloud)) | `POST /v1/audio/transcriptions`, `POST /v1/audio/speech`, `GET /v1/audio/voices` (the speech-to-text route takes whichever scope the server gives it) |
| `monitor:read` | Optional. Queue and replica view on the Server screen | `GET /api/llm`, `GET /api/monitor/snapshot` |
| `keys:manage` | Optional. Managing keys from the Server screen | `/api/keys` and `/api/keys/{id}` (list, create, update, rotate, delete, usage) |
| `admin` | Optional. Server administration from the Server screen | `GET /api/settings` (probe), `GET /api/system`, `/api/pool/...`, starting and stopping LLM replicas |

The scopes found by the test are saved with the server profile. The app gives agents the
`web_search` tool only when the saved scopes contain `agents` or `admin`.

An `http://` address outside this computer, the local network and Tailscale (`100.64.0.0/10`,
`*.ts.net`) gets a warning under the address field, in onboarding and in the server form: the key
and the agents' traffic would cross the network unencrypted. It is a warning, not a refusal.

### Where the key is stored

- The key is encrypted with Electron `safeStorage` (the asynchronous API) and only the ciphertext
  is written, base64 encoded, to `secrets.json` in the data folder. The backend is the system
  keychain: DPAPI on Windows; `gnome_libsecret`, `kwallet` or similar on Linux.
- `settings.json` holds only the last four characters of the key, for display.
- The key never reaches the window. It stays in the main process.
- Linux without a keychain: Electron falls back to `basic_text`, a fixed built-in key. The app
  treats this as weak. It does not write secrets to disk in that case. The key lives in memory
  until you quit, the title bar shows "Keys not saved", and you enter it again next time.
- You can accept weak storage in onboarding or in Settings, "Servers and keys", "How keys are
  stored" (`security.allowWeakSecretStorage`). The environment variable
  `MOONPIE_DESKTOP_ALLOW_WEAK_SECRETS=1` forces it on.
- If the keychain does not answer within 4 seconds at start, the app starts without it and picks
  the secrets up when it answers.
- The same store holds SSH passwords and key passphrases, and MCP environment variables and headers.

### Choose a model

Onboarding offers the two presets from the code:

| Model id | Label |
| --- | --- |
| `qwen3.8-27b` | Standard (the default) |
| `qwen3.8-27b-uncensored` | Uncensored |

Later you can pick any model id the server lists. Per session: the model button under the message
box, or `/model <name>`. Default for new sessions and fleets: Settings, "Models and sampling".
Context size and image support reported by the server are remembered per model; values you set by
hand win. The default context window is 32768 tokens and runs have no turn limit by default (Settings, "Turns per run"; 0 = no limit).

The last onboarding step before "Ready" chooses the default permission mode
([section 5](#5-permission-modes)).

## 4. Environments

An environment is where an agent's tools act. The screen is called "Places" in the side rail and
"Environments" in the command palette. A session or a fleet task picks one in the "Choose where
the agent works" dialog, which has four tabs.

| Kind | How you set it up | Where commands and file tools run |
| --- | --- | --- |
| This computer | Pick or type an absolute folder. The last 12 folders are kept as recent | On this computer, in that folder, as your user. Shell: bash or sh on Linux, PowerShell on Windows, or the program set in Settings, "Shell" |
| Container | Pick a folder on this computer, an image and whether the network is on | Files: in that folder on this computer. Commands: inside a Docker or Podman container that has only that folder mounted. See [Container workspaces](#container-workspaces) |
| SSH host | Add the host on the Places screen, then pick a remote folder (empty means the home folder) | On the remote machine: commands through its shell, files over SFTP |
| Server project | Pick a project of the active server | In the project folder on the Moon-Pie server, inside the server's sandbox |

You can change the environment of a session while it is idle. The agent is rebuilt for the next
message.

### Container workspaces

A container workspace keeps the agent's shell commands away from the rest of your computer. The agent's file
tools (read, edit, write, glob, grep) act on a folder on this computer, confined to it as usual; every command
(`bash`, background commands) runs inside a long-lived container that can see only that folder.

```
 This computer                         Container (Docker or Podman)
 ┌──────────────────────┐  bind mount  ┌──────────────────────────────┐
 │ your folder          │ ───────────▶ │ same folder, same path       │
 │ read / edit / write  │              │ bash, npm, pip, git, tests   │
 └──────────────────────┘              └──────────────────────────────┘
```

**What you need.** Docker (Docker Desktop on Windows and macOS, Docker Engine on Linux) or Podman, installed and
running. The app looks for both when you open the Containers tab or the Container tab of the picker and says
plainly what is wrong: not installed, installed but not running ("Start Docker Desktop", "podman machine
start"), or your user may not use the Docker socket (add yourself to the `docker` group, or use Podman). On
macOS it also looks in `/opt/homebrew/bin`, `/usr/local/bin` and inside Docker.app, because apps started from
the Dock do not get your shell's PATH.

**Starting one.** Places, Containers, or the Container tab of "Choose where the agent works":

| Field | Meaning |
| --- | --- |
| Folder | A folder on this computer. It is mounted into the container read-write |
| Image | Any image name, for example `node:22-bookworm-slim` (the default), `python:3.12-slim`, `mcr.microsoft.com/devcontainers/base:bookworm`. Buttons fill in common ones. It is downloaded the first time, which can take a few minutes |
| Network | On: commands may download packages. Off: the container has no network at all (`--network none`), good for code you do not trust |

**The container.** One per folder, image and network setting, named `moonpie-ws-<12 hex digits>` and labelled
`moonpie.workspace=<folder>`. It is created on the first command of a session (`docker run -d --init ...
--entrypoint tail <image> -f /dev/null`), started again if it was stopped, and otherwise reused: tools you
install in it stay there between sessions. The folder is mounted at the same path as on this computer (Linux and
macOS), so paths printed by commands and by file tools agree; on Windows it is mounted at `/workspace`. On Linux,
Docker runs commands as your user id (with `HOME=/tmp`) so files it writes belong to you; Podman on Linux uses
`--userns=keep-id` for the same reason.

**Places, Containers** also has:

- Defaults: the runtime (Auto uses Docker when it works, else Podman; or pick one), the default image (with
  "Download it now" to pull it ahead of time), the default network setting, and "Stop containers when Moon-Pie
  quits" (on by default; stopped containers keep what was installed and start again on next use).
- Workspace containers: every container the app created, running or stopped, with its folder, image and
  network. Stop one, or Delete it (removes the container and what was installed in it; your folder is not
  touched). The app only stops or deletes containers that carry its name pattern and label.

**How commands get in.** The command is not passed through the shell of this computer: it is base64-encoded,
handed to `docker exec <name> sh -c <fixed script>`, decoded inside the container into a temporary file and run
with bash (or sh when the image has no bash), in the matching folder inside the container. The image needs
`sh`, `base64` and `mktemp`, which every Debian, Ubuntu, Alpine and busybox image has.

Limits and things to know:

- Environment variables that a tool sets for a command reach the `docker` CLI on this computer, not the
  command in the container.
- Stopping a background command, or a command that runs past its time limit, stops `docker exec` on this
  computer, but Docker and Podman do not pass that on: the program inside the container keeps running until
  it ends or the container is stopped (Places, Containers, Stop).
- If a container is stopped (on the Containers tab, with `docker stop`, or by a restart of Docker) while a
  session uses it, the app starts it again before the next command. A deleted one is created again, empty.
- The agent is told its shell is bash, and permission checks read commands as bash, whatever this computer's
  shell is. On Windows the app starts `docker` through PowerShell.
- On Windows the folder is `/workspace` inside the container while file tools show `C:\...` paths, and very
  long commands may exceed the Windows command-line limit (about 32,000 characters after encoding). On Linux
  the limit for one command is about 90 KB.
- A folder whose path contains `:` cannot be mounted (except the drive letter on Windows).
- Rules saved "In this workspace" are keyed `container:<folder>`; they apply whatever the image.
- The container is a much better boundary than the command classifier, but it is not a virtual machine: the
  container runtime's own security applies, and with the network on, commands can reach the internet.

### SSH hosts

Fields of a host: name, user, host name or address, port, sign-in method, jump host, keepalive
seconds (default 15, 0 turns it off), default folder.

| Sign-in method | What the app uses |
| --- | --- |
| Key file | A private key file on this computer. An optional passphrase is kept in the keychain |
| SSH agent | `SSH_AUTH_SOCK`, or the pipe `\\.\pipe\openssh-ssh-agent` on Windows |
| Password | Kept in the keychain |

- Jump host: another saved host to connect through. Chains of up to 4 hops. A loop is refused.
- Import: "Import hosts from an SSH config" reads `~/.ssh/config` (or a file you choose) and
  creates hosts, including their `ProxyJump` hosts.
- Test: connects once and shows latency, OS, shell, home folder, user and host name.
- Host keys: checked against your `~/.ssh/known_hosts` and the app's own `known_hosts` file. An
  unknown key opens a dialog with the fingerprint. Trusting it appends it to the app's file. Your
  own `~/.ssh/known_hosts` is never changed. A key that differs from the one on record shows a
  warning; trusting it lasts for that connection only and nothing is saved. A revoked key is never
  accepted. The dialog rejects by itself after 3 minutes.
- "Trusted host keys" on the Places screen lists and removes keys the app saved.
- Connections are shared between sessions on the same host and folder, and kept open for
  60 seconds after the last user.
- The remote machine needs a POSIX shell (see the
  [harness README](../packages/harness/README.md#limitations)).

### Server projects

A project is a folder on the Moon-Pie server. The Places screen lists the projects of the active
server and can create one (empty, from a template the server offers, or cloned from a git URL) and
delete one. This needs the `projects` scope.

Each project shows small badges for its network, who it is shared with, its MCP servers, its
sessions and its size, and two tabs:

- **Files**: the project's file tree (`GET /api/projects/{id}/tree`, folders load when opened), a
  filter box, and a viewer for code (with line numbers), markdown and images
  (`GET .../files/{path}`). "Download" on a file saves it (`?raw=1`). Tick boxes select several
  files or folders; "Delete selected" removes them together after one confirmation
  (`DELETE .../files/{path}?recursive=1`, deepest first). "Upload zip" picks a `.zip` on this
  computer and extracts it into the folder of the open file, or the project root
  (`POST .../upload?path=`, at most 512 MB). "Download" in the toolbar saves the whole project as
  a zip (`GET .../archive`).
- **Server sessions**: every session in the project, wherever it was started: this app, the web
  app, Telegram, a schedule or a fleet (`GET /api/sessions?project_id=&archived=`). "Open" follows
  one in the Sessions screen (the whole event log is replayed, then it streams live); opening it
  twice opens the same one. Sessions started by another key show "shared": you can read them, but
  only their owner can message, archive or delete them. Tick boxes select several of your own
  sessions to archive, unarchive or delete at once. An incognito session of another app cannot be
  followed.

The gear button opens **Project settings** (`PATCH /api/projects/{id}`, owner or admin only):
name, description, the network agent commands get (`none`, `egress` or, when the owner allows it,
`host`), the API key ids the project is shared with, and its MCP servers (stdio: command,
arguments, environment; http: URL and headers). Secret values read back as `***`; leaving them
as they are keeps what the server stored.

Deleting a project moves it to the server's trash. The **Trash** button lists deleted projects
(`GET /api/projects?trash=1`) with "Restore" (`POST /api/projects/{id}/restore`). The server
removes them for good after `agents.projects.trash_retention_days` (7 by default).

A project can be used in two ways:

| Choice | Agent loop | Tools | Routes |
| --- | --- | --- | --- |
| "Run the agent here" | This app | The project on the server, through the remote-workspace protocol | `WS /api/projects/{id}/workspace`; if the WebSocket cannot be opened, `POST /api/projects/{id}/workspace/rpc` (NDJSON over HTTP). The key is sent as a bearer token |
| "Start a session on the server" | The server | The project on the server | `POST /api/projects/{id}/sessions`, then `GET /api/sessions/{id}/events` (SSE, resumed from the last sequence number) |

In both cases commands run on the server, in the server's sandbox, not on your computer. The
protocol is described in the
[harness README](../packages/harness/README.md#remote-workspace-protocol). The server side
(sandbox, network policy, quotas) is described in [AGENTS.md](AGENTS.md).

The Places screen reads `GET /api/agents/info` and warns in two cases:

- "No shell tools on this server": the server cannot run commands for agents. Only file tools work.
- "Commands on this server are not sandboxed": commands run as the server user.

**Stream limits.** Each server session you follow and each server fleet you watch holds one event
stream open; a project used with "Run the agent here" holds one WebSocket. The server caps open
streams per key (`settings.limits.streams_per_credential`, 32 by default) and per client address
(`streams_per_ip`, 64). Over the cap the server answers the open with **429** (`too many streams
are open with this credential ...` or `... from this address ...`) instead of a stream. It means
too many streams are open, not too many requests. What the app does then: a session stream is
retried with backoff (the session shows as retrying); a fleet stream is retried six times with
growing pauses and then given up; a workspace WebSocket falls back to the HTTP route. Close
sessions and fleets you are not watching, in this app and in other apps that use the same key, or
ask the owner to raise the limit.

**Starting a session on the server.** The start dialog takes the task, the model and the
permission mode, and also:

| Option | Sent as | Notes |
| --- | --- | --- |
| Images | first message's `images` | Up to 8, at most 10 MB each and about 45 MB together (the server takes a message of at most 64 MB); the model needs vision. Later messages to a server session send their images under the same limits and say which ones were left out. The session is created first and the task goes with the images to `POST /api/sessions/{id}/messages`; if the server refuses them the empty session is deleted again |
| How it works | `type`, `swarm` | "One agent"; "Swarm" (`swarm.mode` `auto` or `always`, optional most workers); "Orchestrator" (`type: orchestrator`), see [SWARM.md](SWARM.md). A worker model can be chosen for both |
| Title | `title` | Default: from the task. Not sent for incognito sessions |
| Extra instructions | `system_prompt` | Added to the agent's own system prompt |
| Turn limit | `max_turns` | Capped by the server's `agents.sessions.max_turns` (shown) |
| Token budget | `token_budget` | All tokens over every run of the session |
| Only allow some tools | `tools` | Tick boxes over the tool names in `GET /api/agents/info` |

Incognito cannot be combined with a swarm or an orchestrator (their workers keep transcripts);
the dialog says so before sending.

Limits of a session hosted by the server, as enforced in the app: its model is fixed at start, it
stays in its project, it cannot be forked and `/compact` is refused. Images attached to a later
message are sent with it (up to 8); text files are pasted into the message, other files are not
sent. The server caps the permission mode per key; the start dialog only offers modes up to that
cap.

## 5. Permission modes

Every session and every fleet has a mode. The harness checks each tool call against it. Full rules:
[harness README, Permissions](../packages/harness/README.md#permissions).

| Mode | Name in the app | What runs without asking |
| --- | --- | --- |
| `plan` | Plan first | Only reading and read-only commands; nothing is changed. The agent ends with a plan card: approve it (optionally after editing) to continue in Auto or Ask, ask for changes, or close it. See [Plan mode](PLAN-MODE.md) |
| `ask` | Ask | Reading inside the workspace, and read-only shell commands confined to the workspace. Every edit, other command, network or computer action waits for approval |
| `auto` | Auto | Also edits inside the workspace and commands the classifier rates safe or workspace-only. Anything destructive, privileged, network-facing, outside the workspace or unknown still asks. `web_search` is allowed; `web_fetch` asks unless you turn on auto-approval |
| `bypass` | Don't ask | Everything. Deny rules and protected paths still apply |

Sub-agents the agent starts can run with a named profile (a read-only reviewer, a web researcher, a coder, or your
own). Manage them in Settings, "Sub-agent profiles"; see [AGENT-PROFILES.md](AGENT-PROFILES.md).

The default is `ask`. Change the default in Settings, "Permissions", or on the Rules screen. Change
one session with the mode button under the message box or `/mode ask` and `/mode auto`. Switching
to Don't ask always needs an explicit confirmation; `/mode dontask` refuses and points you to the
mode button. While any agent runs in Don't ask, the title bar shows a red "Don't ask is on" marker.

Task lists, memory, skills, sub-agents and questions to you never ask on their own.

The command classifier is a convenience for fewer prompts, not a sandbox. For work you do not
trust, stay in Ask or pick a [container workspace](#container-workspaces) (or use a virtual machine).
Options that turn a reading tool into one that runs programs (`sed` `e`, `tar --to-command`,
`git grep -O`, `less +!`, `env -S`, a `$(...)` in a heredoc, ...) are not rated read-only, and in this
app commands that print your environment variables (`env`, `printenv`, `set`, `export -p`) ask,
because the agent runs with your own environment and its tokens. Writes to global memory ask in
Auto mode too, and a project skill cannot replace a built-in one.

### How an approval looks

A prompt appears in the transcript: "Allow this?" (or "This looks dangerous. Allow it?"), the
reason, and a risk badge. The buttons:

| Button | Effect |
| --- | --- |
| Approve once | Runs this one call |
| Always allow | Opens a small menu with the suggested rule, which you can edit, and three scopes (below). Not offered for dangerous requests or when no rule can be suggested |
| Deny... | Denies. You can add a note that is returned to the model |

All pending requests from all sessions and fleets are also in the approvals inbox (the bell in the
title bar, or `/approvals`). Requests with the same rule are grouped and can be approved together.
"Approve all safe ones" skips requests flagged as dangerous. A system notification is shown when
the window is not in front, and the tray icon counts waiting approvals.

### Saved rules

| "Always allow" scope | Where the rule goes | Lifetime |
| --- | --- | --- |
| For this session | Memory of the running agent | Until the session's agent is rebuilt or the app quits |
| In this workspace | `settings.json`, under `permissions.workspaces`, keyed by `local:<folder>`, `container:<folder>`, `ssh:<hostId>:<folder>` or `project:<serverId>:<projectId>` | Permanent |
| Everywhere | `harness/permissions.json` in the data folder | Permanent |

The Rules screen has five tabs: Modes, Auto mode, Rules, Protected paths, Decision log.

- Auto mode (also Settings → Permissions → "Choose what Auto mode may do without asking"): one
  switch per kind of action, saying whether Auto mode runs it without asking. Files (read anywhere,
  edit in the workspace, write elsewhere), deleting (single files, folders recursively; only targets
  inside the workspace), commands (builds and tests, installs, downloads, scripts elsewhere, Docker,
  stopping a process, unknown commands), git (fetch and pull, push, branches and rebase), other
  computers (`ssh host <read-only command>`, or any command), web (pages, search, browser forms,
  `notify_me`), MCP tools that change data, and computer control. Three presets set the switches:
  Careful (the built-in default), Fewer prompts and Hands-off. A command runs only when every part of
  it is switched on; `sudo`, force pushes, discarding git work and sending data to the network always
  ask, and protected paths, deny rules and ask rules still win. Stored in `settings.json` under
  `permissions.auto`.
  The Auto mode reviewer (off by default) lets a model decide what would still ask: it reads the
  action and your last request and either lets it run or passes it to you with its reason. Pick the
  model, how strict it is (Cautious, Balanced, Relaxed), whether it may judge danger-list actions,
  and your own guidance in plain words. Each action it lets through is in the Decision log as
  "Reviewer allowed" and on the tool card in the session.
- Rules: edit the global lists and the lists of each workspace. There are three lists: Allow, Ask,
  Deny. Deny wins over ask, ask wins over allow. Rule syntax is `tool(pattern)`, for example
  `bash(npm test:*)`, `edit(src/**)`, `web_fetch(domain:docs.example.com)`, `computer(screenshot)`,
  `mcp__github__*`.
- Protected paths: on by default. A hard stop in every mode, including Don't ask, for writes to
  credentials, dotfiles in the home folder, system folders, git hooks and the harness's own
  permission files, for catastrophic commands, and for reading credentials outside the workspace
  (`~/.ssh`, `~/.aws`, `~/.gnupg`, key files, another project's `.env`), by a file tool or by a
  command that names them (`cat ~/.ssh/id_rsa`, `curl -d @~/.aws/credentials`). `ssh -i <key>` and
  the workspace's own `.env` are not affected. You can add your own globs (they block writes).
- "Web pages in Auto mode": lets `web_fetch` run without asking in Auto. Off by default. The same
  switch is on the Auto mode tab.
- Decision log: every answer you gave, in `logs/permissions.jsonl`. It can be cleared.

### Hooks

The Hooks screen (webhook icon) sets up your own commands that run around the agent's work: at session start,
before or after a tool (for example a formatter after each edit, or a guard that stops edits to lock files), and
when the agent finishes (for example the tests; a failure sends the agent back to work). Hooks are global or per
workspace, stored in `harness/hooks.json` in the data folder, never inside the workspace. They run only where the
agent may run commands, and deny rules and protected paths stop them too. Details and examples:
[HOOKS.md](HOOKS.md).

## 6. Tools

Tools can be switched off globally in Settings, "Tools". A tool that is off is not offered to the
model, in sessions and fleets alike.

| Tool | Risk | What it does |
| --- | --- | --- |
| `bash` | exec | Run a command, or start it in the background |
| `bash_output` | read | Read new output of a background process |
| `kill_bash` | exec | Stop a background process |
| `read` | read | Read a file as numbered lines; images come back as pictures |
| `write` | write | Create or overwrite a file |
| `edit` | write | Replace an exact piece of text in a file |
| `multi_edit` | write | Several edits to one file, all or nothing |
| `glob` | read | Find files by pattern |
| `grep` | read | Search file contents with a regular expression |
| `ls` | read | List a folder |
| `web_fetch` | network | Fetch a public page. Private and local addresses are refused |
| `web_search` | network | Search through the Moon-Pie server. Needs the `agents` scope |
| `notify_me` | network | Message you on the chat apps linked to the server. Needs the `agents` scope and Settings → Notifications → "Chat apps" (on by default). Asks in Ask mode; allowed in Auto mode |
| `schedule_task` | exec | Draft a scheduled task. Always asks (Ask and Auto mode); not in fleets, scheduled runs or sub-agents |
| `todo_write` | read | Keep the task list shown next to the conversation |
| `memory` | write | List, read, write and delete memories |
| `skill` | read | Load a skill's instructions |
| `agent` | read | Hand a task to one sub-agent and get its report |
| `batch` | read | Run several sub-agents in parallel |
| `ask_user` | read | Ask you a question, with choices |
| `computer` | computer | Screenshot, mouse and keyboard. Only in sessions where you turn it on |
| `browser` | network / read | A private Chromium window for pages that need JavaScript: open, read, click, type, screenshot. Desktop sessions only |
| `mcp__<server>__<tool>` | read or exec | Tools of MCP servers |

**Undo a turn.** Every turn that changed files gets a **Revert this turn** button under its "Files" row (and on its
Write and Edit cards). It puts back the files the agent changed and deletes the ones it created. A file that
changed since (by you, a command or a later turn) is never overwritten: the app shows which ones and lets you revert
the rest or keep everything. Shell commands' own changes are not tracked, and incognito sessions keep no copies.
Details: [AGENT-UNDO.md](AGENT-UNDO.md).

### Computer control

What it can do: screenshot, read the pointer position, wait, move, click, double-click,
right-click, drag, scroll, type text, press a key or a combination.

| Platform | Screenshot | Mouse and keyboard |
| --- | --- | --- |
| Linux, X11 | Electron screen capture | `xdotool`. If it is missing but `ydotool` with its daemon is there, `ydotool` |
| Linux, Wayland | Through the desktop portal; the system asks once which screen to share | `ydotool` with a running `ydotoold`. The pointer position is read exactly on Hyprland (`hyprctl cursorpos`) and on KDE Plasma with `kdotool` installed; elsewhere only approximately (where the pointer last was over a Moon-Pie window) |
| Linux without a graphical session | Not available | Not available |
| Windows | Electron screen capture | One long-lived PowerShell process that calls `SendInput` |
| macOS | Electron screen capture; needs **Screen Recording** | CoreGraphics events posted by `osascript -l JavaScript` (part of macOS); mouse and typing through `cliclick` when it is installed. Needs **Accessibility** |
| Others | Not supported | Not supported |

macOS permissions. macOS asks the first time each is needed; the Computer screen shows whether each is allowed
and has buttons that open the right list:

- **Screen Recording** (System Settings → Privacy & Security → Screen Recording): tick Moon-Pie. Needed for
  screenshots. macOS applies it after Moon-Pie is quit and reopened.
- **Accessibility** (System Settings → Privacy & Security → Accessibility): tick Moon-Pie. Needed for mouse and
  keyboard; without it the events are dropped silently.

On a Mac, `cmd` (Command), `alt`/`option`, `ctrl` and `shift` are the modifier names for key actions, so copy is
`cmd+c`. Coordinates: the agent works in screenshot pixels; the app divides by the display's scale factor (2 on a
Retina display) because CoreGraphics works in points.

How it is turned on and off:

- It is off by default and is a per-session switch: the pointer button under the message box, or
  `/computer on` and `/computer off`. The session must be idle to switch.
- Without the switch the agent has no `computer` tool at all. Fleet agents never get it.
- "In Ask mode, confirm every action" on the Computer screen (`computer.confirmInAsk`, on by
  default): a session in Ask mode asks before every computer action, even when a saved rule such as
  `computer(screenshot)` would allow it. Off: saved rules apply in Ask mode as they do in Auto mode,
  and actions without a rule still ask. Auto and Don't ask are not affected by the setting.
- The model must accept images. The Computer screen shows what this machine supports, tests image
  input of a model, and takes a test screenshot that is not sent anywhere.
- Screenshots are scaled to fit 1280 x 800 by default before they go to the model (adjustable from
  640 x 480 to 3840 x 2160). Coordinates are scaled back.

Safety:

- In Ask and Auto every computer action asks, each time, unless a rule such as
  `computer(screenshot)` allows that action. A screenshot counts as a computer action (it sends the whole
  screen to the model); only reading the pointer position and waiting run without asking. The Computer
  screen has switches that add such global rules. Don't ask never asks. Plan mode refuses computer actions,
  screenshots included.
- While an agent has control, a gold border with a label covers the primary display and the title
  bar shows "Controlling this computer". The border is hidden for the agent's own screenshots.
- Panic hotkey: `Control+Alt+Escape` by default (macOS: `Command+Shift+Escape`, because Cmd+Option+Esc is the
  system's Force Quit window), system-wide, stops every agent in every session
  and fleet. Change it in Settings, "Keyboard shortcuts". If the system refuses to register it
  (some Wayland sessions, or another program holds it), use "Stop all" in the title bar or the
  tray menu.
- Text and key names are passed to `xdotool` and `ydotool` as arguments, never through a shell. On
  Windows text is carried as base64. On macOS the osascript programs are constants and every value, typed text
  as base64, is an argument. Points outside the screen are pulled back onto it. One `type`
  action is limited to 20,000 characters.
- One display is captured and controlled: the main one, or the one chosen under **Display** on the Computer
  screen (a list, and a small map of your displays to click). If the chosen display is unplugged, the main one is
  used until it is back. The gold border follows the chosen display. With displays of different scale factors
  (mixed DPI on Windows or X11) clicks on a second display may land a few pixels off; on a single scale they are
  exact.
- Windows blocks synthetic input into windows that run as administrator unless the app is elevated.
- Typed text goes to whatever has the keyboard focus. Do not type yourself while an agent types.
- Screenshots are sent to the model on the server, like any other tool result.

Status: computer control on Windows, on macOS and on Wayland was not exercised for this document. The unit
tests cover command building (including the macOS programs, key codes, scroll direction and point conversion)
and capability detection only.

### Agent browser

`web_fetch` only sees the HTML a server sends, so pages built by JavaScript come back almost empty. The `browser`
tool gives a session's agent a real Chromium page instead (the one inside the desktop app), in a window of its
own that is hidden unless you want to watch.

What the agent can do with it:

| Action | What it does | Asks? |
| --- | --- | --- |
| `open` | Open an address and read it | Like `web_fetch`: asks in Ask mode; in Auto mode asks unless "fetch pages without asking" is on |
| `read` | The page text plus a numbered list of links and controls (`[3] button "Sign in"`); `selector` reads one part | No |
| `links` | Every link on the page | No |
| `screenshot` | A picture of the visible part of the page | No |
| `click` | Click a link or button, by number (`ref`), CSS `selector` or visible `text` | Only if it sends a form |
| `fill` / `type` | Put text in a field (`fill` sets the value; `type` types it key by key) | Only with `submit: true` |
| `press` | A key such as Enter, Tab or Escape | Enter in a form field asks |
| `scroll`, `back`, `forward`, `wait`, `close` | Move around the page or its history, wait for something to show up, close the window | No |

**Sending forms asks first.** Before a click or key press the app looks at the element: a submit button, or
Enter in a form field, counts as sending the form, and the call needs your approval in Ask mode and in Auto mode
(unless Settings, Tools, "Auto mode may send forms without asking" is on). "Always" saves a rule like
`browser(submit:github.com)`. If a page sends a form the check did not see coming, the app stops it and tells the
agent to ask properly. This is a best effort: a page script that sends data with its own network calls on an
ordinary click cannot be told apart from any other click.

**Same address rules as `web_fetch`.** Only public `http` and `https` addresses; `localhost`, private, link-local
and `.local` / `.internal` names are refused, and so is any host whose name resolves to such an address. The rules
apply to every request the page makes (frames, scripts, images, WebSockets), not just the page you allowed.
WebRTC may not send UDP outside a proxy, so a page cannot reach local addresses that way either.
`web_fetch` host rules carry over: `web_fetch(domain:docs.python.org)` in allow also lets the browser open that
site, and a deny rule blocks the browser there too (also in a browser that was already open when you added it).
DNS rebinding: the browser's traffic goes through a small proxy inside the app (on 127.0.0.1 only,
`main/browser/pinning-proxy.ts`) that looks each host up once, checks every address, and connects to exactly that
address, so a name that answers a public address to the check and a local one afterwards never gets a request to
this computer or the local network. When the computer has a system proxy, the browser keeps using it instead; then
every request looks the host up again (no cached verdicts), and when the response headers arrive the app checks the
address Chromium actually connected to and cancels the response when it is private, loopback or link-local (behind
the system proxy that address is the proxy's, so those responses are left to it).

**Private by design.** Each session has its own in-memory browser profile: no cookies, logins or history are
shared with you, with the app, or with other sessions, and everything is forgotten when the window closes.
Pop-up windows, downloads and permission prompts (camera, location, notifications) are refused and reported to
the agent; `alert` / `confirm` dialogs are answered at once so a page cannot freeze the agent.

**Watching and closing.** Settings, Tools, "Agent browser" shows the browsers open right now with Show and Close
buttons, and a switch to open the window on screen every time. Each browser step in a chat has a "Show browser"
button. A browser closes when its session is deleted, after 15 minutes without use while hidden, and when the
app quits. Switch the tool off with the `browser` row in Settings, Tools.

Status: tested with unit tests over a fake page, and the page scripts were checked in headless Chromium. Running
it inside the packaged app (hidden-window clicks and screenshots, real sites) still needs a live check.

### Memory

The Memory screen browses and edits memories and the project instructions file.

| Scope | Location |
| --- | --- |
| Global | `harness/memory/` in the data folder, on this computer |
| Project | `<workspace>/.moonpie/memory/` inside the environment (on the SSH host or the server for remote environments) |

Each memory is a Markdown file with a name, a one-line description and a type (`user`, `feedback`,
`project`, `reference`). The index of both scopes is put into the system prompt at the start of
each run. The "Auto-memory" switch (on by default) decides whether agents may write memories. When
it is off, the `memory` tool is disabled; agents still see the index.

- **Search**: two or more letters in the search box look through names, descriptions and the text of every
  memory, best match first, with the matching sentence under each result.
- **Delete several at once**: the select button next to the search box turns on tick boxes; "All shown" ticks
  everything the search and type filter show, then Delete removes them after one confirmation.
- **Sync with a server** (Global scope): pick a server and press Sync now, or turn on Automatically (at start and
  every 15 minutes). Global memory here and that server's memory for your key are kept the same; on a conflict both
  versions are kept. Details: [MEMORY-SYNC.md](MEMORY-SYNC.md).
- **Import and export**: Import brings in memories from a Moon-Pie export, ChatGPT, Claude, Gemini or a text or
  Markdown file, with a preview that flags duplicates and lets you pick what to keep; Export JSON and Export
  Markdown save every memory of the scope shown. Details: [MEMORY-IMPORT-EXPORT.md](MEMORY-IMPORT-EXPORT.md).

Project instructions: the harness reads `MOONPIE.md`, and falls back to `AGENTS.md`, then
`CLAUDE.md`. The editor always writes `MOONPIE.md` and never changes the other two.

### Skills

A skill is a folder with a `SKILL.md` file (frontmatter `name` and `description`, then
instructions). Agents see the name and description of every enabled skill and load the body with
the `skill` tool.

| Origin | Location | Editable in the app |
| --- | --- | --- |
| Built in | Shipped with the app (`resources/skills`): `code-review`, `debug-systematically`, `git-commit` | No |
| Global | `harness/skills/` in the data folder | Yes |
| Project | `<workspace>/.moonpie/skills/` inside the environment | No |

Later origins override earlier ones by name. On the Skills screen you can switch a skill off,
create one from a template (`blank`, `checklist`, `workflow`, `reference`), edit a global skill,
and import a folder or a zip file. Import limits: 400 files, 20 MB in total, 5 MB per file, 8
folder levels. Importing runs nothing.

### MCP servers

Add a server on the MCP screen with "Add an MCP server".

| Field | Meaning |
| --- | --- |
| Name | Letters, digits, dash, underscore; at most 48 characters. Tools appear as `mcp__<name>__<tool>` |
| Transport | `stdio`: a program started on this computer. `http`: a URL (http or https, no credentials in the URL) |
| Command, arguments, working folder | For `stdio`. Arguments are split on spaces; no shell is involved |
| Environment variables | For `stdio`. Values are kept in the keychain and never shown again |
| Headers | For `http`, for example `Authorization`. Values are kept in the keychain |

Saving a new `stdio` server, or changing the command, arguments or folder of one, shows a native confirmation
with the full command line first (the window cannot answer it for you). Each server can be enabled, disabled and reconnected, and each of its tools can be switched off.
The screen shows the connection state, the tool list and a log (the last 600 lines, in memory).
Enabled servers are connected when the app starts. A tool marked read-only by its server has risk
`read`; all others have risk `exec` and ask in Ask and Auto unless a rule allows them.

MCP servers of the app run on this computer, also when the session's environment is an SSH host or
a server project.

### Sub-agents

The `agent` tool hands one task to a sub-agent and returns its report. `batch` runs several in
parallel. Sub-agents share the permission rules of their parent and their approval requests reach
you the same way. The app does not change the harness defaults (nesting depth 2, 4 at a time).
For many independent tasks that you want to watch, use a fleet instead.

### Swarm mode and orchestrator sessions

**Swarm mode** (Settings → Swarm mode: Off, Auto, Always; and a Default / Off / Auto / Always switch above each
session's composer, with a gold *Swarm* badge in the header): when you send agentic work, a planner decides
whether splitting pays off. If not, the session's own agent does it and the board says "one agent". If so, workers
run the parts in parallel (as many as Settings and the server's capacity allow), each with its own transcript, and
an integrator checks the result and writes the answer into the conversation. Isolation is file locks or one git
worktree per worker; a budget (agents, tokens, minutes) stops a runaway swarm.

**New orchestrator session** (under New session): a coordinator that talks with you, starts workers, relays
between them and reports back. It does not edit files itself. Its model and the workers' model come from Settings
→ Swarm mode (for example a larger coordinator with faster workers) and show in the header badge.

Both show a tab strip over the conversation:

- **Orchestrator** (or **Conversation**) first, then one tab per worker as it starts: a status dot, an unread
  badge for messages it received, `!` when it waits for an approval or an answer. Closing a tab only hides it.
- A **worker tab** is a full session view: its transcript with tool cards and approvals, a **Context** view (its
  system prompt, the shared prefix every worker got, its brief, relayed notes and messages, in order), and a
  composer that writes to it directly. Such a message is shown in the traffic as *You → worker* and the
  coordinator gets a note of it on its next turn.
- **Messages**: everything passed between coordinator, workers, notes and you (briefs, relays, summaries,
  questions, answers, direct messages), with the exact text that entered the recipient's context, sender →
  recipient, time and token count, filterable, with a link to the recipient's tab.
- **Notes**: the shared project notes and their edit history.
- **Board**: the plan, a card per worker, the server's replicas and GPUs for the model (from
  `GET /api/llm/capacity`, refreshed every 5 s), throughput, merges and conflicts, and **Stop all**.

While two or more of a session's agents generate at once, the header shows their **combined output rate**
(for example `412 tok/s combined · 4 sessions`, smoothed over 2.5 s); a click shows each agent's rate and total and
the running total. Live counting takes one streamed delta as one token and is corrected to the server's own
completion count when each response ends. With one agent generating it is hidden and the composer shows the usual
per-session rate. The board shows the same figure.

Workers' approvals land in the same inbox as everything else. The tabs, traffic and notes are rebuilt from the
session's event log, so they come back after a restart. Details: [SWARM.md](SWARM.md).

### Media: generators in sessions and the Studio

When the active server has generators and the key holds a generator scope, a session's agent gets the harness
media tools on top of the built-in ones: `list_media_capabilities`, `generate_image`, `edit_image`,
`remove_background`, `upscale_image`, `image_to_3d`, `generate_sound`, `generate_music`, `generate_speech`, `generate_video`, plus
`list_voices` and `voice_swap` for the voice library and songs sung in a cloned voice (only those the server has
installed and the key may use; see [AGENTS.md](AGENTS.md#media-tools)). Each tool card shows its own icon (a
microphone for "Sing in a voice", a book stack for "List voices"), and a song card says "Sung by …" when it was sung
in a library voice. Asking for "an image of a moon pie, cut out, as a 3D model, with a crunchy bite
sound" makes the agent chain them; each saves its files under the workspace, `media/<kind>/<name>.<ext>`.

- Where it is wired: `apps/desktop/src/main/media.ts`. `Runtime.config` adds `extraTools` from
  `loadMediaTools(new HttpMediaProvider({ baseUrl, apiKey }))` (cached per server and key for a minute; at most 8 s
  of waiting, never an error for the agent). Sessions, fleets and swarm workers all go through it.
- Capabilities: `GET /v1/capabilities`, read in main, cached for a minute per server and key, refreshed every
  minute in the background and on demand. The renderer asks with `media.capabilities` (`bus.ts` shares one answer
  between the composer and the Studio and asks again every minute and when the active server changes).
- Composer chip row: "Image · 3D · Sound · Music · Video · Voice" after the mode chips, only for installed kinds the key may
  use (a cutout counts as Image). Dot: green ready, amber "loads on first use, ~N min", red failed. Hidden with no
  server, no generator scope, a server without the route, and for sessions that run on the server. A chip opens the
  Studio on that tab.
- Transcript cards (`screens/sessions/MediaCards.tsx`): while a media tool runs, the latest
  `tool_call_progress.data` (`MediaProgressData`, kept per tool call by the reducer as `mediaProgress`) is a
  `MediaProgressCard` from `@moonpie/ui/media` with stage, progress, queue place and "Cancel job" (cancels that server
  job, `media.cancelJob`; before the job exists it is "Stop the run", an interrupt). A finished call whose
  `meta.media` is a `MediaResultMeta` is a `MediaResultCard`: picture grid with lightbox, GLB viewer (three.js is a
  lazy chunk), waveform player, video player. Files are read by main from the session's workspace
  (`media.readFile`: workspace-relative paths only, symlinks out of the workspace refused, 400 MB at most, SSH and
  server-project workspaces through their environment) and become `blob:` URLs. "Open" and "Reveal" use the system
  viewer and the file manager (local workspaces, media files only). Quick-action chips send the follow-up message
  of `quickActionPrompt`. A tool still waiting for approval keeps the ordinary card with the prompt.
- CSP: `connect-src blob:` and `media-src 'self' blob:` were added so the viewers can fetch and play those URLs.
  The renderer still reaches no network address.

The **Studio** (rail entry "Studio", `screens/Studio.tsx`, `screens/studio/*`) uses the generators without an
agent. Every request is made by main (`main/studio.ts`); the key never reaches the page.

| Part | What it does |
| --- | --- |
| Tabs | One per installed kind the key may use: Images, 3D, Sound, Music, Video, Voice, Avatar, Decisions. A badge counts installed kinds the key lacks the scope for |
| Decisions | The OpenJev playground shared with the web Studio (`@moonpie/ui/decisions`): examples, question builder, answers, snippets. Calls go through main (`studio.decide`, `studio.decisionsStatus`); see [DECISIONS-STUDIO.md](DECISIONS-STUDIO.md) |
| Images | Generate (prompt, size presets or custom 256-1536 px, variations 1-4, up to 4 references from files or the gallery, steps, seed, name) or cut out a picture (`/v1/images/cutout`) |
| 3D | From one or more cut-outs: engine from `GET /v1/engines`, detail preset, resolution, view combining, seed, engine parameters, smooth shading, variations, name. Gallery menu: export to each format of the engine list, with an icon and a one-line hint per format (`POST /v1/jobs/{id}/export/{fmt}`, polled through `/v1/exports/{id}`; glTF is saved as the `.zip` the server sends). The full workbench is in the web Studio ([3D-WORKBENCH.md](3D-WORKBENCH.md)) |
| Sound | Engine (MOSS up to 30 s, Stable Audio 3 up to 47 s), length, variations, steps, CFG, MOSS denoise window (shorter is faster, never shorter than the sound), seed, negative prompt, loudness normalising, name |
| Music | `POST /v1/music` (the web Studio's music form, `screens/studio/music.tsx`): model ACE-Step 1.5 XL (commercial use allowed, up to 600 s) or LeVo 2 (personal use only, up to 270 s, needs lyrics; its licence note must be ticked once) from `GET /v1/music/engines` (`studio.musicEngines`), song or instrumental, lyrics with section buttons and **Write for me** (`POST /v1/music/lyrics`, `studio.musicLyrics`), style line with tags, voice, automatic or fixed length, takes, style reference (an audio file, or **Use as style reference** on a song), quality, weirdness, style influence, exclude styles, BPM, key, metre, seed, LeVo stems, loudness, name. The viewer plays the song with its licence, style and lyrics; when the song has timed lyrics (`lyrics.lrc`, ACE-Step songs up to 3 minutes) they scroll with the music and the line being sung lights up (**Sing along**, `SyncedLyrics` of `@moonpie/ui/media`; click a line to jump there, **All lyrics** shows the plain text); songs from LeVo carry a "Personal use only" mark; the gallery menu also downloads LeVo's vocals and backing track. **Mix stems…** in a finished song's menu (or **Mix stems** in its details) opens the stem mixer: per stem (vocals, backing, and any others the song has) a level fader, mute and solo, balance, an EQ preset (vocal presence, de-mud, air, warm) and low / mid / high bands, plus a master level and a limiter; **Play** previews the mix live and **A: your mix / B: original** switches to the untouched song at the same spot; **Save settings** keeps the mix with the song, **Reset to the original** clears it, **Save mix** renders a new take next to the song whose downloads are the mix; a song with no stems says to split it first; in incognito, saving, resetting and rendering are off ([MUSIC-MIXER](MUSIC-MIXER.md)). **Edit song…** in a song's gallery menu opens the song editor (`screens/studio/music-edit.tsx`, `POST /v1/music/edit` through `studio.create` kind `music-edit`): repaint a part (picked with From / To sliders over a picture of the song), make a cover in a new style or with new words, or extend it after the end or before the start; strength, quality, takes and seed |
| Video | Prompt, start image, keyframes with positions, reference images with roles, aspect, 480p / 720p, length 1-5 s, fast / quality, steps, guidance, conditioning strength, seed, negative prompt, variations, name |
| Extend / join clips | A finished video's `...` menu: **Extend this clip...** (from the last frame, or a smooth continuation from the last 2 to 5 frames) and, on a continuation, **Join parts 1-N into one video**. Continuations wear a "Part N" tag. Through main (`studio.videoExtend`, `studio.videoJoin`); see [VIDEO-EXTEND.md](VIDEO-EXTEND.md) |
| Compare | **Compare mode** in the Images, Sound and Video forms: one or two axes (seeds, prompts, steps, guidance), up to 16 cells through `POST /v1/sweeps` (`studio.sweepCreate`), a labelled grid with **Keep** per cell, **Keep N, delete the others** and **Delete whole grid** (`studio.sweepKeep`), and **Recent grids** (`studio.sweeps`). See [COMPARE-GRIDS.md](COMPARE-GRIDS.md) |
| Voice | `POST /v1/audio/speech` with a voice from `/v1/audio/voices`, format and speed; takes play at once and appear in the gallery. Clone a voice from a file or record one with the microphone (the window grants the microphone, audio only, to the app's own page and nothing else; macOS asks once). **Blend voices** mixes 2 or 3 built-in Kokoro voices by weight into a named voice (a coloured bar shows each voice's share; "Hear it" plays a test line first). **Saved voices** lists your clones and blends (and shared ones) with a search box: click one to speak with it; the play, info, pencil and bin buttons play a sample, show its details (kind, engine, owner, consent, where it came from, its length, dates and a blend's mix), edit it (name, description, language, tags; a blend's accent and mix too) and delete it. **Select** ticks several of your voices and deletes them together. Only your own voices can be edited or deleted (admins also see other users' voices); the server checks the owner again. While the Studio is incognito, blending, editing and deleting are off. **New voice profile** (next to *Clone a voice*) makes a voice from several recordings: name, consent, whether it should sing, then a guided session (sentences to read, free talk, a scale low to high, three held notes, a verse) where each take is checked on the server before the next step. The mic button on each of your clones opens its **Recordings**: quality, problems, transcript, Keep switch, play, delete, uploads of speech or singing, the singing range and the voice model (**Train a voice model**, **Forget the model**). In incognito, profiles, recordings and training are off; reading and playing still work ([VOICE-PROFILES](VOICE-PROFILES.md)) |
| Avatar | Power state, looks and language model, switch on or off |
| Queue | Queued, loading and running jobs of the tab with progress, place in the queue, the scheduler's reason, cancel. Running jobs are followed over their event streams (`GET /v1/jobs/{id}/events`, `studio.follow`); the list is re-read every 10 s as a safety net (every 2.5 s against a server without the streams) |
| Cold models | A synchronous call (speech) that meets a model still loading gets `503 model_loading` with `Retry-After`; main sends it again when told, for up to 10 minutes, and the window shows "Loading <model>, ~N s" with **Stop waiting** (`studio.stopWaiting`) |
| Gallery | `GET /v1/jobs` of the key: kind filter (the tab's kinds, one kind, every kind), search, starred only, **Show** All / Done / Failed (failed and cancelled: one `state=failed` and one `state=cancelled` request, joined newest first), **Sort** newest, oldest or name A to Z, star (`PATCH /v1/jobs/{id}`), delete; the lightbox for pictures, the GLB, waveform and video viewers for the rest. A failed tile opens its details |
| Tile menu | **Details** (the picture, prompt or lyrics, model, seed, size, time taken, settings, the error of a failed job, copy the id), **Rename** (`PATCH /v1/jobs/{id}` `{name}`, at most 80 characters; empty goes back to the prompt), **Run again** (see Run again below), **Sing in a library voice** on a finished song (pick a cloned voice, resemblance, pitch and quality: `POST /v1/music/voice`; says so when the server lacks the voice-swap worker or the library has no clones) |
| Select many | **Select** (or Ctrl/Cmd-click a tile) turns on ticks; shift-click picks a range. **Select…** picks everything shown, the failed and cancelled ones, everything not starred, everything older than a week or 30 days (starred ones left out), the opposite, or nothing. The bar then stars, unstars, saves (one folder picker for all; incognito: the temporary folder) or deletes the selection after a confirmation that shows what goes. Keys while selecting: Esc stops, Ctrl/Cmd+A selects all, Delete asks to delete. Deleting uses the server's bulk route `POST /v1/jobs/bulk-delete` `{ids}` ([LIBRARY.md](LIBRARY.md); an item already gone counts as deleted, one still running is reported) when it has one and otherwise deletes job by job (4 at a time; a 404, 405 or 501 on the bulk route is remembered per server until restart). Partial failures are reported in one toast. Main also offers `studio.bulkRemove` and `studio.bulkFavorite` (the bulk delete and `POST /v1/jobs/bulk-update`, up to 500 ids, one call per job on an older server) |
| Trim & fade | Under a finished sound or song in the viewer: drag start and end handles on the waveform (or drag across it), keep the selection or cut it out, fade in, fade out and volume sliders, **Preview** (played in the window with the same fades and gain), then **Save as new clip** (`POST /v1/jobs/{id}/clip` through `studio.clip`; the original stays). The editor is `TrimEditor` of `@moonpie/ui/media`, shared with the web Studio's job drawer |
| Hand-offs | Use as reference, Cut out, Load settings, and under **Send to**: Make 3D, Animate (the picture is the start frame) and, on a video, **Continue the clip** (its last frame starts the next clip, `moonpie-job:<id>#last`): fill the matching form |
| Run again | **Run again** and **Run with a new seed** (`POST /v1/jobs/{id}/rerun`, `studio.rerun`): the server repeats the job with the inputs it kept, so nothing is uploaded again. When it cannot (speech, inputs deleted, an older server) the job's settings are loaded into the form instead |
| Image editor | **Crop, turn & resize…** in a picture's menu or the lightbox opens the same editor as the web Studio (`ImageEditor` of `@moonpie/ui/media`): crop with shape presets, rotate and flip, resize, download format. **Save as new image** sends `POST /v1/images/{id}/derive` (`studio.derive`); **Save & download** also saves the new image through the save dialog in PNG, JPEG or WebP. See [Image editor](IMAGE-EDITOR.md) |
| Download | Save dialog in main (the job's file, a 3D export, or one named file such as a song's `vocals.wav`) |
| Send to session | Copies the result into a session's workspace under `media/<kind>/` (a free name) and puts "Use the picture at media/... " into that session's message box. Dragging a gallery tile shows a dock of recent sessions to drop it on; a tile dropped on a composer does the same |
| Not connected | Explains the scopes (`images`, `3d`, `sound` (sounds and songs), `video`, `voice`, `avatar`) and links to Settings → Server |

IPC channels (additive, `src/shared/media.ts`): `media.capabilities`, `media.readFile`, `media.open`,
`media.cancelJob`, `studio.create`, `studio.speech`, `studio.voices`, `studio.engines`, `studio.musicEngines`, `studio.musicLyrics`, `studio.jobs`, `studio.job`,
`studio.cancel`, `studio.favorite`, `studio.remove`, `studio.removeMany`, `studio.favoriteMany`, `studio.downloadMany`, `studio.rename`, `studio.musicVoice`, `studio.derive`, `studio.clip`, `studio.rerun`, `studio.file`, `studio.download`, `studio.sendToSession`,
`studio.avatar`, `studio.follow`, `studio.stopWaiting`, `studio.sweepCreate`, `studio.sweeps`, `studio.sweep`, `studio.sweepKeep`,
`studio.voiceGuide`, `studio.voiceProfileCreate`, `studio.voiceProfile`, `studio.voiceSampleAdd`, `studio.voiceSampleUpdate`,
`studio.voiceSampleRemove`, `studio.voiceSampleAudio`, `studio.voiceTrain`, `studio.voiceModelRemove`, `studio.musicMix`,
`studio.musicMixSave`, `studio.musicMixReset`, `studio.musicMixRender`. A create body may name a gallery picture as `moonpie-job:<id>`
(for a video: its first frame, or its last with `moonpie-job:<id>#last`); main replaces it with the picture.

### Talk and listen: dictation and read-aloud

You can talk to the app instead of typing, and have it read answers out loud. The server does the work; the app
only records and plays.

- **Dictate** (microphone icon next to the paperclip in the session composer, and in the corner of the Studio's prompt
  boxes: Images, Sound, Video and the Voice tab's text). Press it and talk. While it records you see a red pill with a
  pulsing dot, live level bars and a timer; press **Done** (or the mic again) to stop, or **×** / Esc to throw the
  recording away. A moment later the words are typed into the box after what was already there; nothing is sent
  until you press Send. A recording stops by itself after 2 minutes.
- **Read aloud** (speaker icon next to **Copy** under every finished answer). The answer is cleaned up for speech
  first: code blocks are skipped ("code block skipped"), links are read by their text, tables by their cells, and
  formatting marks are dropped. Long answers are read piece by piece (about 1,200 characters each, the next piece is
  made while the current one plays), up to 20 pieces. The button shows the piece playing and turns into **Stop**.
  Only one answer is read at a time; starting another, or leaving the session, stops it. The server's default voice
  is used (from `GET /v1/audio/voices`), and speech markup is turned off, so a `[bracket]` in an answer is read as text.

How it works:

| Part | What happens |
| --- | --- |
| Microphone | The same permission the Voice tab uses to record a clone: audio only, the app's own page only (`allowPermissionRequest` in `src/main/shell.ts`). Dictation asks for echo cancelling and automatic gain; macOS asks once |
| Speech to text | The page hands the recording (WebM/Opus, or whatever the system records) to main, which posts it as multipart to the server's OpenAI-compatible `POST /v1/audio/transcriptions` (`file`, `model: whisper-1`, `response_format: json`, optional `language` and `prompt`). JSON (`{ "text" }`, also `verbose_json`) and plain-text answers are both understood. Limit 25 MB |
| Text to speech | Main posts each piece to `POST /v1/audio/speech` (`response_format: mp3`, `markup: false`) and returns the bytes; the page plays them from a `blob:` URL (the window's CSP already allows `media-src blob:`; the page itself still never reaches the network) |
| Which server | A session's requests go to that session's server; an incognito session's carry its incognito header. The Studio's go to the active server, incognito while the Studio's switch is on. A new, unsaved session uses the server picked in the composer |
| Errors | A server without the speech-to-text route says so in plain words ("This server cannot turn speech into text yet"); a key without the scope says which scope to add. A blocked microphone points to the system's privacy settings |

IPC channels (`src/shared/voice-io.ts`, handlers in `src/main/voice-io.ts`): `voice.transcribe`, `voice.readAloud`.
The page parts are `src/renderer/components/VoiceIo.tsx` (buttons) and `src/renderer/lib/read-aloud.ts` (the player).

### Schedules

The **Schedules** screen runs agent tasks at set times (once, every N minutes, several times a day, weekly,
monthly, cron), with the same editor and trigger engine as the web UI. With a server selected it manages that
server's schedules, which run on the server around the clock. With "This computer" (or an SSH environment) it
manages **local schedules**: they run inside the app as normal sessions and **only while the app is open**; while one
is active, closing the window keeps the app in the tray, and runs missed while the app was closed follow the
schedule's missed-run policy at the next launch. Completion and failure show a native notification. Details:
[SCHEDULES.md](SCHEDULES.md#local-schedules-desktop-app).

While the screen shows a server's schedules it follows the server's schedule event stream
(`GET /api/schedules/events`, channel `schedules.watch`) and refreshes when a schedule, run or notification
changes; it polls every 15 s only while that stream is down (an older server, a dropped connection).

## 7. Fleet board

A fleet is a batch of agents started together. By default it runs on one harness `AgentPool`
([harness README](../packages/harness/README.md#agentpool-many-agents-at-once)): the loop of every
fleet agent runs in this app, and each task has its own environment. A fleet whose tasks all use
one server project can run on the server instead: see [Server fleets](#server-fleets).

### Start one

Open Fleet and launch a fleet, or type `/agents` in a session. The launcher has three ways to
describe the tasks:

| Way | Input |
| --- | --- |
| List of prompts | One prompt per line. A line with only `---` separates prompts that span several lines. CSV and JSON lines with a prompt column also work |
| Template x inputs | A prompt template with `{{placeholder}}` names, plus a plain list, a CSV with a header row, or JSON lines. `{{input}}` is the first column; `{{1}}`, `{{2}}` address columns by position |
| Same task, many places | One prompt and a list of places (folders, SSH hosts, server projects). `{{target}}` is replaced by the place |

You can paste, or load a `.txt`, `.csv`, `.tsv`, `.jsonl`, `.json` or `.md` file. A live preview
shows the resulting agents and any problems. At most 500 tasks per fleet.

Other launcher settings: fleet name, where the agents work (each row can use a different place),
"Agents at a time", model, permission mode. Don't ask needs a confirmation.

### Concurrency

- "Agents at a time" is a slider from 1 to 64, the same limit as the setting and the IPC contract
  (`MAX_FLEET_CONCURRENCY` in `shared/types.ts`). A fleet that runs on the server is also capped by the server's
  `fleets.max_concurrency`. Its start value is `fleet.defaultConcurrency`
  (default 4; Settings, "Diagnostics", "Fleet").
- You can move the slider while the fleet runs.
- This is the number of agent loops running in the app. How many model calls really run at once is
  decided by the server's queue and the limits of your key.

### What the board shows

- Counts of done, failed, cancelled, running and queued agents, a progress bar, and a throughput
  chart (completion tokens per second, sampled every second).
- One card per agent: state, current activity, task-list progress, environment, turns, tokens,
  elapsed time. A queued agent shows its position for a free agent slot. A running agent that
  waits for the model shows "Model queue · position N".
- Filter by state.
- Opening a card shows that agent's transcript live. You can steer it with a message, answer its
  questions and approve its requests there. Token-by-token output is only forwarded for agents you
  have opened.
- Actions: open the approvals inbox, cancel one agent or all, retry failed and cancelled agents,
  export results as Markdown or JSON, remove the fleet.
- "Mode for all agents" (under the concurrency slider) switches the permission mode of the whole
  fleet while it runs: running agents switch before their next tool call, queued agents and
  retries start in the new mode. Don't ask needs the same confirmation as in the launcher.
- An opened agent has its own "Permission mode" and "Priority" switches. Its mode overrides the
  fleet's until you change the mode of the whole fleet again. Priority is Low, Normal, High or
  Urgent: a higher one starts sooner while agents wait for a free slot (a running agent keeps it
  for its next retry). Cards show a small badge when an agent has its own mode or a priority other
  than Normal. Both are kept in the fleet file, so a retry uses them too. Server fleets keep the
  mode they started with and have no priorities.

A fleet that was running when the app closed is marked cancelled at the next start. Its agents do
not resume; use retry. A system notification is shown when a fleet finishes.

### Server fleets

When every task of a fleet uses the **same server project**, the launcher shows the switch "Run on
the server". Its own description: "The server runs the agents in the project's sandbox and keeps
going when this app is closed. Off: the agents run in this app and only their tools act on the
server."

| | Fleet in the app | Server fleet |
| --- | --- | --- |
| Agent loops run | In this app | On the server (`POST /api/fleets`, scope `agents`) |
| Places | Any mix of folders, SSH hosts and server projects | One server project for all tasks |
| App closed | The fleet is marked cancelled at the next start | The fleet keeps running; the app picks it up again |
| "Agents at a time" | Can be moved while it runs | Fixed when the fleet starts; the board shows the value the server answers with |
| Live view | Every event of an opened agent | The fleet's state from `GET /api/fleets/{id}/events` (the whole fleet, a few times a second). An opened agent's transcript is read from its server session as a snapshot, not as a live stream |
| Approvals | In the approvals inbox | In the same inbox, marked as asked by an agent running on the server, answered through the session routes |
| Cancel, retry, remove, results | In the app | `POST /api/fleets/{id}/cancel`, `.../retry`, `DELETE /api/fleets/{id}`, `GET /api/fleets/{id}/results` |

The board marks such a fleet "Runs on the server". Server rules apply to it: fleet model calls use
the `batch` queue class, fleet agents cannot ask questions, and the permission mode is capped per
key ([AGENTS.md](AGENTS.md#fleets)). Computer control is never available.

Status: server fleets were read in the code (`src/main/fleets.ts`, `src/main/server-api.ts`), not
run for this document.

## 8. Sessions and data on disk

Incognito sessions and the Studio's incognito switch keep none of what follows on disk: see
[INCOGNITO.md](INCOGNITO.md#desktop-app).

### Sessions

A session is one conversation with an agent. It keeps its environment, model, permission mode and
computer-control switch.

- New session: the Sessions screen, the command palette, or `/clear` (a fresh session in the same
  place).
- While the agent works, a message you send steers it. Esc interrupts it.
- Attachments: images (PNG, JPEG, WebP, GIF, up to about 12 MB) need a model that accepts images.
  For a local session, other files are passed as a path. For a remote environment, text files up
  to 256 KB are sent inline; larger and binary files are not sent.
- `@` in the message box mentions a file from the working folder (fuzzy search).
- Rename, pin, archive, delete, fork (`/fork`), compact (`/compact`), export as Markdown
  (`/export`).
- Edit a sent message, regenerate an answer, switch between versions, fork from an answer, or
  delete an exchange. See [Edit, regenerate and versions](#edit-regenerate-and-versions).
- The title starts as the first prompt and is replaced by one the model writes after the first run.
- Sessions survive a restart and a crash. A session that was mid-run is shown as interrupted and
  continues with your next message.
- If agents are running when you close the window and there is a tray icon, the window hides and
  the agents keep running. Otherwise the app quits. "Stop all agents" and "Quit" are in the tray
  menu.

### Edit, regenerate and versions

Hover over a message to see its toolbar. Each button has an icon and a tooltip.

| Button | On | What it does |
| --- | --- | --- |
| Copy | every message | Copies the text. |
| Edit (pencil) | a message you sent | Opens the message in place. Change it and press **Send again** (or Enter). The agent answers the new text. Esc cancels. |
| Regenerate (circling arrows) | an answer | Asks the same question again and the agent answers it again. Images you sent with the question are sent again. |
| Fork from here (branch) | an answer | Starts a new session that holds the conversation up to and including that answer. The original session does not change. |
| Delete (bin) | any message | Removes one exchange from the conversation: your question and everything the agent said and did to answer it. The app asks you to confirm first. |

**Versions.** Edit and regenerate keep the earlier text. Under the first message of each version you
see `‹ 2 / 3 ›`. Use the arrows to switch between the versions of that point in the conversation.
The version you see is also the one the agent sees: your next message continues it. Up to 20
versions are kept at each point. When there are more, the oldest one is dropped.

Limits:

- These work only when the agent is idle. Interrupt it first (Esc). While a change is being made,
  new messages wait: the app asks you to try again in a moment.
- A message with an image can be edited or regenerated only with a model that accepts images.
- They are turned off in incognito sessions, which keep nothing; in sessions that run on the server;
  and in orchestrator sessions.
- Compaction replaces older messages with a summary. Messages from before a compaction can't be
  edited, regenerated or deleted, so their buttons are hidden. You can still fork the whole session.
- Files the agent changed stay as they are. Going back to an earlier version doesn't undo them.
- Deleting an exchange is final. Its versions go with it.

How it is stored: edits and switches rewrite the session's transcript (`sessions/<id>.jsonl`) and its
replay log (`events/<id>.jsonl`). The versions that aren't shown are kept in
`events/<id>.versions.json`. That file is deleted together with the session.

### File links in the transcript

File names in an agent's answer can be clicked. When an answer says "Created `radon.html` … open the file in a
browser", `radon.html` is a link.

- **What becomes a link.** Inline code spans and path-like words in an assistant message (`radon.html`,
  `docs/notes.md`, `./out/data.csv`, `src/app.ts:42`). The app asks the main process about each one once the
  message is finished. A word becomes a link only if the main process finds a file or folder with that name. Names
  it cannot find stay plain text. Words inside fenced code blocks, URLs and version numbers are never links.
- **Click or double-click** opens the file with the system's default app (`shell.openPath`). HTML and SVG open in
  the default browser. Folders open in the file manager.
- **Right-click** a link, a Read / Write / Edit tool card or a media result card for the native menu:
  - Open
  - Open in default browser (HTML and SVG)
  - Show in Explorer / Finder / file manager (`shell.showItemInFolder`)
  - Copy path
  - Copy relative path
- **Files row.** When a turn created or changed files (write, edit, multi_edit, media tools), a row under its
  final answer lists them. Each entry looks like `radon.html · Open · Show in folder`. The row is built from the
  tool results in the transcript, and the main process checks that each file still exists.
- **SSH and server-project sessions.** These files are on another machine, so they cannot be opened in place. The
  link, the chip and the menu offer **Download and open** instead. It reads the file through the session's own
  environment, the same SSH connection or project workspace the agent uses, so no key reaches the window. The copy
  goes to `<system temp>/Moon-Pie files/<session>/` and is then opened, with a 400 MB limit. The menu also offers
  **Copy remote path**. "Show in folder" appears only after a download, and it shows the local copy. To find links
  in a remote answer, the app uses the connection the session already has open. Without one, it only matches files
  the session's tools reported writing or reading, and it does not open a new connection.
- **Safety.** The main process resolves and checks every path: `main/file-links-core.ts`, called from
  `main/file-links.ts`. A path is allowed only in two cases. Either it lies inside the session's working folder
  once `..` and symbolic links are resolved, or it is exactly a file the session's tools touched, according to the
  session's event log. A link inside the folder that points outside it is refused. The window cannot open anything
  else. Programs and scripts are never run. "Open" opens only known document, media, text and source types
  (`DOCUMENT_EXTENSIONS` and `VIEWABLE_EXTENSIONS` in `shared/file-links.ts`); any other extension, including
  ones nobody listed (`.dotm`, `.mhtml`, `.rdp`, `.code-workspace`, ...), is shown in its folder instead. Always
  shown in the folder:
  - `.exe .bat .cmd .ps1 .msi .lnk .vbs .js .jar .sh .app .py .desktop .AppImage`, disk images that mount on a
    double-click (`.iso .img .vhd .vhdx .dmg`), Office files that run code (`.xll .iqy .slk .one .docm .xlsm
    .pptm`) and others (the list is `EXECUTABLE_EXTENSIONS` in `shared/file-links.ts`)
  - on a Mac, "open folder" refuses bundles such as `.app`, which are folders that opening runs
  - files with no known document extension that have an execute bit
- IPC channels: `files.resolve`, `files.open` (modes `open`, `browser`, `reveal`, `download`) and `files.menu`.
- **Fleet and team transcripts.** They have links too. A team worker's transcript uses its session's rules: the
  session folder, plus every file a tool touched, which includes the files of team and orchestrator workers (a worker
  in its own git worktree writes outside the session folder). A fleet agent's transcript is checked against that
  task's own folder and the files its tools touched (its log under the fleet's data folder). The window names a fleet
  task with the key `fleet:<fleetId>/<taskId>` in the `sessionId` field; main looks the task up and refuses a fleet or
  task that does not exist. For a fleet that runs on the server, links are found only while the project's workspace
  connection is open.

### Data folder

Everything is in one folder: Electron's `userData` for the app name `Moon-Pie`.

| System | Default data folder |
| --- | --- |
| Linux | `~/.config/Moon-Pie` (or `$XDG_CONFIG_HOME/Moon-Pie`) |
| Windows | `%APPDATA%\Moon-Pie` |
| macOS | `~/Library/Application Support/Moon-Pie` |

Status: these two paths are Electron's defaults for `app.getPath('userData')`. The code does not
spell them out, and the Windows path was not checked on Windows.

Two ways to move it:

- Settings, "Data folder" writes `location.json` (a pointer) into the default folder, after a native
  confirmation that names the new folder. The app uses
  the new folder after a restart. With "Copy my data there" the app first copies every file to the
  new folder and compares each copy with the original (size and SHA-256); only when all match is
  the pointer written. The old folder is never deleted. Copying is refused while agents are
  running.
- The environment variable `MOONPIE_DESKTOP_HOME=<folder>` replaces the default folder itself.

The folder also contains Chromium's own profile files (cache, local storage and so on).

| Path in the data folder | Content |
| --- | --- |
| `settings.json` | All settings (version 2). Server profiles without keys, SSH hosts without secrets, MCP servers without secret values, workspace permission rules. An older file is migrated and kept once as `settings.json.v<N>.bak` |
| `secrets.json` | Encrypted API keys, SSH passwords and passphrases, MCP credentials |
| `session-index.json` | The app's list of sessions and their metadata |
| `sessions/` | Transcripts written by the harness, one JSONL file per session |
| `events/<sessionId>.jsonl` | Replay log of a session (tool cards, diffs, approvals) |
| `events/<sessionId>.versions.json` | Versions of a session that are not on screen (edit, regenerate). Only there when a session has some |
| `fleets/<fleetId>.json` | A fleet: tasks, results, last state of each agent, throughput samples |
| `fleets/<fleetId>/<taskId>.jsonl` | Replay log of one fleet agent |
| `harness/memory/` | Global memory |
| `harness/skills/` | Global skills |
| `harness/permissions.json` | Global permission rules |
| `known_hosts` | SSH host keys trusted in the app |
| `logs/app.log` | App log, with secrets redacted and the home folder written as `~`. Rotated once to `app.log.1` above 2 MB |
| `logs/permissions.jsonl` | Decision log |
| `window-state.json`, `ui-state.json` | Window position and small UI state |
| `location.json` | Only in the default folder: pointer to a data folder you chose |

Project memory, project skills and `MOONPIE.md` are not here. They are inside each workspace.

Folders the app creates get mode `0700`.

## 9. Keyboard shortcuts and settings

### Shortcuts

| Keys | Action |
| --- | --- |
| Enter | Send the message. While the agent works, it steers the agent |
| Shift + Enter | New line in the message box |
| Esc | Interrupt the agent of the session on screen. Also closes dialogs and menus |
| Ctrl + K (macOS: Cmd + K) | Command palette: screens, sessions, "New session", "Open approvals inbox", "Stop all agents" |
| `/` at the start of a message | Slash commands (below) |
| `@` | Mention a file from the working folder |
| Up, Down, Tab | Move through and pick from the command and file lists |
| Ctrl + Enter in the deny note | Send the denial |
| `Control+Alt+Escape` (macOS: `Command+Shift+Escape`; default, system-wide) | Panic hotkey: stop every agent |
| Off by default; suggested `Control+Alt+Space` (macOS: `Command+Shift+Space`), system-wide | Quick ask: a small window for one question (Settings → Desktop) |
| Cmd + , (macOS) | Settings |

### Session info panel and context meter

The ring by the composer is the **context meter**: how much of the model's context window the session uses (amber
near the compaction point, red at it). Clicking it opens the **session info panel** on Context; the header's panel
button or Ctrl+. (Cmd+. on a Mac) shows or hides it, and below 1180 px wide it opens as a drawer. Its sections fold
one by one, and the app remembers which: Tasks, Environment (where it works, folder, git branch, mode, model),
Context (messages, system tools, MCP tools, system prompt, skills, instruction files, memory, autocompact buffer and
free space; the total is the server's count at the last reply, the split is estimated), Connectors (your MCP servers
and their state), Outputs (files the agent wrote, edited or made; click to open) and Usage. For a session the server
hosts, the numbers come from the server (`GET /api/sessions/{id}/context`).

### Slash commands

| Command | Action |
| --- | --- |
| `/model <name>` | Switch the model (`standard`, `uncensored` or a model id) |
| `/mode ask` or `/mode auto` | Switch the permission mode |
| `/clear` | Start a fresh session in the same place |
| `/compact` | Summarise older messages to free context |
| `/memory`, `/skills`, `/mcp`, `/permissions` | Open that screen |
| `/agents` | Open the fleet launcher |
| `/approvals` | Open the approvals inbox |
| `/fork` | Copy this session into a new one |
| `/rename <title>` | Rename this session |
| `/export` | Save the transcript as Markdown |
| `/computer on` or `/computer off` | Turn computer control on or off |
| `/stop` | Interrupt the agent |
| `/help` | Show commands and shortcuts |

### Screens

| Rail label | Purpose |
| --- | --- |
| Sessions | Work with an agent |
| Studio | Pictures, 3D models, sounds, songs, video and speech on the server's generators |
| Fleet | Run many agents at once |
| Places | This computer, SSH hosts, server projects |
| Rules | Permission modes, rules, protected paths, decision log |
| Memory | Memories and project instructions |
| Skills | Instructions agents can load |
| MCP | Tool servers |
| Computer | Screen, mouse and keyboard control |
| Server | Replicas, queue, GPUs and usage on the server; key and replica management when the key allows it |
| Models | The server's model library: installed models with size and GPU fit, the default model, Discover (Hugging Face), Downloads, Add. See [Models screen](#models-screen) |
| Settings | See the next table |

### Models screen

The **Models** screen (rail icon: a stack of boxes) brings the web UI's model library into the app. Every call
goes from the app's main process with the server profile's key; the key never reaches the window.

What you see depends on the key:

| Key | What the screen shows |
| --- | --- |
| `admin` | Four tabs: Installed, Discover, Downloads, Add (below) |
| Any other key with `llm` | The models the key may use and which one is the default, read only, with a note that managing models needs an admin key |

The tabs:

| Tab | What it does |
| --- | --- |
| Installed | A card per language model: label and id, file size, quantisation, slots × context, whether it fits one GPU (a bar shows weights, KV cache and overhead against one card), running replicas, the last test load. Buttons: **Make default**, switch on/off, **Test** (loads the model on a GPU, asks a short question and a tool call, measures memory and speed), **Remove**. Above the cards: totals (models, disk used, running, default) and a strip with each GPU's memory, who is loaded on it, host RAM and free disk. Generator models (images, sound, video, 3D) are listed read only at the bottom, each with its maker's logo (Black Forest Labs for FLUX.2, Microsoft for TRELLIS.2). The Studio's 3D, sound, song and speech engine pickers show the same logos, from the active server |
| Discover | Recommendations for this server by use (general, coding, uncensored, vision, reasoning, small) and a search of Hugging Face's GGUF models (sort by downloads, trending, recent, likes; "only what fits one GPU"). Each model shows its maker's logo (Qwen on unsloth's Qwen GGUF, with unsloth small in the corner): the app asks the server for it (`models.hub.avatar`), which fetches and caches it from Hugging Face, so the app itself never contacts the hub; without one, the family's initials show. Open a repository to see every quantisation as a bar chart against one GPU, its quality tier and fit, then **Download** one, with its vision projector and drafter if the repository has them |
| Downloads | The server's downloads with progress, speed and time left, refreshed every 2 seconds while one runs. Resume a stopped one; cancel a running one (optionally keeping what has arrived); forget finished or failed entries. Finished model files that are not models yet appear under **Ready to add** |
| Add | **From a link**: a Hugging Face `resolve` link to a `.gguf` file, downloaded by the server. **From this computer**: drop `.gguf` files on the box or choose them; they are sent in the chunks the server asks for, can be paused and resumed, and an unfinished upload of the same file goes on where it stopped. Only real GGUF files (they start with the bytes `GGUF`) are sent. **From the server**: browse the folders the library may read, or scan them all, and add a file that is already there |

Adding a file opens **Add as a language model**: the server reads the file's header and proposes an id, context,
slots and KV cache type; the dialog shows the memory per replica against one GPU before anything is written, and
can make it the default model.

**Doing many at once.** Every list has tick boxes and **Select all**. While anything is ticked a bar shows how many
and what can be done to all of them:

| List | Actions for the ticked items |
| --- | --- |
| Installed | Switch on, switch off, remove (optionally deleting the GGUF files from models/llm) |
| Downloads | Resume, cancel, forget. Quick picks: **Finished**, **Stopped**; **Clear the list** forgets every entry that is not running (finished files stay on the server) |
| Uploads on the server | Delete unfinished or not-added uploads from the server |

Each mass action runs item by item; the toast says how many worked and why the others did not.

The Server screen's **Manage models** opens this screen; the icon next to it opens the same library in the web UI.

### Settings

| Section | What it holds | Defaults |
| --- | --- | --- |
| Servers and keys | Server profiles, the active server, how keys are stored | none |
| Models and sampling | Default model; context size, image input and sampling ("Tune") per model; default context window; turns per run; thinking, temperature, top-p, top-k, min-p, max output tokens, repeat, presence and frequency penalty, seed | `qwen3.8-27b`, 32768 tokens, no turn limit (0), sampling left to the server |
| Agent tuning | Limits of the agent loop: compaction, loop detection, tool limits, sub-agents, `web_fetch`, ask-mode shortcuts, model retries. See [Agent tuning](#agent-tuning) | the harness defaults |
| Custom instructions | Text added to every agent's system prompt: one for every session, and one per workspace | none |
| Appearance | Mode (dark, light, follow the system), palette (14 built in, or one you build), background effects, motion, density, corner radius, text size; import and export of theme files. See [THEMES.md](THEMES.md) | dark, the `moonpie` palette, full background, motion follows the system, comfortable, soft corners, 100 % |
| Permissions | Default permission mode | `ask` |
| Tools | Per-tool switches | all on |
| Shell | Program that runs commands on this computer | system default |
| Data folder | Location of the data folder | see [section 8](#8-sessions-and-data-on-disk) |
| Desktop | Start at login, start in the tray, keep the computer awake, the quick-ask shortcut and folder, the tray menu, `moonpie://new` links (see [Desktop extras](#desktop-extras)) | login start off, start in the tray on, awake during runs, no shortcut |
| Notifications | "An agent needs approval", "An agent or fleet finished", "Chat apps" (agents' `notify_me` and local schedule results go to your server's linked chats) | all on |
| Updates | Where updates come from, channel, background download, update address, check now, reinstall the previous version | automatic (server, then GitHub), stable, background download on |
| Privacy | States what the app connects to | no switches |
| Diagnostics | Export diagnostics, developer tools (development builds only), version information, default fleet concurrency | 4 agents at a time |
| Keyboard shortcuts | The list above and the panic hotkey | `Control+Alt+Escape` |

**Appearance.** The app uses the shared Moon-Pie theme system of `@moonpie/ui`, the same one as the
web UI. Themes can also be switched from the command palette (Ctrl + K). The choice is kept in two
places: the window's `localStorage`, which a small boot script reads before the first paint, and
`settings.json` (`appearance.theme`, plus the palette's page colours in `appearance.bg`). When the
two differ, the newer one wins. The main process sets Electron's `nativeTheme.themeSource` to the
chosen mode, so "follow the system" tracks the OS live, and it creates the window in the palette's
page colour so there is no flash at launch. The computer-control overlay uses the same tokens.
The choice is **not** synced with your Moon-Pie account: account preferences
(`/api/auth/preferences`) need a signed-in browser session, and the app signs in with API keys
only. A theme set in the web UI therefore does not appear in the app; export it there and import
it here. Settings from version 2 of the settings file are migrated: the old accents map to the
palettes `moonpie` (violet), `salted-caramel` (gold), `mint-chip` (mint), `strawberry` (rose) and
`ocean` (ice).

Settings that shape an agent (context size, turns, sampling, custom instructions, agent tuning,
tools, shell, memory, skills, permissions, screenshot size) apply to an idle session at its next message.

**Custom instructions.** Three layers of plain text, added in this order at the end of the agent's
system prompt, under the heading "Custom instructions" (an empty layer adds nothing):

1. **For every session**: Settings, "Custom instructions". Sessions, fleet tasks and scheduled runs
   all get it.
2. **For this workspace**: Settings, "Custom instructions", "Per workspace" (pick a folder, SSH
   folder or server project you have used), or the sliders button at the top of a session. Only
   agents working there get it. Stored by workspace key (`local:<path>`, `ssh:<host id>:<path>`,
   `project:<server id>:<project id>`) in `settings.json` under `instructions.workspaces`.
3. **For this session**: the sliders button at the top of a session ("Instructions and sampling").
   Stored with the session in `session-index.json`; a fork keeps it; an incognito session keeps it
   in memory only. Changing it in an incognito session keeps the conversation so far.

The later layers are more specific, and the agent is told they win where they disagree. Instruction
files in the project (such as `AGENTS.md`) still apply as before. A schedule's own system prompt is
added after all three. Each layer holds up to 20,000 characters.

**Sampling per model and per session.** Sampling also comes in layers: the values in Settings,
"Sampling" (for every model), then the model's own values (the "Tune" button in its row under
"Per model"), then the session's (the sliders button at the top of a session). A box left empty
keeps what the layer below says; when every layer leaves a field empty it is not sent and the
server's own setting applies. The fields and the request fields they become (the router hands
them to llama-server untouched, as in the web chat's sampling drawer):

| Field | Request field | Range |
| --- | --- | --- |
| Temperature | `temperature` | 0 to 2 |
| Top-p | `top_p` | 0 to 1 |
| Top-k | `top_k` | 0 to 1000 (0 is off) |
| Min-p | `min_p` | 0 to 1 |
| Max output tokens | `max_tokens` | 16 to 200,000 |
| Repeat penalty | `repeat_penalty` | 0.5 to 2 (1 is off) |
| Presence penalty | `presence_penalty` | -2 to 2 (0 is off) |
| Frequency penalty | `frequency_penalty` | -2 to 2 (0 is off) |
| Seed | `seed` | 0 to 2,147,483,647 (empty is random) |
| Thinking | `chat_template_kwargs.enable_thinking` | server default, on, off |

A session's values follow it when you switch its model; the model's own values change with the
model. Swarm workers and orchestrator workers of a session use the session's values with their
own model's. A server-hosted session takes neither instructions nor sampling from here: the
server sets those. Changing a session's values while it works is refused; stop it or wait.

### Agent tuning

Settings, "Agent tuning" holds the harness limits that used to be fixed in the app. Every value
has a range, a default, a one-line explanation and a reset button (the circular arrow); "Reset all"
puts every value back. A gold dot marks a value you changed. The values are kept in
`settings.json` under `agentTuning`; a value that is missing or out of range falls back to its
default on its own. They are passed to every agent the app starts (sessions, fleet agents,
schedules and swarm workers); a running agent keeps the values it started with.

| Group | Setting | Default | Range | What it does |
| --- | --- | --- | --- | --- |
| Context and compaction | Compact automatically | on | on / off | Summarise older turns when the context nearly fills up |
| | Compact at | 75 % | 40 to 95 % | How full the context may get before it is summarised |
| | Recent context kept | 30 % | 10 to 60 % | Share of the window the newest messages keep word for word |
| | Messages before tool output is shortened | 8 | 2 to 50 | Older tool results are cut down first |
| | Old tool output shortened to | 1,500 characters | 200 to 20,000 | Size an old tool result is cut down to |
| Loops and tools | Nudge after repeats | 2 | 1 to 10 | Identical calls in a row before the agent is told to try something else |
| | Stop after repeats | 6 | 2 to 30 | Identical failing calls before the run stops; always at least one more than the nudge |
| | Read-only tools at once | 8 | 1 to 32 | Reads and searches run side by side |
| | Tool output cap | auto | 2,000 to 200,000 characters | Longest result of one tool call; auto scales with the context window (at most 24,000) |
| Sub-agents | Nesting depth | 2 | 0 to 5 | Levels of helpers; 0 switches sub-agents off |
| | Sub-agents at once | 4 | 1 to 16 | Helpers one batch runs side by side |
| | Turns per sub-agent | auto | 5 to 5000 | Auto is half of the parent's turns, at least 10 |
| Web fetch | Always allowed hosts | none | up to 100 | Hosts (`wiki.lan`, `*.corp.example`) `web_fetch` may reach even on a private address |
| | Blocked hosts | none | up to 100 | Hosts `web_fetch` always refuses |
| | Largest page | 5 MB | 1 to 50 MB | Bigger pages are cut off |
| | Time limit | 30 s | 5 to 300 s | One fetch gives up after this long |
| Ask mode | Read-only commands run without asking | on | on / off | Off: every command asks in Ask mode |
| Model connection | Retries | 4 | 0 to 10 | Retries of a failed model request, with growing waits |
| | Silence before retrying | 300 s | 30 to 1,800 s | A model stream that sends nothing this long is retried |

Allowed hosts skip the private-address check of `web_fetch`, so only list machines you trust. A
blocked host is refused even when it is also on the allowed list.

Updates: on by default (since settings version 4). The app checks a few seconds after start and every six hours,
your server's `<server>/downloads/` first and then GitHub Releases, and downloads a new version in the background;
it installs when you restart or quit. All of it, and going back a version, is described in
[Updates](#updates). It only works in a packaged app.

Status: builds with an update key check the feed's Ed25519 signature ([Signed update feeds](#signed-update-feeds));
builds without one install server-feed updates only when you click.

### Desktop extras

Settings → Desktop (code: `src/main/desktop-extras.ts`, `src/shared/desktop-extras.ts`).

**Start at login.** Starts Moon-Pie when you log in. Windows and macOS: the system's login items
(`app.setLoginItemSettings`; Windows Settings → Apps → Startup, macOS System Settings → General → Login Items).
Linux: an autostart entry, `~/.config/autostart/moonpie-desktop.desktop` (or under `$XDG_CONFIG_HOME`), that
starts the AppImage file itself or the installed program. Turning it off removes only an entry the app wrote. With
**Start in the tray** (on by default) a start at login shows only the tray icon; click it to open the window. It
works in the installed app only, not in a development run. Status: the entry text is unit-tested; a real login
start was not tried on any system.

**Keep the computer awake.** `During runs` (default) asks the system not to sleep (Electron
`powerSaveBlocker`, `prevent-app-suspension`) while an agent, a fleet or a scheduled run works; the screen may
still turn off. `Runs and schedules` also stays awake in the 20 minutes before a local schedule is due, so it
starts on time. `Off` leaves sleep alone. A badge shows whether the computer is being kept awake now. Status: the
decision is unit-tested; the system call was not exercised.

**Quick ask.** A system-wide shortcut (off until you set one; the panic hotkey's keys are refused) opens a small
window on the display the pointer is on. Type a question and press Enter: a new session starts in the quick-ask
folder (empty: the folder you used last, else your home folder), the question runs, and the main window opens on
it. Esc or clicking elsewhere closes the window. Sessions started this way never use Don't ask mode. The window
is a sandboxed page with a one-function bridge (`preload/quickask.ts`); only that window may use its channel and
every message is checked.

**Tray menu.** Besides Open, Stop all agents and Check for updates, the tray icon now has **New session**,
**Quick ask…**, **Ask about the clipboard…** (attaches the clipboard text, up to 200,000 characters),
**Ask about a screenshot…** (takes a screenshot of the computer-control display and attaches it; on Wayland the
system asks which screen to share) and **Recent sessions** (the six most recent, never incognito or archived
ones). With an attachment and nothing typed, Enter asks a sensible default question. The attachment can be
unticked before sending.

Status: the window, the tray items and the shortcut need a desktop session and were not tried; the pure parts
(menu items, titles, limits, message checks) are unit-tested.

### Environment variables

| Variable | Effect |
| --- | --- |
| `MOONPIE_DESKTOP_HOME` | Use this folder as the data folder |
| `MOONPIE_DESKTOP_ALLOW_WEAK_SECRETS=1` | Write secrets to disk with Electron's `basic_text` backend |
| `MOONPIE_DESKTOP_NO_TRAY=1` | Do not create a tray icon |
| `MOONPIE_DESKTOP_DEBUG` | Also print the app log to stderr |
| `MOONPIE_E2E_OPEN_LOG`, `MOONPIE_E2E_MENU_PICK` | Tests only: record file opens in a JSON-lines file instead of opening them, and pick a fixed item instead of showing the file menu |
| `MOONPIE_OUT`, `MOONPIE_WIN_NO_RCEDIT` | Build time only (see [section 2](#2-install)) |

## 10. Troubleshooting

"Export diagnostics" in Settings writes one JSON file with versions, settings, connection states
and the recent app log. Keys, passwords and tokens are removed and no transcripts are included.
The live log is `logs/app.log` in the data folder.

| Symptom | Cause and what to do |
| --- | --- |
| Test says "Connection refused: nothing is listening at that address." | Wrong address or port, or the server is down or bound to another interface |
| "The host name could not be resolved." | DNS, or a typing error in the address |
| "The server did not answer in time." | No answer within 12 seconds. Check the network and firewall |
| "TLS problem: ..." | The certificate is not trusted by this computer |
| The test fails with a generic fetch error although the server is up | The app refuses redirects. Enter the final address, for example `https://` instead of `http://` |
| "The server does not know this key." (HTTP 401) | Wrong, disabled, expired or rotated key. Enter the current key in Settings, "Servers and keys" |
| "The key is valid but lacks the llm scope, so it cannot run agents." (HTTP 403) | Ask the server owner to add `llm` |
| "This API key may not use projects" (HTTP 403 on `/api/projects`) | The key lacks `projects` |
| "This server does not offer projects yet" | `/api/projects` answered 404, 405 or 501. The server is older, or the listener does not serve these routes. Per ARCHITECTURE section 11 they are served on `full` listeners, and on `public-api` listeners only when `agents.expose_public_api` is set |
| `web_search` is missing or marked "needs the agents scope on your key" | The saved scopes of the server lack `agents`. Fix the key, then run the connection test again so the scopes are saved |
| Starting a session on the server is refused, or a mode change is refused | The key lacks `agents`, or the server caps the permission mode for this key |
| "The API key for ... can no longer be read from the system keychain." | The keychain changed (new login, restored backup). Enter the key again |
| "Keys not saved" in the title bar | No system keychain. Install or unlock one, or accept weak storage in Settings |
| "Waiting for the model · position N in the server's queue" | Normal under load. The server reports the position with the `X-MoonPie-Queue-Position` response header and with SSE comment lines of the form `: queue N`. The harness turns both into this line. "local queue" would mean a client-side limit, which the app does not set |
| "The server did not accept the API key (401)" in a run, with a key icon | The key of the server was refused on a model call. Wrong, disabled, expired or rotated key: enter the current one in Settings, "Servers and keys", then send a message to continue |
| "The API key may not use this model (403)" or "The API key lacks a permission this run needs (403)", with a shield icon | The key lacks the `llm` scope, or the model is not open to this key. Pick another model or ask the server owner, then run the connection test again |
| "The server is rate limiting your key (429)", with a gauge icon | Retries for a 429 were used up. While it still retries, the status line says "The server is rate limiting your key. Waiting N s, then retrying". Wait, lower "Agents at a time", or ask the owner to raise the limit |
| "The server did not answer (...). Retrying, attempt N..." | The harness retries 408, 409, 425, 429, 500, 502, 503, 504, network errors and idle timeouts with backoff, and honours `Retry-After`. For 429 on a model call this means a rate limit or quota of your key. Lower "Agents at a time" in fleets, or ask the owner to raise the limits |
| A server session or server fleet stops updating; the server answers 429 when the event stream or the workspace WebSocket is opened | The per-key or per-address cap on open streams (`settings.limits.streams_per_credential`, `streams_per_ip` on the server). It is about streams held open, not request rate. Close sessions and fleets you do not watch (also in other apps using the same key); see [Server projects](#server-projects) |
| "The run stopped" with an error and a code | Retries were used up, or the error cannot be retried. The message is the server's. Send a new message to continue the session |
| The model "does not accept images" | The model is marked as having no vision. Remove the image, pick another model, or test the model on the Computer screen |
| SSH: "The server rejected the login (wrong key, passphrase, password or user name)." | Check the sign-in method, user and key |
| SSH: "The key file needs a passphrase, or the stored passphrase is wrong." | Edit the host and enter the passphrase |
| SSH: "No SSH agent is running (SSH_AUTH_SOCK is not set)." | Start an agent, start the app from a shell that has `SSH_AUTH_SOCK`, or use a key file |
| SSH: "The host key was not trusted." | The dialog was rejected or timed out after 3 minutes. Connect again and compare the fingerprint |
| SSH: "Warning: the host key has changed" | The host was reinstalled or the connection is intercepted. Verify the fingerprint with the host's owner. To accept a new key for good, remove the old one under "Trusted host keys" (or from your own `~/.ssh/known_hosts` if it is recorded there) |
| SSH: "Connection refused", "The connection timed out", "The host name could not be resolved." | Network, port or host name. Use "Test" on the host |
| "Could not open the workspace of project ..." | Neither the WebSocket nor the HTTP route of the remote workspace could be opened. The message shows the WebSocket error. Check the `projects` scope and that a proxy in front of the server allows WebSockets |
| "No shell tools on this server" | The server has no working sandbox and unsandboxed execution is not allowed. `bash` fails in server projects; file tools work. See [AGENTS.md](AGENTS.md) |
| "Commands on this server are not sandboxed" | The owner allowed unsandboxed execution. Commands run as the server user |
| Computer control: "xdotool is not installed." or the ydotool messages | Install the tool the Computer screen names, then reload that screen |
| Computer control: "The screen could not be captured." | On Wayland, allow screen sharing when the system asks. A machine without a desktop has nothing to capture |
| The panic hotkey shows "Not registered" | Another program holds it or the desktop refuses global shortcuts. Pick another one, or use "Stop all" |
| An MCP server stays "failed" | Open its log on the MCP screen. For `stdio`, the command must be on the PATH the app was started with |
| The AppImage does not start on a host without FUSE | The smoke script falls back to `APPIMAGE_EXTRACT_AND_RUN=1` for this case |
| The window is gone but agents are running | The window hides to the tray while agents run. Use the tray icon, or start the app again |

A model call refused with 401, 403 or 429 during a run gets its own notice: a title in plain words, the
status code, an icon (key, shield, gauge), the server's own message, and a hint line under it that says what to do
(`shared/model-errors.ts`). Other errors keep the generic "The run stopped" notice.

## 11. Tests

All commands are in `apps/desktop/package.json`.

| Command | What it runs |
| --- | --- |
| `npm test` | `vitest run`: the nine unit test files in `test/*.test.ts` (API contract, computer control command building, fleet input parsing, settings migration, secret store, SSH config parsing, transcript reducer, `misc`, `extras`). Node environment, 20 second timeout |
| `npm run typecheck` | Type check only |
| `npm run test:e2e` | Builds the app, then `playwright test -c e2e/playwright.config.ts` |
| `npm run smoke:appimage` | `node scripts/smoke-appimage.mjs [path]`: starts the AppImage from `release/` headless, checks that `app.bootstrap` reports `packaged: true`, that a fresh data folder starts in onboarding and that the three built-in skills are read from the app's resources, and writes `screenshots/packaged-appimage.png` |

About the end-to-end tests:

- Playwright drives the built Electron app from `out/` through `_electron`, headless
  (`--ozone-platform=headless --no-sandbox --password-store=basic`). One worker, 240 second
  timeout per test, 1 retry (`MOONPIE_E2E_RETRIES` changes that).
- Each test gets its own data folder under `e2e/.tmp/homes/`.
- A global setup starts a private Moon-Pie server from `apps/server/bin/moonpie-server` with its
  own data folder on port 7784 (`MOONPIE_E2E_PORT`). It registers a real model endpoint as both
  product model ids; the endpoint is `http://127.0.0.1:18500` unless `MOONPIE_E2E_UPSTREAM` is
  set. So the server package must be built and a model must be running there.
- `e2e/lib/sshd.mjs` can start a private OpenSSH server on loopback with its own keys.
- `e2e/media.spec.ts` (run with `npx playwright test -c e2e/media.config.ts`, no global gateway) starts its own
  server on ports 7700-7709 (`e2e/lib/media-gateway.mjs`): a simulated GPU pool whose image, cutout, 3D, sound and
  voice generators are the GPU-free fake worker (`workers/dev/fake_worker.py --valid-media`), no video or avatar, and
  a scripted language model (`e2e/lib/media-llm.mjs`) that calls `generate_image`, `remove_background`,
  `image_to_3d` and `generate_sound` in turn. Three tests: the Studio (tabs, generate, queue, gallery, lightbox, cut
  out, 3D viewer, sound, voice), a session that makes all four with their cards and files and the chip row
  without Video, and the not-connected Studio. The window gets `--use-angle=swiftshader --enable-unsafe-swiftshader`
  so the GLB viewer has WebGL. While the server has no `/v1/capabilities` the gateway answers that route itself.
- `e2e/file-links.spec.ts` (run with `npx playwright test -c e2e/file-links.config.ts`, no global gateway) starts
  its own server on port 7795 in front of a scripted model on 7796 (`e2e/lib/files-llm.mjs`, no GPU). The model
  writes `radon.html` and `run.sh` and answers with their names. The test checks the links, the Files row, that a
  click sends HTML to the browser exactly once, even on a double-click, that the script is only revealed, the tool
  card's right-click menu, and that paths outside the folder are refused. Unit tests for path resolution, the
  allow-list and executable blocking are in `test/file-links.test.ts`.
- `e2e/sessions.spec.ts` has three tests: onboarding and Ask mode (prompt, approve, deny, edit,
  run); Auto mode and the Don't ask confirmation; interrupt with Esc, resume after a restart, and
  survive a hard kill mid-run.
- The other spec files are `e2e/ssh.spec.ts` (a private `sshd`, the first-use and changed-key
  dialogs), `e2e/fleet.spec.ts` (a fleet and the approvals inbox) and `e2e/screens.spec.ts` (the
  other screens, and server projects). Their descriptions are in `apps/desktop/README.md`,
  "Testing"; the files were listed, not read, for this document.

Status: no test, build or packaging command was run for this document.

## 12. Status

Everything that was not verified, or is not in the code:

- Status: `apps/desktop/README.md` did not exist when most of this page was written; it was added later by
  the desktop team and is the package's own README. Where the two disagree, check the code.
- Status: the Windows and macOS packages are built by CI on GitHub's runners. Nothing in the repository shows that
  they were started on a real Windows PC or Mac; the harness README states that the harness itself is untested
  on Windows. To check on a real machine: Gatekeeper/SmartScreen steps, the macOS menu and traffic lights, the
  Keychain, the two macOS privacy prompts and computer control, the `moonpie://` link from a browser.
- Status: all builds are unsigned (ad-hoc signed on macOS) unless the signing variables are set.
- Status: Windows and Linux builds are x64 only; macOS is arm64 and x64.
- Status: none of the build, packaging or test scripts were run for this document.
- Status: the default data folder paths are Electron's defaults for `userData`; the Windows path
  was not checked on Windows.
- Status: computer control on Windows and on Wayland was not exercised. Unit tests cover command
  building and capability detection only.
- Status: server fleets (`/api/fleets`) are in the desktop code but were not run for this document.
- Status: `WS /api/sessions/{id}/ws` is not used by the desktop code. Sessions hosted by the
  server are followed over SSE.
- Status: the project file routes (`/tree`, `/files/*`, `/upload`, `/archive`, `/restore`), the
  project settings and the server sessions list are used by the Places screen; they were tested
  against a stand-in server (`test/server-projects.test.ts`), not against a real server. Agents
  running "here" on a server project still reach its files through the remote workspace.
- Status: the `.deb` declares `Suggests: xdotool, ydotool` through fpm (`deb.fpm` in the builder config, since
  electron-builder has no `suggests` field). A built package was not inspected for this document; the config is
  checked by a unit test.
- Status: copying the data folder ("Copy my data there") was read in the code
  (`src/main/data-move.ts`), not run.
- Status: updates were run for real for the AppImage against a test server; the Windows installer, signed-Mac and
  GitHub feeds were not (see "Updates").
- Status: which scope the server requires for each route was taken from ARCHITECTURE.md and from
  the app's code, not from the server code. What the app does on a 429 for a stream was read in
  `src/main/server-api.ts`, not provoked.
- Status: the appearance settings were read in the code and in `packages/ui/README.md`; no window
  was opened for this document.
- Status: the linked documents `AGENTS.md`, `API.md`, `SECURITY.md` and `INSTALL.md` did not exist
  in `docs/` when this file was written.

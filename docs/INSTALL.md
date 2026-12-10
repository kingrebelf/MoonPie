# Installing Moon-Pie

This is the page to start from. It takes you from a fresh Linux machine to a running Moon-Pie that you open in a
browser on your own network, with the desktop app downloadable from that server, and then, when you want, to a
public address.

```sh
git clone https://github.com/kingrebelf/MoonPie.git && cd MoonPie && ./install.sh
```

`<owner>` is whoever shared Moon-Pie with you. A private repository needs your GitHub login for the clone and, for
the desktop app's installers, a token the installer asks for. Your copy gets none of the owner's settings: no
tunnel, no host names, no keys. Everything is set up fresh by the wizard.

Contents: [Requirements](#requirements) · [1. install.sh](#1-installsh-checks-and-builds) ·
[2. The wizard](#2-the-wizard) · [3. LAN first](#3-use-it-on-your-network) · [4. Going public](#4-going-public) ·
[5. The desktop app from your server](#5-the-desktop-app-from-your-own-server) · [Ubuntu](#ubuntu-2204-and-2404) ·
[Debian](#debian-12) · [Other Linux](#other-linux) · [Unattended install](#unattended-install) ·
[By hand](#install-by-hand) · [After the install](#after-the-install) · [Troubleshooting](#troubleshooting) ·
[What was tested](#what-was-and-was-not-tested)

## Requirements

| | Least | Comfortable |
|---|---|---|
| System | Linux x86_64 with systemd: Ubuntu 22.04 / 24.04, Debian 12. Others: [Other Linux](#other-linux) | Ubuntu 24.04 |
| Node.js | 22.5 (`install.sh` installs 22.23.5 when it is missing) | current 22.x |
| GPU | none: a model server you already have, or a slow CPU-only LLM. Any NVIDIA, AMD or Intel card works for chat and images ([GPU-SUPPORT.md](GPU-SUPPORT.md)) | an NVIDIA card with 24 GB per kind of model loaded at once |
| RAM | 8 GB without a local LLM; 16 GB with one | 64 GB; video needs about 62 GB free while loaded |
| Disk | 5 GB without models; 20 GB with one LLM | 150 GB and more for every model |
| Tools | `git`, `curl` or `wget` | `gcc`, `cmake`, the CUDA toolkit (to build llama.cpp with CUDA), `bubblewrap` (agent sandbox), `ffmpeg`, `uv` or `micromamba` (model workers). On Ubuntu and Debian `install.sh` offers to install the missing ones |

No domain, no DNS and no open port are needed to install. `moonpie-setup catalog` shows which models fit your
machine before you install anything ([MODELS.md](MODELS.md) has the list with licences).

## 1. install.sh: checks and builds

```sh
./install.sh --dry-run      # optional: only look, and say what it would install
./install.sh                # installs what is missing, builds, then the wizard
```

It checks the machine, installs what is missing (it asks first), builds and starts the wizard. You do not need to
install Node.js or llama.cpp beforehand. What it installs for your user goes into `~/.local/share/moonpie` and
needs no root; every download is pinned to a version and checked against its sha256 before it is unpacked, and
nothing is ever piped into a shell. It runs `sudo` only for system packages, only on Ubuntu and Debian, and only
after you say yes.

| Check | If it is missing |
|---|---|
| Linux, Ubuntu or Debian | A warning on other distributions, with what to translate. Not Linux: stops (Windows: use WSL 2) |
| CPU (AVX2), RAM, free disk | Warnings with the sizes that matter |
| GPUs: NVIDIA (driver, CUDA runtime), AMD and Intel (sysfs, ROCm) | Lists each card. A warning without any: only external model servers or a CPU LLM work. The NVIDIA driver is never installed for you |
| git, curl, python3, build tools, cmake, bubblewrap, ffmpeg | Ubuntu/Debian: offers `sudo apt-get install` of the missing ones. Elsewhere: a warning with the names |
| CUDA toolkit (with an NVIDIA GPU and no llama-server yet) | Ubuntu 24.04: offers `sudo apt-get install nvidia-cuda-toolkit` (about 3 GB). Elsewhere: a note pointing at NVIDIA's repository; the Vulkan build is used meanwhile |
| Node.js 22.5 or newer | Offers the official Node.js 22.23.5 from nodejs.org, unpacked into `~/.local/share/moonpie/node-v22.23.5-linux-<arch>` and linked from `~/.local/bin` |
| cloudflared, uv, micromamba | Notes: each is needed for one feature only |
| llama-server | Installs it (see below) |

**llama.cpp.** With an NVIDIA GPU and the CUDA toolkit it is built from source with CUDA (5 to 20 minutes): from
`https://github.com/ggml-org/llama.cpp` at `LLAMA_CPP_REF` (default: the commit of tag `b10488`, `9d77fa17`) into
`~/llama.cpp`; `LLAMA_CPP_REPO`, `LLAMA_CPP_REF` and `LLAMA_CPP_DIR` change that. Otherwise, or when that build
fails, it downloads the official prebuilt binary of the same release (`b10488`) into
`~/.local/share/moonpie/llama.cpp`: the Vulkan build with an NVIDIA GPU (upstream publishes no Linux CUDA build;
Vulkan runs on the GPU, somewhat slower than CUDA), the CPU build without one. AMD and Intel cards get the Vulkan
build too (and `mesa-vulkan-drivers` when missing), or a ROCm build from source when ROCm is installed and supports
every card; a mix of makers gets Vulkan. See [GPU-SUPPORT.md](GPU-SUPPORT.md). The wizard finds either. `--llama=build`,
`--llama=download` and `--llama=skip` choose for you.

Then `npm ci` (without the Electron and browser binaries the server does not need) and a build of what is
missing or out of date. Flags: `--dry-run`, `--yes` (installs Node.js and llama.cpp without asking; runs sudo only
with `--sudo`), `--sudo`, `--no-node`, `--llama=auto|build|download|skip` (`--build-llama` is `--llama=build`),
`--no-wizard`, `--log FILE`, `-- <arguments for moonpie-setup>`. The log is `install.log`.

If `~/.local/bin` was not on your `PATH` yet, open a new login shell (Ubuntu adds it when the directory exists) so
that `node` and `npm` are found outside `install.sh`. The service the wizard installs records the full path of the
Node.js it ran with, so it does not depend on `PATH`.

The start of a real `./install.sh --dry-run` in a fresh clone (versions and sizes from that machine):

```
Moon-Pie bootstrap  (repository: /home/you/Moon-pie)
Dry run: nothing will be changed.

Operating system
  ok    Ubuntu 26.04.1 LTS (x86_64, kernel 7.0.0-43-generic)

CPU, memory, disk
  ok    Intel(R) Xeon(R) CPU E5-2699 v3 @ 2.30GHz, 72 threads
  ok    251 GB of RAM, 511 MB swap
  ok    223 GB free under /home/you/moonpie-data (the default place for the data directory; the wizard lets you choose another)

GPU
  ok    GPU 0, Tesla V100-PCIE-32GB, 32768 MiB, 580.178.04
  ok    GPU 1, Tesla V100-PCIE-32GB, 32768 MiB, 580.178.04
  ok    GPU 2, Tesla V100-PCIE-32GB, 32768 MiB, 580.178.04
  ok    GPU 3, Tesla V100-PCIE-32GB, 32768 MiB, 580.178.04
  ok    the driver supports CUDA 13.0
  ok    CUDA toolkit: 12.4 (/usr/bin/nvcc)

Node.js
  ok    node 22.23.4 (/home/you/.nvm/versions/node/v22/bin/node), npm 10.9.9

Tools
  ok    git 2.53.0
  ok    python3 3.14.4 (the model workers bring their own Python through uv or micromamba; this one runs the sensors helper and the sandbox's network relay)
  ok    build tools: gcc 15, cmake 4.2.3
  ok    bubblewrap works: server-side agents can run commands in a sandbox
  note  cloudflared is not installed. It is only needed for public access through a Cloudflare Tunnel.
        Packages and instructions: https://pkg.cloudflare.com/ (apt repository) or the releases page of cloudflare/cloudflared.
  note  neither uv nor micromamba is installed. The wizard needs one of them only to BUILD worker environments.
        uv:         https://docs.astral.sh/uv/getting-started/installation/   (a single static binary)
        micromamba: https://mamba.readthedocs.io/en/latest/installation/micromamba-installation.html

llama-server (runs the LLM)
  ok    found /home/you/llama.cpp/build/bin/llama-server (0.1.2-dev (build 10507, commit d1a522fc8))

Moon-Pie
  ok    JavaScript packages are installed
  ok    @moonpie/shared is built and up to date
  ok    @moonpie/harness is built and up to date
  ok    @moonpie/server is built and up to date
  ok    @moonpie/web is built and up to date
  ok    @moonpie/installer is built and up to date

Summary
  No blocking problem. 0 warning(s).
  Next, the wizard would start in dry-run mode:  /home/you/Moon-pie/installer/bin/moonpie-setup --dry-run
```

## 2. The wizard

`installer/bin/moonpie-setup` (also started by `install.sh`). Enter accepts a suggestion; Ctrl+C leaves without
changing anything; nothing is written until you approve the review at the end.

1. **Data directory, model files and service user.** Where everything lives (default `~/moonpie-data`, with the
   free space shown). **Where the model files go**: the wizard lists the drives of the machine (mount point, NVMe /
   SSD / spinning disk / network, free space), suggests a fast one with room, and lets you pick one, keep them with
   the data directory, or type any folder. It offers a read-speed test of the drive you pick (a 256 MB test file,
   deleted afterwards) and warns when the drive is slow (under 150 MB/s, or a spinning or network disk: a 17 GB LLM
   then takes minutes to load) or too small. After you choose the models (step 3) it checks again that their
   downloads fit there, and offers another drive when they do not. A folder you cannot create is shown with the
   `sudo mkdir` / `chown` line to run. Who runs the server: you (a systemd user service), a dedicated `moonpie` user
   (a system service with a stricter sandbox), or no service.
2. **Hardware.** GPUs with VRAM, power cap and temperature; RAM; CPU threads.
3. **Models.** For each model: what it does, its licence and whether commercial use is allowed, the download size,
   what it needs, whether it fits here. *Install now*, *use files already on this machine* (linked, not copied) or
   *skip*. Then the generators (image, cutout, 3D, sound, Stable Audio 3, video, avatar, voice) in one list with
   download size, VRAM, GPUs, host RAM and licence, the suggestion for this machine already ticked: untick what you
   do not want. Only what you keep is installed and offered to agent sessions (see
   [MODELS.md](MODELS.md#choosing-which-generators-to-install) for the rules and dependencies). Then the GPU homes
   and the LLM tuning. You can also add a model server that is already running.
4. **Python environments.** One per selected worker; existing ones are found and reused.
5. **Network.** Who may connect directly: this machine only, or any machine on your network (`0.0.0.0`). The port.
   Then **reach it from the internet**: *Not now* (recommended for the first start: everything works on the LAN
   without DNS), *Cloudflare Tunnel, set up for me*, *Cloudflare Tunnel with a token*, *Tailscale*, or *my own
   reverse proxy*. A chosen tunnel or proxy is set up after the install (section 4). Browser origins (CORS).
6. **Security.** The owner account: type a password (with a strength meter; you chose it, so it is kept) or let
   the installer generate a strong one, shown once, which you replace with your own at the first sign-in in the
   browser. Optional two-factor sign-in (enrolled in the terminal for a typed password, with ten backup codes
   printed once; for a generated one it is offered in the browser after you choose your password); how long a
   sign-in lasts; default limits for new API keys; whether prompts are stored (off). It lists other services on
   this machine that accept network connections, warns if SSH accepts passwords, shows a `ufw` profile, checks the
   agent sandbox, and asks for the highest permission mode server-side agents may use.
7. **Mail (optional).** Outgoing mail for recovery and verification codes: Gmail (an app password), Microsoft 365
   (SMTP AUTH enabled for the mailbox) or another SMTP server; the address people open Moon-Pie at (for links in
   emails); an optional test message. The SMTP password is stored sealed in `secrets/smtp-password`. Without mail
   the owner can still postpone the "add a recovery email" step at sign-in. See
   [OPERATIONS.md](OPERATIONS.md#outgoing-mail).
8. **Monitoring.** Currency and electricity price; the optional root sensors helper; an alert webhook.
   **Desktop app.** Where the installers your server publishes come from: the GitHub release of this version
   (every platform, checked against `SHA256SUMS`), built here (Linux packages), or skipped (section 5).
9. **Services.** The rendered systemd unit and a diff against what is installed. Installed only if you say so.
10. **First API key and smoke test.** The key is shown once. The smoke test checks `/health`, the model list, a
    short chat completion and the pool's queue snapshot.

After the review you can apply, save the answers and stop, or cancel. After the first sign-in the owner is asked,
full screen, to choose their own password (when it was generated or came from the environment) and then to add a
verified recovery email (when outgoing mail is set up; otherwise the step can be postponed until it is).

The review and the end of a real unattended run (no model chosen; test port 7720; paths shortened to `<data>`):

```
Data directory   /home/you/moonpie-data
Model files      /home/you/moonpie-data/models (NVMe SSD /, 223 GB free; the downloads need 0 B)
Service          no systemd unit
Listeners        127.0.0.1:7720 full
Public access    none
Desktop app      GitHub release of this checkout's repository, else built here → <data>/downloads/desktop, served at /downloads
Default LLM      none
Generators       none
Downloads        0 file(s)
Links            0 existing file(s) linked into models/
Environments     none
Owner            owner; sessions last 14 days
Mail             off (owners reset a lost password on the machine)
Agents           max permission mode auto; body logging off
Monitoring       0.12 USD/kWh; sensors helper no; webhook none
First API key    e2e; smoke test yes

== Data directory
   create /home/you/moonpie-data (config, secrets, database, models, outputs, logs)

== Configuration
   write /home/you/moonpie-data/config.json

== Services

== Firewall
   (the ufw profile, shown, not applied)

== Database and owner account
 ✓ database /home/you/moonpie-data/db/moonpie.sqlite is at schema version 6 of 6
 ✓ owner "owner" created; they choose their own password at first sign-in

== First API key
 ✓ key 12erpze1 written to /home/you/first-key (mode 0600)

== Smoke test
   starting the server for the test: /home/you/Moon-pie/apps/server/bin/moonpie-server start --home /home/you/moonpie-data
 ✓ health: GET /health 200
 ✓ models: GET /v1/models: none
 ✓ queue snapshot: GET /api/pool: 4 GPU(s), 0 model(s), 0 queue(s), 0 replica(s) loaded, 0 problem(s)
   the test server was stopped

== Desktop app
   fetching the desktop app v0.1.0 from the GitHub release of kingrebelf/MoonPie
   building the Linux packages here instead (Windows and macOS builds come only from a release)
   running: npm run build -w @moonpie/shared -w @moonpie/harness   (in /home/you/Moon-pie; a few minutes)
   running: npm run dist:linux -w @moonpie/desktop   (in /home/you/Moon-pie; a few minutes)
 ✓ built here: Moon-Pie-0.1.0-linux-amd64.deb, Moon-Pie-0.1.0-linux-x64.AppImage, latest-linux.yml
   published at /downloads by the server (web.downloads_dir = /home/you/moonpie-data/downloads/desktop)
 ! desktop release: No release v0.1.0 of kingrebelf/MoonPie was found (HTTP 404). If the repository is private, GitHub hides it without a token.
   
On this machine     http://127.0.0.1:7720
Desktop app         http://127.0.0.1:7720/downloads

Only this machine can connect. For other devices at home: moonpie-setup network → "my local network".
From elsewhere: moonpie-setup network → Cloudflare Tunnel, Tailscale or your own proxy.

Web UI          http://127.0.0.1:7720
API             http://127.0.0.1:7720/v1   (OpenAI and Anthropic compatible)
Config          /home/you/moonpie-data/config.json
Units           none
Start by hand   /home/you/Moon-pie/apps/server/bin/moonpie-server start --home /home/you/moonpie-data
Check again     moonpie-setup doctor --home /home/you/moonpie-data
Desktop app     http://127.0.0.1:7720/downloads (Windows, macOS, Linux); connect it with an API key. docs/DESKTOP.md
Internet        moonpie-setup network (Cloudflare Tunnel, Tailscale or your own proxy); docs/NETWORK.md
Docs            docs/INSTALL.md, docs/OPERATIONS.md, docs/API.md, docs/GPU-POOL.md

install finished
```

### Continue in the browser

At step 6 choose **Continue in the browser**: the installer writes `config.json`, starts the server and prints the
address and a one-time setup token. Open the address and paste the token: the setup page asks for it wherever the
browser runs, on the machine itself too. An unattended run (`--yes`) prints the file that holds the token,
`<MOONPIE_HOME>/secrets/setup-token`, instead of the token. When setup is finished the token stops working.

### Rehearsal mode

`moonpie-setup --rehearsal` plans for the real hardware but writes `pool.simulate: true` and disables the managed
LLMs, so nothing is ever loaded on a GPU. For trying the installer on a busy machine.

## 3. Use it on your network

At the end the installer prints where Moon-Pie answers. With "Any machine on my network" in step 5:

```
On this machine     http://127.0.0.1:7700
On your network     http://192.168.1.20:7700
Desktop app         http://192.168.1.20:7700/downloads   (installers for Windows, macOS and Linux)

(a QR code of http://192.168.1.20:7700 is drawn here)
Scan to open http://192.168.1.20:7700 on a phone or tablet.

Firewall: if other devices cannot connect, allow the port from your network only:
    sudo ufw allow from 192.168.0.0/16 to any port 7700 proto tcp
```

Open the address, sign in as the owner, and you are done: no DNS, no tunnel. With "This machine only" the LAN line
is missing; switch any time with `moonpie-setup network` → "Open it to my local network".

## 4. Going public

When you want to reach Moon-Pie from outside your home:

```sh
installer/bin/moonpie-setup network            # guided
installer/bin/moonpie-setup network --check    # only the checks (--json for scripts, --explain for your model's words)
```

| Choice | What it does for you |
|---|---|
| Cloudflare Tunnel, set up for me | Installs `cloudflared` if needed, runs `cloudflared tunnel login` (you open one link), creates a tunnel, writes its `config.yml` with your host names, creates the DNS records, has Moon-Pie run it, checks it from outside |
| Cloudflare Tunnel with a token | Stores the token, prints the exact hostname → service rows to enter in the Cloudflare dashboard |
| Tailscale | Checks Tailscale, runs `tailscale serve` (your devices) or `funnel` (public) |
| My own reverse proxy | Writes Caddy and nginx configs with Let's Encrypt, prints the DNS record and port forwarding with your real addresses |

Afterwards it checks DNS, the public IP, the tunnel, TLS and Moon-Pie's `/health` through every public address and
says in plain words what is wrong and how to fix it. **Settings → Network** in the web UI shows the same checks
live. [NETWORK.md](NETWORK.md) covers every option in detail.

**With an AI assistant.** To have Claude (or any coding agent) take the install online for you, give it this
install's brief and the guide written for it:

```sh
apps/server/bin/moonpie-server setup-brief            # state, ✔/✘ checklist, next step; no secrets in it
apps/server/bin/moonpie-server setup-brief --full     # the same with docs/AI-SETUP-BRIEF.md appended
```

or Settings → Network → **Copy brief for your AI assistant** / **Download .md** (owner only). The guide,
[AI-SETUP-BRIEF.md](AI-SETUP-BRIEF.md), tells the agent the architecture, the steps with Moon-Pie's own tools, how
to verify and roll back each one, and to ask you before DNS changes, router ports or anything that costs money.
An agent opened in the checkout or in the data directory finds `AGENTS.md` / `CLAUDE.md` pointing there (the
installer writes the data directory's copies).

## 5. The desktop app from your own server

The desktop app runs agents on your own computer and uses your server for the models. Your server hosts it: the
wizard's "Desktop app" step puts the installers into `<MOONPIE_HOME>/downloads/desktop` and sets
`web.downloads_dir`, so the web UI's **Desktop app** page (`/downloads`) offers them right after the install.

| Source | What you get | Needs |
|---|---|---|
| GitHub release (default) | Windows (installer and portable), Linux (AppImage, .deb), and macOS once Mac builds are published, each checked against the release's `SHA256SUMS`, plus the app's update feed (`latest*.yml`) | A release for this version: pushing a tag `v<version>` makes one (`.github/workflows/desktop.yml`). A private repository needs a GitHub token with read access to its contents: the installer asks, or reads `MOONPIE_GITHUB_TOKEN` / `desktop.token_file`; it is kept only in `<MOONPIE_HOME>/secrets/github-token` and never printed or logged |
| Built here | The Linux AppImage and .deb, built from this checkout (`npm run dist:linux -w @moonpie/desktop`) | A few minutes and about 2 GB while building. Used by itself when the release cannot be fetched (`desktop.fallback_build`) |
| Skip | Nothing published | |

Later: `moonpie-setup update-desktop` (also run by `moonpie-setup upgrade`) fetches the installers of the current
version again; `--source build` builds them here.

The Downloads page recommends the right file for the computer it is opened on (Windows: the installer; macOS: the
dmg for that Mac's chip; Ubuntu and Debian: the .deb; other Linux: the AppImage), shows the SHA-256 of each, the
server address to type into the app with a QR code, and a `moonpie://connect` link that opens the installed app with
the address filled in. The app still asks for your API key and saves nothing by itself.

### New desktop versions without GitHub

The installers can also come straight from machines you own, without GitHub: build the Windows app on a Windows
PC with `scripts/build-desktop-windows.ps1` and the Linux packages on the server with
`scripts/build-desktop-linux.sh`; both publish to your server with an API key that has the `downloads:publish`
scope. [DESKTOP.md](DESKTOP.md#how-new-versions-get-onto-your-server) has the steps. Mac builds are not published
yet: they need a Mac (`scripts/build-desktop-mac.sh`, untested) or GitHub Actions once it runs.

### Running the desktop app

| Computer | File | First start |
|---|---|---|
| Windows 10/11 | `Moon-Pie-<v>-win-x64-setup.exe` (installs, updates itself) or `…-win-x64-portable.exe` (no install) | The builds are not code-signed yet: SmartScreen says "Windows protected your PC". Choose **More info → Run anyway** |
| macOS 12+ (**not published yet**: Mac builds need a Mac to build on; the page shows "Coming later") | `Moon-Pie-<v>-mac-arm64.dmg` (Apple silicon, M1 and later) or `…-mac-x64.dmg` (Intel); a `.zip` of each | Not notarised yet: Gatekeeper refuses a double-click. **Right-click (Control-click) Moon-Pie in Applications → Open → Open**, or System Settings → Privacy & Security → **Open Anyway**, or `xattr -dr com.apple.quarantine /Applications/Moon-Pie.app` |
| Ubuntu, Debian | `Moon-Pie-<v>-linux-amd64.deb` | `sudo apt install ./Moon-Pie-<v>-linux-amd64.deb`, then Moon-Pie in the application menu |
| Other Linux | `Moon-Pie-<v>-linux-x64.AppImage` | `chmod +x Moon-Pie-*.AppImage && ./Moon-Pie-*.AppImage` (Ubuntu 23.10 and newer need `--no-sandbox` for an AppImage; the .deb does not) |
| ARM64 (Windows on ARM, Raspberry Pi 4/5 with a 64-bit OS, ARM Linux) | `…-win-arm64-setup.exe`, `…-linux-arm64.deb`, `…-linux-arm64.AppImage` (when the release has them; the Downloads page's **Processor** switch picks them) | As above |

Then enter the server address (from the Downloads page) and an API key with the `llm`, `agents` and `projects`
scopes (Keys → Create, or "Create a key for the app" on the Downloads page). [DESKTOP.md](DESKTOP.md) covers the app.

## Ubuntu 22.04 and 24.04

```sh
sudo apt update && sudo apt install -y git
git clone https://github.com/kingrebelf/MoonPie.git && cd MoonPie && ./install.sh
```

`install.sh` offers the rest (build tools, bubblewrap, ffmpeg, Node.js 22, llama.cpp). To install the system
packages yourself first: `sudo apt install -y git build-essential cmake python3 bubblewrap ffmpeg curl`.

- NVIDIA: `sudo ubuntu-drivers install`, reboot, then `nvidia-smi` must list the GPUs. The CUDA toolkit
  (`nvidia-cuda-toolkit`, or NVIDIA's repository for a newer one) is needed only to build llama.cpp.
- Ubuntu 24.04 restricts unprivileged user namespaces through AppArmor; the Ubuntu `bubblewrap` package ships a
  profile that allows it. `moonpie-setup doctor` says whether the agent sandbox works.
- A user service keeps running after you log out only with lingering: `sudo loginctl enable-linger $USER` (the
  wizard shows this command when it installs the unit).

## Debian 12

As Ubuntu, with these differences:

- NVIDIA drivers come from `contrib non-free non-free-firmware`: add them to `/etc/apt/sources.list`, then
  `sudo apt install nvidia-driver firmware-misc-nonfree` and reboot.
- Debian 12 allows unprivileged user namespaces, so bubblewrap works as installed.
- Node.js 22: `install.sh` installs it as on Ubuntu (Debian's package is older).

## Other Linux

Nothing in Moon-Pie is tied to apt. On Fedora, Arch or openSUSE install the same tools under their own names
(`bubblewrap`, `cmake`, `gcc-c++`, `ffmpeg`, `git`), the NVIDIA driver and CUDA toolkit of your distribution, and
Node.js 22.5 or newer (`install.sh` installs it for your user on any x64 or arm64 Linux). `install.sh` warns and
carries on. Without systemd choose "No service" and run
`apps/server/bin/moonpie-server start` yourself. The local desktop build makes an AppImage and a .deb; an `.rpm`
comes from `npm run dist:linux:rpm -w @moonpie/desktop` (needs `rpmbuild`). Not tested outside Ubuntu.

## Unattended install

```sh
export MOONPIE_OWNER_PASSWORD='...'            # or security.owner_password_file in the answers
installer/bin/moonpie-setup --config answers.json --dry-run     # the review and every step; writes nothing
installer/bin/moonpie-setup --config answers.json --yes
```

The smallest useful answers file (`installer/examples/answers.minimal.json`):

```json
{
  "version": 1,
  "home": "~/moonpie-data",
  "llm": {
    "models": [{ "id": "qwen3.8-27b", "choice": "install", "mmproj": { "choice": "install" } }]
  },
  "security": { "owner_username": "owner" }
}
```

`installer/examples/answers.full.json` shows most keys. `installer/examples/answers.no-video-avatar.json` installs
every generator except video and avatar: the server then registers only image, cutout, 3D (with `3d-post`), the
two sound engines and voice, and `GET /v1/capabilities` (what agent sessions offer) lists only those. Every install saves its answers to
`<MOONPIE_HOME>/install/answers.json`; the wizard's "Save my answers and stop" writes one without installing.

| Key | Values | Default |
|---|---|---|
| `home` | data directory | `~/moonpie-data` |
| `storage.models_dir` | a folder on another (fast, roomy) drive for model files and worker environments: `<home>/models` becomes a link to `<models_dir>/models`, and the runtime defaults to `<models_dir>/runtime`. The review shows the drive, its free space and what the downloads need | none: all in `<home>` |
| `service.mode`, `.user` | `user` \| `system` \| `none`; the account | `user`, you |
| `service.install`, `.start` | install and enable the units; start now | `false`, `false` |
| `service.units_out` | where rendered units go | `<home>/install/units` |
| `hardware.homes` | `{ "<model id>": [gpu, ...] }` to override the proposal | `{}` |
| `hardware.externals` | `[{ id, gpu, vram_mb }]`: VRAM used by programs Moon-Pie does not manage | `[]` |
| `hardware.simulate`, `.gpus` | development: pretend this is the machine | `false` |
| `runtime.root`, `.hf_home` | worker environments and sources; Hugging Face cache | `<home>/runtime` (`<storage.models_dir>/runtime` when that is set), `<home>/models/hf` |
| `runtime.hf_token_file`, `.download_concurrency` | token file for gated repositories; parallel downloads | none, `2` |
| `llm.binary` | `llama-server` path | found on `PATH` and in the usual build directories |
| `llm.models[]` | `id`, `choice` (`install` \| `existing` \| `skip`), `variant`, `path`, `link`, `mmproj` / `mtp` (`{ choice, path }`), `ctx_per_slot`, `parallel`, `max_replicas`, `enabled` | |
| `llm.externals[]` | `id`, `url`, `slots`, `upstream_model`, `context_window`, `default` | `[]` |
| `generators.<id>` | `choice` (`install` \| `existing` \| `skip`); `env` (`build` \| `existing` \| `skip`); `env_path`; `optional_downloads`. Ids: `image`, `cutout`, `3d` (brings `3d-post`), `sound`, `sound-sa3`, `video`, `avatar`, `voice`. A model that another one needs (`cutout` for `3d`, `voice` for `avatar`) is added when absent; skipping it explicitly is an error | absent = not installed |
| `network.bind`, `.port` | `loopback` \| `lan`; port of the web UI and API | `loopback`, `7700` |
| `network.public_api_port` | a second listener that serves only `/v1` and `/health` | none |
| `network.studio_ports`, `.hosts`, `.extra_listeners`, `.cors_origins` | legacy studio listeners, host-to-profile map, more listeners, CORS | empty |
| `network.public.mode` | `none` \| `cloudflare` (token) \| `cloudflare-managed` \| `tailscale` \| `reverse-proxy` | `none` |
| `network.public.hostname`, `.studio_hostnames`, `.token_file`, `.cloudflared` | public host name; studio kind → host name; token file; cloudflared path | |
| `desktop.source` | `release` \| `build` \| `skip` | `release` |
| `desktop.fallback_build`, `.repo`, `.version`, `.token_file`, `.api_url` | build here when the release fails; `owner/name` (default: the `origin` remote); release version (default: this checkout's); GitHub token file; API base | `true`, detected, detected, none, `https://api.github.com` |
| `security.owner_username`, `.owner_password_file` | | `owner` |
| `security.owner_must_change_password` | the owner must replace the password at first sign-in | `true` for a password from the environment or a file |
| `mail.enabled`, `.preset` | `gmail` \| `microsoft365` \| `generic` | `false` |
| `mail.host`, `.port`, `.secure` | `starttls` \| `tls` \| `none`; a preset fills them | from the preset |
| `mail.username`, `.from`, `.reply_to`, `.base_url` | account, sender, Reply-To, the address for links in emails | empty |
| `mail.password_file`, `.test_to` | file holding the SMTP password; send a test message there after the install | none |
| `security.session_days`, `.key_defaults`, `.store_bodies` | | `14`, no limits, `false` |
| `security.firewall` | `none` \| `show` \| `apply` | `show` |
| `security.agents_max_mode`, `.allow_unsandboxed` | `ask` \| `auto` \| `bypass` | `auto`, `false` |
| `monitor.price_per_kwh`, `.currency`, `.sensors`, `.webhook_url` | | `0.12`, `USD`, `false`, none |
| `first_key.create`, `.name`, `.scopes`, `.save_to` | `save_to` writes the key to a 0600 file instead of printing it | `true`, `first-key` |
| `smoke_test` | | `true` |

The schema with every default is `installer/src/answers.ts`.

**Secrets are never read from the answers file.** Give them in the environment, or name a file:

| Secret | Environment | Or the answers key |
|---|---|---|
| Owner password | `MOONPIE_OWNER_PASSWORD` | `security.owner_password_file` |
| Cloudflare Tunnel token | `MOONPIE_TUNNEL_TOKEN` | `network.public.token_file` |
| GitHub token (a private repository's releases) | `MOONPIE_GITHUB_TOKEN` | `desktop.token_file` |
| Hugging Face token | `HF_TOKEN` | `runtime.hf_token_file` |
| SMTP password | `MOONPIE_SMTP_PASSWORD` | `mail.password_file` |

An owner password from the environment or a file is treated as handed out: the owner chooses their own at the
first sign-in (`moonpie-server create-owner` gets `--must-change-password`). Set
`security.owner_must_change_password: false` to keep it.

`--yes` never installs units, changes the firewall or enables lingering unless the answers file asks for it
(`service.install: true`, `security.firewall: "apply"`). It never deletes anything. A locally managed Cloudflare
tunnel needs one browser login: an unattended run configures everything else and asks you to run
`moonpie-setup network` once.

## Install by hand

The wizard only automates this. `apps/server/README.md` has the details.

```sh
npm install
npm run build                                   # shared, harness, server, web
npm run build -w @moonpie/installer             # only if you want moonpie-setup later

export MOONPIE_HOME=~/moonpie-data
apps/server/bin/moonpie-server doctor           # creates the directory layout and reports
$EDITOR $MOONPIE_HOME/config.json               # listeners, models.llm, pool: see CONFIGURATION.md
apps/server/bin/moonpie-server create-owner --username owner
apps/server/bin/moonpie-server create-key --name laptop --scopes llm,decisions
apps/server/bin/moonpie-server start
```

A minimal `config.json` for one GGUF on GPU 0:

```json
{
  "listeners": [{ "name": "main", "host": "127.0.0.1", "port": 7700, "profile": "full" }],
  "web": { "dir": "/path/to/Moon-pie/apps/web/dist", "downloads_dir": "/path/to/moonpie-data/downloads/desktop" },
  "models": {
    "default_llm": "qwen3.8-27b",
    "llm": [{ "id": "qwen3.8-27b", "type": "llama-server", "gguf": "/path/to/Qwen3.8-27B-UD-Q4_K_M.gguf",
              "ctx_per_slot": 32768, "parallel": 2, "home": [0], "vram_mb": 22000 }]
  },
  "pool": { "gpus": [{ "index": 0, "vram_mb": 24576 }] },
  "settings": { "llm": { "binary": "/path/to/llama.cpp/build/bin/llama-server" } }
}
```

Units by hand: `moonpie-setup render-units --out DIR` writes them without installing;
[deploy/systemd/README.md](../deploy/systemd/README.md) explains every line.

**Pointing a new install at an existing one.** Model workers find their environments and weights through path
roots (`MOONPIE_RUNTIME`, `MOONPIE_HF_HOME`, ...). A machine that already has them elsewhere names them in
`workers/paths.local.json` (see `workers/paths.example.json`) or in `pool.paths` of `config.json`, and the wizard
offers to reuse them ([workers/README.md](../workers/README.md), "Path roots").

## After the install

New to the app? The [guided tour](TOUR.md) has a short video for every page and workflow; in the app, press
**How it works** in any page header.

| Task | Command |
|---|---|
| Check an install (read-only) | `moonpie-setup doctor [--home DIR]`; exit code 1 on a failure |
| Reachability, tunnels, DNS | `moonpie-setup network` (guided), `moonpie-setup network --check` |
| The desktop installers again | `moonpie-setup update-desktop [--source build]` |
| See hardware and the proposed GPU homes | `moonpie-setup scan` |
| List models and whether they fit | `moonpie-setup catalog` |
| Add or remove a model | `moonpie-setup add-model` (asks), `moonpie-setup add-model video`, or `--id sound --choice install` / `--choice skip`. The running server reloads `config.json`; the model then appears in `GET /v1/capabilities` (restart the service if it does not) |
| Write the unit files again | `moonpie-setup render-units [--out DIR]` |
| Upgrade | `moonpie-setup upgrade` |
| Remove | `moonpie-setup uninstall` |

**Upgrade** backs up first (`config.json`, `install/` and a consistent copy of the database, to
`<MOONPIE_HOME>/backups/upgrade-<time>/`), then `git pull --ff-only`, `npm install`, `npm run build`,
`moonpie-server migrate`, fetches the desktop installers of the new version, and asks before restarting the
service. It stops if the checkout has local changes. `--dry-run` lists the steps; `--skip-pull` and `--skip-build`
are for when you updated the files yourself.

**Uninstall** shows what it would remove. Settings, the database, secrets and logs go after a yes. Model weights,
generated outputs and agent projects are kept unless you type `delete my models and outputs`; `--yes` never
deletes them. Links are removed, never followed.

Day-to-day operation is in [OPERATIONS.md](OPERATIONS.md); hardening in [SECURITY.md](SECURITY.md).

To talk to your agents from your phone (Telegram, Discord, Slack or Matrix), see [CHANNELS.md](CHANNELS.md):
Settings → Channels → Add a connector, then link your chat account with a one-time code. Nothing new is opened to
the internet.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| `install.sh` stops at Node.js | You answered no, or ran with `--no-node`, or the download failed. Run it again and answer yes, or install Node.js 22.5+ yourself (nvm or NodeSource; the script prints both) |
| `node: command not found` after `install.sh` | `~/.local/bin` is not on `PATH` in this shell yet: open a new login shell, or `export PATH="$HOME/.local/bin:$PATH"` |
| "sha256 is …, not the pinned …" | The download was damaged or changed; nothing was installed. Run again; if it persists, report it |
| `moonpie-setup is not built yet` | `npm install && npm run build -w @moonpie/shared -w @moonpie/installer` |
| "no terminal to ask questions in" | The wizard needs a TTY. Use `--config answers.json --yes` |
| Desktop app: "No release v… was found … private" | The repository is private: give a token (`MOONPIE_GITHUB_TOKEN`, or answer the prompt), or let it build the Linux packages here |
| Desktop app: "does not match SHA256SUMS" | The download was damaged or the release changed; the file was removed. Run `moonpie-setup update-desktop` again |
| The Downloads page is empty after `update-desktop` on an older install | `web.downloads_dir` was just set; it takes effect after a restart of the server |
| Other devices cannot open the LAN address | The listener is on 127.0.0.1 (`moonpie-setup network` → local network), or the firewall drops the port (`sudo ufw allow from 192.168.0.0/16 to any port 7700 proto tcp`) |
| A public address does not work | `moonpie-setup network --check` says which part fails (DNS, tunnel, certificate, forwarding) and what to do |
| A download fails with "access denied ... gated" | Accept the licence on the model's Hugging Face page, set `HF_TOKEN`, run again. Finished files are skipped; partial files resume |
| The install finished without models, or models load very slowly | The drive of the data directory is too small or slow. Run `installer/bin/moonpie-setup` again and, in step 1, put the model files on another drive (it lists them and tests their speed). If `<data>/models` already holds files, move them to `<new folder>/models` first: the installer never moves or deletes them |
| "sha256 mismatch" (models) | The file was corrupted or changed upstream; it was removed. Run again |
| `llama-server was not found` | `./install.sh` (it builds or downloads one), or set `llm.binary` (wizard step 3) |
| The LLM runs on the CPU with an NVIDIA GPU | The prebuilt CPU build was used (no CUDA toolkit and no Vulkan loader). Install the CUDA toolkit, then `./install.sh --llama=build`, and set `llm.binary` to `~/llama.cpp/build/bin/llama-server` |
| The LLM does not load, the log shows out of memory | Lower `parallel` or `ctx_per_slot` (Settings → Models) |
| A worker's environment is "missing" in `doctor` | `doctor` prints the build commands; they need `uv` or `micromamba` |
| Agents say commands are refused | bubblewrap is missing or cannot create a user namespace: `sudo apt install bubblewrap` |
| The service does not start at boot (user unit) | Lingering is off: `sudo loginctl enable-linger <user>` |
| `systemctl --user` says "Failed to connect to bus" | You are in a `sudo su` shell. Log in as the user, or use `sudo machinectl shell <user>@` |
| Port already in use | Another program has it. Change `network.port` |

Logs: `install.log` (bootstrap), `<MOONPIE_HOME>/logs/server.log`, `<MOONPIE_HOME>/logs/<child>.log`
(llama-server, workers, cloudflared), and `<MOONPIE_HOME>/install/last-run.json` (the result of the last install;
it holds no key).

## What was and was not tested

Tested on 2026-11-24 on one Ubuntu machine (4 x V100), in a fresh copy of the repository (no `node_modules`, no
builds, no `workers/paths.local.json`), with a throwaway data directory and test port 7720:

- `./install.sh --dry-run`, then `./install.sh --yes --no-wizard`: `npm install` and every build from nothing.
- The unattended install above (`--config answers.json --yes`, no model): config, owner, first key, smoke test;
  the GitHub release could not be fetched (a private repository, no token), so the installer built the Linux
  packages itself and published them. The server then served them:

```
$ curl -sI http://127.0.0.1:7720/downloads/Moon-Pie-0.1.0-linux-amd64.deb
HTTP/1.1 200 OK
Cache-Control: private, no-store
Content-Disposition: attachment; filename="Moon-Pie-0.1.0-linux-amd64.deb"; filename*=UTF-8''Moon-Pie-0.1.0-linux-amd64.deb
Access-Control-Expose-Headers: Content-Disposition
Content-Length: 102742132
$ curl -s http://127.0.0.1:7720/downloads/Moon-Pie-0.1.0-linux-x64.AppImage | sha256sum
d6d91c35673c719b419ada0e6c49c181888ecdbd7f6cabe8061c93f251086580  -
$ curl -s http://127.0.0.1:7720/downloads/desktop/latest-linux.yml
version: 0.1.0
files:
  - url: Moon-Pie-0.1.0-linux-x64.AppImage
    sha512: 7f2EFDyVZE89GJx2+P/g5jBMnxMSRT/AqEx+RFsoS7r21AF/8NRWGKSrvVlhcZlMIa/06vi5ulGLVxfp5vobbw==
    size: 127246012
    blockMapSize: 134864
  - url: Moon-Pie-0.1.0-linux-amd64.deb
    sha512: pl9Ew1JAOEBCCkqtYa0dK8Uzcv2arQiDvb6sKyv/+lqcSEHCUyOnItlT5DCrHlolm0zmdORYiE6wht66iZ07Hg==
    size: 102742132
path: Moon-Pie-0.1.0-linux-x64.AppImage
sha512: 7f2EFDyVZE89GJx2+P/g5jBMnxMSRT/AqEx+RFsoS7r21AF/8NRWGKSrvVlhcZlMIa/06vi5ulGLVxfp5vobbw==
releaseDate: '2026-11-24T06:45:29.198Z'
$ curl -sI http://127.0.0.1:7720/downloads/Moon-Pie-9.9.9-win-x64-setup.exe
HTTP/1.1 404 Not Found
Cache-Control: no-store
None
{'error': {'code': 'password_change_required', 'message': 'choose your own password first: this account still has the password it was given (POST /api/auth/password)'}}
configured True
Moon-Pie-0.1.0-linux-amd64.deb linux x64 deb None 102742132 042087b40b5e136c
Moon-Pie-0.1.0-linux-x64.AppImage linux x64 AppImage None 127246012 d6d91c35673c719b
```

- `moonpie-setup network --check` against that install (the transcript is in [NETWORK.md](NETWORK.md#the-checks)).
- Unit tests (`installer/test`, 106): answers, config generation (including `web.downloads_dir` and the network
  settings), the desktop release fetch against a local imitation of the GitHub API (public; private with and
  without a token; a checksum mismatch; a missing release; the local build fallback; the token stored 0600 and
  never printed), the network rules with fake DNS, HTTP, cloudflared and Tailscale, the generated cloudflared,
  Caddy and nginx configs, and the automated tunnel against a fake `cloudflared`.

Not tested: a real fresh Ubuntu 22.04 / 24.04 or Debian 12 machine or container (none was available; the fresh
copy above ran on a machine that already had Node, the NVIDIA driver and the build tools); the interactive wizard's
new Network and Desktop app questions through a terminal; real model downloads and environment builds; installing
systemd units; the firewall; a real `cloudflared tunnel login`, tunnel creation and DNS routing; Tailscale; a real
Caddy or nginx with Let's Encrypt; the release fetch against the real GitHub API with a token.

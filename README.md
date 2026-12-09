# Moon-Pie

<img src="brand/moonpie-mark.svg" width="96" alt="Moon-Pie logo">

**Your own AI studio and AI server, on your own GPUs.** Moon-Pie is a self-hosted server and a web app (plus a
desktop app) that puts every GPU in your machine behind one place: chat with language models, make pictures, 3D
models, sound, music, video, talking avatars and voices, run AI agents in safe sandboxes, and chain all of it into
workflows that make short films, sound a silent clip or work through a wish list while you sleep. Everything stays
on your hardware. Any OpenAI or Anthropic SDK can use it through API keys.

MIT licensed. Runs on Linux with NVIDIA GPUs (1, 2, 4, 8, or none for a slow CPU-only setup).

![The Workflows page](docs/screenshots/workflows.jpg)

Every part of the app has a short narrated video that shows what it is for; in the app, press **How it works** in
the page header. The same videos are linked below, and all of them are in the [guided tour](docs/TOUR.md).

## What it does

| | |
|---|---|
| **Chat** | Chat with your local models (Qwen, Gemma, DeepSeek, Inkling and any GGUF you add): pictures and files, web and media tools, thinking on or off, incognito, a context meter, memory that follows you |
| **Studios** | Images (FLUX.2 with references, cut-outs, an editor), 3D (TRELLIS.2, multi-view, exports), sound effects (MOSS, Stable Audio 3), music (ACE-Step, LeVo: songs, covers, stems, voice swap, a mixer), video (Wan 2.2: text, image and keyframe video, extend, join, Recast), a live talking avatar and talking videos, voices (Kokoro, Chatterbox, CosyVoice, IndexTTS: clones, blends, emotion), decisions and training |
| **Workflows** | Bigger jobs built from the studios: Showrunner (a premise becomes a narrated short film), Cast (a character used everywhere), Foley (sound for a silent video), Lyric Video, Recast (swap the person in a video), Render (Blender scenes rendered by Cycles on up to three GPUs at once), Prop Shop (a pack of game-ready 3D props), Recipes, Moonlight Shift (a night shift for idle GPUs), Daily Slice, Pie Radio, Taste Test, Library Brain, Share Slices, Oven Window, Interpreter |
| **Library** | Everything you made in one place: search by description, tags, collections, favourites, downloads, compare grids, clean-up |
| **Agents** | Projects where AI agents work inside a sandbox: plan mode, approvals, undo, fleets of agents, schedules, webhooks, and chat apps (Telegram, Discord, Slack, Matrix) |
| **Render** | Put the GPUs to work on 3D: send a `.blend` or a Blender Python script, and Cycles renders it on one, two or three GPUs at once (a still in strips, an animation by frames), joined into a picture or a video. Agents get a `render_scene` tool, so they can build and render scenes themselves. Sandboxed, and the GPU of the chat model is left alone |
| **MCP for agents** | Claude Code, Codex, Antigravity, Cursor and any MCP client connect with one key and use every studio, the library, the pool and the rest of the API as tools that explain themselves ([MCP.md](docs/MCP.md)) |
| **API** | OpenAI (`/v1/chat/completions`, `/v1/responses`, `/v1/embeddings` ...) and Anthropic (`/v1/messages`) dialects, plus every studio: one key, scopes, limits, quotas, an API explorer |
| **GPU pool** | One scheduler owns every GPU: each model has a home card, idle cards are lent out and taken back, big models span cards, video runs on a pair, and a queue with fair turns between people |
| **Monitor** | GPUs, power and cost, heat, token rates, queues, alerts and a watchdog that tells you when something is wrong |
| **Desktop app** | Windows, macOS and Linux, downloaded from your own server: agents that work on your computer, an SSH host or a server project |
| **Installer** | A guided wizard: scans the hardware, picks models that fit, writes the config, starts the service and checks it. LAN first; public through Cloudflare Tunnel, Tailscale or your own proxy when you want |

## A look around

| | |
|---|---|
| ![Monitor](docs/screenshots/monitor.jpg) | ![Chat](docs/screenshots/chat-models.jpg) |
| **Monitor**: every GPU, queue, token and watt, live | **Chat**: pick any local model; it loads when you ask |
| ![Images studio](docs/screenshots/studio-images.jpg) | ![Video studio](docs/screenshots/studio-video.jpg) |
| **Images studio** | **Video studio**, with Recast |
| ![Showrunner](docs/screenshots/showrunner.jpg) | ![Library](docs/screenshots/library.jpg) |
| **Showrunner**: a storyboard that becomes a film | **Library**: everything you made |

More screenshots: [docs/screenshots](docs/screenshots).

## Watch it work

Each video is under a minute, narrated, with a worked example. Click a picture to play it.

| | | |
|---|---|---|
| [![Showrunner](apps/web/public/explainers/showrunner.jpg)](apps/web/public/explainers/showrunner.mp4) | [![Cast](apps/web/public/explainers/cast.jpg)](apps/web/public/explainers/cast.mp4) | [![Recast](apps/web/public/explainers/recast.jpg)](apps/web/public/explainers/recast.mp4) |
| **Showrunner**: a premise becomes a narrated short film | **Cast**: a character with a look and a voice, used in every studio | **Recast**: the same video with a different person |
| [![Foley](apps/web/public/explainers/foley.jpg)](apps/web/public/explainers/foley.mp4) | [![Lyric Video](apps/web/public/explainers/lyric-video.jpg)](apps/web/public/explainers/lyric-video.mp4) | [![Prop Shop](apps/web/public/explainers/prop-shop.jpg)](apps/web/public/explainers/prop-shop.mp4) |
| **Foley**: sound for a silent clip | **Lyric Video**: karaoke, visualiser or music video | **Prop Shop**: a pack of 3D props from a sentence |
| [![Recipes](apps/web/public/explainers/recipes.jpg)](apps/web/public/explainers/recipes.mp4) | [![Moonlight Shift](apps/web/public/explainers/moonlight-shift.jpg)](apps/web/public/explainers/moonlight-shift.mp4) | [![Daily Slice](apps/web/public/explainers/daily-slice.jpg)](apps/web/public/explainers/daily-slice.mp4) |
| **Recipes**: chain the studios into one click | **Moonlight Shift**: idle GPUs work through your wish list at night | **Daily Slice**: a morning briefing |
| [![Pie Radio](apps/web/public/explainers/pie-radio.jpg)](apps/web/public/explainers/pie-radio.mp4) | [![Taste Test](apps/web/public/explainers/taste-test.jpg)](apps/web/public/explainers/taste-test.mp4) | [![Library Brain](apps/web/public/explainers/library-brain.jpg)](apps/web/public/explainers/library-brain.mp4) |
| **Pie Radio**: stations from your own songs | **Taste Test**: blind comparisons between models | **Library Brain**: find anything by describing it |
| [![Share Slices](apps/web/public/explainers/share-slices.jpg)](apps/web/public/explainers/share-slices.mp4) | [![Oven Window](apps/web/public/explainers/oven-window.jpg)](apps/web/public/explainers/oven-window.mp4) | [![Interpreter](apps/web/public/explainers/interpreter.jpg)](apps/web/public/explainers/interpreter.mp4) |
| **Share Slices**: read-only links with expiry | **Oven Window**: a wall view of what the GPUs are making | **Interpreter**: your avatar speaks another language |
| [![Render](apps/web/public/explainers/render.jpg)](apps/web/public/explainers/render.mp4) | | |
| **Render**: a Blender scene on up to three GPUs at once | | |

Videos for every other page (Monitor, Chat, each studio, Library, Agents, Models, Settings ...) are in the
[guided tour](docs/TOUR.md).

## Quick start

```sh
git clone https://github.com/kingrebelf/MoonPie.git && cd MoonPie
./install.sh --dry-run        # look at the machine and say what it would install; change nothing
./install.sh                  # installs what is missing, builds, then the guided wizard
```

You do not need to install Node.js or llama.cpp first. `install.sh` asks, then installs them for your user without
root: the official Node.js 22 from nodejs.org, and llama.cpp built with CUDA when there is an NVIDIA GPU and the CUDA
toolkit (the official prebuilt binary otherwise). Each download is pinned and checked against its sha256. On Ubuntu
and Debian it also offers to install the missing system packages (git, build tools, bubblewrap, ffmpeg and, on
Ubuntu 24.04 with a GPU, the CUDA toolkit) with `sudo apt-get`; it asks before it runs sudo.

Models are big and are read whole on every load, so the wizard asks which drive they go on: it lists the
drives with their type and free space, tests the read speed of the one you pick, and warns when the models you
choose will not fit or the drive is slow.

Then open `http://<this machine>:7700` in a browser. The wizard ends with your owner account, a first API key and a
smoke test. Any OpenAI or Anthropic SDK works with `base_url = http://<this machine>:7700/v1` and that key:

```sh
curl http://127.0.0.1:7700/v1/chat/completions \
  -H "Authorization: Bearer $MOONPIE_KEY" -H 'Content-Type: application/json' \
  -d '{"model": "default", "messages": [{"role": "user", "content": "Hello"}]}'
```

**[docs/INSTALL.md](docs/INSTALL.md) is the full install guide**: requirements, the wizard step by step, the
network, going public safely, the desktop app, unattended and manual installs, and troubleshooting. Rather have an
AI coding assistant do the setup? Run `apps/server/bin/moonpie-server setup-brief` and give its output, with
[docs/AI-SETUP-BRIEF.md](docs/AI-SETUP-BRIEF.md), to Claude or another agent (no secrets are in it).

A copy you clone has no one else's settings, keys, host names or tunnels: the wizard sets up yours.

## Requirements

- **Server:** Linux x86_64 with systemd (Ubuntu 22.04 / 24.04, Debian 12 tested). Node.js 22.5 or newer and
  llama.cpp are installed by `install.sh` when missing; Python 3.12 for the model workers comes with the
  environments the installer builds.
- **GPU:** an NVIDIA card for anything but a slow CPU-only LLM. 24 GB runs the default language model comfortably.
  The full set of studios was built on four 32 GB Tesla V100s; each model's needs are in
  [docs/MODELS.md](docs/MODELS.md), and `installer/bin/moonpie-setup catalog --gpus 24,24` tells you what fits a
  given machine.
- **Disk:** about 17 GB for the default language model, about 150 GB for every studio, more for big models.
- **Desktop app:** Windows 10/11, macOS 12+ (Apple silicon and Intel) or Linux.

The models are not part of this repository: the installer downloads each one from its publisher under its own
licence, and some do not allow commercial use. Read [docs/MODELS.md](docs/MODELS.md) before you ship something made
with them.

## How it fits together

```mermaid
flowchart LR
  subgraph clients [Clients]
    web[Web app]
    desk[Desktop app]
    sdk[OpenAI / Anthropic SDKs]
  end
  tunnel[cloudflared, Tailscale or a reverse proxy]
  subgraph server [moonpie-server · Node 22]
    auth[Accounts · API keys · limits]
    queue[Fair queue per model]
    pool[GPU pool]
    jobs[Job system and workflows]
    agents[Agents in a bubblewrap sandbox]
    monitor[Monitor · alerts · watchdog]
    db[(SQLite)]
  end
  subgraph children [Child processes · loopback only]
    llama[llama-server × N]
    workers[Python workers<br/>image · 3D · sound · music · video · avatar · voice]
  end
  gpus[(GPUs)]
  web & desk & sdk --> tunnel --> auth
  auth --> queue --> pool
  pool --> llama & workers --> gpus
  auth --> jobs --> queue
  auth --> agents
  monitor --> db
```

One Node process (`moonpie-server`) owns the API, the web app, the queue and the GPU pool. Models run as child
processes on loopback only: `llama-server` for language models and one Python worker per studio. The design is in
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md); how the GPUs are shared is in [docs/GPU-POOL.md](docs/GPU-POOL.md).

## Documentation

| | |
|---|---|
| [INSTALL](docs/INSTALL.md) | Start here: requirements, the wizard, LAN first, going public, the desktop app, unattended and manual install, troubleshooting |
| [TOUR](docs/TOUR.md) | The guided tour: every page and workflow, with its explainer video and a screenshot |
| [NETWORK](docs/NETWORK.md) | LAN, Cloudflare Tunnel, Tailscale, your own Caddy or nginx with Let's Encrypt, DNS, and the checks |
| [AI-SETUP-BRIEF](docs/AI-SETUP-BRIEF.md) | For an AI coding agent taking an install online: each way step by step, verification, rollback |
| [MODELS](docs/MODELS.md) | The model catalogue with licences, sizes and requirements |
| [CONFIGURATION](docs/CONFIGURATION.md) | Every config key, generated from the schema |
| [API](docs/API.md) | Every route, with curl and SDK examples |
| [MCP](docs/MCP.md) | Connect Claude Code, Codex, Antigravity, Cursor and other agents: every tool, one key |
| [OPERATIONS](docs/OPERATIONS.md) | Start and stop, logs, backup and restore, upgrades, the monitor, alerts, common failures |
| [SECURITY](docs/SECURITY.md) | Threat model, sign-in, keys, the sandbox, a hardening checklist |
| [GPU-POOL](docs/GPU-POOL.md) | How scheduling works, with worked scenarios and tunables |
| [AGENTS](docs/AGENTS.md) | Server projects, sessions, fleets, permission modes, memory, skills, MCP |
| [CHANNELS](docs/CHANNELS.md) | Text your agents from Telegram, Discord, Slack or Matrix |
| [ACCOUNTS](docs/ACCOUNTS.md) | Users, roles, who goes first on the GPUs, per-account limits |
| [DESKTOP](docs/DESKTOP.md) | The desktop app: install, first start, updates, building and releasing |
| [THEMES](docs/THEMES.md) | Modes and palettes, and building your own |
| [DEVELOPMENT](docs/DEVELOPMENT.md) | Repository layout, building, testing, the release gate, adding a worker |

Each studio and workflow has its own guide in [docs/](docs) (for example [SHOWRUNNER](docs/SHOWRUNNER.md),
[RECAST](docs/RECAST.md), [RENDER](docs/RENDER.md), [VOICE-STUDIO](docs/VOICE-STUDIO.md), [LIBRARY](docs/LIBRARY.md)).

## Status

Moon-Pie has run a real four-GPU server in daily use since November 2026. Every part has automated tests that run
without a GPU (fake model servers and workers, a simulated four-GPU machine), and `scripts/release-check.sh` builds,
type-checks and runs all of them (about 30 minutes; it is green for this release):

| Suite | Tests |
|---|---|
| Server | 2,255 |
| Agent engine | 965 |
| Web app | 1,043 |
| Design system | 718 |
| Desktop app | 770 |
| Installer | 133 |
| Workers | 114 |

What has not been proven: the desktop app on a real Windows PC or Mac (only the Linux build was run), the newest
workflows on hardware other than the V100 server they were built on, and video on four GPUs at once (see
[docs/RECAST.md](docs/RECAST.md); it is off by default). Desktop builds are not code-signed yet, so Windows
SmartScreen and macOS Gatekeeper ask once ([docs/CODE-SIGNING.md](docs/CODE-SIGNING.md)). Known problems are listed in
[docs/OPERATIONS.md](docs/OPERATIONS.md#known-problems).

## Licence

MIT ([LICENSE](LICENSE)). The models are not part of this repository and keep their own licences
([docs/MODELS.md](docs/MODELS.md)).

Security reports: [SECURITY.md](SECURITY.md). Contributions: [CONTRIBUTING.md](CONTRIBUTING.md).

## Code signing policy

Windows release builds are to be signed through SignPath: free code signing provided by
[SignPath.io](https://signpath.io), certificate by [SignPath Foundation](https://signpath.org). Who may sign, what is
signed, the privacy statement and how to check a download: [docs/CODE-SIGNING.md](docs/CODE-SIGNING.md).

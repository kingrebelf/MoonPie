# A guided tour of Moon-Pie

Every page of the app and every workflow has a short narrated video, under a minute, with a worked example. In the
app, press **How it works** in the page header (on Chat it is under the greeting; on the Workflows page each card
has its own). Here they all are in one place. Click a picture to play the video.

The videos are made from code, not screen recordings: each one is an animated scene built from screenshots of the
app with demo data, narrated by Moon-Pie's own Kokoro voice. Their sources are in [explainers/](explainers), and
[scripts/explainer/README.md](../scripts/explainer/README.md) shows how to make a new one.

## Your first five minutes

1. **Install** with `./install.sh` ([INSTALL.md](INSTALL.md)) and open `http://<this machine>:7700`.
2. **Chat**: open Chat, pick a model, ask something. The model loads on your first message.
3. **Make something**: open Studio, Images, type a prompt, press Create.
4. **Find it again**: everything you make lands in the Library.
5. **Go bigger**: the Workflows page chains the studios together; start with Showrunner or Recipes.

## Run

| | |
|---|---|
| [![Monitor](../apps/web/public/explainers/app-monitor.jpg)](../apps/web/public/explainers/app-monitor.mp4) | **Monitor.** Every GPU, queue, token and watt on the machine, live: what each card is doing, power and cost, heat, the language model's speed, and alerts. ![Monitor](screenshots/monitor.jpg) |
| [![Incidents](../apps/web/public/explainers/app-incidents.jpg)](../apps/web/public/explainers/app-incidents.mp4) | **Incidents.** The watchdog's health checks and the alerts they raise, mutes, and where notifications go (email, webhook, phone, chat, desktop). Guide: [WATCHDOG.md](WATCHDOG.md) |
| [![Job queue](../apps/web/public/explainers/app-queue.jpg)](../apps/web/public/explainers/app-queue.mp4) | **Job queue** (owners). What is waiting and running on each model, priorities, move to the front, cancel. Guide: [ADMIN-QUEUE.md](ADMIN-QUEUE.md) |
| [![Chat](../apps/web/public/explainers/app-chat.jpg)](../apps/web/public/explainers/app-chat.mp4) | **Chat.** Your local language models with pictures and files, web and media tools, thinking on or off, incognito, a context meter and a side panel with what the chat used and made. ![Chat](screenshots/chat.jpg) |
| [![Memory](../apps/web/public/explainers/app-memory.jpg)](../apps/web/public/explainers/app-memory.mp4) | **Memory.** What Moon-Pie remembers about you, how to edit or forget it, and importing memories from other assistants. Guide: [MEMORY-IMPORT-EXPORT.md](MEMORY-IMPORT-EXPORT.md) |
| [![Agents](../apps/web/public/explainers/app-agents.jpg)](../apps/web/public/explainers/app-agents.mp4) | **Agents.** Projects where an agent works on a task inside a sandbox: plan mode, approvals, the files it made, undo. ![Agents](screenshots/agents.jpg) Guide: [AGENTS.md](AGENTS.md) |
| [![Fleets](../apps/web/public/explainers/app-fleets.jpg)](../apps/web/public/explainers/app-fleets.mp4) | **Fleet board.** Many agents at once, and swarms. |
| [![Schedules](../apps/web/public/explainers/app-schedules.jpg)](../apps/web/public/explainers/app-schedules.mp4) | **Schedules.** Agents and tasks at set times, with webhooks and chat apps as triggers. Guide: [SCHEDULES.md](SCHEDULES.md) |

## Create

| | |
|---|---|
| [![Images](../apps/web/public/explainers/app-studio-images.jpg)](../apps/web/public/explainers/app-studio-images.mp4) | **Images studio** (FLUX.2 Klein): prompts, reference pictures, variations, cut-outs and the editor, then send a picture on to video, 3D or the avatar. ![Images](screenshots/studio-images.jpg) Guide: [IMAGE-EDITOR.md](IMAGE-EDITOR.md) |
| [![3D](../apps/web/public/explainers/app-studio-3d.jpg)](../apps/web/public/explainers/app-studio-3d.mp4) | **3D studio** (TRELLIS.2): a model from a picture, side and back views first for a better one, the workbench and exports. ![3D](screenshots/studio-3d.jpg) Guides: [3D-WORKBENCH.md](3D-WORKBENCH.md), [MULTIVIEW-3D.md](MULTIVIEW-3D.md) |
| [![Sound](../apps/web/public/explainers/app-studio-sound.jpg)](../apps/web/public/explainers/app-studio-sound.mp4) | **Sound studio**: sound effects with MOSS-SoundEffect and Stable Audio 3. |
| [![Music](../apps/web/public/explainers/app-studio-music.jpg)](../apps/web/public/explainers/app-studio-music.mp4) | **Music studio** (ACE-Step, LeVo): songs with lyrics, covers, stems, a voice swap and the mixer. ![Music](screenshots/studio-music.jpg) Guides: [MUSIC.md](MUSIC.md), [MUSIC-MIXER.md](MUSIC-MIXER.md) |
| [![Video](../apps/web/public/explainers/app-studio-video.jpg)](../apps/web/public/explainers/app-studio-video.mp4) | **Video studio** (Wan 2.2 VACE-Fun): text, picture and keyframe video, extend and join clips, and Recast. ![Video](screenshots/studio-video.jpg) Guides: [VIDEO-EXTEND.md](VIDEO-EXTEND.md), [RECAST.md](RECAST.md) |
| [![Avatar](../apps/web/public/explainers/app-studio-avatar.jpg)](../apps/web/public/explainers/app-studio-avatar.mp4) | **Avatar studio**: the live talking avatar, looks, profiles trained from your own footage, talking videos and translation. Guide: [AVATAR-STUDIO.md](AVATAR-STUDIO.md) |
| [![Voice](../apps/web/public/explainers/app-studio-voice.jpg)](../apps/web/public/explainers/app-studio-voice.mp4) | **Voice studio**: voices, clones and blends, emotion, narrations and scripts, transcription. ![Voice](screenshots/studio-voice.jpg) Guide: [VOICE-STUDIO.md](VOICE-STUDIO.md) |
| [![Decisions](../apps/web/public/explainers/app-studio-decisions.jpg)](../apps/web/public/explainers/app-studio-decisions.mp4) | **Decisions studio.** Guide: [DECISIONS-STUDIO.md](DECISIONS-STUDIO.md) |
| [![Train](../apps/web/public/explainers/app-studio-train.jpg)](../apps/web/public/explainers/app-studio-train.mp4) | **Train studio**: LoRAs and the dataset library. Guide: [LORA.md](LORA.md) |
| [![Library](../apps/web/public/explainers/app-library.jpg)](../apps/web/public/explainers/app-library.mp4) | **Library**: everything you made, search, tags, collections, favourites, downloads, compare grids and clean-up. ![Library](screenshots/library.jpg) Guide: [LIBRARY.md](LIBRARY.md) |
| [![Workflows](../apps/web/public/explainers/app-workflows.jpg)](../apps/web/public/explainers/app-workflows.mp4) | **Workflows**: bigger jobs built from the studios, grouped into Make, Automate, Explore and Share. ![Workflows](screenshots/workflows.jpg) |

## Workflows

### Make

| | |
|---|---|
| [![Showrunner](../apps/web/public/explainers/showrunner.jpg)](../apps/web/public/explainers/showrunner.mp4) | **Showrunner**: a premise becomes a storyboard you can edit, then a narrated short film with moving shots, a score and sound on a timeline. ![Showrunner](screenshots/showrunner.jpg) Guide: [SHOWRUNNER.md](SHOWRUNNER.md) |
| [![Cast](../apps/web/public/explainers/cast.jpg)](../apps/web/public/explainers/cast.mp4) | **Cast**: a character made once (a portrait sheet, a voice, a bio) and used in every studio. ![Cast](screenshots/cast.jpg) Guide: [CAST.md](CAST.md) |
| [![Foley](../apps/web/public/explainers/foley.jpg)](../apps/web/public/explainers/foley.mp4) | **Foley**: the vision model watches a silent clip and proposes a cue sheet; the sound engines make the cues and mix them into a new clip. Guide: [FOLEY.md](FOLEY.md) |
| [![Lyric Video](../apps/web/public/explainers/lyric-video.jpg)](../apps/web/public/explainers/lyric-video.mp4) | **Lyric Video**: a song becomes karaoke lyrics, a visualiser or a music video with a scene per section. Guide: [LYRIC-VIDEO.md](LYRIC-VIDEO.md) |
| [![Recast](../apps/web/public/explainers/recast.jpg)](../apps/web/public/explainers/recast.mp4) | **Recast**: the same video with a different person moving the same way, optionally in another voice. Guide: [RECAST.md](RECAST.md) |
| [![Prop Shop](../apps/web/public/explainers/prop-shop.jpg)](../apps/web/public/explainers/prop-shop.mp4) | **Prop Shop**: a sentence becomes concept pictures to approve, then a pack of game-ready 3D models. Guide: [PROP-SHOP.md](PROP-SHOP.md) |
| [![Interpreter](../apps/web/public/explainers/interpreter.jpg)](../apps/web/public/explainers/interpreter.mp4) | **Interpreter**: speak your language and your avatar says it in another, in your voice. Guide: [INTERPRETER.md](INTERPRETER.md) |

### Automate

| | |
|---|---|
| [![Recipes](../apps/web/public/explainers/recipes.jpg)](../apps/web/public/explainers/recipes.mp4) | **Recipes**: "How this was made" on any result becomes a one-click recipe with a blank, run from a schedule, a webhook, a chat or an agent. Guide: [RECIPES.md](RECIPES.md) |
| [![Moonlight Shift](../apps/web/public/explainers/moonlight-shift.jpg)](../apps/web/public/explainers/moonlight-shift.mp4) | **Moonlight Shift**: leave a wish instead of waiting; idle GPUs work through the list at night and the best results wait in the morning. Guide: [MOONLIGHT.md](MOONLIGHT.md) |
| [![Daily Slice](../apps/web/public/explainers/daily-slice.jpg)](../apps/web/public/explainers/daily-slice.mp4) | **Daily Slice**: a short spoken briefing at a set time of what happened while you were away. Guide: [DAILY-SLICE.md](DAILY-SLICE.md) |

### Explore

| | |
|---|---|
| [![Pie Radio](../apps/web/public/explainers/pie-radio.jpg)](../apps/web/public/explainers/pie-radio.mp4) | **Pie Radio**: stations from your own songs with a host voice, and new songs composed in the background. Guide: [PIE-RADIO.md](PIE-RADIO.md) |
| [![Taste Test](../apps/web/public/explainers/taste-test.jpg)](../apps/web/public/explainers/taste-test.mp4) | **Taste Test**: blind A/B comparisons between models and voices, with a leaderboard from your own votes. Guide: [TASTE-TEST.md](TASTE-TEST.md) |
| [![Library Brain](../apps/web/public/explainers/library-brain.jpg)](../apps/web/public/explainers/library-brain.mp4) | **Library Brain**: find anything by describing it; descriptions and tags written in idle moments. Guide: [LIBRARY-BRAIN.md](LIBRARY-BRAIN.md) |
| [![Oven Window](../apps/web/public/explainers/oven-window.jpg)](../apps/web/public/explainers/oven-window.mp4) | **Oven Window**: a full-screen view of what each GPU is making, for a spare screen. ![Oven Window](screenshots/oven.jpg) Guide: [OVEN-WINDOW.md](OVEN-WINDOW.md) |

### Share

| | |
|---|---|
| [![Share Slices](../apps/web/public/explainers/share-slices.jpg)](../apps/web/public/explainers/share-slices.mp4) | **Share Slices**: a read-only link to one result or a collection, with expiry, passcode and revoke. Off until the owner turns it on. Guide: [SHARE-SLICES.md](SHARE-SLICES.md) |

## Manage

| | |
|---|---|
| [![Models](../apps/web/public/explainers/app-models.jpg)](../apps/web/public/explainers/app-models.mp4) | **Models** (owners): find, download and add models, see what fits your GPUs, health checks, editing a model. ![Models](screenshots/models.jpg) Guide: [MODELS.md](MODELS.md) |
| [![API keys](../apps/web/public/explainers/app-keys.jpg)](../apps/web/public/explainers/app-keys.mp4) | **API keys**: making a key, scopes and limits, connecting a client. Guide: [API.md](API.md) |
| [![Logs](../apps/web/public/explainers/app-logs.jpg)](../apps/web/public/explainers/app-logs.mp4) | **Logs** (owners): the server's and workers' logs, followed live and searched. Guide: [OPERATIONS.md](OPERATIONS.md) |
| [![Settings](../apps/web/public/explainers/app-settings.jpg)](../apps/web/public/explainers/app-settings.mp4) | **Settings**: your account and sign-in security, appearance, and for the owner every part of the server, with help on every setting. ![Settings](screenshots/settings.jpg) Guide: [CONFIGURATION.md](CONFIGURATION.md) |

## Help

| | |
|---|---|
| [![API docs](../apps/web/public/explainers/app-api.jpg)](../apps/web/public/explainers/app-api.mp4) | **API docs and API explorer**: every route, try a call with your key, and use Moon-Pie from any OpenAI or Anthropic SDK. Guide: [API.md](API.md) |
| [![Desktop app](../apps/web/public/explainers/app-downloads.jpg)](../apps/web/public/explainers/app-downloads.mp4) | **Desktop app**: download it from your own server, connect it, and run agents on your own computer. Guide: [DESKTOP.md](DESKTOP.md) |

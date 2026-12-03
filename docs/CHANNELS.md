# Channels: talk to your agents from Telegram, Discord, Slack and Matrix

Moon-Pie can run chat bots for you. Write to the bot from your phone ("fix the failing test in site-builder",
"what's running?", "make an image of a red fox"), and the server picks the right agent session, runs it, shows
its progress, asks you for approvals with buttons, and sends the answer (and pictures, sounds, files) back.

Sources: `apps/server/src/channels/` (server), `packages/shared/src/channels.ts` (API shapes, settings, commands),
`apps/web/src/pages/settings/sections/ChannelsSection.tsx` (Settings → Channels). Tests: `apps/server/test/channels/`.

## Contents

- [What is built](#what-is-built)
- [Before you start: security](#before-you-start-security)
- [Telegram setup](#telegram-setup)
- [Discord setup](#discord-setup)
- [Slack setup](#slack-setup)
- [Matrix setup](#matrix-setup)
- [Linking your chat account](#linking-your-chat-account)
- [Using it](#using-it)
- [Commands](#commands)
- [How routing works](#how-routing-works)
- [Approvals, questions, progress and answers](#approvals-questions-progress-and-answers)
- [Notifications and scheduled tasks](#notifications-and-scheduled-tasks)
- [Security model](#security-model)
- [Settings](#settings)
- [HTTP API](#http-api)
- [Troubleshooting](#troubleshooting)
- [Checking a real bot](#checking-a-real-bot)
- [Not built: WhatsApp and Signal](#not-built-whatsapp-and-signal)

## What is built

| Platform | How it connects | Buttons | Files in / out | Notes |
|---|---|---|---|---|
| Telegram | Bot API, long polling (`getUpdates`); optional webhook | Inline keyboards | Photos, voice notes, audio, documents / photos, audio, video, documents | Typing indicator, HTML formatting with escaping, 4096-character splitting, flood-limit waits, slash-command menu |
| Discord | Our own gateway client (identify, heartbeat, resume) + REST | Buttons | Attachments both ways | DMs and allow-listed channels, a thread per session, slash commands, embeds for status |
| Slack | Socket Mode (a WebSocket the server opens) + Web API | Block Kit buttons | Files both ways | Answers in a thread in channels; `/moonpie <command>` slash command |
| Matrix | Client-server API `/sync` loop | None: `/approve`, `/deny` or replies | Media both ways | Unencrypted rooms only |

Every connection is **outbound**. Nothing new is reachable from the internet, except Telegram's optional webhook
route when you turn it on.

Each connector is supervised: it reconnects with backoff (1 s up to 60 s), shows its state, last error and
traffic in Settings → Channels, and appears in the Monitor's services list (kind `channel`) and on the desktop
app's Server screen.

Why not discord.js: it is a dozen packages, caches every guild and member it sees, and brings its own process
model. The bot needs four gateway opcodes, two events and about ten REST routes: a few hundred lines on the `ws`
package the server already uses, tested against a fake gateway.

## Before you start: security

Whoever controls a linked chat account can do what that link allows: run your agents, read their answers, use
your GPUs. So:

- **Turn on two-step verification** on the chat account you link. Telegram: Settings → Privacy and Security →
  Two-Step Verification. Discord: User Settings → My Account → Enable Authenticator App. Slack and Matrix: your
  workspace or homeserver's 2FA.
- Keep connectors on **Owner only** (the default) and links at **auto** or lower (the default).
- Keep the bot token secret. If it leaks, reset it on the platform and paste the new one (Options → Replace the
  token).
- Prefer direct messages. In groups, everything you and the bot write is visible to the group.

## Telegram setup

About two minutes.

1. Open Telegram (phone, desktop or [web.telegram.org](https://web.telegram.org)) and start a chat with
   **@BotFather** (blue tick).
2. Send `/newbot`. Answer the two questions: a display name (`Moon-Pie`) and a username that ends in `bot`
   (`my_moonpie_bot`).
3. BotFather answers with a token like `123456789:AAH…`. Copy it.
4. Optional but recommended: send `/setjoingroups` to BotFather, pick your bot, choose **Disable**, so nobody can
   add your bot to their groups.
5. In Moon-Pie: **Settings → Channels → Add a connector → Telegram**. Paste the token, press **Check token**. The
   server calls Telegram's `getMe` and shows the bot's name (`@my_moonpie_bot`). Press **Save and connect**.
6. The card shows **Connected** within a few seconds. [Link your account](#linking-your-chat-account).

Webhook mode (optional): set `channels.public_base_url` to the https address of this server (for example your
Cloudflare tunnel hostname), then Options → **Webhook**. Telegram then POSTs to
`/api/channels/webhook/telegram/<id>`; the route checks the secret token we gave Telegram
(`X-Telegram-Bot-Api-Secret-Token`) and answers 404 to anything else. Long polling works everywhere and is the
default.

A local [Telegram Bot API server](https://github.com/tdlib/telegram-bot-api) can be used by setting the connector's
`options.api_base` through the API.

## Discord setup

About five minutes.

1. Open the [Discord developer portal](https://discord.com/developers/applications) → **New Application** → name
   it (`Moon-Pie`) → accept → **Create**.
2. Left menu → **Bot**.
   - Under **Privileged Gateway Intents**, turn on **Message Content Intent**. **Save Changes**.
   - Turn **Public Bot** off (only you can add it to servers).
   - **Reset Token** → **Yes, do it!** → copy the token.
3. In Moon-Pie: **Settings → Channels → Add a connector → Discord**. Paste the token, press **Check token**. You
   see the bot's name, a warning if Message Content is still off, and an **invite link** with exactly the
   permissions the bot needs (View Channels, Send Messages, Send Messages in Threads, Create Public Threads,
   Embed Links, Attach Files, Read Message History; scopes `bot` and `applications.commands`).
4. Choose where it answers:
   - **Direct messages only** (default): leave the channel id empty.
   - **A channel too**: in Discord, User Settings → Advanced → **Developer Mode** on; right-click the channel →
     **Copy Channel ID**; paste it into **Channel id**. In that channel the bot answers when you mention it, reply
     to it, or use a slash command, and each new session continues in its own thread.
5. **Save and connect**. Open the invite link, pick your server, **Authorize**. (For DMs only you still need one
   server in common with the bot.)
6. [Link your account](#linking-your-chat-account): DM the bot `/link ABCDE-F2GH7` (your code), or use the `/link`
   slash command.

## Slack setup

1. [api.slack.com/apps](https://api.slack.com/apps) → **Create New App** → **From scratch** → name and workspace.
2. **Socket Mode** → **Enable**. Create an app-level token with the scope `connections:write`. Copy it (`xapp-…`).
3. **OAuth & Permissions** → Bot Token Scopes: `chat:write`, `im:history`, `app_mentions:read`,
   `channels:history`, `files:read`, `files:write`. **Install to Workspace** → copy the **Bot User OAuth Token**
   (`xoxb-…`).
4. **Event Subscriptions** → on; Subscribe to bot events: `message.im`, `app_mention`. **Interactivity &
   Shortcuts** → on (Socket Mode needs no URL). Optional: **Slash Commands** → `/moonpie`. **App Home** → Messages
   Tab on, "Allow users to send Slash commands and messages from the messages tab".
5. Moon-Pie: **Add a connector → Slack**, paste both tokens, **Check token**, **Save and connect**.
6. DM the app `!link ABCDE-F2GH7` (Slack keeps `/` for its own commands; `/moonpie link ABCDE-F2GH7` works too).

## Matrix setup

1. Register an account for the bot on your homeserver (Element: create an account, `@moonpie:example.org`).
2. Get its access token: sign in as the bot in Element → Settings → Help & About → Advanced → Access Token. Keep
   that session (signing it out revokes the token).
3. Moon-Pie: **Add a connector → Matrix**, homeserver `https://matrix.example.org`, the token, **Check token**,
   **Save and connect**.
4. From your own account, start a direct message with the bot. **Turn encryption off** for that room (the bot
   cannot read encrypted rooms). The bot joins direct-message invitations by itself; other rooms only when their
   id is on the connector's allow-list.
5. Send `!link ABCDE-F2GH7`.

## Linking your chat account

A chat account is linked to a Moon-Pie user (or an API key) with a **one-time code**, never by a username.

1. Settings → Channels → **Link your chat account** → **Make a link code**. You get ten letters and digits
   (`ABCDE-F2GH7`; case and the dash do not matter), valid 10 minutes (`channels.link_code_ttl_s`, at most an hour),
   usable once. Five wrong codes from one chat account, or fifty from anyone on that bot, within 15 minutes pause
   linking there; accounts on the bot's `allow.user_ids` list are not held up by other people's wrong codes.
2. In a **direct message** to the bot, send `/link ABCDE-F2GH7` (`!link` on Slack and Matrix).
3. The bot answers "✅ Linked. You act as **owner** with agents, projects, llm (agents up to "auto" mode)".

The link acts as the user who made the code (an admin can make a code for an API key instead:
`POST /api/channels/link-codes {"key_id": "…"}`). It gets the scopes and ceiling of `channels.defaults` unless the
code says otherwise, never more than the credential has. The table **Linked chat accounts** shows each link,
lets you narrow its scopes, change its highest mode, turn notifications off, or **Unlink** it. In the chat,
`/unlink` does the same.

Five wrong codes from one chat account (or 50 on one connector) in 15 minutes block further tries for that
window. A code sent in a group is refused (it would be visible to everyone).

## Using it

Just write. Examples:

- "add a dark mode toggle to the site-builder header" → a new session in *site-builder* ("→ new session …"),
  progress, approvals, the answer.
- "yes, and also the footer" → the same session.
- "back to the database migration" → switches to that session ("→ continuing *Database migration* (project api)").
- "what's running?" → a status card.
- A photo with a caption → the picture goes to the agent with your words.
- A voice note → transcribed by the voice worker (when installed), shown back ("🎤 …"), then handled as text.
- "make an image of a lighthouse at dusk" → a picture, without a session.
- Reply to any of the bot's messages to talk to the session that message belongs to.

## Commands

The same on every platform: Telegram `/x` (the command menu is registered), Discord slash commands, Slack
`!x` or `/moonpie x`, Matrix `!x` or `/x`.

| Command | What it does |
|---|---|
| `/help` | What the bot can do, the current session, the commands |
| `/link <code>` | Link this chat account (direct messages only) |
| `/new [project] [prompt]` | New session; the leading words that name a project pick it, the rest is the first message |
| `/sessions` | Your 10 most recent sessions, numbered, with buttons |
| `/switch <name\|number>` | Make another session current (a number from `/sessions`, part of a title, or an id) |
| `/status` | Running agents (yours and the server's), waiting and needing approval, the LLM queue, GPUs and residents, waiting generators |
| `/stop` | Interrupt the current session |
| `/approve` | Allow the oldest waiting tool call |
| `/deny [reason]` | Refuse it; the reason goes to the agent |
| `/mode ask\|auto` | Permission mode of the current session and of new sessions in this chat (never above the link's ceiling) |
| `/model [id]` | List models, or pick one for new sessions in this chat (`/model default` resets) |
| `/projects` | Your projects |
| `/schedules [pause\|resume\|run <n>]` | Scheduled tasks: list, pause, resume, run now (when the schedules module is installed) |
| `/image <prompt>`, `/sound <prompt>`, `/video <prompt>`, `/say <text>` | Media shortcuts (needs the generators and the scope: `images`, `sound`, `video`, `voice`) |
| `/bake [recipe] [the blank]` | Run one of your [recipes](RECIPES.md) and get what it made; no recipe: the list |
| `/wish [what you want]` | Leave a wish for tonight's [Moonlight Shift](MOONLIGHT.md); no text: the list |
| `/notify on\|off` | Notifications in this chat |
| `/whoami` | What this chat account is linked to and may do |
| `/unlink` | Remove the link |

## How routing works

Each chat keeps a **current session**. For a message that is not a command:

1. **A reply** to one of the bot's messages goes to the session of that message. No model involved.
2. **An open question** of an agent in this chat (`ask_user` without buttons pressed) takes the message as its
   answer.
3. **Sticky follow-ups**: within `channels.router.sticky_s` (5 minutes) of the last exchange, a message continues the
   current session, unless it asks for something else ("new session", "switch to", "status", …).
4. **The router**: a small step with the default model (or `channels.router.model`), through the gateway as the
   linked identity (queued and accounted like its other traffic; request route `/channels/router`). It sees the
   current session, your recent sessions (title, project, state, last activity, the end of the last answer this
   chat saw) and your projects, can call `list_projects`, `list_sessions`, `list_schedules` and `list_fleets`, and
   must call `route` once with one of: `continue`, `switch` (a session id), `new` (a project id and a title),
   `ask_project` (buttons with the candidate projects), `status`, `answer` (greetings only), `oneoff` (a media
   request). Its decision is checked: a session or project the identity cannot see is refused.
5. **Plain rules** when the router is off, fails, times out (`channels.router.timeout_s`) or answers nonsense:
   "status?"-like questions → status; a current session → continue; no project → a new project "Chat"; one
   project → new session there; a project named in the message → that one; otherwise the bot asks which project.

Switches are announced ("→ continuing **Website redesign** (project *site-builder*)"), new sessions too.

## Approvals, questions, progress and answers

- **Progress**: one status message, edited with the current step ("🔧 npm test", "⏳ In the model queue (#2)",
  "🧩 Sub-agent: …") at most every `channels.relay.edit_interval_ms`, and "typing…" while the agent works. At the
  end it becomes "✅ Done · 3 turns · 12.4k tokens".
- **Approvals**: a tool call that needs permission arrives as "🔐 Approval needed" with **Allow**, **Always
  (session)** and **Deny** buttons. A press resolves the server-side permission request (the same as the web UI's
  buttons); only the linked person the prompt was for can press it. `/approve` and `/deny [reason]` work too.
  An approval answered elsewhere (web UI) is marked "answered elsewhere".
- **Questions** (`ask_user`): the options as buttons; or just write the answer.
- **Answers**: as messages, split at the platform's limit without breaking code blocks; longer than
  `channels.relay.answer_as_file_chars` → a short excerpt plus `answer.md`.
- **Media**: pictures as photos, sounds and speech as audio, videos as video (up to 24 MiB; larger ones stay in the
  library and the bot says so). Long jobs (video) are posted when ready.

## Notifications and scheduled tasks

Links have notifications on by default (`/notify off` to stop). They are sent to the direct-message chat of the
link.

- `POST /api/channels/notify` `{title?, text, level?: info|success|failure}` (scope `agents`) messages every chat
  linked to the caller's own user or key. Handy from scripts: `curl -H "Authorization: Bearer $KEY" …`.
- In process, any module can call `channelHooks(ctx).notify(owner, {title, text, level, files})` from
  `apps/server/src/channels/hooks.ts` (`owner` = `user:<id>` or `key:<id>`); it resolves to the number of chats
  reached, so the schedules module can record `sent` or `skipped: no linked chat` for a run. That module is the one
  to call it when a run finishes and its `notify` asks for it.
- Sessions started from a chat post their answer there when they finish, however long they take.
- **Agents** can message you themselves with the `notify_me` tool (server sessions in process, the desktop app
  through the route above), at most 10 messages per session, its sub-agents included. A session on an API key with
  no linked chat sends to the chats of the user who created the key, unless `channels.notify_key_creator` is off.
  See [AGENTS.md](AGENTS.md#notifications-and-schedules-from-agents).
- The desktop app's **local schedules** forward their results through the same route (Settings → Notifications →
  "Chat apps" in the app).

## Security model

| Threat | Control | Test |
|---|---|---|
| A stranger messages the bot | Unlinked senders get one polite refusal per 10 minutes, with no server details, and are audited (`channel.refused`). Nothing else runs | `telegram.test.ts` "refuses strangers" |
| Someone claims to be you by username | Linking needs a one-time 6-digit code from the web UI, stored as a keyed hash, single use, expiring; 5 wrong tries per account / 50 per connector per 15 min; codes refused in groups | "links with a one-time code" |
| A linked account of someone you did not mean | Per connector allow-lists of user ids, chats/channels and guilds; **owner only** (default) refuses links made by non-owners | "allow-lists platform users and enforces owner-only links" |
| A chat account doing too much | Each link has explicit scopes (never `admin` or `keys:manage`), a mode ceiling (`auto` by default; `bypass` only with `channels.allow_bypass` and an admin) and a message rate; a session made in the web UI in `bypass` is lowered when driven from chat; the agents' own caps (`agents.sessions.max_mode`) still apply | "/sessions, /switch, /new, /mode …", "rate-limits each identity" |
| Someone else in a group pressing your Approve button | Buttons resolve only for the identity they were sent to | covered by the action check in `service.ts` |
| Prompt injection through chat messages | Messages are ordinary user prompts: the permission engine and the sandbox apply exactly as in the web UI. The router only chooses a session; it runs nothing | `sessions` tests of the agents module |
| Bot token leaks | Tokens sealed with the master key in the database (`channel_connectors.token_sealed`), never returned (`token_set: true`), scrubbed from errors and logs, not in the audit log | "keeps tokens out of logs, the API and the audit log", "stores it sealed" |
| Fake webhook calls | Webhook mode only; the route checks Telegram's secret token header in constant time, 404 otherwise | "webhook mode" |
| A disabled user or revoked key keeps chatting | The credential is looked up on every message | `principalFor` |
| Mass mentions / markup injection | Telegram HTML and Slack mrkdwn escaped; Discord `allowed_mentions: {parse: []}`; links only for http(s) | `unit.test.ts` formatting |
| Attachment downloads as SSRF | Discord attachments through the guarded fetch (public addresses only); Slack files only from Slack hosts; size capped (`channels.media.max_download_mb`) | `discord.test.ts` attachments |

Everything is audited: `channel.connector.*`, `channel.verify`, `channel.link_code`, `channel.link`,
`channel.link_failed`, `channel.unlink`, `channel.identity.update`, `channel.refused`, `channel.command` (the
command name, not its text), `channel.media`, `channel.notify`, and the agents' own `session.create`,
`session.permission` with `via: "channel"`.

Residual risks: chat platforms see your messages and the answers; a taken-over chat account acts as you within its
link's caps; Matrix rooms must be unencrypted.

## Settings

`config.channels` (Settings → Channels → Settings; every field has help in the settings search):

```jsonc
"channels": {
  "enabled": true,
  "link_code_ttl_s": 600,
  "allow_bypass": false,
  "defaults": { "scopes": ["agents", "projects", "llm"], "max_mode": "auto", "messages_per_minute": 20 },
  "router": { "enabled": true, "model": null, "timeout_s": 20, "sticky_s": 300, "max_steps": 3 },
  "relay": { "edit_interval_ms": 1500, "answer_as_file_chars": 8000, "typing": true },
  "media": { "max_download_mb": 20, "transcribe_voice": true },
  "public_base_url": ""            // only for Telegram webhook mode
}
```

Connectors, links and chat state live in the database (`channel_*` tables, created by the module).

## HTTP API

On `full` listeners. Shapes: `packages/shared/src/channels.ts`.

| Route | Auth | |
|---|---|---|
| `GET /api/channels` | `agents` | Connectors (options and allow-lists for admins only), your links (admins: all), commands, defaults |
| `POST /api/channels/verify` | `admin` | `{platform, token, app_token?, options}` → `{ok, bot, invite_url, warnings, error}` |
| `POST /api/channels/connectors` | `admin` | `{platform, name, token, app_token?, owner_only?, options?, allow?, skip_verify?}` → 201 connector (checked with the platform first) |
| `PATCH /api/channels/connectors/{id}` | `admin` | name, enabled, owner_only, options, allow, token (replaced and re-checked) |
| `DELETE /api/channels/connectors/{id}` | `admin` | Also removes its links |
| `POST /api/channels/connectors/{id}/restart`, `…/test` | `admin` | Test: `{identity_id?, text?}` → `{sent, problems}` |
| `POST /api/channels/link-codes` | `agents` | `{connector_id?, key_id? (admin), scopes?, max_mode?}` → 201 `{code, expires_at, command}` |
| `GET /api/channels/identities`, `PATCH`/`DELETE …/{id}` | `agents` | Your own (narrow only) or any (admin) |
| `POST /api/channels/notify` | `agents` | Message your linked chats |
| `POST /api/channels/webhook/telegram/{id}` | public + secret header | Telegram webhook mode only |

## Troubleshooting

| You see | Do |
|---|---|
| Telegram card **Failed**: "refused the bot token" | The token was revoked (BotFather `/revoke`) or mistyped. Options → Replace the token |
| Telegram **Reconnecting**: "another program is reading this bot's updates (409)" | Only one program may poll a bot. Stop the other one (or give Moon-Pie its own bot) |
| Discord **Failed**: "Message Content intent (4014)" | Portal → Bot → Message Content Intent on → Save → Restart the connector |
| Discord bot is online but silent in a channel | Is the channel id on the allow-list? Mention it (`@Moon-Pie …`), or turn off "answer only when addressed" |
| The bot says "private assistant" to you | Your account is not linked, or not on the allow-list, or the connector is owner only and you are not an owner. Make a new code and `/link` it |
| "Slow down a little" | The link's message rate; raise it in Linked chat accounts if you need to |
| "I cannot listen to voice notes here" | The voice worker is not installed; type instead |
| Voice note understood badly | It is Whisper on the voice worker; speak closer, or type |
| Messages arrive late in Telegram | Long polling is near-instant; check the card's last error and the server log (`chat connector problem`) |
| Matrix bot never answers | The room is encrypted. Make an unencrypted DM |

The server log names problems as `chat connector problem` with the connector id and a message (tokens scrubbed).

## Checking a real bot

The automated tests use fake Telegram, Discord, Slack and Matrix servers and never contact the real platforms.
With a real token:

1. Add the connector in the web UI: **Check token** must show your bot's name (this is the real `getMe` /
   `users/@me` call).
2. After saving, the card must say **Connected** within 10 seconds.
3. Make a link code and `/link` it in a DM; the bot answers "Linked".
4. Press **Test message** on the card: the message arrives in your DM.
5. Send `/status`, then "say hello in one word": you should see the "→ new session" line, the status message
   being edited, then the answer.
6. In `ask` mode (`/mode ask`), ask it to create a file: an Approval needed message with buttons arrives; press
   Allow and the file appears in the project (web UI → Agents).

## Not built: WhatsApp and Signal

In Settings → Channels, the picker for a new connector shows WhatsApp and Signal greyed out with a "Not built" badge and the
reason, so nobody goes looking for them.

- **WhatsApp**: the WhatsApp Business Cloud API delivers messages only to a public https webhook, needs a Meta
  business account, a verified phone number and approved message templates for anything the bot sends first, and
  charges per conversation. That breaks the "nothing exposed" rule and is heavy to set up for one owner.
  Unofficial WhatsApp Web libraries violate the terms and get numbers banned. Not built.
- **Signal**: there is no bot API. The usual route is `signal-cli` (Java) registered to a separate phone number,
  driven over its JSON-RPC daemon. Possible later as a connector that talks to a local `signal-cli` daemon;
  not built now because it needs a second phone number and a Java service to supervise.

Adding a platform: implement `Connector` (`apps/server/src/channels/connector.ts`: `verify`, `run`, `send`,
`edit`, `sendFile`, `typing`, optionally `openThread`), add it to the factory in `channels/index.ts` and to
`CHANNEL_PLATFORMS`; everything else (linking, routing, commands, approvals, relay) is shared.

# Chat history on the server

The web chat (`/chat`) saves your conversations on the Moon-Pie server, so they follow you to any browser you sign
in on. Each person has their own history: nobody else can read it, the owner and other admins included, and it is
deleted with the account.

The browser keeps a working copy too. You can keep chatting while the server is out of reach; your changes wait in
the browser and are sent as soon as it is back.

## What you see

- **The status at the bottom of the chat list.** A cloud icon and *Saved on the server* when all is in step; a
  spinning arrow while saving; *Offline · kept in this browser* (with how many changes are waiting) when the server
  cannot be reached; a warning sign when something went wrong. Hover for details (when it last synced, how much
  space you use). Click it to sync now.
- **"Keep your chats on the server?"** The first time you open the chat with chats that are only in this browser
  (made before this feature, or imported), a card at the top of the list asks once:
  - *Upload N chats* sends them to the server.
  - *Keep on this device* leaves them in this browser only. They show a small drive icon in the list; *Save on the
    server* in a chat's `⋯` menu uploads one later.
  New chats are saved to the server either way.
- **Select and delete several chats.** The tick-list button at the bottom of the list (or *Select several…* in a
  chat's `⋯` menu) turns on select mode: tick chats, or *Select all* (all chats, or all that match your search),
  then *Delete*. *Undo* in the message that follows brings them all back. Deleting removes the chats from the server
  and from your other browsers too.
- **Several chats answer at once.** Send in one chat and go on in another while the first is answered; a pulsing dot
  in the list marks each chat being answered. A tab answers as many chats at once as the server has chat slots on its
  loaded models (2 while that is not known, 6 at most); past that the message box says to stop one or wait. Each chat
  has at most one answer in flight.

## Incognito chats are never stored

An incognito chat (`New incognito chat`) is never sent to the server's chat history: the web app leaves it out of
every sync, and the server refuses any conversation marked incognito and any history request that carries an
incognito session. See [INCOGNITO.md](INCOGNITO.md).

## How syncing works

- Each change is sent about 1.5 seconds after the last edit. The chat also checks the server for changes made in
  other browsers when it opens, every minute while it is on screen, when the tab comes back into view, and when the
  network comes back.
- Every stored conversation has a revision number that goes up on every write. A browser that has seen a lower
  revision fetches the conversation again, so a rename or a pin on one device shows on the others.
- When two browsers changed the same conversation, the one with the later change time wins; the other takes the
  server's copy.
- A deletion is remembered on the server for 90 days, so a browser that was away for a while drops its copy too.
- Attachments: a conversation is stored with its attachments up to 8 MB of JSON. A larger one is stored without the
  largest attachment payloads (their names and sizes stay); the browser that has them keeps them.
- Limits per person: 5000 conversations and 256 MB in total. A chat over a limit stays in that browser, and the
  status says why.
- Several people sharing one browser: chats another user saved from it are never offered to you or uploaded as
  yours, and they are hidden from your chat list and from *Export all*.

What the browser remembers about syncing is kept in `localStorage` under `moonpie.chat.sync.<user id>`: which chats
are device-only, which changes are waiting, and the last revision seen of each chat.

## API

Session only (the web UI's sign-in; API keys are refused with 403), on the owner UI listener (`full` profile). The
role must be allowed to chat (`llm`): viewers get 403. Every route acts on the signed-in user's own history only.

| Method | Path | Answer |
|---|---|---|
| GET | `/api/chat/conversations` | `{"conversations": [summary...], "usage": {bytes, count, max_bytes, max_count}}`, newest first. A summary is `{id, title, pinned, created_at, updated_at, messages, bytes, deleted, rev}`; `deleted: true` rows are remembered deletions |
| GET | `/api/chat/conversations/{id}` | `{"conversation": {...}, "summary": {...}}`. 404 for an unknown or deleted id |
| PUT | `/api/chat/conversations/{id}` | Body `{"conversation": {id, title, createdAt, updatedAt, messages, ...}, "force"?: true}`: stores the web chat's conversation JSON. `conversation.id` must match the path. **409 `conflict`** (with the stored `summary`) when the stored copy, or its deletion, is newer, unless `force`. 400 for a conversation with `incognito` set or a request with `X-MoonPie-Incognito`. 413 over 8 MB, or `quota_exceeded` over the per-person limits |
| DELETE | `/api/chat/conversations/{id}` | `{"deleted": 0 \| 1}`. Leaves a deletion marker for other devices |
| POST | `/api/chat/conversations/delete` | Body `{"ids": [...]}` (1 to 500): delete several at once. `{"deleted": n}` |

Ids are 1 to 80 letters, digits, `_` or `-`. Times in the conversation and the summaries are the browser's epoch
milliseconds.

## Where it lives

- Server: `apps/server/src/chat/history.ts` (routes and store), table `chat_conversations` (database migration 9).
- Shared types and limits: `packages/shared/src/chat-history.ts`.
- Web: `apps/web/src/pages/chat/lib/history-sync.ts` (the sync), `lib/history-api.ts` (the calls),
  `HistorySync.tsx` (status chip and import card), select mode in `ConversationList.tsx`.
- The desktop app does not use the web chat's store, so nothing changes there.

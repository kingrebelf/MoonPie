# Oven Window

`/oven` is a full-screen, living view of what the server is baking, made for a spare monitor, a tablet or the TV.
It only watches: nothing on it can change anything.

Where: **Workflows, Oven Window** explains it and has the button **Open the wall view**; or type `/oven` after the
server's address. API: [API.md, Oven Window](API.md#oven-window).

## What you see

- **One oven per GPU.** Its frame glows warmer as the card heats up (violet when cool, gold, then ember near
  85 °C); the temperature is in its corner.
- **Through the window**: the model that is loaded and the job inside, with a progress ring and what the worker
  says it is doing. A language model shows how many chats it is answering. A model that is loading shows flames
  ("warming up"); an idle one is dimmed ("ready").
- **Trays**: jobs waiting for an oven, in queue order.
- **Shelf**: your newest finished results. When one of your jobs leaves an oven, its result slides onto the shelf.
- **Nothing baking**: the ovens step back and the screen drifts slowly through your favourites.

The line at the top is the time, the watts at the wall (when the monitor has a reading) and a count:
"3 baking, 2 on trays".

No worker sends pictures of a job in progress today, so the window shows a drawn scene for the kind of work (a
skyline for a picture, a cube for 3D, a record for a song). The real picture appears on the shelf when the result
is finished.

## Putting it on a wall

1. Open `/oven` on the screen and sign in.
2. Press **Wall mode** for full screen. The controls and the mouse pointer fade after five seconds and come back
   when you move the mouse. The page asks the browser to keep the screen awake.
3. The whole picture moves by a few pixels over four minutes, so a TV does not burn in. With the app's Motion
   setting on "reduced" (or the device's own setting) nothing moves.

It works on a phone and a tablet too: two ovens a row, then one.

## Who sees what

| Signed in as | Sees |
|---|---|
| You | Your own jobs by name, with progress and messages; your shelf and favourites |
| Anyone | Other people's jobs as "a picture", "a song" with a progress ring: never their names or prompts |
| A **viewer** account | How busy each oven is. No names, no shelf (a viewer has no library) |

**Never shown:** incognito jobs (not in an oven, not on a tray, not counted), and hidden helper jobs.
A language model's oven shows only how many of its slots are busy.

**Names only.** The button on the screen hides every picture on that screen (the shelf shows names instead). An
owner can set it for every screen.

For a screen in a shared room, sign it in with a viewer account: it can read the monitor and nothing else.

## Settings (owner)

Settings, Generators:

| Setting | Default | Meaning |
|---|---|---|
| `generators.oven.enabled` | on | Serve the Oven Window. Off: the page says so and `/api/oven` answers 404 |
| `generators.oven.pictures` | on | Pictures of finished results on the Oven Window. Off: names only, on every screen |
| `generators.oven.show_others` | on | Other accounts' jobs as a kind and a progress. Off: a screen shows only its own account's jobs |

## How it works

The page opens one server-sent stream, `GET /api/oven/events`. The server composes the view for the signed-in
account from the pool's snapshot, the monitor's GPU readings and the job list, and sends it again whenever the
pool's event stream or a job reports a change. The page does not poll the pool. If the stream drops, the screen
keeps what it shows and reconnects after 1, 2, 4 ... 30 seconds.

It costs no GPU time.

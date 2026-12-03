# Daily Slice

Daily Slice is a short briefing about your own Moon-Pie server. At a time you choose, a host reads what happened
while you were away, and the briefing is sent to your linked chats as a voice note with the same content as a few
lines of text. Every briefing also stays on its page, **Workflows → Daily Slice** (`/workflows/daily-slice`), where
you can play it again.

Any signed-in user can have one. What it may contain follows your account's scopes.

## Setting it up

1. Open **Workflows → Daily Slice** and choose the **time**, the **days** and, if you want, a time zone (empty means
   the server's).
2. Choose **what it covers** (see below) and the format: **Voice note**, **Video** or **Text only**.
3. Pick the host's name and voice.
4. Turn it **On**. The page shows when the next briefing is due.

To get it on your phone, link a chat under **Settings → Channels** (Telegram, Discord, Slack or Matrix) with
notifications on. Without a linked chat the briefing is still made and waits on the page. **Email me the text too**
sends the lines by email when outgoing mail is set up and your address is verified.

**If it went out now** on the page shows the rundown for the period since the last briefing. **Make one now** makes
a briefing for the page only; **Make and send** also sends it.

## What it covers

Each section is one line of the rundown and a sentence or two of the spoken briefing. You can switch each off.

| Section | What it says | Needs |
| --- | --- | --- |
| **Agents** | Your scheduled runs that finished or failed (with the first failure's name and reason) and agent sessions that ended | `agents` |
| **Jobs** | How many of your generation jobs finished, by kind; how many failed; how many are still in the queue | any generator scope |
| **New results** | The newest results in your Library, long jobs (videos, 3D models) first | any generator scope |
| **Server health** | Open incidents, incidents that opened and closed, a restart, and the data disk when it is 85% full or more | `monitor:read` |
| **Today** | Your schedules that will run in the next 24 hours | `agents` |

A briefing covers the time since the previous scheduled one (at most 72 hours; the first one covers a day).

Only your own work is in it: your schedules, sessions and jobs, including jobs made with your API keys. Server health
is the same for everyone who may see it. **Incognito work is never mentioned**: incognito jobs are not stored, and
incognito agent sessions are left out. Helper jobs (thumbnails, the briefing's own recording and video) are left out
too. Headlines and calendar entries are not part of this version.

## How it is made

1. At the set time the server gathers the facts above for you and writes the rundown lines.
2. With `daily_slice.use_llm` on and the `llm` scope, the default language model words the spoken script from those
   lines and is told to use nothing else. Otherwise, or when the model does not answer, the script is the lines with
   a greeting and a sign-off. It is cut at `daily_slice.max_words` (250, under two minutes).
3. The voice model speaks it. The recording is a hidden job, so it does not appear in your Voice library; it is kept
   with the briefing and deleted with it.
4. The message goes to your linked chats: a title with the most important line, the lines as text, a link back to
   the page, and the recording as a voice note. A briefing owned by an API key with no linked chat goes to the chats
   of the user who made the key, unless `channels.notify_key_creator` is off.

The language model call and the speech job run in the **`batch`** queue class, so nobody waiting for a GPU is slowed
down. If the voice note cannot be made, the text still goes out.

### The video format

With **Video**, an Avatar studio profile of yours presents the briefing as a talking video
([AVATAR-STUDIO.md](AVATAR-STUDIO.md)). A video takes tens of minutes of GPU time, so:

- it starts `daily_slice.video_lead_min` (60) minutes before the delivery time, at `batch` class, and covers what
  happened up to then;
- at the delivery time the video is sent if it is ready (as a file when it is at most 45 MB, otherwise the message
  links to the page);
- if it is not ready, the voice note and the text go out on time, and the video appears on the page when it is done.

The video is an ordinary Avatar studio video of yours; it is deleted with its briefing. The owner can turn the
format off for everyone with `daily_slice.allow_video`.

## When things go wrong

- **The server was off at the set time.** If it is back within `daily_slice.missed_grace_min` (180) minutes, the
  briefing is made then; later it is skipped and the next day's is made as usual.
- **The server restarted while a briefing was being made.** That briefing is marked failed; nothing half-made is
  sent.
- **Your account or key was disabled or deleted.** The briefing fails and nothing is sent.
- **No chat is linked.** The page shows `chat: skipped: no linked chat with notifications on`.

The newest `daily_slice.keep_editions` (30) briefings are kept per user; older ones are deleted with their
recordings.

## Settings

Owners find these under **Settings → Agents → Daily Slice** (`daily_slice.*` in
[CONFIGURATION.md](CONFIGURATION.md#daily_slice)).

## Privacy

A briefing leaves the server when it is sent to a chat app: it may name your schedules, jobs and open incidents.
Switch off the sections you would not want on a lock screen, or choose to keep it on the page only by turning off
**Send to my linked chats**. Settings and briefings cannot be made in incognito.

## API

See [API.md](API.md#daily-slice). Shapes are in `packages/shared/src/daily-slice.ts`.

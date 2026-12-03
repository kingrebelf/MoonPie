# Pie Radio

Pie Radio turns your music Library into stations. You pick a station, music starts at once from the songs you
already have that fit its sound, a host speaks between songs, and while you listen the server composes new songs in
the station's style. It is under **Workflows → Pie Radio** in the web app (`/workflows/pie-radio`).

You need the `sound` scope to use it. The host also needs the `voice` scope, and lines written by the language
model need `llm`.

## Using it

1. **Pick a station.** Start from a preset (Lo-fi bakery, Synthwave drive, Rainy tram, Kitchen jazz, Deep focus,
   Campfire folk) or choose **New station** and describe the sound in words: genre first, then mood, instruments and
   tempo, with commas between the parts. Stations are saved; you can have up to `radio.max_stations` (12).
2. **Listen.** The station plays right away. The queue shows what is up next: songs, host breaks, and songs that are
   still being composed with their progress.
3. **Steer it.** Thumbs up means "more like this": the song plays more often, it is never deleted, it gets the
   Library tag `radio-liked`, and the style words of liked songs become the station's taste, which shapes the songs
   it composes next. Thumbs down skips the song and it never plays on that station again.
4. **Ask for a song.** Type a wish ("something for rain") into the request box. The song is composed and plays next
   as soon as it is done.

Pausing the player, or closing the page, takes the station off air: nothing more is composed until you listen again.

## What plays

A station plays **your own** finished songs: the ones made in the Music studio, songs you uploaded, and songs any
of your stations composed. Another user's songs never play on your station.

A song fits a station when its title, style or Library tags share a word with the station's genre (the first part
of its sound, such as "lo-fi hip hop"), or when it matches at least half as many of the station's style words as
the best-matching song does. One shared word such as "piano" does not put a jazz trio on a lo-fi station. When no
song fits at all, the station says so and plays from your whole Library instead of staying silent.

Among the songs that fit, liked songs and favourites come up more often, a song that just played is pushed back for
about six hours, and a new song nobody has heard yet goes near the front. **New music** on the station sets how
often an unheard new song is preferred over a Library song; at 0% the station plays the Library only and composes
nothing.

## The host

After every few songs (you choose how many) the host names the song that just played, says the time, and
introduces the next song. The line is spoken with the voice you pick, by the server's voice model.

- With `radio.host_llm` on and the `llm` scope, the default language model writes the line from a few facts: the
  two songs, the time, and nothing else. Otherwise the host uses built-in sentences made from the same facts.
- **Mentions what finished on the server** is off by default. When you turn it on, the host may add that one of
  your videos, 3D models, training runs or avatar videos has finished. Leave it off where other people can hear.
  Incognito work is never mentioned: it is not stored anywhere the host could read.
- **Station jingle** plays a four-second sting before the host. It is made once per station with Stable Audio, when
  that model is installed.

A host break that is not ready when its turn comes is dropped, so the music never waits for it.

## New songs

While a station is on air, the server composes songs for it with ACE-Step (MIT licence, so the songs are yours to
use). A station keeps at most two unheard new songs in stock and composes one at a time.

- Every composing job, host line and jingle runs in the **`batch`** queue class: anyone who is waiting for a GPU
  goes first, and composing pauses when the card is needed.
- `radio.songs_per_hour` (4) and `radio.songs_per_day` (24) cap how many songs one owner's stations start, requests
  included. At the cap the station keeps playing from the Library and says why.
- New songs are instrumental unless the station is set to "Some sung" or "Sung", `radio.host_llm` is on and you have
  the `llm` scope: the language model then writes the lyrics. Without it, a sung station still gets instrumentals.
- Composed songs are ordinary songs in your Library (with a draft cover, like Studio songs). A composed song is
  deleted after `radio.keep_days` (7) unless someone kept it: a thumbs up on any station, a favourite, any tag, a
  collection, or another job made from it. Songs from the Studio are never deleted by the radio.

How long one song takes depends on the card and on what else is running. The Library covers any wait, so the
station does not promise a new song at a fixed rate.

## Settings

Owners find these under **Settings → Generators → Pie Radio** (`radio.*` in
[CONFIGURATION.md](CONFIGURATION.md#radio)): the on/off switch, whether new songs are composed, the hourly and
daily caps, song length and quality, how long unliked songs are kept, whether the language model writes host lines
and lyrics, and how long after the last check-in a station counts as off air.

## Privacy and limits

- Everything stays on the server. There is no public stream link: a station plays in the web app for the signed-in
  user who owns it.
- The routes are on the main listener only, not on the public API listener.
- Stations, likes and play history cannot be made in incognito.

## Not included

A stream link for other players (an HLS stream) and requests by chat message (`/radio ...`) are not part of this
version. Requests go through the page or `POST /api/radio/stations/{id}/request`.

## API

See [API.md](API.md#pie-radio). Shapes are in `packages/shared/src/radio.ts`.

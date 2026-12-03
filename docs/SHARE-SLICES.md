# Share Slices

Send a friend a link, not a file. A share link opens a small read-only page with one result (a picture, a song with
its cover and scrolling lyrics, a video, a 3D model you can turn) or one collection of results. The person who opens
it needs no account.

Sharing is **off until an owner turns it on**. A link has an end date, may have a passcode, counts how often it was
opened, and can be switched off with one click.

Where it lives: `apps/server/src/shares/` (server), `apps/web/src/pages/workflows/share-slices/` (the dialog and your
list of links), `apps/web/src/share/` with `apps/web/share.html` (the visitor's page), and
`packages/shared/src/shares.ts` (the shapes).

## Turn it on

Settings → Security → **Share links** → `enabled`. Or in `config.json`:

```json
{ "settings": { "shares": { "enabled": true } } }
```

It applies at once, without a restart. Nothing else changes: no new port, host name, tunnel or listener is opened.
Links work wherever the web UI is already served. So a link reaches the internet only if your web UI already does
(through your tunnel or reverse proxy), and it uses the first address in `settings.network.public_urls`. Without a
public address the link uses the address you are on, which works on your own network only.

Turn `enabled` off again and every link answers 404 at once. The links are kept, and come back when you turn it on.

## Share something

1. Open the **Library**, pick a result and press **Share** (or open a collection's menu → **Share this collection**).
   Prop Shop offers **Share** on a finished pack too.
2. Choose:
   - **Expires**: 1 day, 7 days (the default), 30 days, or **Never**. "Never" asks you to tick a box first.
   - **Passcode** (optional, 4 to 64 characters). Send it to your friend separately from the link.
   - **Allow download**: shows a Download button on the page (the picture as PNG, the song as MP3, the video, the
     model as GLB).
3. Press **Create link** and copy it. **The whole link is shown this once**: the server keeps only a hash of it. If
   you lose it, press **New link** (the old one stops working).

What can be shared: finished pictures, cut-outs, 3D models, sounds, songs and videos, and collections of them.
Voices, avatar profiles, training runs, failed jobs, hidden helper jobs and incognito results cannot.

A shared **collection** shows what is in it *now*: results you add later appear on the page, and results you remove
disappear. A page shows at most `max_collection_items` results (the newest).

The dialog shows a note when a result's licence limits what your friend may do with it: LeVo 2 songs are for
personal, research and education use only; ACE-Step songs are free to share; TRELLIS.2 models need the DINOv3 licence
checked before they are sold.

## Your links

Workflows → **Share Slices** lists every link you made: how often each was opened and when last, when it ends, and
whether it has a passcode. For each link you can:

| Button | What it does |
|---|---|
| **Pause** / **Resume** | The link answers 404 until you resume it. |
| **New link** | A new address for the same share. The old address stops working at once. |
| **Switch off** | Ends the link for good. It cannot be switched on again; make a new link instead. |
| **Remove** | Deletes an ended link from the list. |

An owner (or an `admin` key) can show **everyone's links** and switch any of them off.

## What a visitor sees

`https://your-server/s/<token>` shows the page. With a passcode it asks for it first. A link that has ended, was
switched off, was paused, never existed, or whose result was deleted shows the same sentence: "This link does not
work". The footer says "Shared from a private Moon-Pie" and when the link ends. The page shows no user name, no
prompt and no job id.

## Security

Share links are the one feature that lets somebody without an account read content, so this is what protects it.
Each claim names the test that proves it (`apps/server/test/shares/shares.test.ts` unless another file is named).

| Protection | What it does | Test |
|---|---|---|
| **Off by default** | `settings.shares.enabled` is `false`. While it is off no link can be made (409) and every visitor address answers 404. | "is off by default…", "switching the feature off stops every link at once…" |
| **Only the existing address** | The visitor routes exist on `full` and `public-ui` listeners only (where the web UI already is). They do not exist on `public-api` or `studio:*` listeners, and nothing opens a port, a tunnel or a host name. | "exists only where the web UI is…" |
| **Unguessable token** | 32 random bytes (256 bits) from the system's random source, base64url. The database holds only the SHA-256 hash; the token is in the answer to "create" and "new link" and nowhere else. | "makes a link whose token is shown once and stored only as a hash" |
| **Read-only** | A visitor can call four routes, all reads. One item of a link gives six fixed files (`thumb`, `media`, `poster`, `cover`, `model`, `download`); any other name is a 404. A token is not a credential for any other route. | "serves only the fixed files of the shared item…" |
| **No listing** | There is no route that lists links, results or users to a visitor. Items carry ids made for that one link (an HMAC of the result's id with the link's hash): they do not name the job and do not work on another link. The view holds no job id, key id, user name or prompt. | "shows a visitor the shared result and nothing that names the job, its maker or its prompt" |
| **Only what the link names** | Every request looks the link's owner up again and reads as that owner: the result must still exist, be finished, be theirs and be of a kind their scopes cover. A disabled or deleted owner ends their links. For a collection, a result outside it is not reachable. | "only shares what the caller owns…", "stops working when the result is deleted or its maker is switched off", "shares a collection as it is now…" |
| **Expiry** | Seven days unless the maker chooses. Never longer than `max_expiry_days`; no end date only when `allow_never` is on and the maker asked for it. | "ends at its expiry, within the limits the owner of the server set" |
| **Passcode** | Stored as an scrypt hash. The right passcode gives a ticket (an HMAC signed with a key made at server start, valid 6 hours, for that link and that passcode only). Wrong passcodes are counted per link across all addresses: after `passcode_tries` (8) in 10 minutes every try is refused, the right one too. | "asks for the passcode, hands out a ticket for the right one and locks after too many wrong ones" |
| **Revoke** | Pause, switch off and "new link" take effect on the next request. An ended link answers byte for byte like one that never existed. | "pauses, rotates and revokes: an ended link answers exactly like one that never existed" |
| **Rate limits** | Per address (an IPv6 /64 counts as one): `opens_per_min` (30) for the page data and passcode tries, wrong and ended links included, and `files_per_min` (600) for files. Over the limit: 429 with `Retry-After`. The server-wide `settings.limits.ip_rpm` applies as well. | "rate-limits visitors per address, wrong links included, and caps links per owner" |
| **Audit log** | `share.create`, `share.update`, `share.rotate`, `share.revoke`, `share.delete` with the actor; `share.open`, `share.download` and `share.passcode_failed` with the visitor's address and no actor. The token and the passcode are never written. | the tests above check each action |
| **Not in logs** | The token in `/s/<token>` and `/api/share/<token>…` and the ticket in `?k=` are written as `[redacted]` in the request log. | "keeps link tokens and passcode tickets out of the request log" |
| **Route inventory** | The four visitor routes are in the allow-list of public routes; every other route of the feature needs a credential, a scope and (for a browser session) the CSRF header. | `apps/server/test/security/routes.test.ts` |

Also true, by construction:

- Answers to visitors carry `Cache-Control: no-store` (the page and its data), `X-Robots-Tag: noindex, nofollow`,
  `Referrer-Policy: no-referrer` and the same Content-Security-Policy as the rest of the web UI. The page loads no
  script, font or picture from anywhere but your server.
- Nothing a visitor sends reaches the file handlers except the `Range` header (so audio and video can seek). The
  handlers are the ones the signed-in routes use, called as the link's owner.
- A visitor cannot start GPU work or make a GPU model load. A small copy (a thumbnail, a WebP of a picture, an MP3
  of a song, a GLB of a model) is served when it exists already, or when a CPU-only worker (or a worker process that
  is up anyway) can make it, in the `batch` class; it is cached afterwards. Otherwise the original is served as it
  is: the PNG, the WAV master. A 3D model needs the CPU workbench worker (`3d-post`); without it the viewer says it
  is not available. Test: "never wakes a GPU model for a visitor…".
- Making a link is refused in incognito, for another person's result (404, as if it did not exist), and with an API
  key that only works from certain addresses (`ip_allow`): its results must not leave those addresses. Test: "stops
  working when the result is deleted or its maker is switched off".
- The visitor's page is a separate small bundle (`share.html`). It holds no session code and calls only
  `/api/share/<token>…`.

What it does not protect against:

- **A link is a bearer secret.** Anyone who has it can open it until it ends, and links get forwarded. Use a
  passcode and a short expiry for anything private, and switch links off when you are done.
- A visitor can keep what they saw: a screenshot, a recording, the files the page plays. "Allow download" off
  removes the button, not the possibility.
- The passcode is as strong as you make it. Eight tries per ten minutes makes a 4-digit code take days, not years.
- If your web UI's address is public, anyone can ask it for `/s/<anything>`. Without a valid token that tells them
  only that sharing is on.

Settings that matter are in the [risk table](SECURITY.md#settings-that-change-your-risk): `settings.shares.enabled`
(danger when on) and `settings.shares.allow_never` (caution).

## Settings

`settings.shares.*`, all applied at once ([CONFIGURATION.md](CONFIGURATION.md)):

| Setting | Default | Meaning |
|---|---|---|
| `enabled` | `false` | Let links be made and answer the ones that exist. |
| `default_expiry_days` | 7 | The expiry the dialog starts with. |
| `max_expiry_days` | 90 | The longest life a link may be given. |
| `allow_never` | `true` | Offer "Never" (the maker must confirm it). Turn it off on a server several people share. |
| `allow_downloads` | `true` | Let a link offer the original file for download. |
| `max_per_owner` | 200 | Live links one user or key may have. 0 = unlimited. |
| `max_collection_items` | 200 | Most results a shared collection shows. |
| `opens_per_min` | 30 | Page opens and passcode tries per address per minute. |
| `files_per_min` | 600 | Files per address per minute. |
| `passcode_tries` | 8 | Wrong passcodes per link in 10 minutes before it locks. |

## Routes

Management (profile `full`; any of the scopes `images`, `3d`, `sound`, `video`; each target is checked against the
scope of its kind):

| Method | Path | |
|---|---|---|
| GET | `/api/shares/info` | Whether sharing is on, the public address, the limits. |
| GET | `/api/shares` | Your links. `?target_type=&target_id=` for one result or collection; `?all=1` for everyone's (admin). |
| POST | `/api/shares` | `{target_type: "job" \| "collection", target_id, expires_in_days?: number \| null, passcode?, allow_download?, title?}` → 201 `{share, token, url, path}`. |
| GET, PATCH, DELETE | `/api/shares/{id}` | PATCH: `expires_in_days`, `passcode` (null removes it), `allow_download`, `enabled`, `title`. |
| POST | `/api/shares/{id}/rotate` | A new token; the old one stops working. |
| POST | `/api/shares/{id}/revoke` | End the link for good. |

Visitors (profiles `full` and `public-ui`; no credential; 404 for everything while sharing is off):

| Method | Path | |
|---|---|---|
| GET | `/s/{token}` | The page. |
| GET | `/api/share/{token}` | What the page shows. 401 with `passcode_required: true` when a passcode is needed. Counts as one view. |
| POST | `/api/share/{token}/unlock` | `{passcode}` → `{ticket, expires_in}`. Send the ticket as `?k=` afterwards. |
| GET | `/api/share/{token}/items/{item}/{what}` | One file: `thumb`, `media`, `poster`, `cover`, `model` or `download`. |

```sh
curl -s -X POST http://127.0.0.1:7700/api/shares -H "Authorization: Bearer $MOONPIE_KEY" -H 'Content-Type: application/json' \
  -d '{"target_type": "job", "target_id": "mus_...", "expires_in_days": 7}'
```

## Not built

- **Guest passes** (a link that lets a friend make a few things in a guest studio). The proposal puts them in a
  second release.
- A Share button inside the Studio's job drawer and in the desktop app. Sharing is in the Library, which lists every
  result of every studio.
- Talking avatar videos and speech clips cannot be shared yet.

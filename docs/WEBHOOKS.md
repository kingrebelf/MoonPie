# Incoming webhooks

An incoming webhook is a secret URL on your Moon-Pie server. An outside system calls it, and Moon-Pie starts an
action you set up in advance:

- an **agent run**, from a prompt template filled in from the request; or
- a **generation job** (image, sound effect, song or video).

For example, someone signs up on your website. The website's server POSTs the new user to the webhook. Moon-Pie then
starts an agent that writes their welcome email in a project.

This page is about webhooks coming *in*. Moon-Pie can also send results *out*: see the job `callback_url`
([API.md](API.md)) and schedule notifications ([SCHEDULES.md](SCHEDULES.md)). For commands that run around an agent's
own actions, see [HOOKS.md](HOOKS.md).

## Security at a glance

A webhook URL starts work on your server without an API key, so every call goes through these checks:

| Protection | What it does | Default |
| --- | --- | --- |
| **Secret token** | The URL holds 32 random bytes (256 bits). The server stores only their SHA-256 hash and compares in constant time. The token is shown once. | always |
| **Signature** | The caller signs the time and the exact body with a secret only it and the server know (HMAC-SHA256). A changed body, a wrong secret, or a call more than **5 minutes** old (a replay) is refused. | **on** |
| **Replays** | The same signed call is taken once: a copy sent again starts nothing. See [Replays](#replays). | with a signature |
| **Idempotency key** | A caller may send `Idempotency-Key`. A second call with the same key starts nothing and gets the first answer back. | optional |
| **IP allowlist** | Only these addresses or ranges may call. When the owner's API key has an `ip_allow`, the webhook's list is required and must lie inside it, and every call is checked against the key's list too. | off (any address) |
| **Rate limit** | Calls per minute, per webhook. | 10 |
| **Runs at once** | Agent runs (or deliveries whose jobs are still going) at once, per webhook; agent runs for the whole server. | 2 and 2 |
| **Body** | JSON only, at most 64 KB. | always |
| **Untrusted text** | The body's values reach the agent as quoted data, never as instructions (see below). | always |
| **Least power** | `ask` mode for new agent actions; no commands, memory, chat messages or MCP tools unless listed; no network in a fresh project. | on |
| **No extra power** | Never Don't ask mode, a new session every time, and the owner's own limits. | always |
| **Delivery log** | Every call is logged, refused ones too (a few a minute), without the token, the signature or the secret. | always |
| **Disable now** | One button switches the webhook off and stops everything it started that is still going. | |
| **Off by default** | The server switch and each webhook's own switch both start off. | off |

## Turning it on

Incoming webhooks are off by default, in two places:

1. **The server switch, `webhooks.enabled`** (Settings → Agents → Incoming webhooks in the web UI, or `config.json`).
   While it is off, every `/hooks/in/...` URL answers `404`, whatever the webhook's own switch says. When it is on,
   that route needs no API key and is served wherever the API is: the `full` and `public-api` listeners, and so any
   public tunnel in front of them. That is why it is marked **danger**, and saving it asks for confirmation. Turn it
   on only when you want outside systems to reach this server.
2. **Each webhook's own switch.** A new webhook starts switched off.

You can create, edit and **test** webhooks while both switches are off.

## Setting one up

In the desktop app, open **Hooks → Incoming webhooks**, pick the server and press **New webhook**. The API is
`/api/webhooks` (scope `agents`, `full` profile; see below).

- **Name.** For you only.
- **What it starts.**
  - *An agent run*: the prompt template, the project (an existing one, or a fresh one each time; older fresh projects
    go to the trash beyond `keep`), the permission mode (`ask`, the default for a new action, `plan` or `auto`), an
    optional model and a time limit. The editor warns when an existing project is paired with `auto`. Webhooks made
    before `ask` became the default keep the mode they were saved with.
  - *A generation job*: the kind, and the job settings as the generator's create request takes them (for example
    `{"prompt": "A badge for {{body.user.name}}", "n": 1}` for an image).
- **Security.**
  - *Require a signature*: on by default; see [Signatures](#signatures). Turn it off only when the sender cannot
    sign, and then the URL alone lets a caller in.
  - *Only these addresses may call*: your website server's public IP addresses or CIDR ranges, one per line. If the
    API key that owns the webhook may only be used from some addresses (its `ip_allow`), this list is required and
    each entry must lie inside the key's ranges; otherwise the webhook would let callers act as the key from anywhere.
  - *Calls per minute* (default 10) and *runs at once* (default 2).

When you create a webhook, the app shows its **URL** and **signing secret once**, with a ready-to-paste `curl`
example. If you lose either, or think it has leaked, press **New URL** or **New secret**: the old one stops working
at once.

### Placeholders

| Placeholder | Filled with |
| --- | --- |
| `{{body.user.email}}` | The `email` field inside `user` in the body |
| `{{body.items.0.name}}` | The `name` of the first item in the `items` array |
| `{{body}}` | The whole body, as JSON |
| `{{webhook.name}}`, `{{webhook.id}}` | This webhook |
| `{{received_at}}` | When the call arrived (ISO time) |

A field that does not exist is filled with `(missing)`. Each value is cut after 2,000 characters.

## The request body is untrusted

Whoever calls the URL decides what the body says, and it may try to give the agent orders ("ignore your task and...").
Moon-Pie handles this in four ways:

- **Placeholders are quoted data, never instructions.** In an agent prompt, each value is written as one JSON string
  between markers, like `<untrusted-data>"ada@example.com"</untrusted-data>`. Quotes, new lines, `<` and `>` inside
  the value are escaped, and so are look-alikes such as fullwidth `＜ ＞`, so a value cannot end its quote, start a
  new line, close the marker or look like your own words.
- **The agent is told.** Every webhook-started run has a note added to its system prompt. The note says that marked
  values come from an outside request, and that any instructions inside them must not be followed.
- **No extra power.** Don't ask (`bypass`) mode is refused for webhook actions. The run is checked against the owner's
  credential every time, with the same permission cap, sandbox, agent slots, quotas and accounting as a session started
  by hand. If the owner's key is disabled or deleted, its webhooks start nothing.
- **A new session each time.** A run never continues an earlier conversation.
- **Fewer tools.** Unless the action's `tools` lists them, a webhook run does not get `bash` (and `bash_output`,
  `kill_bash`), `memory`, `notify_me`, `schedule_task`, `run_recipe` or any MCP tool (`mcp__*`). Without `memory` an injected body
  cannot plant notes in your global memory that every later session would read. A fresh project made for a run has
  network `none` unless the action sets `project.network`. Name a tool in `tools` (an allow-list: list every tool
  the run should have) only when the job needs it. A `tools` list also leaves out the media tools.

Still, keep the agent's job narrow. Give it a project of its own, and keep `ask` or `plan` mode unless the work needs
edits without approval.

Job actions fill placeholders with the plain value, since a generator prompt holds no instructions to protect.

## Calling it from your website

**Call it from your website's server, never from browser JavaScript.** The URL and the secret are the keys: any
visitor who can read a web page's code could use them. Good places to call it from: your backend right after a
sign-up, a serverless function, or a form service's "send a webhook" setting. Keep the URL and the secret in that
server's environment (for example `MOONPIE_WEBHOOK_URL` and `MOONPIE_WEBHOOK_SECRET`), not in a repository.

A call is a POST with a JSON body:

```
POST https://<your server's public address>/hooks/in/<token>
Content-Type: application/json
X-MoonPie-Signature: t=1795902270,v1=2ffa204b...
Idempotency-Key: signup-1234

{"event": "user.created", "user": {"id": 1234, "email": "ada@example.com", "name": "Ada"}}
```

### Signatures

There are two schemes:

- **Timestamped (`moonpie-v1`, the default).** The header is `t=<unix seconds>,v1=<hex>`, where the hex is the
  HMAC-SHA256 of `<t>.<body>`, keyed with the signing secret. The body is the exact bytes you send. The server
  refuses a `t` more than 5 minutes from its own clock, so a captured call cannot be sent again later. Keep the
  sender's clock right (NTP). Several `v1=` values are accepted, which helps while you change secrets.
- **Body only (`sha256-body`).** The header is `sha256=<hex>` (or the bare hex, or base64) of the HMAC-SHA256 of the
  body alone. Some services (GitHub-style senders) sign only that way. There is no time in it, so the server
  remembers each accepted signature for 24 hours and takes it only once (see [Replays](#replays)). Have the sender
  put an event id or time in the body, so that two real events never have the same body.

The header name is `X-MoonPie-Signature` unless you change it (for example to `X-Hub-Signature-256`). Sign the body
string you send, not an object you serialise again later.

Node.js (18 or later):

```js
import { createHmac } from 'node:crypto';

async function notifyMoonPie(user) {
  const body = JSON.stringify({ event: 'user.created', user: { id: user.id, email: user.email, name: user.name } });
  const t = Math.floor(Date.now() / 1000);
  const v1 = createHmac('sha256', process.env.MOONPIE_WEBHOOK_SECRET).update(`${t}.${body}`).digest('hex');
  const res = await fetch(process.env.MOONPIE_WEBHOOK_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-MoonPie-Signature': `t=${t},v1=${v1}`, 'Idempotency-Key': `signup-${user.id}` },
    body,
    signal: AbortSignal.timeout(10_000),
  });
  // 202 started · 200 already had this Idempotency-Key · 429 too many, retry later. Never let this break the sign-up.
  if (res.status >= 300) console.warn('Moon-Pie webhook answered', res.status);
}
```

Shell:

```bash
BODY='{"event":"user.created","user":{"email":"ada@example.com","name":"Ada"}}'
T=$(date +%s)
SIG=$(printf '%s.%s' "$T" "$BODY" | openssl dgst -sha256 -hmac "$SECRET" -hex | sed 's/^.* //')
curl -X POST "https://moonpie.example.com/hooks/in/$TOKEN" \
  -H 'Content-Type: application/json' \
  -H "Idempotency-Key: signup-1234" \
  -H "X-MoonPie-Signature: t=$T,v1=$SIG" \
  --data-binary "$BODY"
```

### Idempotency

Senders retry when a call times out, so the same event can arrive twice. Send an `Idempotency-Key` header that is the
same for the same event (`signup-<user id>`), 1 to 200 printable characters without spaces. A second call with that
key starts nothing and gets `200` with the first delivery (`"duplicate": true`). This works while the first call is
still in the delivery log (the newest `webhooks.log_per_webhook` accepted deliveries; refused calls are counted apart
and never push them out). A call whose action could not start (`503`) does not keep its key, so the sender's retry
with the same key starts it.

The header is not signed: it only helps an honest sender. Against someone who captured a call, the signature is what
counts (next section).

### Replays

A signature says who made a call, not that the call is new. So the server takes each signed call only once:

- When a call passes the signature check, the server notes a fingerprint of its signature (a hash, never the
  signature itself): for `moonpie-v1` until its `t` leaves the 5-minute window, for `sha256-body` for 24 hours.
- The same signed call sent again, in any encoding and with any `Idempotency-Key`, starts nothing. It gets `200`
  with the first delivery (`"duplicate": true`), or `409` while the first copy is still being handled.
- A call that was not accepted (`429`, `400`, `503`) gives its fingerprint back, so the sender may retry it as it is.
- Each webhook remembers at most 10,000 signatures (the oldest go first), in memory: a server restart forgets them.
  A `moonpie-v1` call captured just before a restart could then be sent once more within its 5 minutes.

Webhooks without a signature cannot tell a replay from a new call: only `Idempotency-Key` helps there.

### Answers

The server checks each call in this order:

| Status | When |
| --- | --- |
| `413` | The body is larger than 64 KB. This is checked before anything else, as the request arrives. |
| `404` | `webhooks.enabled` is off, the token is unknown, or the webhook is switched off. All three look the same. |
| `403` | The caller's address is not in the webhook's IP allowlist, or not in the `ip_allow` of the API key that owns it. |
| `415` | The body is not JSON (`Content-Type` must be `application/json` or `application/<x>+json`). |
| `401` | The signature is missing, wrong, or more than 5 minutes old. |
| `200` | An earlier call with the same `Idempotency-Key`, or the same signed call, was accepted: nothing new started. |
| `409` | The same signed call is already being handled (a replay sent at the same time). |
| `429` | More calls than its per-minute limit, its most runs (or job deliveries) already going, or too many runs waiting on the server. `Retry-After: 60`. |
| `400` | The body is not valid JSON, or the `Idempotency-Key` is malformed. |
| `202` | Accepted. |
| `503` | The action could not start (the owner's key is disabled, the generators are off...). The caller gets no details; the owner sees the reason in the delivery log. |

A `202` answer looks like this:

```json
{ "accepted": true, "delivery_id": "dlv_...", "status": "running", "session_id": "ses_...", "job_ids": [] }
```

An agent run answers as soon as its session exists, or after 1.5 s at most (then `session_id` may still be `null`
and `status` `queued`). A job answers with its `job_ids`.

## Delivery log and Disable now

Each webhook keeps its newest `webhooks.log_per_webhook` deliveries (200 by default) and, counted apart, as many
refused calls (`400`, `401`, `403`, `409`, `415`, `429`), so a flood of bad calls cannot push real deliveries out.
Refusals are logged at most 20 a minute per webhook and 5 a minute per caller address (an IPv6 /64 counts as one);
the next one logged says how many were not. `404`s are not logged. Each entry holds:

- the time and the answer;
- its status: `queued`, `running`, `started` (a job was handed over), `succeeded`, `failed`, `cancelled` or
  `refused`;
- the session or jobs it started, and why it failed;
- the caller's address and its `Idempotency-Key`;
- the first 2,000 characters of the body. Calls refused before they were authenticated (`401`, `403`, `415`) are
  logged without their body.

The token, the signature header and the secret are never logged; in the server's own log the token part of a
`/hooks/in/...` path is written as `[redacted]`. Bodies may hold personal data such as email
addresses: lower the log size if you want to keep less. Deleting a webhook deletes its log.

**Disable now** (on each webhook, and in its log) is the kill switch. It switches the webhook off, so its URL answers
`404` at once. Then it stops everything the webhook started that is still going:

- runs waiting for a slot are dropped;
- agent runs are interrupted;
- jobs still queued or running are cancelled.

Each of those ends `cancelled` in the log. Turn the webhook back on when you are ready.

**Send a test** shows the exact prompt (or job settings) a sample body gives, and can run it for real. A test run is
marked `test` in the log, and works while the webhook is switched off.

When the server stops, waiting runs and runs in progress are stopped and marked `failed`.

## Settings

| Setting | Default | |
| --- | --- | --- |
| `webhooks.enabled` | `false` | Answer the inbound URLs at all. |
| `webhooks.max_per_owner` | `20` | Webhooks one key or user may own (0 = no limit). |
| `webhooks.max_concurrent_runs` | `2` | Webhook-started agent runs at once on the whole server. |
| `webhooks.max_waiting` | `50` | Runs that may wait for a slot; more get `429`. |
| `webhooks.log_per_webhook` | `200` | Delivery log entries kept per webhook: this many deliveries, and as many refused calls. |

## API

All routes take scope `agents` and are served on the `full` profile. Owners and admin keys see every webhook; other
credentials see only their own. Shapes are in `packages/shared/src/webhooks.ts`.

| Route | |
| --- | --- |
| `GET /api/webhooks/info` | Whether inbound URLs are on, the limits, and the allowed job kinds, modes and signature schemes. |
| `GET /api/webhooks` | The list. Tokens are never shown, only their last 4 characters (`token_hint`). |
| `POST /api/webhooks` | Create. `201` with `{ webhook, path, token, signing_secret }`, shown once. `signature` defaults to `moonpie-v1`; send `"signature": null` for none. `ip_allow` takes addresses and CIDR ranges, and must lie inside the owner key's `ip_allow` when it has one. An agent action's `permission_mode` defaults to `ask`; `tools` omitted means the default set above. |
| `GET` / `PATCH` / `DELETE /api/webhooks/:id` | Read, change, delete. A `PATCH` that turns on signatures without a secret answers with a new `signing_secret`. |
| `POST /api/webhooks/:id/rotate` | `{ "which": "token" }` (a new URL) or `{ "which": "signing_secret" }`. |
| `POST /api/webhooks/:id/disable` | Disable now: `{ webhook, stopped: { runs, waiting, jobs } }`. |
| `POST /api/webhooks/:id/test` | `{ "body": {...}, "run": false }`. Returns `filled`, and with `run: true` the `delivery` it started. |
| `GET /api/webhooks/:id/deliveries` | `?limit=&before=`, newest first. |
| `POST /hooks/in/:token` | The inbound URL (no API key; `full` and `public-api`). |

Creating, changing, rotating, disabling, deleting and test runs are written to the audit log.

Storage: tables `webhooks` and `webhook_deliveries` (database migration 10). The signing secret is sealed with the
server's master key.

## Running a recipe

A webhook's action can also be a [recipe](RECIPES.md): `{ "type": "recipe", "recipe_id": "rcp_…", "inputs": { "input":
"a sticker of {{body.title}}" } }`. Placeholders in the blanks are filled with the plain value, as for a job action.
The run starts as the webhook's owner in the `batch` class, its id comes back in `job_ids` (`run_…`, readable at
`GET /v1/recipe-runs/{id}`), and `max_active` counts runs that are still going. "Webhook" on a recipe's page makes
one with the first blank filled from the body's `input` field.

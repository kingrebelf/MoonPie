# Security

What Moon-Pie protects, how, and what it does not protect. Written from the code and from
`apps/server/README.md` ("Security notes", "Agents and projects", "Known gaps"). To report a vulnerability see
[../SECURITY.md](../SECURITY.md).

Contents: [Threat model](#threat-model) · [Authentication](#authentication) ·
[How a request is checked](#how-a-request-is-checked) · [API keys](#api-keys) ·
[Secrets at rest](#secrets-at-rest) · [Listeners and profiles](#listeners-and-profiles) ·
[Rate limits](#rate-limits) · [The agent sandbox](#the-agent-sandbox) · [Worker isolation](#worker-isolation) ·
[SSRF guards](#ssrf-guards) · [Logging and stored bodies](#logging-and-stored-bodies) · [Backups](#backups) ·
[By design](#by-design) · [What is not provided](#what-is-not-provided) ·
[Hardening checklist](#hardening-checklist)

## Threat model

Moon-Pie is built for one owner who runs a GPU machine and hands out API keys. It assumes the owner and the
operating system account the server runs under are trusted. These are the adversaries it is designed against:

| Adversary | What they have | What stops them |
|---|---|---|
| Internet client through the tunnel | The public hostnames; no credential | Only `public-api` and `studio:*` listeners should be mapped to public hostnames: no admin route exists there. Every route outside a short public list needs a key ([Route rules](#route-rules)). Per-address rate limits before auth; no request body is read before the credential is checked. First-run setup needs the setup token from every caller |
| Host on the LAN | Network access to the machine | Listeners bind to `127.0.0.1` by default; llama-server, workers and the cloudflared metrics port are loopback only. A listener you bind to `0.0.0.0` is reachable: bind only what you mean to share, and use a firewall |
| API key holder | A valid key with some scopes | Scopes, model allow-list, IP allow-list, expiry, `rpm`, `tpm`, `max_concurrent`, quotas, queue class. A key sees only its own jobs, batches, projects and sessions. It cannot grant a scope it does not hold |
| Prompt-injected or faulty agent | Whatever tools and permission mode its session has | The bubblewrap sandbox, the permission mode cap, the tool allow-list, file tools confined to the project, guarded fetches. See [The agent sandbox](#the-agent-sandbox) |
| Local user on the machine | A shell as another OS user | `secrets/` is `0700`, `master.key` `0600`; the server and the installer run with umask `077`, the server sets `db/`, `projects/`, `outputs/`, `logs/` and `state/` to `0700` at every start and takes read and write for others off the data directory itself (it stays traversable so a `models/` directory shared with another OS user keeps working; grant that group access explicitly), database files are `0600`, and `doctor` warns about looser modes. Children (dataset tools, probes, the installer's own server) get an allow-listed environment, not the server's; keys are stored hashed; tokens go to children through the environment, never argv. Reaching the loopback listener is not enough to claim a fresh server: setup needs the token from `secrets/`. A local user who is root, or who is the server's own user, is not defended against |
| Web page in the owner's browser | The owner's cookies, cross-site | `SameSite=Strict`, `HttpOnly` cookie; `X-MoonPie-CSRF` on state-changing requests; CORS allow-list; WebSockets with a cookie need `Origin` to match `Host`; strict CSP, `X-Frame-Options: DENY` and `Cross-Origin-Resource-Policy: same-origin` |

Out of scope: a malicious owner or operator, a compromised server account, physical access, and denial of
service by someone who holds a valid key with generous limits.

## Authentication

Two kinds of credential exist: owner sessions and API keys.

### Sessions

- Username and password. Passwords are hashed with scrypt (N=32768, r=8, p=1) and a per-user salt. An unknown
  username costs the same scrypt as a known one. New passwords must be 10 characters or longer.
- A session is a random 256-bit id. Only its hash is stored. The cookie `moonpie_session` is `HttpOnly` and
  `SameSite=Strict`, and `Secure` when the request arrived over HTTPS (`settings.auth.cookie_secure`: `auto`,
  `always`, `never`). Lifetime: `settings.auth.session_ttl_s` (14 days by default).
- **CSRF**: every request with the cookie whose method is not GET, HEAD or OPTIONS must carry `X-MoonPie-CSRF`
  equal to the session's token (returned by login and `GET /api/auth/me`). Otherwise 403 `csrf_failed`.
- **TOTP** (RFC 6238) is optional per user unless `settings.auth.require_totp` says otherwise (below):
  `POST /api/auth/totp/setup {current_password}`, then `/enable` with a code. Setup takes the password because
  enrolling ends the user's other sessions and becomes part of signing in: with a session alone a stolen cookie could
  enrol its own authenticator and lock the owner out (wrong: 403, audited `auth.totp_setup`, counted). The secret is
  sealed with the master key. A code is accepted once: the step is checked and recorded in one `UPDATE ... WHERE
  totp_last_step < ?`, so two requests racing with the same code cannot both pass. Turning it on ends the user's
  other sessions (one signed in on the password alone does not survive). Turning it off
  (`POST /api/auth/totp/disable`) needs the password **and** a current code (`totp`) or a backup code
  (`backup_code`): without one 401 `param: "totp"`, a wrong one 403.
- **Backup codes**: enabling TOTP returns ten single-use backup codes, once (`xxxx-xxxx-xx`, about 49 bits each).
  Only keyed hashes are stored. A backup code stands in for the authenticator at sign-in (`backup_code` in place
  of `totp`) and in account recovery; each works once, and its use is audited (`auth.backup_code_used`, with the
  number left). `POST /api/auth/totp/backup-codes` with the current password replaces all ten. Turning TOTP off
  deletes them.
- **Required two-factor** (`settings.auth.require_totp`: `off` | `owners` | `all`). A session whose user the rule
  covers and who has no TOTP may call only `GET /api/auth/me`, `POST /api/auth/logout`, `POST /api/auth/password`,
  `POST /api/auth/totp/setup` and `/enable` (`RouteDef.duringTotpSetup`); everything else answers 403
  `totp_setup_required`, checked right after the handed-out-password rule and in the same way (not audited as an
  attack). `account.totp_step` is `due` and the web UI shows a full-screen enrolment step (and makes the setup
  wizard's step compulsory). API keys are not affected. A config without the setting means `off`, so an upgraded
  server keeps working as before; `moonpie-setup` writes `owners` into the config of a new install (and keeps the
  existing value when it rewrites one). While a `full` listener is published (`settings.network.public_urls`), the
  Monitor raises `owner_no_totp` for every owner without TOTP, whatever the setting.
- **Idle sign-out** (`settings.auth.session_idle_s`, default 0 = none): a session that made no request for that many
  seconds (at least 300) ends at its next use and in the hourly clean-up. Activity is written at most once a minute.
- **Session list** (SEC-F03): `GET /api/auth/sessions` lists the caller's own sessions (address, user agent, created,
  last used, which one is `current`); an owner may add `?all=1` for every user's. `DELETE /api/auth/sessions/{id}`
  ends one (an owner: anyone's; others: their own, else 404), `DELETE /api/auth/sessions` ends every other session
  of the caller. The `id` is a hash of the stored hash, so it is not a credential. Audited `auth.session_revoke`,
  `auth.session_revoke_others`. Settings → Account → "Where you are signed in". `moonpie-server revoke-access
  --sessions` ends them from the shell ([OPERATIONS.md](OPERATIONS.md#break-glass)).
- **New-address notice** (`settings.auth.new_address_notice`, off by default): a sign-in from an address that is
  not among the user's last 8 known addresses (the list the sign-in throttle keeps) emails the user, when they
  have a verified recovery address. The `auth.login` audit entry carries `new_address: true` either way, and the
  Monitor's `security_owner_new_address` rule can raise an alert for owners (`monitor.alerts.security`).
- **Password confirmations** (password change, TOTP setup and turning it off, new backup codes, setting or removing
  the recovery email) are limited to 10 per user in 15 minutes (429 `rate_limited`), right or wrong, and a wrong
  password there counts against the address like a failed sign-in (`settings.limits.ip_auth_failures_per_min`).

### Passkeys

WebAuthn passkeys (SEC-F04), off until `settings.auth.passkeys` is `second_factor` or `passwordless`. The ceremonies
are those of [`@simplewebauthn/server`](https://github.com/MasterKale/SimpleWebAuthn) (MIT); the browser half is
`@simplewebauthn/browser`.

- **Register** (Settings → Account → Passkeys): `POST /api/auth/passkeys/register/options` with the current password
  (and a TOTP or backup code when two-factor is on; same 10-per-15-minutes limit and audit as other confirmations),
  then `POST /api/auth/passkeys/register` with the browser's answer and a name. Attestation is not asked for
  (`none`); the credential is stored as id, COSE public key, signature counter and transports (`passkeys` table,
  migration 16). At most 20 per user. `DELETE /api/auth/passkeys/{id}` (password again) removes one. Audited
  `auth.passkey_register`, `auth.passkey_remove`.
- **Binding**: a credential is bound to its relying-party id, `settings.auth.passkey_rp_id` or (by default) the host
  name of the page it was made on, and is only used for that rp id. Every ceremony expects the origin
  `<scheme>://<Host>` of the request and that rp id; the browser signs the origin it really is on, so a look-alike
  host gets nothing usable. Challenges are random, kept in memory for 5 minutes, bound to the user, origin and rp
  id, and used once. Browsers offer WebAuthn only over https or on `localhost`.
- **Second factor**: after a right password, a user with a passkey for this rp id gets 401 `passkey_required` with
  the challenge (`passkey.options`, `passkey.challenge_id`) beside the error; the challenge comes only after the
  password was right, so it reveals nothing to a guesser. The sign-in is sent again with `passkey`. A user who also
  has TOTP gets the usual 401 `param: "totp"` with the same challenge attached, and may use either. A passkey that
  does not verify counts as a failed sign-in (throttle and lockout).
- **Passwordless** (`passwordless`, for the roles in `settings.auth.passkey_passwordless_roles`, owners by default):
  `POST /api/auth/passkeys/login/options` then `POST /api/auth/passkeys/login`. The authenticator must verify the
  user (PIN or biometrics). The per-address sign-in rate, the account lockout and a disabled account all apply; a
  failure is audited `auth.login_failed` with `method: "passkey"`. `GET /api/setup/status` says `passkey_signin:
  true` so the sign-in page can offer the button.
- The signature counter is checked and stored on each use (a cloned authenticator whose counter goes back is
  refused). `require_totp` still asks for TOTP: a passkey does not count as enrolment for it.
- Turning passkeys `off` keeps the registered ones but stops asking for them.

### Handed-out passwords

A password someone other than the user chose is replaced before the account is used. `must_change_password` is set
when:

- `moonpie-server create-owner` got the password from stdin or `$MOONPIE_OWNER_PASSWORD` (a script or a generator
  made it). A password typed at its prompt was chosen by the owner and does not set it.
  `--must-change-password` / `--no-must-change-password` decide either way. The installer passes
  `--no-must-change-password` for a password typed in its wizard and sets it for one it generated.
- an admin creates a user (`POST /api/auth/users`; `must_change_password: false` in the body opts out) or sets a
  new password for one (`POST /api/auth/users/:id/password`);
- `moonpie-server reset-password` resets one on the machine.

It is not set for the owner made in the browser setup wizard. While it is set, a session may call only
`GET /api/auth/me`, `POST /api/auth/logout`, `POST /api/auth/password` and the recovery-email routes
(`POST`/`DELETE /api/auth/email`, `POST /api/auth/email/verify`, `POST /api/auth/email/skip`); everything else
answers 403 `password_change_required` (not audited as an attack, not counted against the address). API keys are
not affected. The change refuses the same password, clears the flag and ends the user's other sessions (any
password change does). The web UI shows a full-screen "Choose your own password" step after sign-in.

Accounts that existed before this rule start without the flag: their owners have been using them.

### Recovery email

- One verified address per user. `POST /api/auth/email {email, current_password, totp?}` sends an 8-character code and a
  link to it; the address becomes the account's only when the code (`POST /api/auth/email/verify {code}`) or the
  link's token (`{token}`, signed in as the same user) comes back. `DELETE /api/auth/email` needs the current
  password. Two accounts cannot share a verified address.
- **Setting or changing the address takes more than the session.** The address can reset the password, so with a
  session alone a stolen cookie would become a permanent way back in. `POST /api/auth/email` needs the current
  password (`current_password`; wrong: 403, audited `auth.email_code` with `ok: false`, counted against the
  address) and, when two-factor is on, a current authenticator code (`totp`; missing: 401 `param: "totp"`).
- When a verified address replaces another, the old one gets a notice "your recovery email was changed" (when,
  from which address; not the new address), pending recovery codes are voided, and the audit entry
  `auth.email_verified` says `changed: true`.
- **Hold**: for 72 hours after an address is set or changed (`RECOVERY_EMAIL_HOLD_H`, measured from
  `email_verified_at`) it cannot be used for self-service recovery: `POST /api/auth/recover` answers 202 as always
  but sends nothing (audited `outcome: "email_recently_changed"`), and `recover/complete` refuses any code.
  During the hold a lost password is reset with `moonpie-server reset-password` on the machine, or by an admin.
- Codes are 8 symbols of a 32-symbol alphabet without look-alikes (`23456789ABCDEFGHJKLMNPQRSTUVWXYZ`, 40 bits),
  shown as `XXXX-XXXX` and typed in any case with or without the dash; link tokens are 256 bits. Both come from
  `crypto.randomInt` / `randomBytes`, are valid 15 minutes, used once, void after 5 wrong tries, and replaced by a
  resend. Only keyed hashes are stored (HMAC-SHA256 under a key derived from the master key), so a copy of the
  database does not reveal them. Codes were 6 digits before 2026-12: such a code, still unused at the upgrade, is
  refused when typed (400, "ask for a new one"); the link in the same email keeps working until it expires.
- Limits: a resend waits 60 s; 5 verification codes a user an hour; 10 codes (verification and recovery together)
  an address an hour; 10 code checks a user and 20 an address in 15 minutes. 429 `rate_limited` with
  `Retry-After`.
- Owners without a verified address are asked to add one right after sign-in (after a forced password change),
  as long as `settings.auth.require_owner_email` is on (default). When outgoing mail is not set up the step says so
  and can be postponed ("Skip until mail is set up", `POST /api/auth/email/skip`); it comes back when the mail
  setup changes. With mail set up it cannot be postponed, unless a send just failed. The step is the UI's: no route
  is ever closed to an owner for lack of an address or of mail. Meanwhile the Monitor raises the warning
  `owner_no_recovery_email`, and `GET /api/mail` lists the owners concerned.

### Account recovery

- `POST /api/auth/recover {login}` (a user name or an email address; public) always answers **202** with the same
  body, whether the account exists, has a verified address, or mail works, so it tells nobody which accounts
  exist. The email is sent after the answer, so the time taken does not tell either. At most 3 recovery codes an
  account an hour (and the 60 s cooldown), and 6 in 24 hours counted since the account's last password change;
  further requests send nothing (audited `outcome: "throttled"` / `"throttled_day"`; the second raises the Monitor's
  `recovery_flood`). The login typed is never logged or
  audited; the audit entry names the account id when there is one.
- `POST /api/auth/recover/complete` takes the email proof (`token` from the link, or `login` + `code`) and
  `new_password`. **The mailbox alone does not reset an account with two-factor sign-in**: it also needs a current
  TOTP code (`totp`) or one backup code (`backup_code`). Without either the answer is 401 with
  `param: "second_factor"`, the code is not used up, and the message says that with both lost the owner must run
  `moonpie-server reset-password --username <name>` on the machine. A wrong second factor counts against the
  email code. Every failed proof gets one message, whatever the reason.
- Wrong codes (and wrong second factors) are counted per account in the database (`auth_codes.attempts`): above 30 in
  24 hours (since the last password change) every typed code for the account is refused, the right one included, so
  neither fresh codes nor a restart give a guesser a new budget. With 3 codes an hour and 6 a day of 5 tries each, a
  guesser gets at most 30 tries a day at a 2^40 space.
- Not during the 72-hour hold after the recovery address was set or changed ([Recovery email](#recovery-email)).
- On success: the new password is set (the user chose it, so no forced change follows), every session of the user
  ends, pending codes are voided, a notice "your password was reset" goes to the address, and it is audited
  (`auth.recover_complete`, with which second factor was used).
- Recovery links point at `settings.mail.base_url`. Without it recovery emails carry the code only: a link built
  from the request's `Host` header could point at any site (the classic reset-link poisoning).

### Outgoing mail

- `settings.mail` holds the server, port, mode, user name and sender; the SMTP password is sealed with the master
  key in `secrets/smtp-password` (`PUT /api/mail/password` or `moonpie-server mail-password`) and never returned by
  the API (`GET /api/mail` says only `password_set`).
- The client is Moon-Pie's own (`apps/server/src/mail/smtp.ts`, `node:net` and `node:tls`, no dependency):
  `tls` (implicit, port 465) or `starttls` (587), where STARTTLS is required once asked for: a server that does
  not offer it is refused, never spoken to in clear. TLS 1.2 or later, certificate verified against the host name
  unless `settings.mail.allow_invalid_cert` is on. `none` is for a relay on the same machine. AUTH PLAIN or LOGIN.
  Every reply has a timeout (`settings.mail.timeout_s`). Addresses with line breaks or angle brackets are
  refused; header values are folded to one line.
- No email address, code, token or message body is logged or audited. Admins see the SMTP server's reason for the
  last failure in `GET /api/mail`.
- Session cookies are read on `full` listeners only. On `public-api` and `studio:*` listeners a cookie is
  ignored, and so it is on a `full` listener for a `Host` that `hosts` maps to a narrower profile. A request with
  only a cookie is answered there like one with no credential (401).

### Roles

| Role | Scopes a session gets |
|---|---|
| `owner` | All, including `admin` |
| `operator` | All except `admin`. Sees and changes only the keys it created |
| `viewer` | `monitor:read` |

### Throttling of sign-in

- 10 sign-in attempts a minute per address, and 240 a minute for the whole server, because every attempt costs
  one scrypt (429 `rate_limited`). An IPv6 client is counted by its /64.
- A username locks for `settings.auth.lockout_s` (15 minutes) after `settings.auth.lockout_threshold` (8)
  failures (429 `locked_out`). An address the user has signed in from before is counted on its own: failures
  from elsewhere do not lock that address out, and its own failures lock only itself. So someone who knows the
  owner's username cannot keep the owner out.
- The addresses a user signed in from (the last 8) are stored (`login_known_addresses`), so a restart does not
  turn the owner's own address back into "anyone's". Lockouts and failure counters are in memory: a restart clears
  them.

### Setup

Until setup is complete, the two mutations `POST /api/setup/owner` and `POST /api/setup/complete` need the
one-time setup token in `X-MoonPie-Setup-Token`. They need it from every peer, loopback included. An owner
session or an API key does not replace it: the `setup` rule looks at the token and at nothing else.

Why loopback is not trusted: being a process on the machine is not being its owner. Another local user's
program, a web page in a local browser that reaches `127.0.0.1`, and a reverse proxy or tunnel on the same
machine that forwards without a forwarding header all arrive as loopback peers. Reading `secrets/` (mode
`0700`) is what only the owner of the installation can do.

- The token is `$MOONPIE_HOME/secrets/setup-token`, mode `0600`. It is created at start while setup is
  incomplete. If the file already exists its mode is reset to `0600`.
- It is never logged. The start log names the file path, not the content.
- It is removed when setup completes, and at any later start that finds setup complete.
- A missing or wrong token is answered with 403 `forbidden`, written to the audit log (`auth.setup_rejected`)
  and counted as a failed credential of the address.
- `GET /api/setup/status` is public. It returns `{setup_complete, allowed, token_required}` and nothing else.
  `allowed` is true only when this request carried the right token. A wrong token sent to it is audited and
  counted as a failed credential too, so the route is not a free oracle for guessing.
- After completion the two mutations answer 404.

`moonpie-server create-owner` writes to the database directly and does not use the token; it needs a shell as
the service user. So does `moonpie-server reset-password`, the last way back into a locked account: it sets a new
password (to be changed at the next sign-in), turns two-factor sign-in and its backup codes off (unless
`--keep-totp`), ends the user's sessions and is audited (`cli.reset_password`).

## How a request is checked

### Route rules

Every HTTP route declares who may call it in the route registry (`RouteDef.auth`,
`apps/server/src/http/registry.ts`). The HTTP front applies the rule before the handler runs. No handler
authenticates by itself.

| Rule | Who may call |
|---|---|
| `public` | Anyone, no credential |
| `session` | A signed-in user of any role. An API key gets 403 |
| `setup` | A caller with the one-time setup token, until setup completes ([Setup](#setup)) |
| `authenticated` | Any valid API key or session, whatever its scopes (`GET /api/auth/whoami`) |
| `{scope}` | An API key that holds the scope (or `admin`), or a session whose role grants it |
| `{anyScope}` | The same, with at least one of several scopes. Used by the shared job routes `/v1/jobs*` (`images`, `3d`, `sound`, `video`, `avatar`, `voice`, `training`); the handler then narrows by the kind of the job |

The `public` routes are these, and no others:

| Route | Listeners | What it tells an anonymous caller |
|---|---|---|
| `GET /health` | `full`, `public-api` | `status`, `service`, the id of the primary LLM model, whether it is loaded, its context size, whether it takes images |
| `GET /api/health` | `full` | The same |
| `GET /v1/active-model` | `full`, `public-api` | The primary model's id, label, backend type, since when, healthy or not |
| `POST /api/auth/login` | `full` | Nothing without a correct password; throttled ([Throttling of sign-in](#throttling-of-sign-in)) |
| `GET /api/setup/status` | `full` | `{setup_complete, allowed, token_required}` |
| `GET /downloads/*` | `full` | Desktop installers the owner put in `web.downloads_dir`. Nothing is published by default |
| `GET /avatar/health` | `full` | `ok`, `service`, the avatar's power state and GPU index |
| `GET /health` | `studio:*` | The legacy health answer of that studio: model or engine names, their state, GPU index (and GPU name on the image studio), queue lengths |
| `GET /docs`, `GET /openapi.json` | `studio:*` | The legacy API description of that studio |
| `GET /api/studio/info` | `studio:*` | `kind`, `title`, `version` |
| `POST /api/channels/webhook/telegram/:id` | `full`, `public-api` | Nothing: a request without the connector's secret token in `X-Telegram-Bot-Api-Secret-Token` (compared in constant time) gets 404, whether the connector exists or not. Only connectors in webhook mode accept updates |
| `GET /s/:token`, `GET /api/share/:token`, `POST /api/share/:token/unlock`, `GET /api/share/:token/items/:item/:what` | `full`, `public-ui` | Nothing while `settings.shares.enabled` is off (the default): 404. On: the result or collection the link's 256-bit token names, read-only, and the same 404 for a wrong, ended or switched-off link. See [SHARE-SLICES.md](SHARE-SLICES.md#security) |

The web UI's own static files are served without a credential on `full` listeners, and the single-studio page on
`studio:*` listeners. They hold no data.

`apps/server/test/security/routes.test.ts` holds this list as an allow-list. It fails when a route is registered
`public` and is not on the list, and when a listed route is registered with another rule. It also calls every
other route of every profile without a credential and with a key that lacks the scope.

WebSockets are not routes. `WS /api/sessions/{id}/ws` and `WS /api/projects/{id}/workspace` authenticate in
their upgrade handler, with the same guard as a `GET` on that path: per-address rate, key or cookie, scope
(`agents` or `projects`), the key's own rate. A key may come as the subprotocol `moonpie-key.<key>`. A cookie is
accepted only when `Origin` matches `Host`. A refused upgrade gets a plain HTTP answer (401, 403, 404, 429)
instead of `101`.

An open socket or agent event stream re-checks its credential on every frame it receives and every 15 seconds
(key present, enabled, not expired, every key above it active, `ip_allow`, scope; for a cookie the login session
and the user). When the check fails the stream ends; a WebSocket closes with code `4401`. The remote workspace
re-reads the credential's mode cap on every request, so lowering it takes effect on open sockets.

### Order of the checks

For every request, in this order:

1. Security headers and the request id are set, so they are on every answer, errors included.
2. CORS. A preflight from an origin that is not allowed is answered 403.
3. Per-address request rate and failed-credential rate (429).
4. The route's `auth` rule (401, 403). A rejection is audited without the credential and counted against the
   address.
5. `Content-Length` against the route's body limit (413).
6. The key's `rpm` and `tpm` (429; recorded in the request log as `refused`).
7. The global rate, on generation routes (429).
8. A stream slot, on stream routes (429, see [Open streams](#open-streams)).
9. Only now the body is read, and the handler runs.

### Auth before the body is read

The credential is checked before the size of the body is looked at. An anonymous caller that announces an
oversized body gets 401, not 413: a caller without a credential learns that, whatever it tried to send. On a
route with an `auth` rule other than `public`, nothing of the body is read from a caller that fails the rule.

Body limits:

| Route | Limit |
|---|---|
| Default | `settings.limits.body_bytes` (1 MiB) |
| LLM routes (`/v1/chat/completions`, `/v1/completions`, `/v1/responses`, `/v1/messages*`, `/v1/embeddings`, `/v1/batches`, `/v1/decide`, `/v1/systemone`) | `settings.limits.llm_body_bytes` (64 MiB) |
| Routes with a fixed limit | 32 KiB (`PUT /api/auth/preferences`), 1 MiB (job thumbnails), 16 MiB (avatar turn), 32 MiB (`POST /api/fleets`), 45 MiB (avatar voices), 64 MiB (session messages), 96 MiB (project file `PUT`, workspace RPC), 128 MiB (generator uploads), 130 MiB (avatar looks), 512 MiB (project zip upload, restore) |

- The limit is enforced on the bytes as they arrive. A body without `Content-Length`, or with one that lies, is
  cut at the limit. It is not buffered and then measured.
- A body that stops arriving for 60 seconds is dropped (408).
- No route reads more than 512 MiB.
- A `public` route, and a path that matches no route, reads at most the default limit from a caller without a
  valid key or session. No `public` route has a larger limit today; the rule is there for one that would.

### Legacy error shapes

Two surfaces answer errors as `{"detail": "..."}`, the body of the services they replace: every route of a
`studio:*` listener that is a legacy path (not `/docs`, `/openapi.json`, `/api/studio/info` and the
`/api/studio/v1/*` routes there, which use the Moon-Pie shape), and
`/avatar/api/*` on `full` listeners. These routes declare their real `auth` rule and a `renderError` function.
So the errors raised before the handler (401, 403, 413, 429) have that shape too, and auth runs before the body
is read there as everywhere else. The status codes and `Retry-After` are unchanged.

| Surface | Body of a 401 |
|---|---|
| Legacy routes on `studio:*` | `{"detail": "Missing or invalid bearer token"}` |
| `/avatar/api/*` | `{"detail": "A valid API key with the avatar scope is required"}` |

Every other status carries the error's own message in `detail`. On a `studio:<kind>` listener every route with
a rule needs that studio's scope: an `images` key gets 403 on the sound listener.

## API keys

- Format: `mp_<id8>_<43 random characters>`. The `<id8>` part is the key's id and is not secret.
- Only `sha256(key)` is stored. The full key is returned exactly once, by create and by rotate. Nobody, including
  the owner, can read it later. Lookups and comparisons are constant-time.
- Sent as `Authorization: Bearer ...` or `x-api-key`.
- **Scopes**: `llm`, `images`, `3d`, `sound`, `video`, `avatar`, `voice`, `training`, `decisions`, `agents`,
  `projects`, `monitor:read`, `keys:manage`, `downloads:publish`, `admin`. `admin` implies all others. `training`
  (the Training studio, `/v1/training/*`) is in the `owner` and `operator` roles.
- **Limits** per key: `models` (allow-list), `rpm`, `tpm`, `max_concurrent`, `monthly_token_quota`,
  `daily_job_quota`, `priority` (queue class), `ip_allow` (CIDR, IPv4 and IPv6), `expires_at`, `enabled`. 0 means
  unlimited.
- **Rotation**: `POST /api/keys/{id}/rotate` keeps the id, the limits and the usage history and replaces the
  secret. The old secret stops working at once.
- **Delegation**: a key with `keys:manage` (or an operator) manages only the keys it created and cannot grant a
  scope it does not hold; only a full admin can create an `admin` key. A `keys:manage` key cannot hand out more
  than it has (class, rates, quotas, models, addresses, expiry). Keys made by an operator or a `keys:manage` key
  always expire (`settings.auth.operator_key_max_days`, 90) and always have a rate and a concurrency limit
  (`operator_key_max_rpm` 600, `operator_key_max_concurrent` 8).
- **Keys made by keys** stop with their maker: a key whose `created_by` is `key:<id>` is refused (401, audited as
  `parent_revoked`) once any key above it is disabled, expired or deleted, and the key list shows it stopped
  (`parent_active: false`). Revoking a leaked key therefore also revokes everything it minted.
- **Owner accounts**: creating an owner account (`POST /api/auth/users` with `role: "owner"`), resetting the
  password of an owner, changing an owner account (`PATCH /api/auth/users/{id}`) or making someone an owner, or
  removing one takes a signed-in owner; an `admin` API key gets 403. The last enabled owner can be neither demoted,
  disabled nor removed. So does a restore (`POST /api/system/restore` and
  `POST /api/system/backups/:name/restore`), which replaces the users, the keys and possibly the master key.
- **Keys of a deleted user**: a key whose `created_by` is `user:<id>` (and every key it made) is refused once that
  user is deleted (401, audited as `creator_removed`), and while that user is disabled (`creator_disabled`).
  Deleting a person's account revokes what they handed out.
- **Keys are capped by their account**: a key that leads back to a person is held to that account's scopes, class,
  limits and models (the stricter of key and account wins). See [ACCOUNTS.md](ACCOUNTS.md).
- **Disabled keys**: only a full admin turns a disabled key back on. An operator or a `keys:manage` key may switch
  its own keys off, but `enabled: true` on a disabled key answers 403: it may have been an admin who stopped it.
  The same holds for chat identities (`PATCH /api/channels/identities/:id`).
- **`downloads:publish` is a code-signing scope.** A key with it can publish a desktop build that every desktop app
  following this server installs as an update (`PUT /api/system/downloads/{name}`). Treat it like the signing key
  of your releases: give it only to the build machine, with `ip_allow` and an expiry, and rotate it if that machine
  is compromised. Desktop builds that carry an update key check an Ed25519 signature over the feed
  (`latest*.yml.sig`, made on the build machine; the server never has the private key), so with signing in place
  this scope alone can no longer push an update; builds without a key install a server-feed update only after a
  click. See [DESKTOP.md](DESKTOP.md#signed-update-feeds).
- **Legacy import**: `moonpie-server import-legacy-keys --file F` takes `[{plaintext, scopes, name}]`, stores
  only the hashes, prints and logs nothing of the plaintext, and can be run twice. Imported keys are flagged
  `legacy`. They are as strong as the old key was: the old stack kept its keys in plaintext files and browsers, so
  rotate them when clients can be updated.
- A disabled, deleted or expired key stops working on the next request. Agents that run under it stop at their
  next model call.
- Every rejected credential is written to the audit log (never the credential itself) and counted against the
  address.

## Secrets at rest

`$MOONPIE_HOME/secrets/` (mode `0700`) holds everything secret. `config.json` holds none.

| File | What |
|---|---|
| `master.key` (`0600`) | 32 random bytes. The AES-256-GCM key for values sealed in the database |
| `tunnel-token` | The cloudflared tunnel token. Passed to cloudflared in its environment, not on its command line |
| `setup-token` (`0600`) | One-time first-run token; deleted when setup completes ([Setup](#setup)) |
| `smtp-password` | Optional. The SMTP password, sealed with the master key (not plain text). Set through `PUT /api/mail/password` or `moonpie-server mail-password` |
| `hf-token` | Optional. A Hugging Face access token for gated model downloads, put there by the owner ([Model downloads](#model-downloads)) |
| `upstream-<name>` | Upstream bearer tokens named by `models.llm[].api_key_secret`. Only names starting with `upstream-` are accepted, and the files above are refused by name, in the config schema and again when the token is read: an admin key cannot point a model at its own server and have it send `tunnel-token` or `master.key` there |

Sealed with the master key: TOTP secrets, and the `env` and `headers` values of a project's MCP servers (read
back through the API as `***`).

Stored hashed, not sealed: passwords (scrypt), API keys (SHA-256), session ids. Email codes, link tokens and TOTP
backup codes are stored as keyed hashes (HMAC-SHA256 under a key derived from the master key).

`moonpie-server doctor` checks the modes of `secrets/` and `master.key`.

If `master.key` is lost, sealed values cannot be read: users must set up TOTP again (and get new backup codes), MCP
secrets and the SMTP password must be entered again, and pending email codes stop working. Passwords and API keys keep working (they do not depend on it).

## Listeners and profiles

A listener's profile decides which routes exist on it ([API.md](API.md#listener-profiles)). A listener builds its
router only from the routes of its profile, so an admin route cannot be reached through a `public-api` or
`studio:*` listener at all: it is a 404 there, not a 403.

- `/internal/*` cannot be registered on any listener. The route registry refuses it at start.
- The default configuration has one listener, `127.0.0.1:7700`, profile `full`.
- `hosts` can map a `Host` header to a narrower profile. It only narrows.
- **`public-ui`** (SEC-F05): the web UI and every `full` route that is not an admin route, with the session cookie.
  Left out: `/api/settings*`, `/api/auth/users*`, `/api/system/backup`, `/api/system/restore`,
  `/api/system/network`, `/api/system/update-check`, `/api/system/update`, `/api/system/downloads/*`, `/api/backups*`, `/api/logs*`,
  `/api/audit`, `/api/monitor/audit`, `/api/models/downloads*`, `/api/models/uploads*`, `/api/tunnel*`,
  `/api/mail*`, `/metrics`, every `setup` route, and every route only `admin` or `downloads:publish` may call
  (`publicUiServes` in `apps/server/src/http/registry.ts`). Map a public UI hostname there (its own listener, or
  `hosts` → `public-ui`) and keep administration on loopback or behind Cloudflare Access.
- **Host check** (SEC-F01, `settings.network.host_check`: `off` by default, `report`, `enforce`): on `full` and
  `public-ui` listeners a request (and a WebSocket upgrade) whose `Host` is not a known name answers 421
  `misdirected_request`. Known: `localhost`, `127.0.0.1`, `[::1]`, `*.localhost`, the hosts of
  `settings.network.public_urls`, the keys of `hosts`, the listeners' own addresses and
  `settings.network.allowed_hosts`. It stops a DNS-rebinding page from reading the UI's answers through a browser on
  this machine, and gives the WebSocket rule "Origin equals Host" a known Host to compare with. `report` logs each
  unknown name once and answers as before.

### What the tunnel can reach

cloudflared connects to loopback ports you choose in the Cloudflare dashboard. Map public hostnames to
`public-api` and `studio:*` listeners. Then the tunnel reaches `/v1/*`, `/health`, `GET /api/auth/whoami` (what
the presented key may do) and the legacy studio routes, and nothing else.

`GET /metrics` and every `/api/monitor/*` route exist on `full` listeners only (scope `monitor:read`). A
`public-api` listener serves no monitor route.

If you map a hostname to a `full` listener (to use the web UI from outside), the whole admin API is reachable
from the internet behind the owner password. In that case turn on TOTP or passkeys, keep the lockout settings, and
consider a Cloudflare Access policy in front. A `public-ui` listener serves the UI without the admin routes.

The agent routes (`/api/projects*`, `/api/sessions*`, `/api/fleets*`, `/api/agents/info`) are on `full` listeners
only, unless `agents.expose_public_api` is turned on.

### Client address

`CF-Connecting-IP` and `X-Forwarded-For` are believed only from a peer listed in `settings.network.trusted_proxies`
(default `["tunnel"]`); from anyone else they are ignored and the TCP peer is the client. `tunnel` is Moon-Pie's own
`cloudflared` child: on Linux the server asks the kernel which process holds the other end of the connection
(`/proc/net/tcp*` and `/proc/<pid>/fd`), so another program on this machine cannot claim to be the tunnel and pick
an address that passes a key's `ip_allow`. On systems without `/proc` a running tunnel's loopback peers are trusted.
A reverse proxy or `tailscale serve` of your own is listed by address (`127.0.0.1`, `::1`); every program that can
connect from a listed address can then name its own client address. `CF-Connecting-IP` is believed only from the
verified tunnel. From a listed proxy address only `X-Forwarded-For` counts, read from the right: the client is the
right-most entry that is not itself a listed proxy, so entries a client writes in front are skipped
(`apps/server/src/http/client-ip.ts`). `ip_allow`, the per-address limits, sign-in throttling and the audit log use
that address.

### Browser protections

These headers are set on every response before routing, so errors, unknown paths and streams carry them
(`apps/server/src/http/security.ts`):

| Header | Value |
|---|---|
| `X-Content-Type-Options` | `nosniff` |
| `X-Frame-Options` | `DENY` |
| `Referrer-Policy` | `no-referrer` |
| `Cross-Origin-Opener-Policy` | `same-origin` |
| `Cross-Origin-Resource-Policy` | `same-origin`. No other site can embed a response (image, download, JSON) through a no-cors request. CORS requests from an allowed origin are not affected |
| `Permissions-Policy` | `camera=(self), microphone=(self), geolocation=(), payment=()` (the avatar page needs the microphone and, optionally, the camera; same origin only) |
| `Content-Security-Policy` | See below |
| `Cache-Control` | `no-store`, on `/api/*`, `/v1/*`, `/health` and `/metrics` |
| `Strict-Transport-Security` | `max-age=31536000`, only when the request arrived over HTTPS |

**CSP for API responses.** On `/api/*`, `/v1/*`, `/health`, `/metrics`, and on everything a `public-api`
listener answers:

```
default-src 'none'; frame-ancestors 'none'
```

API responses are data, never documents: nothing may load from them or frame them.

**CSP for the web UI** (every other path on `full` and `studio:*` listeners):

```
default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; font-src 'self' data:; connect-src 'self' blob:; worker-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'
```

Every source beyond `'self'` is there for something the app does:

| Directive | Why |
|---|---|
| `script-src 'self'` | No inline script, no `eval`, no remote origin. No `blob:` and no `'wasm-unsafe-eval'`: the app uses no WebAssembly (the 3D viewer loads no DRACO, KTX2 or meshopt decoder) |
| `style-src 'unsafe-inline'` | React `style` attributes (charts, layout) and the two inline `<style>` rules of `index.html`. Inline styles cannot run script |
| `img-src data: blob:` | `data:` for inline SVG in the stylesheets and `data:image/*` previews. `blob:` because result files need a credential: the app fetches them and shows them through object URLs |
| `media-src blob:` | The same object URLs in `<audio>` and `<video>` |
| `font-src data:` | One small font the stylesheet embeds |
| `connect-src blob:` | `fetch` of the app's own object URLs: the 3D viewer reads a GLB and its embedded textures through `blob:` URLs, and the waveform reads the audio bytes. A `blob:` URL can only name data the page already holds, so it opens no way out |
| No `data:` in `connect-src` | Nothing in the app fetches a `data:` URL |
| `worker-src 'self'`, no `blob:` | The app creates no worker |

`apps/server/test/security/csp.test.ts` pins both values.

**CORS** is an allow-list (`settings.cors.origins`, empty = same origin only). `*` allows any origin for
key-authenticated calls. `Access-Control-Allow-Credentials` is never sent, so a cross-origin page can call the
API with a key and never with the owner's cookie. A preflight from an origin that is not allowed gets 403. `*` does
not cover `/api/auth/*` (sign-in, recovery): otherwise any page a visitor opens could spread password and recovery
code guesses over its visitors' addresses and read the answers. An origin listed by name still reaches them; the
web UI is same-origin and not affected.

## Rate limits

| Level | Setting | Default | Answer |
|---|---|---|---|
| Per address, before auth | `settings.limits.ip_rpm` | 600 / minute | 429 |
| Failed credentials per address | `settings.limits.ip_auth_failures_per_min` | 30 / minute | 429 |
| Sign-in attempts per address | fixed | 10 / minute | 429 |
| Per key | `rpm`, `tpm`, `monthly_token_quota`, `daily_job_quota` | unlimited | 429 with `Retry-After` |
| Per key, concurrency | `max_concurrent` | unlimited | The request waits in the queue |
| Global, generation routes | `settings.limits.global_rpm` | off | 429 |
| Queue | `settings.queue.max_length`, `max_wait_s` | 512; 300 / 900 / 86400 s | 503 `queue_full` / `queue_timeout` |
| Jobs per kind | `generators.max_active` | image 12, 3D 8 | 429 |
| Body size | `settings.limits.body_bytes`, `llm_body_bytes` | 1 MiB, 64 MiB | 413 ([Auth before the body is read](#auth-before-the-body-is-read)) |
| Open streams per credential | `settings.limits.streams_per_credential` | 32 | 429 with `Retry-After: 5` |
| Open streams per address | `settings.limits.streams_per_ip` | 64 | 429 with `Retry-After: 5` |

Rate-limit counters are in memory and reset on restart. Per-address limits count an IPv6 client by its /64.

### Open streams

Requests are bounded by rates. A server-sent event stream or a WebSocket costs a socket, a subscription and a
heartbeat for as long as the client likes, so these are bounded by count
(`apps/server/src/ratelimit/streams.ts`).

- Two settings, both read live: `settings.limits.streams_per_credential` (32) and
  `settings.limits.streams_per_ip` (64). 0 means unlimited.
- Subjects: an API key (`key:<id>`), a signed-in user (`user:<id>`), and the client address (`ip:<address>`; an
  IPv6 address counts as its /64). A stream with a credential counts under both its credential and its address.
  The credential's count follows it across addresses and listeners.
- A stream over a limit is refused before it opens: 429 `rate_limited` with `Retry-After: 5`, in the error
  shape of the route. A WebSocket gets that plain HTTP answer instead of the handshake.
- The slot is taken after authentication, so a refused credential takes none. It is given back when the
  response or the socket closes, however that happens.

Counted: `GET /api/monitor/stream`, `GET /api/pool/events`, `GET /api/models/downloads/{id}/events`,
`GET /api/sessions/{id}/events`, `GET /api/fleets/{id}/events`, `GET /v1/jobs/{id}/events` (also its legacy copy
and its `/api/studio/v1` copy on `studio:*` listeners), `WS /api/sessions/{id}/ws` and
`WS /api/projects/{id}/workspace`.

Not counted: streaming LLM answers (`POST /v1/chat/completions` and the other LLM routes with `stream: true`)
and avatar turn streams. Those are requests that end when the generation ends. The client cannot hold them
open; the queue, the key's `rpm`, `tpm` and `max_concurrent`, and the global rate bound them.

### Regular expressions from requests

A pattern a client sends (the project `grep` of agents and the remote workspace, the dataset `filter` `regex`, the
image caption find and replace with `regex: true`) never runs on the server's event loop, where one pattern that
backtracks (`^(a+)+$`) would stop every listener. It runs in a small pool of worker threads
(`apps/server/src/util/regex-worker.ts`); a worker that passes its deadline is terminated and the request fails:
grep with `ETIMEDOUT` after 10 s of matching, the dataset operations with 422 after 5 s, before anything is written.
Grep skips lines longer than 20,000 characters and returns at most 2000 matches with at most 20 lines of context.
The event loop is watched as well: a stall over 2 s is logged and raises the `event_loop_stalled` alert, and the
systemd unit can restart a server that stays frozen (`deploy/systemd/README.md`).

## The agent sandbox

Server-side agents run model-chosen commands. Every such command, every background process, every stdio MCP
server, every `git clone` and every command of the remote workspace runs inside one sandbox. File tools do not
run commands: they act in the server process, confined to the project directory.

| Backend | When | Meaning |
|---|---|---|
| `bubblewrap` | `bwrap` is installed and can create a user namespace (probed at start) | The secure backend, described below |
| `unavailable` | No working bubblewrap and `agents.allow_unsandboxed` is false (the default) | Commands are refused. The bash tools are not offered. File tools still work. `git clone` answers 503 |
| `restricted` | No working bubblewrap **and** `agents.allow_unsandboxed: true` | No isolation at all: commands run as the server user. Reported as `secure: false`, `INSECURE` in `GET /api/agents/info` and on every session |

`GET /api/agents/info` shows the backend in use. There is never a silent fallback to `restricted`.

What a bubblewrap sandbox is:

- **File system**: `/usr`, `/bin`, `/lib*` read-only; a minimal `/etc`; a fresh `/dev` with the standard nodes
  only (no GPU devices, no disks); private `/tmp` and home, empty for every command and capped at
  `limits.tmp_mb`; the project directory read-write, with `.moonpie` and `.git/hooks` inside it read-only. Not mounted: the data
  directory (secrets, database, other projects), the server user's home, the host's `/proc`.
- **Namespaces**: user (the server user appears as an unprivileged `agent`), pid, ipc, uts, cgroup, and network
  unless the project's network is `host`. The environment is cleared, including the launcher's: bubblewrap itself
  (pid 1 inside, whose environment a command can read) is started through `env -i` with only `PATH` and the
  systemd variables, never with the server's own environment.
- **Network**, per project:
  - `none`: no network.
  - `egress` (default): no network except a proxy run by the server. The proxy resolves names itself and
    connects only to public addresses, on ports 80 and 443. The host's loopback services (admin API, llama-server, workers), the LAN
    and cloud metadata addresses are unreachable, directly and through the proxy. Needs `/usr/bin/python3`;
    without it `egress` falls back to `none`. Optional allow-list `agents.sandbox.egress_hosts` (default null =
    any public host): a host not on it is refused with 403. Traffic is counted per project (each project's
    sandboxes have their own proxy socket): `GET /api/projects/{id}/egress`.
  - `host`: the host's network, loopback included. Only when the owner sets
    `agents.sandbox.allow_host_network`; otherwise a project that asks for it gets 403.
- **System calls** (`agents.sandbox.seccomp`, off by default): a seccomp filter loaded by bubblewrap refuses
  ptrace, mount, keyrings, bpf, userfaultfd, perf_event_open, io_uring, modules, kexec, open_by_handle_at, new user
  namespaces (`clone`/`unshare` with `CLONE_NEWUSER`, `clone3` answers ENOSYS), setns and 32-bit/x32 calls with
  EPERM. x86_64 and arm64; elsewhere it is skipped with a warning.
- **Limits**: wall clock per command and per background process, rlimits (processes, open files, CPU seconds,
  file size, no core dumps). With a systemd user session each command also runs in a transient scope with
  `MemoryMax`, `TasksMax` and `CPUQuota`.
- **Disk**: byte and file quotas are exact for writes through the API and the file tools. Commands are bounded
  by the file-size rlimit and a periodic measurement (every `agents.projects.quota_check_interval_s`): a project
  found over quota has its commands killed and new ones refused. A session's stdio MCP servers are measured and
  stopped the same way, and do not start in a project that is over quota.
- **Output**: what a command prints is kept up to 1,000,000 characters per stream by default (head and tail, the
  middle is dropped); a remote-workspace client may ask for at most 2,000,000.

Permission modes are a second line, not the first: `agents.sessions.max_mode` (default `auto`) caps what any
credential may use, and `bypass` exists only where the owner configured it. A request above the cap is refused
with 403, not lowered. A cap lowered later applies to existing sessions and fleets too: each run starts at most at
the credential's cap as it stands then (the session's mode is lowered to it). `agents.sessions.deny_rules` refuse tool calls in every mode, `bypass` included (by
default writing git hooks, git config and the harness's `.moonpie/` folder); a path rule matches the path as
written and the path it really leads to through symlinks. The `computer` tool is never available on the server.

Shared projects: a key a project is shared with does not get the owner's MCP servers (they run with the owner's
sealed `env` and `headers`) unless a server is marked `"shared": true`, does not see hook commands or an MCP
server's command, arguments and URL (only its name, transport and switches), and runs the owner's hooks only in
`auto` or `bypass` mode. A credential capped below `auto` runs no hooks, no stdio MCP servers (its sessions skip
them, and it may not add or change one: 403) and no remote workspace commands (nor list their background
processes). "Always allow" saves only the suggested rule or a narrowing of it, never `*`, a bare tool
that runs commands, `mcp__*` or a rule for `schedule_task`.

Residual risks:

- A kernel or bubblewrap vulnerability. Turn on `agents.sandbox.seccomp` to narrow the system call surface (off by
  default).
- Data exfiltration to the public internet in `egress` mode. This is by design; use `none` for a project that
  holds anything sensitive, or `agents.sandbox.egress_hosts` to name the only hosts data may go to. The proxy
  counts traffic per project; it has no traffic limit.
- Memory exhaustion where no systemd user session exists (then there is no memory limit).
- Disk overshoot between two quota checks.
- The sandbox maps the server user; it is not a separate OS account per project.
- `restricted` mode protects nothing.

The table of threats, controls and the tests that prove each control is in `apps/server/README.md`, "Security:
threats, controls, tests". [AGENTS.md](AGENTS.md#the-sandbox) describes the sandbox from the user's side.

The desktop app is different: its agent runs on the user's own machine with the user's own rights, and its
safety comes from the permission modes and the shell classifier, which are a convenience and not a sandbox
([DESKTOP.md](DESKTOP.md)).

## Worker isolation

- `llama-server` replicas and Python model workers are children of the server. They bind to loopback only.
- A worker accepts a request only with the shared secret in `X-MoonPie-Worker-Token` (every route except
  `/health`). The token reaches the worker through its environment.
- A `llama-server` replica takes a key of its own (random per replica, `LLAMA_API_KEY` in its environment, never in
  argv or the log) on every endpoint but `/health` and the model list. Only the gateway, the monitor's scrape and
  the model test send it, so another local user (or a project with `network: host`) cannot run inference without
  a key, quota or usage record, nor read `/slots` and `/metrics`. Tools that called a replica's port directly
  (`llm.port_base`, 7300 and up) get 401: go through the gateway instead.
- A port can be taken between the server's free-port check and the child's bind. Before a child counts as started,
  what answers on its port must prove to be that child, without being handed any secret: a worker answers
  `GET /health?nonce=N` with `proof` = HMAC-SHA256(token, N); a replica refuses `GET /props` with a wrong key and
  answers it with its own. The child must also still be alive. Otherwise it is killed and ends `failed` (never
  `running`), so the worker token and chat requests never reach a process that took the port.
- Children get a minimal environment: `PATH`, `HOME`, `LANG`, `LC_ALL`, `TMPDIR`, `LD_LIBRARY_PATH`, `USER`, plus
  what their spec names. None of the server's secrets. A CPU-only replica gets `CUDA_VISIBLE_DEVICES=""`.
- Each child runs in its own process group and is killed as a group. Leftovers from a crashed server are found
  by pid and start time at the next boot and killed (pool workers through `state/`, supervised children such as
  llama-server replicas and the tunnel through their pid file, which records the start time too).
- Files a worker keeps between jobs under `outputs/` are never fully unpickled: 3D voxel data and avatar latents load
  with `torch.load(weights_only=True)`, avatar blend data is `.npz` (an older look's `blend.pkl` goes through an
  arrays-only unpickler; `workers/common/moonpie_worker/safeload.py`). `input_dir` of a job and the voice worker's
  `help_dir` must lie inside the worker's read or write roots. Weight files staged in `/dev/shm` are written under a
  random name opened with `O_EXCL | O_NOFOLLOW`.
- The video worker's pair mode meets its second rank through a FileStore in a private `0700` directory (no TCP
  store listens), keeps gloo and NCCL on loopback (`GLOO_SOCKET_IFNAME=lo`, `NCCL_SOCKET_IFNAME=lo`) and sends its
  control messages as JSON, not pickle.
- Workers cannot call the admin API: they hold no key, and nothing listens for them.
- Workers run as the same OS user as the server. They are trusted code from this repository; the isolation here
  is about containment of faults, not about a hostile worker.
- Uploads to generator routes are typed by their first bytes, never by file name, with size and pixel limits.
  Output files are served with their media type, `Content-Disposition` and `nosniff`. An MP3 must show a valid MPEG
  frame header after its ID3 tag ("ID3" followed by anything is not audio).
- **ffmpeg never probes user data.** A file ffmpeg reads (voice clone uploads, transcriptions, avatar looks and voice
  samples, 3D input pictures, sound exports, music references, song covers, the avatar-video worker's clips and
  speech) is first typed by its first bytes and refused unless it is audio, video or an image; the sniffed type is
  handed to ffmpeg as `-f` (the avatar-video worker does this for every input in `av_lib/media.py` `guarded`; its one
  concat listing, which names only files it made, gets `concat` added to its own whitelist). Every ffmpeg and ffprobe the server or a
  worker starts on such data also runs with `-protocol_whitelist file,pipe,fd` and a `-format_whitelist` of audio, video
  and image demuxers before every `-i` (`generators/media.ts` `guardInputs`, `workers/common/moonpie_worker/media.py`
  `guard`). Without this, a DASH manifest (MPD) or HLS playlist uploaded as "audio" makes ffmpeg fetch the URLs inside
  it (http, https, file): SSRF from the server. Workers no longer decode with librosa/audioread, whose ffmpeg backend
  probes. Not covered: libraries that decode in process (`soundfile`, `torchaudio` inside ACE-Step) read only what the
  server already typed.
- Children of a worker (ffmpeg, ffprobe, Blender, the avatar motion helper, the avatar-video worker's ffmpeg) get the
  worker's environment without `MOONPIE_WORKER_TOKEN`.
- Album titles and artists drawn on a cover go to ffmpeg's `drawtext` from a file with `expansion=none`: `%{...}` in
  a title is drawn as written, never evaluated.
- A path input (`{"path": ...}`) may name files under `$MOONPIE_HOME/outputs` and `$MOONPIE_HOME/models`, the job's
  own directories and configured read roots; never `$MOONPIE_HOME/secrets`, `db`, `projects` or `config.json`, even
  when a configured read root contains them.
- The background-removal model (`cutout`, BiRefNet) runs repository code (`trust_remote_code`): it is loaded at the
  commit pinned in its manifest, never `main`. Workers whose weights are installed up front (image, cutout, sound,
  sound-sa3, 3d, 3d post, video, avatar) start with `HF_HUB_OFFLINE=1`. The voice worker does not: it fetches Kokoro
  voices that are not cached yet and the hub's voice list on first use (see its manifest); set `HF_HUB_OFFLINE=1` in
  `pool.models.voice.spawn.env` once every voice is downloaded.
- `_dev` in a generation request (per-request overrides of a development stand-in's spec) is honoured only for the
  GPU-free fake worker (`workers/dev/fake_worker.py`) or an admin.
- PBR bakes (hidden GPU jobs behind 3D previews and exports) count against the key's daily job quota and the 3D queue
  limit, run one at a time per model and two at a time per key, and are made only at the workbench's sizes (faces 10k,
  50k, 100k, 200k or 500k; textures 512 to 4096 px).
- `llama-server` replicas: `extra_args` cannot set `--host`, `--port`, `--api-key`, `--api-key-file`, `--path` or the
  TLS files, in any spelling llama.cpp accepts (`--api_key`, `--api_key=x`, `--ssl_key_file`: `_` is read as `-`);
  they are dropped and the server's own values hold. A client cannot pick a slot (`id_slot`, `slot_id`) or
  switch the prompt cache (`cache_prompt`), and answers carry no prompt-cache figures (`timings.cache_n` is folded into
  `prompt_n`; cached-token counts are 0), so one key cannot probe the cached prompt prefixes of another. The server's
  own usage records keep the real cached counts.
- Avatar looks, presets and voices without an owner (built in or imported) may be used by every avatar key; only an
  admin may delete or rebuild them (`force` prepare, or a prepare with another `chin` than the look was prepared
  with). Turning the avatar off (`POST /v1/avatars/power {on:false}`) ends every user's call and needs an admin.
- **Training** (`/v1/training/*`, scope `training`, [TRAINING.md](TRAINING.md)): datasets and runs belong to the key
  or user that made them (admins see all). A run holds a whole GPU for as long as it trains, so a `training` key can
  keep a card busy for days: give the scope only to people who may do that, and use `daily_job_quota` and
  `max_concurrent` on their keys. **The training worker downloads from the Hugging Face Hub** what a request names:
  base models (`base.repo`, `options.teacher_hf`, `pretrain.tokenizer_from`) and datasets (`/datasets/import`), into
  `${MOONPIE_TRAIN_MODELS}`. Those names must be `owner/name`: a local path (another owner's model directory, any
  readable folder of tokenizer files) is refused by the server and again by the worker. A model repo can ship Python that runs at load (`trust_remote_code`); the worker must not
  enable it for repos a caller names. Downloads are as large as the repo (tens of GB) and fill that disk. The server
  does not pass `secrets/hf-token` to workers; a gated base (Llama, Gemma) needs a token set up for the worker itself.
  Uploaded dataset files are typed by their first bytes and parsed by the worker (pandas / pyarrow) only for JSON,
  CSV, Parquet, Markdown and zips of text. Synthesis calls LLM library models as the caller (it needs the `llm` scope
  and the key's model allow-list applies). Adding a trained model to the LLM library (`register`) is for admins only;
  the GGUF is hard-linked into `models/llm`, and `outputs/train` becomes one of the library's allowed roots.
- The optional `moonpie-sensors` helper runs as root with no capabilities, no network and a read-only file
  system; it only writes one JSON file. See `sensors/README.md`.

### Design: unix sockets for workers and replicas (SEC-F02, not implemented)

Today every replica and worker listens on a loopback TCP port (`pool.port_base` and up for `llama-server`, `--port`
from the pool scheduler for Python workers), protected by a per-replica key or the worker token. Any local process
can connect to those ports, a freed port can be taken by another process between the pool's choice and the child's
bind, and the SSRF guards must keep the range off-limits. Unix sockets would remove all of that: a socket file in a
0700 directory (`state/sockets/<id>.sock`) can only be opened by the server's user, cannot be raced for, and is no
URL a fetch can be pointed at.

The plan, behind `pool.unix_sockets` (default false), one family at a time:

1. **Python workers** (`workers/common`): `uvicorn --uds <path>` in place of `--port`; the PROTOCOL handshake
   reports the socket path; the server's worker client sends through an undici `Agent({ connect: { socketPath } })`.
   Health probes use the same agent. Token checks stay (defence in depth).
2. **`llama-server` replicas**: recent llama.cpp builds listen on a unix socket when `--host` ends in `.sock`;
   each binary in use (the two builds in production) must be checked first, with TCP kept for a build that cannot.
   The gateway proxy, the monitor's metrics scrape and the slot queries move to the same undici agent.
3. **Workers that talk to each other** (avatar video → voice, the FileStore rendezvous) get the socket path in their
   environment instead of a port.
4. Remove the port range from the SSRF deny list only once the setting is the default and no TCP child is left.

Not done in this round: it changes the pool scheduler's spawn path (another change was in flight there) and needs
every worker image retested on the GPUs. The owner decides when to schedule it.

## SSRF guards

Every fetch the server makes on behalf of a client goes through one guarded fetch:

- http and https only; no credentials in the URL.
- Every DNS answer must be a public address. Loopback, private, link-local, CGNAT and similar ranges are refused.
- The connection is pinned to the address that was checked (no DNS rebinding).
- Each redirect hop is checked again.
- One overall deadline covers the whole fetch, every hop included (by default three idle periods, at most two
  minutes), so a server that trickles bytes cannot hold a request open; streamed downloads may set their own.

It is used by `/v1/tools/web-fetch` and `/v1/tools/web-search`, the `web_fetch` tool of server-side agents,
the monitor's alert webhook, schedule webhooks and job webhooks (`callback_url`, which never follow redirects). An
admin may let job webhooks reach private and loopback addresses with `generators.callbacks.allow_private`; even
then link-local (cloud metadata), multicast and unspecified addresses are refused. The sandbox egress proxy applies the same rule (public addresses only, pinned to the
address it checked). `git clone` URLs must be
https, without credentials, resolve to public addresses, and the clone runs inside the sandbox behind the proxy.
An http MCP server's URL must resolve to a public address (checked when the server is started, not on every
request).

Media URLs in LLM requests (`image_url`, `input_audio`, `input_video`, `audio_url`, `video_url`, an Anthropic
`source` of type `url`, also inside tool results) never reach a managed `llama-server`, which would download them
itself and, in some builds, without an address check. Before a request goes to a managed replica
(`apps/server/src/llm/media.ts`), `data:` URIs and base64 pass, any other scheme is refused with 400, and http(s)
URLs are fetched by the guarded fetch (at most 3 redirects, 10 MiB per file, 8 files and 32 MiB per request, 20 s
per file), checked by their first bytes to be the expected kind of media and sent as data
(`settings.llm.remote_media: inline`), or refused with 400 (`refuse`). Models of type `external` get the request
as sent.

What is refused, in every one of these places:

- A scheme other than http or https (model downloads and `git clone`: other than https).
- A URL with a user name or password.
- A name that does not resolve, and a name where any one answer is not public. Not public: loopback, the
  private ranges, link-local (cloud metadata addresses included), CGNAT, multicast, documentation and reserved
  ranges, IPv6 unique-local and link-local, and the IPv6 transition prefixes that carry an IPv4 address inside
  (NAT64, 6to4, Teredo), and the IPv4-compatible (`::/96`) and IPv4-translated (`::ffff:0:0:0/96`) forms.
- Where the server follows redirects (web fetches, the alert webhook, model downloads): a redirect to any of the
  above, and more redirects than the limit (5 for web fetches and model downloads, 2 for the alert webhook).

### Model downloads

`POST /api/models/downloads` (scope `admin`, `full` listeners) makes the server fetch a file from a URL the
caller names. The rules (`apps/server/src/admin/model-download.ts`):

- https only. No credentials in the URL.
- The host must be on `settings.models.download_hosts`. Default: `huggingface.co`, `cdn-lfs.huggingface.co`,
  `cdn-lfs-us-1.huggingface.co`, `cdn-lfs-eu-1.huggingface.co`, `*.hf.co`.
- Every redirect hop passes the same three checks again, is resolved, must be a public address, and the
  connection is pinned to the checked address. Neither a redirect nor DNS can point the server at loopback, the
  LAN or a metadata address.
- The file goes to `models/llm/<name>` only. The name is taken as given or refused; an existing file is not
  replaced without `overwrite: true`.
- A resume repeats every check of a new request.

**Hugging Face token.** For gated and private repositories the owner puts an access token in
`$MOONPIE_HOME/secrets/hf-token` (one line, mode `0600`).

- It is read from the file when a transfer starts. No restart is needed.
- It is sent as `Authorization: Bearer` to `huggingface.co` over https, and (for the training Dataset Library) to
  the dataset viewer `datasets-server.huggingface.co`, and to no other host. This is decided for every redirect hop
  from that hop's URL, so the CDN a `resolve` link redirects to never receives it, and neither does any other host
  on the allow-list.
- The Dataset Library uses it only for admins (`generators.training.hub_token_for`, default `admin`): for any other
  `training` caller the browser, previews, preview pictures and downloads go to the hub without it, and a private or
  gated dataset answers 403 ("ask the owner"), so a training key cannot read the owner's private datasets.
- It is never logged and never returned: `GET /api/models/downloads` says `hf_token_configured` (a boolean). It
  is not written to the download list (`state/model-downloads.json`), the part file or the audit log.
- It is not in a backup, with or without `include_secrets`.
- A file that other users can read is still used, with a warning in the log that names the file and its mode.
  A file that is not one token on one line is ignored, with a warning. The warnings never show the content.
- A 401 or 403 from the hub fails the download with a message that names `secrets/hf-token`.

### Model makers' logos

The Models page shows the logo of each model's maker. The **server** fetches it; the page and the desktop app
never contact Hugging Face, and the web CSP stays `img-src 'self' data: blob:`.

- `GET /api/models/hub/avatars/{name}` (scope `admin`) takes a hub user or organisation name only
  (`[A-Za-z0-9][A-Za-z0-9._-]*`, no `..`).
- `GET /api/models/makers/{name}/logo` is open to any signed-in user (the Studio's engine pickers show the
  generator models' makers), but only for a fixed list of known model makers: any other name is refused before
  anything is fetched.
- `GET /v1/training/hub/avatar/{name}` (scope `training`) shows the logos of dataset makers in the training
  Dataset Library, for any valid hub name: a `training` key can make the server ask the hub for the public logo of
  an arbitrary account (same name check, same hosts, same cache and budget as above).
- The server asks `huggingface.co/api/organizations/{name}/avatar`, then `/api/users/{name}/avatar`, and fetches
  the picture it names over https from a host on `settings.models.logo_hosts` (default
  `cdn-avatars.huggingface.co`). Every hop is resolved, must be public and is pinned, as for downloads. The Hugging
  Face token goes to the API host only, never to the CDN.
- Only PNG, JPEG, WebP and GIF of at most 512 KiB are kept, recognised by their bytes, not the hub's
  `Content-Type`. An SVG (the hub draws one for accounts without a picture) is never stored or served.
- Pictures are served with `X-Content-Type-Options: nosniff` and `Content-Security-Policy: default-src 'none';
  sandbox`. They are cached in `state/hub-logos/` (mode 0600, at most 32 MiB, oldest out first) for
  `logo_cache_days`.
- Logo requests have their own per-minute budget (`hub_requests_per_min`), so they never use up the search's.
  An empty `logo_hosts` turns logos off.

## Logging and stored bodies

- Every request is recorded with key, model, route, class, queue wait, time to first token, token counts,
  duration, finish reason and error. **Prompts and responses are not stored** unless the owner turns on
  `settings.logging.store_bodies`; then up to `body_max_bytes` per request are kept, and they are readable only
  with the `admin` scope (`GET /api/monitor/requests?bodies=1`).
- Request records and usage events are kept `settings.logging.retention_days` (400).
- The logger redacts credential fields. The audit log drops them. Children's logs are scrubbed of the tokens
  they were given.
- The audit log records every admin action and every authentication failure: who, what, from where, when.
  A failed sign-in never records the user name as typed (people type passwords into that field): an existing
  account is named by its id, anything else by a keyed hash (`name:<16 hex>`, HMAC under the master key).
- `GET /api/monitor/audit` with `monitor:read` only (viewers, dashboard keys) returns entries without `target` and
  `ip`; an admin sees them.
- Agent transcripts and event logs are files in the project (`.moonpie/sessions/`). They hold the full
  conversation, including file contents the agent read. Anyone who can see the project can read them.
- Monitor routes never return a key, a key hash or a prompt.
- Incognito requests (`X-MoonPie-Incognito`) are recorded without bodies or a client address whatever
  `store_bodies` says; their media is kept apart and deleted when the session ends. What that does and does not
  hide: [INCOGNITO.md](INCOGNITO.md).

## Backups

`POST /api/system/backup` (scope `admin`) returns the database, `config.json` and a manifest. The database holds
password hashes, key hashes, TOTP secrets (sealed) and, if enabled, stored bodies: treat a backup as sensitive.

- The master key is included only with `?include_secrets=1`; such an archive must be guarded like the key
  itself. Without it the sealed values in the archive cannot be read on another machine.
- `master.key` is the only file of `secrets/` a backup can hold. The tunnel token, the setup token, the Hugging
  Face token and upstream bearer tokens are never in a backup.
- `?include_projects=1` adds the project trees, per-owner agent memory and skills. Project trees hold agent
  transcripts. Links are left out, because a link can point anywhere on the host.
- `?include_voices=1` adds the voice library (cloned voices are recordings of real people) and
  `?include_favourites=1` the files of starred studio results. No other generated files, and never incognito ones.
- A restore is staged and applied at the next start. It extracts entries only below the project trees, the voice
  library and job folders of the studio library, and ignores `..`, absolute paths and links. Voice and starred
  files are only added where none exists; a restore never overwrites one.
- Scheduled backups (`backups.schedule`) are written by the server with mode 600 into a folder with mode 700. They
  follow the same rules: the master key only with `backups.include_secrets`. Listing, downloading, deleting and
  restoring them needs scope `admin`, only file names of Moon-Pie backups are accepted, and each action is audited.

See [OPERATIONS.md](OPERATIONS.md#backup-and-restore) and [Scheduled backups](OPERATIONS.md#scheduled-backups).

## By design

These are decisions, not defects. Each is a consequence of who Moon-Pie trusts ([Threat model](#threat-model)).

- **`admin` is the machine.** An `admin` key or an owner session can set the binary and arguments of a model or
  a worker (`models.llm[].binary`, `settings.llm.binary`, `pool.models.*.spawn`). That is command execution as
  the service user. Give the scope only to whom you would give a shell.
- **`agents.allow_unsandboxed`.** With it, and without a working bubblewrap, agent commands run as the server
  user with no isolation. It is off by default, there is never a silent fallback to it, and it is reported as
  `secure: false` and `INSECURE`. It exists for machines that cannot run bubblewrap and whose owner accepts
  that.
- **Network `host` is an owner opt-in.** A project can use the host's network, loopback included, only when the
  owner set `agents.sandbox.allow_host_network`. Otherwise asking for it is a 403.
- **`egress` lets an agent send data out.** The proxy stops it from reaching inside; it does not stop it from
  reaching the public internet. Use `none` for a project that holds anything sensitive.
- **The shell classifier is a convenience, not a boundary.** It reduces approval prompts in `ask` and `auto`
  mode. On the server the boundary is the sandbox; in the desktop app there is none beyond the permission
  modes. It rates a command `safe` only when no option it knows can run code or write (heredoc and arithmetic
  substitutions, `sed e/w/r`, `tar --to-command`, `git --ext-diff`, `GIT_*`/`LESS*`/`PS4` prefixes and so on,
  `packages/harness/test/permissions.test.ts` "SEC-03"); it is still a deny-list over GNU options, so an option it
  does not know can slip through. A per-command allow-list of flags is the planned replacement.
- **Standing instructions from injected text.** Global memory writes ask even in `auto`; a project skill cannot
  replace a built-in or host skill; `notify_me` is limited per session including sub-agents, and its fallback to a
  key creator's chats can be turned off (`channels.notify_key_creator`).
- **Legacy keys are imported by hash and keep working.** The plaintext is never stored, printed or logged. An
  imported key is exactly as strong as it was in the old stack, where it lay in plaintext files and browsers,
  and it works until it is rotated or deleted. It is flagged `legacy` so the owner can see which ones remain.
- **`GET /health` and `GET /v1/active-model` are public.** They keep the shapes old clients and health checks
  poll without a key. They reveal the id and label of the primary model, its backend type, whether it is
  loaded, its context size and whether it takes images. They reveal no key, no usage and no other model. The
  studios' legacy `/health`, `/docs` and `/openapi.json` are public for the same reason
  ([Route rules](#route-rules)).
- **Backups hold the master key only on request** (`include_secrets`). The default archive can be stored with
  less care than the key, at the price that sealed values need the key from elsewhere.
- **A Hugging Face token is the only download credential.** Other allow-listed hosts are fetched without one.
- **An interrupted model download does not resume by itself** after a restart. Resume is an explicit admin
  action.
- **A session's transcript is readable by everyone who can see its project.** Sharing a project shares its
  history.
- **Workers are trusted code.** They run as the server's OS user; their isolation contains faults, not a
  hostile worker.
- **No update check unless you turn it on.** With `settings.updates.enabled` off (the default) the server does not
  call out for updates and `GET /api/system/update-check` reports the running version only. On, it fetches the
  followed repository (GitHub or a fork) and an owner can install what it holds: whoever controls that repository
  decides what code the server runs after the next update. The address is set in the config, never by the update
  request, and the update itself needs a signed-in owner and the password.

## Supply chain

What the installer fetches is pinned to one artefact: cloudflared by version and a sha256 per architecture
(`CLOUDFLARED` in `installer/src/steps/network.ts`), every git source in `installer/catalog/generators.json` and
the llama.cpp build of `install.sh` by a full commit, the Node.js and prebuilt llama.cpp downloads of `install.sh` by
version and a sha256 per architecture (checked before anything is unpacked), model files by revision and sha256, JavaScript packages by
`package-lock.json` (`npm ci`). Every line of `workers/*/requirements*.txt` is `==`, a git commit, a wheel with
its sha256, or a local build from a pinned checkout; `--extra-index-url` (the PyTorch index) appears only in uv
environments, where uv takes a package from the first index that has it. `installer/test/supply-chain.test.ts`
fails when one of these is loosened. CI runs `npm audit --omit=dev --audit-level=high` (failing) and a full audit
(report only: it covers the desktop bundle and test tools). `apps/server/test/unit/security-gates.test.ts` fails
when a child process is started without an explicit environment or a new `RegExp` is compiled outside the reviewed
sites.

## What is not provided

- No per-project OS user in the agent sandbox, and the seccomp filter is opt-in (`agents.sandbox.seccomp`); no
  kernel-enforced disk quota; no memory limit without a systemd user session; no traffic limit on the egress proxy
  (it counts per project, and `agents.sandbox.egress_hosts` can restrict where it connects).
- No TLS termination. The server speaks HTTP; HTTPS comes from the tunnel or a reverse proxy.
- No built-in firewall. The installer offers a firewall profile; the server does not manage one.
- No automatic updates. The update check is off by default (`settings.updates`); when on, installing an update is
  still the owner's action (Settings → About, password asked).
- Login lockouts, rate-limit counters and open-stream counts are in memory.
- External LLM upstreams are assumed healthy; a dead upstream shows as 502 on requests.
- `git clone` cannot use credentials (public repositories only).
- An http MCP server's address is checked when the server is started, not on every request.
- No encryption of the data directory. Outputs, projects and the database are plain files; use disk encryption
  if the machine can be stolen.
- No multi-tenant isolation beyond keys: all keys share one server user, one GPU pool and one database.
- Desktop builds are unsigned ([DESKTOP.md](DESKTOP.md)).

## Hardening checklist

1. **Firewall**: default-deny inbound; allow SSH only from where you need it. Nothing of Moon-Pie needs an open
   inbound port when you use a tunnel.
2. **SSH**: keys only (`PasswordAuthentication no`), no root login.
3. **Loopback binds**: keep every listener on `127.0.0.1`. Check with `ss -ltnp` that nothing of the stack
   listens on `0.0.0.0`.
4. **Tunnel**: map public hostnames to `public-api` and `studio:*` listeners only. Keep the `full` listener for
   the machine itself or a private network. If a `full` listener must be public, turn on TOTP for every owner and
   set `settings.auth.require_totp` to `owners` (the Monitor raises `owner_no_totp` meanwhile), and consider an
   access policy (such as Cloudflare Access) in front of the hostname.
5. **Owner account**: a long password and TOTP; keep the backup codes somewhere safe and offline. Set up outgoing
   mail (Settings → Mail) and a verified recovery email, so a forgotten password does not need the shell. Create
   `operator` or `viewer` users for other people instead of sharing the owner login.
6. **Keys**: one key per client. Give each the scopes it needs and nothing more; set `rpm`, `max_concurrent`
   and a quota; use `ip_allow` for servers with fixed addresses and `expires_at` for temporary access. Do not
   hand out `admin` keys. Rotate legacy keys.
7. **Agents**: keep `agents.sessions.max_mode` at `auto` or lower it to `ask`; grant `bypass` per key
   (`key_max_mode`) only where needed. Keep `agents.allow_unsandboxed` and
   `agents.sandbox.allow_host_network` off. Check `GET /api/agents/info` says `"secure": true`. Use network
   `none` for projects with sensitive files.
8. **CORS**: leave `settings.cors.origins` empty unless a browser app on another origin needs the API.
9. **Bodies**: leave `settings.logging.store_bodies` off unless you need it for debugging; turn it off again.
10. **Secrets**: `moonpie-server doctor` must report `secrets/` as private. Never commit the data directory.
    Keep `secrets/hf-token` at mode `0600` if you use one. Finish first-run setup soon after the first start:
    until then the server is claimable by whoever can read `secrets/setup-token`.
11. **Backups**: take them regularly, store them off the machine, and keep archives made with
    `include_secrets=1` separately.
12. **Updates**: keep the OS, the NVIDIA driver, `bubblewrap`, `cloudflared` and Moon-Pie itself current
    (`moonpie-setup upgrade`).
13. **Alerts**: set `monitor.alerts.webhook_url` so `auth_failures`, `tunnel_down` and `service_crash_loop`
    reach you, and turn on `monitor.alerts.security` (new owner sign-in address, powerful keys, dangerous
    settings, CSRF failures).
14. **Public UI**: serve a public UI hostname from a `public-ui` listener, set `settings.network.host_check` to
    `report` then `enforce`, `settings.auth.session_idle_s` to a few hours, `settings.auth.passkeys` to
    `second_factor`, and `settings.auth.new_address_notice` on.
15. **Break-glass**: know the steps in [OPERATIONS.md](OPERATIONS.md#break-glass) before you need them.

## Settings that change your risk

<!-- risk-table:start (generated by docs/gen-risk-table.mjs from packages/shared/src/help; do not edit by hand) -->

Every setting of Moon-Pie has a help entry (the info button beside it in Settings); 55 are marked **danger** and 162 **caution**.
Saving a danger setting into its risky value asks for an explicit confirmation in the web UI, and the audit log names the settings
each save changed (`settings.update`, `detail.settings`) and the dangerous ones it turned on (`detail.danger`).

### Danger

Misused, these can give someone code execution as the server user, expose private data, admin or paid compute, or switch off a
protection.

| Setting | Where | Risky when | What it opens up |
| --- | --- | --- | --- |
| `agents.allow_unsandboxed` | Settings → Agents | on | Agent commands run with the full rights of the Moon-Pie server user: database, API key hashes, TLS and tunnel credentials, model files, every project of every key. |
| `agents.expose_public_api` | Settings → Agents | on | Anyone on the internet holding a key with the `projects` scope can read, overwrite, upload and download every file of the projects that key owns or that are shared with it; with the `agents` scope as well (and a mode cap above `ask`) it can also run any command in their sandbox through the remote workspace, without a permission prompt the server can see. |
| `agents.sandbox.allow_host_network` | Settings → Agents | on | Loopback services that trust local callers become reachable from agent commands: llama-server replicas without a key, admin endpoints of other software, databases without passwords. |
| `agents.sandbox.backend` | Settings → Agents | set to restricted | `restricted` together with `agents.allow_unsandboxed` runs every agent command unconfined as the server user, even on a machine where bubblewrap works fine. |
| `agents.sessions.key_max_mode` | Settings → Agents | includes bypass | An entry with `bypass` lets that key run agents that never ask for approval, even when the server-wide cap is lower. |
| `agents.sessions.max_mode` | Settings → Agents | set to bypass | With `bypass`, every key with the `agents` scope can run agents that never ask, including fleets of hundreds of unattended tasks. |
| `backups.include_secrets` | Settings → Backup | on | Every scheduled archive can unlock the two-factor secrets of every user. |
| `channels.allow_bypass` | Chat channels | on | A chat message is enough to make an agent run any command its sandbox allows, with nobody approving. |
| `frontier.allow` |  | set to everyone | Anyone who may use a CLI can, with its approvals, run commands on the server and read files the service user can read. |
| `frontier.claude.chat_approvals` |  | set to bypass | `bypass` lets it run any command as the Moon-Pie service user without asking. |
| `frontier.codex.chat_approvals` |  | set to bypass | `bypass` lets it run any command as the Moon-Pie service user without asking. |
| `frontier.gemini.chat_approvals` |  | set to bypass | `bypass` lets it run any command as the Moon-Pie service user without asking. |
| `frontier.gemini.unattended` |  | set to allow | On a personal Google AI plan, background use can get Antigravity and Gemini CLI access paused or closed. |
| `generators.ffmpeg` | Settings → Generators | changed | Anyone who can change it can make the server run any program as the server user, triggered by an ordinary upload. |
| `listeners.*.host` | Settings → Listeners | set to 0.0.0.0 or :: or [::] or * | On `full`, the sign-in page and the admin API are open to every machine that can reach the port: password guessing, and any weakness in a user account, becomes reachable from that network. |
| `models.llm.*.api_key_secret` | Settings → Models | changed | The content of the named `upstream-*` file is sent to the model's URL: point it at another upstream's token and that upstream's key goes there too. |
| `models.llm.*.binary` | Settings → Models | changed | Any program named here is started by the server as the server user, with access to the data directory, the secrets and the GPUs. |
| `models.llm.*.extra_args` | Settings → Models | changed | These arguments go straight into a process the server starts; together with `binary` they are a way to run any command as the server user. |
| `models.llm.*.url` | Settings → Models | changed | Prompts, documents and agent conversations of everyone using this model go to that URL. |
| `monitor.nvidia_smi` | Settings → Logging | changed | Whatever program this names is run by the server, as the server user, over and over, with access to everything that user can read: models, the database, key files. |
| `pool.models.*.manifest` | Settings → GPU pool | changed | A manifest someone else wrote can start any program as the server user on the next load of this model. |
| `pool.models.*.spawn` | Settings → GPU pool | changed | Anyone who can edit it can run any program as the server user. |
| `pool.models.*.spawn.args` | Settings → GPU pool | changed | Combined with `cmd`, they decide what command runs as the server user. |
| `pool.models.*.spawn.cmd` | Settings → GPU pool | changed | Command execution as the server user: the program can read the database, API key hashes, the data folder and secrets. |
| `pool.models.*.spawn.env` | Settings → GPU pool | changed | `PYTHONPATH`, `LD_PRELOAD` and similar variables make the worker load code from any folder, as the server user. |
| `pool.nvidia_smi` | Settings → GPU pool | changed | Anyone who can change this setting can make the server run any program as the server user, every few seconds. |
| `pool.paths` | Settings → GPU pool | changed | A root pointing at a folder someone else controls makes the server run their Python, or import their modules, as the server user. |
| `pool.workers_dir` | Settings → GPU pool | changed | Pointing it at another folder makes the server run whatever code that folder's manifests name, as the server user. |
| `settings.llm.binary` | Settings → Models | changed | Any program named here is run by the server as the server user whenever a model loads. |
| `settings.llm.ninfer_binary` | Settings → Models | changed | Any program named here is run by the server as the server user whenever an NInfer model loads. |
| `settings.mail.allow_invalid_cert` | Settings → Mail | on | A machine in the network path can impersonate the mail server and receive the SMTP password and every recovery code. |
| `settings.mail.secure` | Settings → Mail | set to none | With `none`, anyone on the network path reads the SMTP password and every message. |
| `settings.shares.enabled` | Settings → Security | on | Pages and files that need no sign-in become reachable from wherever the web UI is: through a public tunnel, from the whole internet, for anyone who holds a link. |
| `settings.tunnel.binary` | Settings → Tunnel | changed | Whatever program is named here runs as the server user, with access to the data directory, every model and the tunnel token in its environment. |
| `settings.updates` |  | misused | An update runs the new code and its npm install scripts as the server user: only follow a repository you trust. |
| `settings.updates.enabled` |  | on | An update runs new code from the followed repository as the server user. |
| `settings.updates.repo_url` |  | misused | Whoever controls this repository decides what code the server runs after the next update. |
| `thermal.bios.allow_reboot` |  | on | Anyone with the owner's session can restart the whole machine: running jobs and agent sessions are lost. |
| Bypass | Settings → Agents | set to bypass | Instructions hidden in pages, issues or files the agent reads are carried out with no human check. |
| Project network | Settings → Agents | set to host | `egress` lets commands send project files to any public server. |
| Include the master key | Settings → Backup | on | Whoever holds the archive can generate valid two-factor codes for every user, so two-factor sign-in no longer protects against a stolen password. |
| Restore from a backup | Settings → Backup | misused | The archive decides who the users and API keys are: a crafted or foreign archive can bring its own owner account and admin keys. |
| Also replace the settings | Settings → Backup | on | The settings decide what is published and what agents may do: listener addresses and profiles, the tunnel program, the web folder, sandbox rules and model command lines. |
| Don't ask | Desktop app | set to bypass | Any command runs with your account: delete files, push code, send data anywhere. |
| Protected paths | Desktop app | off | Off, an agent can read and overwrite `~/.ssh`, cloud credentials, shell start-up files and system folders it has rights to (in Don't ask mode without asking), and catastrophic commands are no longer blocked. |
| Scope: Admin | API keys | misused | Full control of the server: the holder can turn off the sandbox, allow unsandboxed agents and then run code as the server user. |
| Scope: Agents | API keys | misused | Whoever holds the key runs commands on your server, confined by the sandbox settings: how much that can reach depends on `agents.sandbox` and on whether unsandboxed runs are allowed. |
| Scope: Publish desktop builds | API keys | misused | The desktop apps that update from this server install what is published here: the holder chooses the program that runs on those computers. |
| Scope: Projects | API keys | misused | Through the workspace, the key holder runs commands on your server inside the agent sandbox, without any approval step. |
| Profile: full | Settings → Listeners | misused | On a public address or hostname, the sign-in page and the admin API are reachable from the internet, protected only by passwords, two-factor sign-in and key scopes. |
| Reboot now |  | misused | Every running job, model and session is interrupted. |
| Tunnel token | Settings → Tunnel | misused | Whoever has the token can run a connector for your tunnel on their own machine: Cloudflare then sends part of the traffic of your hostnames to them. |
| Owner | Settings → Security | misused | An owner can reset your password, delete your keys and change every security setting. |
| `web.dir` | Settings → Listeners | changed | Every file in the folder becomes downloadable without a credential by anyone who can reach a `full` listener. |
| `webhooks.enabled` | Settings → Agents | on | A new route that needs no API key becomes reachable from wherever the API is: through a public tunnel, from the whole internet. |

### Caution

These can cost GPU time or money, leak privacy, weaken a protection partly, make the server unavailable or lose data.

| Setting | Where | Risky when | What it opens up |
| --- | --- | --- | --- |
| `agents.enabled` | Settings → Agents | misused | Every key you give the `agents` scope can start agents that consume model time on your GPUs. |
| `agents.mcp.allow_http` | Settings → Agents | misused | Project data can leave the machine through MCP tool calls even when the project's network is `none`. |
| `agents.mcp.allow_stdio` | Settings → Agents | misused | Project owners can make the server run any program in the sandbox at each session load, outside the permission modes. |
| `agents.projects.max_bytes` | Settings → Agents | misused | High values multiplied by many projects and keys can fill the disk, which stops the database and the server. |
| `agents.projects.max_per_key` | Settings → Agents | set to 0 | 0 (unlimited) lets one key create projects until the disk is full. |
| `agents.projects.trash_retention_days` | Settings → Agents | set to 0 | Short retention gives little time to undo an accidental or malicious delete. |
| `agents.sandbox.bwrap_path` | Settings → Agents | changed | A path to anything other than a genuine bubblewrap can silently run commands without isolation while the server still reports the sandbox as secure. |
| `agents.sandbox.cgroup` | Settings → Agents | set to off | Without the cgroup, one agent command can use all RAM and every CPU core of the machine. |
| `agents.sandbox.default_network` | Settings → Agents | set to host | `egress` lets commands send project contents to any public server: exfiltration is possible by design, and the proxy has no traffic limit. |
| `agents.sandbox.extra_ro_binds` | Settings → Agents | misused | Everything in a listed folder becomes readable by every agent and every `projects` key, and with `egress` network it can be sent out. |
| `agents.sandbox.limits.cpu_percent` | Settings → Agents | set to 0 | 0 or a very high value lets one command take every core, slowing model servers and the web UI. |
| `agents.sandbox.limits.memory_mb` | Settings → Agents | misused | Too high, and a few agents together can push the machine into swapping or the OOM killer, which may stop your model servers. |
| `agents.sessions.default_mode` | Settings → Agents | set to bypass | `auto` or `bypass` as default makes API clients that never think about modes run with fewer prompts. |
| `agents.sessions.extra_body` | Settings → Agents | misused | A wrong field breaks every agent at once; a field that overrides `model`, `messages` or `tools` changes what all agents do. |
| `agents.sessions.max_concurrent_per_key` | Settings → Agents | misused | If it is close to `max_concurrent`, one key can occupy every agent slot and everyone else waits. |
| `agents.workspace.enabled` | Settings → Agents | misused | Every key with both `projects` and `agents` (and a cap above `ask`) can run any command in the sandbox of its projects, without a prompt the server can see. |
| `backups` | Settings → Backup | misused | Backups on the same disk as the server do not survive that disk failing. |
| `backups.dir` | Settings → Backup | misused | A folder others can read exposes every archive, with password hashes and prompts. |
| `backups.encrypt_to` | Settings → Backup | misused | Lose every private key listed and the encrypted backups can never be opened again: keep two keys (for example one offline), and test a decryption once. |
| `backups.include_projects` | Settings → Backup | misused | Transcripts and workspaces may contain source code, pasted secrets and private documents. |
| `backups.include_voices` | Settings → Backup | misused | Cloned voices are recordings of real people; the archive carries them wherever it goes. |
| `channels` | Chat channels | misused | Whoever controls a linked chat account can do what its link allows: run agents, read their answers, use your GPUs. |
| `channels.defaults.max_mode` | Chat channels | set to bypass | With Allow bypass on, `bypass` here gives every new link unattended command execution. |
| `channels.defaults.scopes` | Chat channels | misused | `agents` and `projects` let a chat account run commands in the sandbox through an agent. |
| `channels.notify_key_creator` | Chat channels | on | Text an agent read (a web page, a cloned repository) can make it send you a message that looks like it came from your own server, for example a link to click. |
| `channels.public_base_url` | Chat channels | misused | The webhook route has to be published on the internet (through the tunnel or a proxy). |
| `daily_slice` | Settings → Agents | misused | The briefing leaves the server: it is sent to the chat apps the user linked. |
| `daily_slice.allow_video` | Settings → Agents | misused | Tens of minutes of GPU time for each video briefing, every day it is scheduled. |
| `frontier` |  | misused | The CLIs run commands on the server as the Moon-Pie service user, within their own sandbox and approval rules. |
| `frontier.attach_mcp` |  | misused | A CLI can start local agents and studio jobs as the person who is using it. |
| `frontier.claude` |  | misused | It runs commands on the server as the Moon-Pie service user, within its own sandbox and approval rules. |
| `frontier.claude.binary` |  | misused | Any program named here runs as the Moon-Pie service user whenever someone picks the model. |
| `frontier.claude.extra_args` |  | misused | A flag can turn off the CLI's own approvals or sandbox. |
| `frontier.codex` |  | misused | It runs commands on the server as the Moon-Pie service user, within its own sandbox and approval rules. |
| `frontier.codex.binary` |  | misused | Any program named here runs as the Moon-Pie service user whenever someone picks the model. |
| `frontier.codex.extra_args` |  | misused | A flag can turn off the CLI's own approvals or sandbox. |
| `frontier.gemini` |  | misused | It runs commands on the server as the Moon-Pie service user, within its own sandbox and approval rules. |
| `frontier.gemini.binary` |  | misused | Any program named here runs as the Moon-Pie service user whenever someone picks the model. |
| `frontier.gemini.extra_args` |  | misused | A flag can turn off the CLI's own approvals or sandbox. |
| `frontier.terminal` |  | misused | A CLI's own screen can run commands (with its own approvals) on the server. |
| `generators.batch_variations` | Settings → Generators | changed | Out of memory on the GPU when the pass is larger than the model's VRAM reservation allows; all pictures of the pass fail together and run again one by one. |
| `generators.callbacks.allow_private` | Settings → Generators | misused | Anyone with a generator scope can then make the server send POST requests to services on your network or on this machine (a router page, an admin panel, the Moon-Pie API itself). |
| `generators.library_brain.only_when_loaded` | Settings → Generators | off | With this off, the indexer can make the pool load the vision model at any time, evicting generator models that then have to load again for the next person. |
| `generators.max_active` | Settings → Generators | misused | Without a limit (0), one caller can queue thousands of jobs; they are run in order and keep the GPUs busy for hours. |
| `generators.music_engine` | Settings → Generators | misused | With `levo`, API callers that send no `engine` get songs they may not use commercially, and may not notice the `commercial_use: false` in the job. |
| `generators.recast.engine` | Settings → Generators | misused | `animate` without an installed `video-animate` worker makes every recast fail with 503. |
| `generators.retention.succeeded_days` | Settings → Generators | above 0 | Results people expect to keep, favorites included, are deleted for good once they are older than this. |
| `generators.showrunner.dailies_check` | Settings → Generators | misused | A strict or confused vision model turns down good clips: every refusal costs one more clip of GPU time (at most one per shot). |
| `generators.training.download_connections` | Settings → Generators | misused | More parallel transfers can saturate a home line and make the public site slow or unreachable while a dataset downloads. |
| `generators.training.download_max_mb_s` | Settings → Generators | misused | A high value lets downloads take the whole line the public site and chat share. |
| `generators.training.hub_token_for` | Settings → Generators | misused | `all` lets any training key read the private and gated datasets of the token's account, through previews and downloads. |
| `generators.training.image_upload_max_mb` | Settings → Generators | misused | A large upload is held in host RAM while it is received. |
| `generators.training.model` | Settings → Generators | misused | An id that is not a training worker makes every run, export and import fail or answer 503. |
| `generators.training.upload_max_mb` | Settings → Generators | misused | A large upload is held in host RAM while it is received and decoded (base64 needs a third more). |
| `hosts` | Settings → Listeners | misused | The `Host` header is chosen by the client. It is only trustworthy when a tunnel or proxy in front decides it (Cloudflare only routes your own hostnames). On a listener reached directly, a visitor sends any other Host and gets the full profile. |
| `listeners` | Settings → Listeners | misused | A listener that cannot bind (port in use, a port below 1024 without privileges, an address this machine does not have) stops the whole server from starting. |
| `listeners.*.port` | Settings → Listeners | misused | A taken port stops the server from starting. |
| `listeners.*.profile` | Settings → Listeners | set to full | Switching a listener that a tunnel hostname points at from `public-api` to `full` puts the sign-in page and the whole admin API on that public hostname. |
| `models.llm.*.base` | Settings → Models | misused | A base whose replicas start without the adapter answers requests for the entry with 409 until "Restart to apply". |
| `models.llm.*.split_gpus` | Settings → Models | misused | While it is loaded it holds all of its home GPUs: every other model on them waits, or is unloaded when idle. |
| `models.llm.*.vram_mb` | Settings → Models | misused | Too low: the scheduler stacks other models on the same card and loads fail with out-of-memory, or a running generator crashes. |
| `monitor.alerts.webhook_url` | Settings → Logging | changed | Every alert message goes to whoever runs that URL: your host name, mount paths, service and model names, and how many sign-ins failed. |
| `moonlight` |  | misused | The GPUs draw power and the fans run at night. |
| `moonlight.expire_days` |  | misused | Results nobody looked at in time are deleted for good. |
| `moonlight.run_in_quiet_hours` |  | misused | The fans run during the hours you asked to be quiet. |
| `pool.drained` | Settings → GPU pool | misused | Draining the only GPU (or every GPU) stops all language models and generators until it is resumed, even after a restart. |
| `pool.hardware.auto_disable` | Settings → GPU pool | misused | Off: a model whose engine cannot use the card is still started there, and its loads fail one by one before it is marked unhealthy. |
| `pool.hardware.force_enabled` | Settings → GPU pool | misused | A model that really cannot use the card fails its loads and is then marked unhealthy. |
| `pool.host_ram_reserve_mb` | Settings → GPU pool | misused | Too low: models load until the host runs out of RAM, the kernel's out-of-memory killer then kills a worker, a database or the server itself. |
| `pool.idle_ttl_follows_use` | Settings → GPU pool | on | Idle models keep their VRAM: programs outside Moon-Pie that want a card no longer get it back when a model goes idle. |
| `pool.models.*.dev_spec` | Settings → GPU pool | changed | Every job of this model ignores what the user asked for and produces the fixed development result. |
| `pool.models.*.mps` | Settings → GPU pool | on | All MPS clients on a card share one GPU context: a fatal GPU error in one worker can end the others on that card. |
| `pool.models.*.spawn.cwd` | Settings → GPU pool | misused | A worker that reads or writes files by relative path does so in this folder, which may be one other users can write. |
| `pool.mps_pipe_dirs` | Settings → GPU pool | misused | A directory of a daemon that runs for another card (or with the wrong `CUDA_VISIBLE_DEVICES`) puts workers on the wrong GPU context. |
| `pool.pinned` | Settings → GPU pool | misused | A pinned model holds its VRAM for good; on a small machine other models may never get the card. |
| `pool.simulate` | Settings → GPU pool | on | On a real machine the scheduler plans with made-up sizes and ignores memory used by other programs, so loads run out of VRAM. |
| `preload.pin.dir` |  | misused | Everything in this directory that the preloader does not know is deleted at start. |
| `preload.pin.when_tight` |  | misused | With `keep` a model can wait for RAM that only you can free. |
| `radio` | Settings → Generators | misused | Composing uses GPU time and disk space while a station plays, even when nobody is actively doing anything else. |
| `radio.compose_new_songs` | Settings → Generators | misused | GPU time and disk space are used for songs nobody asked for one by one. |
| `schedules` | schedules | misused | A schedule keeps using GPU time and its owner's quota while nobody is watching. |
| `settings.auth.cookie_secure` | Settings → Security | set to never | With `never`, a cookie set over HTTPS can later be sent over plain http to the same host name, where anyone on the network path can copy it and use the session. |
| `settings.auth.lockout_s` | Settings → Security | below 300 | A short lock lets a guesser start the next batch of tries sooner: guesses per day are about threshold x (86400 / lock seconds). |
| `settings.auth.lockout_threshold` | Settings → Security | above 20 | A high threshold gives a password guesser more tries per lock period: roughly threshold tries every `lockout_s`, for each username. |
| `settings.auth.passkeys` | Settings → Security | misused | With `passwordless`, anyone holding an unlocked authenticator with the passkey (a phone without a screen lock, a security key without a PIN) can sign in as that user without the password. |
| `settings.auth.require_totp` | Settings → Security | misused | Each affected user needs a phone or password manager with an authenticator app at their next sign-in. Someone without one cannot use the web UI until an owner sets this back to `off` (Settings, or `config.json` on the machine). |
| `settings.auth.session_ttl_s` | Settings → Security | above 2592000 | A stolen session cookie (copied from a browser profile, a backup or malware) works until it expires, from any address. |
| `settings.batches.result_retention_days` | Settings → Queue and tools | misused | Too short: a client that collects its results late finds the batch gone and must run it again. |
| `settings.cors.origins` | Settings → Security | includes * | `*` lets any website a visitor opens read answers from this server through the visitor's browser, including from inside your LAN, for routes that need no key (health, the active model, sign-in, recovery). |
| `settings.decisions.url` | Settings → Queue and tools | misused | Whatever answers at this address sees every state and question callers send, and its answers go back to them as if they were OpenJev's. |
| `settings.limits.body_bytes` | Settings → Security | above 16777216 | A large value lets anyone who can reach the server, even without a key, make it receive and hold that much data per request. |
| `settings.limits.ip_auth_failures_per_min` | Settings → Security | misused | High values let one address keep probing for valid keys, scopes and routes, and every rejection is written to the audit log. |
| `settings.limits.ip_rpm` | Settings → Security | set to 0 | 0 removes the only limit that applies to callers without a valid key: anyone who can reach the server can send requests as fast as their connection allows. |
| `settings.limits.streams_per_credential` | Settings → Security | set to 0 | With 0, one key (or a leaked one) can open thousands of streams and exhaust the server's connections, file descriptors and memory, making it unavailable for everyone. |
| `settings.limits.streams_per_ip` | Settings → Security | set to 0 | With 0, a client holding several keys, or many visitors behind one address, can open unlimited streams and exhaust connections and memory. |
| `settings.llm.remote_media` | Settings → Models | misused | With `inline`, any key with the `llm` scope can make the server download a public URL, which tells the owner of that URL your server's public address (even behind a tunnel). |
| `settings.llm.unknown_model` | Settings → Models | set to default | Clients asking for a specific model (for example a larger or a vision model) get a different one without being told, so they may trust answers that came from a weaker model. |
| `settings.logging.retention_days` | Settings → Logging | below 31 | A short value deletes the audit log too: after an incident you may no longer see who changed what, or where failed sign-ins came from. |
| `settings.logging.store_bodies` | Settings → Logging | on | Everything people and agents send to the models is written to disk: private conversations, pasted documents, code, and any password or API key someone pasted into a prompt. |
| `settings.mail.base_url` | Settings → Mail | misused | A typo makes every link in recovery emails dead (the code in the email still works). |
| `settings.mail.enabled` | Settings → Mail | on | The recovery mailbox of a user becomes a way to reset that password: someone who controls the mailbox of a user without two-factor sign-in can take over the account. |
| `settings.mcp.remote` |  | on | Anyone holding one of your API keys can drive its tools from an agent: chat, generators and every route its scopes allow, until a rate limit or quota stops it. |
| `settings.models.disk_reserve_mb` | Settings → Models | below 1024 | A low reserve lets a large download fill the disk, and the server can then fail to write its database, logs and uploads. |
| `settings.models.download_hosts` | Settings → Models | misused | Any file on an added host can be downloaded into the models folder and then loaded by llama-server, so a host you do not trust can supply broken or malicious model files. |
| `settings.models.local_roots` | Settings → Models | misused | Everyone with admin access to the web UI can see the folder structure and file names under each root. |
| `settings.network.host_check` | Settings → Network | misused | With `enforce`, a name you use but did not list (a LAN address, a second tunnel hostname, the machine's own name) gets 421 and the web UI stops loading there. |
| `settings.network.trusted_proxies` | Settings → Network | misused | Every program that can connect from a listed address can choose the client address it reports, and with it pass an API key's IP allow-list or dodge per-IP limits. |
| `settings.server.allow_ui_restart` |  | misused | Anyone with the owner password and a signed-in owner session can take every model, job and chat down for the time a restart takes (models load again on first use). |
| `settings.shares` | Settings → Security | misused | A link works for anyone who has it until it ends or is switched off, and links get forwarded. |
| `settings.shares.allow_never` | Settings → Security | misused | A link that never ends stays open until somebody remembers to switch it off. |
| `settings.tunnel.config_file` | Settings → Tunnel | misused | The ingress rules in the file decide what goes on the internet: a rule to a `full` listener publishes the sign-in page and the admin API, a rule to another local port publishes that service. |
| `settings.tunnel.enabled` | Settings → Tunnel | on | Every public hostname in the tunnel routes comes up again after each restart, without anyone confirming it. |
| `settings.updates.branch` |  | misused | A testing branch can carry unfinished code; the next update installs whatever it holds. |
| `settings.web_tools.enabled` | Settings → Queue and tools | on | Web pages enter the model's context: a page can carry instructions ("prompt injection") that the agent may follow. |
| `thermal.governor.enabled` |  | off | Without it, a busy passively cooled V100 in this case reaches its own thermal slowdown and loses up to half its speed. |
| `thermal.governor.power_budget_w` |  | misused | Raising it toward 1000 W lets four busy cards draw what the 185 W cap was introduced to prevent. |
| `thermal.profile` |  | set to performance | `performance` makes more heat and noise and draws more power from the wall. |
| `thermal.profiles.balanced.hold_batch` |  | misused | Batch work waits; a batch job that waits longer than the batch class maximum wait fails with `queue_timeout`. |
| `thermal.profiles.performance` |  | misused | More heat in the case and the room; the chassis fans and PSUs work harder. |
| `thermal.profiles.performance.hold_batch` |  | misused | Batch work waits; a batch job that waits longer than the batch class maximum wait fails with `queue_timeout`. |
| `thermal.profiles.performance.power_cap_w` |  | misused | Above 185 W per card the GPUs make noticeably more heat; the shared budget, not this value, protects the PSUs. |
| `thermal.profiles.quiet.hold_batch` |  | misused | Batch work waits; a batch job that waits longer than the batch class maximum wait fails with `queue_timeout`. |
| Auto | Settings → Agents | misused | Builds and tests run code from the project itself (`npm test` runs the project's scripts), so a malicious repository runs its code inside the sandbox without a prompt. |
| Back up and download | Settings → Backup | misused | The archive holds every account and key hash, the prompts of jobs and any stored request bodies: it is private data. |
| Include the voice library | Settings → Backup | misused | Cloned voices are recordings of real people. |
| Include agent projects | Settings → Backup | misused | Transcripts and workspaces may contain source code, pasted secrets and private documents. |
| Also replace agent projects | Settings → Backup | misused | Work done since the backup is replaced (it stays in the `.before-restore` folder). |
| Backups on the server | Settings → Backup | misused | A deleted backup cannot be brought back. |
| Auto | Desktop app | misused | A build or test command runs the project's own scripts with your account, without asking. |
| Server API key | Desktop app | misused | Whoever uses this computer or its unlocked keychain uses the server with this key's rights. |
| Updates | Desktop app | misused | The app installs what the feed offers: whoever can publish to that feed decides what runs on this computer. |
| Save secrets with weak protection | Desktop app | on | Anyone who copies `secrets.json` (a backup, a stolen laptop without disk encryption) can decrypt every server key and SSH password in it. |
| Scope: 3D models | API keys | misused | Each job holds a large GPU for minutes; a leaked key can monopolise it. |
| Scope: Avatar | API keys | misused | Uses GPU time for every rendered clip; a leaked key can keep the avatar worker busy. |
| Scope: Decisions | API keys | misused | Uses GPU time on the default model; a leaked key can flood it with requests up to its limits. |
| Scope: Images | API keys | misused | Every generation takes a GPU for seconds to minutes; a leaked key can fill the image queue and keep the GPU warm all night. |
| Scope: Manage keys | API keys | misused | Keys it creates live on after you disable, rotate or delete it: a leaked key can mint copies of itself that stay valid. |
| Scope: Language models | API keys | misused | Uses GPU time and power: a leaked key can keep your GPUs busy and push your own work back in the queue. |
| Scope: Monitor (read) | API keys | misused | It reveals who uses the server, from which addresses, with which keys and models, and when: useful reconnaissance for an attacker. |
| Scope: Sound effects | API keys | misused | Uses GPU time per sound; a leaked key can keep the sound model busy. |
| Scope: Training | API keys | misused | A run occupies a GPU for a long time; a leaked key can keep cards busy and fill the disk with datasets and checkpoints. |
| Scope: Video | API keys | misused | The most expensive scope in GPU time and power; a leaked key can occupy your largest GPU for hours. |
| Scope: Voice | API keys | misused | Uses GPU time per request; a leaked key can be used as a free text-to-speech service. |
| Profile: public-ui | Settings → Listeners | misused | The sign-in page and the non-admin API are on the internet: a stolen password of any user, without two-factor or a passkey, is enough to use what that user may. |
| SMTP password | Settings → Mail | misused | Whoever gets it can send mail as your account, and with a full account password also read the mailbox, including recovery codes sent there. |
| Drain | Settings → GPU pool | misused | Draining the only GPU, or the only GPU a model may use, leaves those models without a card: their jobs and requests wait until you resume. |
| Edit placement | Settings → GPU pool | misused | A VRAM figure that is too low lets two models share a card that cannot hold both: loads and jobs fail with out-of-memory. |
| Keep loaded | Settings → GPU pool | misused | The model holds its VRAM until released; on a small machine other models may wait a long time or for ever. |
| Apply a scene | Settings → GPU pool | misused | Pinned models hold their VRAM until something releases them; on a small machine other models may wait. |
| Restart a service | Settings → Services | misused | Running requests and streams on that process fail. |
| Restart the server |  | misused | Every running request, job and agent turn is interrupted; models load again on first use. |
| Update now |  | misused | The restart at the end interrupts running work like "Restart server" does. |
| Stage a BIOS fan profile |  | misused | Increased and Maximum cooling are louder all day and all night, whatever the GPUs are doing. |
| Quick tunnel address | Settings → Tunnel | misused | Anyone who has the address reaches the page it forwards to, sign-in page included: it is public, only hard to guess. |
| Start tunnel | Settings → Tunnel | misused | Every hostname routed to this tunnel goes live at once, pointing at whatever local ports the routes name. |
| Stop tunnel | Settings → Tunnel | misused | Everyone using the server from outside is cut off, including running agent sessions and long generations. |
| Operator | Settings → Security | misused | They can run agents and workspace commands on the server (inside the sandbox). |
| `watchdog.notify.push` | notifications | misused | Anyone who learns the topic name can read the alerts (titles, causes, host name) until you make a new topic. |
| `watchdog.notify.push.enabled` | notifications | on | Whoever has the topic name can read the alerts. |
| `watchdog.notify.webhooks` | notifications | misused | The message text (what is wrong, host name, log lines with tokens removed) goes to that service. |
| `web.downloads_dir` | Settings → Listeners | misused | Every file with an installer extension in the folder is public, even one you put there by accident (a private `.zip`). |
| `webhooks` | Settings → Agents | misused | Anyone who learns a webhook URL can start its action until the URL is rotated. |

<!-- risk-table:end -->

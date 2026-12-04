/**
 * Help for sign-in and access control: `settings.auth.*`, `settings.limits.*`, `settings.cors.*`, the API key form
 * (`/keys`) and the user roles (Settings → Security). Plain data; see `../types.ts`.
 */
import type { HelpTable, SectionHelp } from '../types.js';

const SECURITY_DOC = 'docs/SECURITY.md';

export const SECURITY_HELP: HelpTable = {
  // ---------------------------------------------------------------- sign-in

  'settings.auth': {
    title: 'Sign-in',
    summary: 'How long a web sign-in lasts, how wrong passwords are handled, and how the session cookie is sent.',
    details:
      'These rules apply to people signing in to the web UI with a username and password. API keys are not affected. Every change applies at once, without a restart. Sessions and lockout counters live in the database and in memory respectively: a restart clears lockouts but keeps sessions.',
    when: 'Change these when you expose the web UI through the tunnel, when you want shorter sessions on shared computers, or when sign-in over plain http on your LAN misbehaves.',
    risk: 'safe',
    recommended: 'The defaults (14-day sessions, 8 failures then a 15-minute lock, cookie `Secure` over HTTPS) suit most owners.',
    related: [{ label: 'Sessions and sign-in throttling', doc: `${SECURITY_DOC}#sessions` }],
  },

  'settings.auth.session_ttl_s': {
    title: 'Session lifetime',
    summary: 'How long one web sign-in stays valid before the user must sign in again.',
    details:
      'At sign-in the server creates a random session id, stores only its hash, and sets it as the `moonpie_session` cookie with the same lifetime. The expiry is fixed at sign-in: using the app does not extend it, and there is no idle timeout. A change applies to new sign-ins only; sessions that already exist keep the expiry they were given. Changing a password ends every other session of that user, and an admin password reset ends all of them.',
    when: 'Shorten it for computers other people use, or when the web UI is reachable from the internet. Lengthen it only on a private machine where signing in again is the bigger nuisance.',
    risk: 'caution',
    risks: [
      'A stolen session cookie (copied from a browser profile, a backup or malware) works until it expires, from any address.',
      'A browser left signed in on a shared computer stays signed in for the whole lifetime.',
    ],
    examples: [
      'With a 90-day lifetime, a laptop that is lost while signed in gives its finder the owner\'s full web UI (settings, keys, users) for three months, unless you change the password, which ends that session.',
    ],
    recommended: 'Keep the default of 14 days, or 1 to 3 days if the web UI is published through the tunnel. Turn on two-factor sign-in as well.',
    related: [
      { label: 'Sessions', doc: `${SECURITY_DOC}#sessions` },
      { label: 'Your account (password, two-factor)', page: '/settings/account' },
    ],
    riskyWhen: { above: 2_592_000 },
    range: {
      unit: 'seconds',
      typical: '86400 (1 day) to 1209600 (14 days)',
      low: 'The minimum is 300 (5 minutes). Below about an hour, people are sent back to the sign-in page in the middle of their work.',
      high: 'Weeks or months: a stolen or forgotten cookie stays useful that long. There is no upper limit.',
    },
    keywords: ['cookie', 'logout', 'expire', 'remember me', 'timeout'],
  },

  'settings.auth.lockout_threshold': {
    title: 'Failed sign-ins before lock',
    summary: 'Wrong passwords (or two-factor codes) for one username before that username is locked for a while.',
    details:
      'Each failed sign-in for a username adds one to its counter; when the counter reaches this number the username is locked for `lockout_s` and every attempt gets 429 `locked_out` without the password being checked. Failures older than `lockout_s` stop counting. An address the user has successfully signed in from before has its own counter, so a stranger guessing the owner\'s password locks out only the stranger, not the owner at home. The last 8 addresses each user signed in from are kept in the database, so this still holds after a restart. On top of this, any one address may try 10 sign-ins a minute and the whole server 240 (fixed values). The failure counters themselves are kept in memory and a restart clears them.',
    when: 'Lower it if the web UI is reachable from the internet. Raise it only if real users keep locking themselves out, and then only a little.',
    risk: 'caution',
    risks: [
      'A high threshold gives a password guesser more tries per lock period: roughly threshold tries every `lockout_s`, for each username.',
      'A very low threshold (1 or 2) locks real users out after one typo, from addresses they never signed in from before.',
    ],
    examples: [
      'With the defaults (8 per 15 minutes) a guesser gets about 770 tries a day against one username. Set to 1000 with a 60-second lock, the only limits left are the fixed 10 tries a minute per address and 240 a minute for the server: a botnet could try about 345,000 passwords a day.',
    ],
    recommended: 'Keep 8 (or lower it to 5) and use a long password plus two-factor sign-in; then guessing is hopeless whatever the number.',
    related: [
      { label: 'Lock duration', setting: 'settings.auth.lockout_s' },
      { label: 'Throttling of sign-in', doc: `${SECURITY_DOC}#throttling-of-sign-in` },
    ],
    riskyWhen: { above: 20 },
    range: {
      unit: 'failed sign-ins per username',
      typical: '5 to 10',
      low: 'The minimum is 1: a single wrong password from a new address locks that username for that address.',
      high: 'In the hundreds, the per-username lock hardly ever triggers and only the fixed per-address and server-wide attempt rates slow a guesser.',
    },
    keywords: ['brute force', 'password guessing', 'locked out', 'lockout'],
  },

  'settings.auth.lockout_s': {
    title: 'Lock duration',
    summary: 'How long a username stays locked after too many failed sign-ins, and how long failures are remembered.',
    details:
      'When a username reaches `lockout_threshold` failures it is refused for this many seconds (429 `locked_out` with a Retry-After header). The same period is the memory of the counter: a failure older than this no longer counts. The lock is per username, and separately per username and address for addresses the user has signed in from before (those addresses are stored, so they survive a restart). Locks are kept in memory: restarting the server clears them.',
    when: 'Lengthen it if the web UI faces the internet. Shorten it if a locked-out colleague waiting 15 minutes is a real problem on a private LAN.',
    risk: 'caution',
    risks: ['A short lock lets a guesser start the next batch of tries sooner: guesses per day are about threshold x (86400 / lock seconds).'],
    examples: [
      'With a lock of 10 seconds and the default threshold of 8, the per-username lock barely slows anyone: a guesser is held back mainly by the fixed 10 tries a minute per address.',
    ],
    recommended: 'Keep the default of 900 seconds (15 minutes).',
    related: [{ label: 'Failed sign-ins before lock', setting: 'settings.auth.lockout_threshold' }],
    riskyWhen: { below: 300 },
    range: {
      unit: 'seconds',
      typical: '600 to 3600',
      low: 'The minimum is 1. Below a minute the lock is a speed bump, not a barrier.',
      high: 'Hours or days: a real user who mistypes from a new address waits that long (or until a restart).',
    },
    keywords: ['locked out', 'lockout', 'brute force'],
  },

  'settings.auth.cookie_secure': {
    title: 'Secure cookie',
    summary: 'When the session cookie carries the `Secure` flag, which keeps browsers from ever sending it over plain http.',
    details:
      '`auto` marks the cookie `Secure` when the sign-in request arrived over HTTPS: through the Cloudflare tunnel (a `CF-Connecting-IP` header) or a local proxy that says `X-Forwarded-Proto: https`; direct http on your LAN gets a cookie without it, so sign-in still works there. `always` sets it every time; browsers then drop the cookie on plain http pages (except on localhost), so signing in over http://192.168.x.x stops working. `never` leaves it off even over HTTPS. The flag does not encrypt anything: over plain http the password and the cookie cross the network readable whatever this says.',
    when: 'Keep `auto`. Use `always` if the web UI is only ever opened over HTTPS. Use `never` only to debug a proxy that does not pass the HTTPS hint, and switch back.',
    risk: 'caution',
    risks: [
      'With `never`, a cookie set over HTTPS can later be sent over plain http to the same host name, where anyone on the network path can copy it and use the session.',
      'With `always`, signing in over plain http silently fails (the browser refuses the cookie) and people think their password is wrong.',
    ],
    examples: [
      'With `never`, someone on the same hotel Wi-Fi as you tricks your browser into loading http://ai.example.com/anything; if your browser has not yet cached the server\'s HSTS header, it sends the session cookie in clear text and the attacker is signed in as you.',
    ],
    recommended: '`auto`: secure over the tunnel, still usable on a LAN without HTTPS. Better still, reach the web UI only over HTTPS.',
    related: [
      { label: 'Sessions', doc: `${SECURITY_DOC}#sessions` },
      { label: 'Client address and HTTPS detection', doc: `${SECURITY_DOC}#client-address` },
      { label: 'Tunnel', page: '/settings/tunnel' },
    ],
    riskyWhen: { equals: ['never'] },
    keywords: ['https', 'tls', 'ssl', 'cookie', 'http'],
  },

  'settings.auth.operator_key_max_days': {
    title: 'Lifetime of keys made by operators',
    summary: 'Keys created by an operator or by a `keys:manage` key expire within this many days.',
    details:
      'An operator, or a key with `keys:manage`, cannot create a key that never expires or that lives longer than this; a key created without an expiry gets exactly this lifetime, and its creator can renew it before it runs out. Owners and keys with the `admin` scope are not limited. Keys that existed before are not changed. Applies at once.',
    when: 'Shorten it if operators hand keys to scripts you do not watch; lengthen it for long-running integrations you trust.',
    risk: 'safe',
    recommended: '90 days: long enough for a project, short enough that a forgotten key dies by itself.',
    range: { unit: 'days', typical: '30 to 365', low: '1: every key an operator makes must be renewed daily.', high: 'Keys made by operators live for years after anyone remembers them.' },
    related: [{ label: 'Operator', setting: 'ui.users.roles.operator' }],
    keywords: ['expiry', 'expire', 'operator', 'key lifetime'],
  },
  'settings.auth.operator_key_max_rpm': {
    title: 'Request rate of keys made by operators',
    summary: 'The highest requests per minute a key created by an operator or a `keys:manage` key may have.',
    details: 'Such a key cannot be unlimited: a key created without a rate gets this one, and asking for more is refused. A `keys:manage` key is also held to its own rate. Owners and `admin` keys are not limited. Applies at once to new keys and changes; existing keys keep their rate.',
    when: 'Raise it when an operator\'s integration legitimately needs more; lower it to keep operator keys from crowding the GPUs.',
    risk: 'safe',
    recommended: '600 (10 a second): far above a person, well below a runaway loop.',
    range: { unit: 'requests per minute', typical: '60 to 1200', low: '1: barely usable keys.', high: 'A leaked operator key can flood the queue.' },
    related: [{ label: 'Operator', setting: 'ui.users.roles.operator' }],
    keywords: ['rpm', 'rate limit', 'operator'],
  },
  'settings.auth.operator_key_max_concurrent': {
    title: 'Concurrent requests of keys made by operators',
    summary: 'The most requests at once a key created by an operator or a `keys:manage` key may have.',
    details: 'Such a key cannot be unlimited: a key created without a limit gets this one, and asking for more is refused. Owners and `admin` keys are not limited. Applies at once to new keys and changes; existing keys keep their limit.',
    when: 'Raise it for an operator\'s batch integration; lower it on a small server.',
    risk: 'safe',
    recommended: '8: enough for a busy app, not enough to take every slot.',
    range: { unit: 'requests at once', typical: '2 to 16', low: '1: one request at a time.', high: 'One operator key can hold every slot of a model.' },
    related: [{ label: 'Operator', setting: 'ui.users.roles.operator' }],
    keywords: ['concurrency', 'parallel', 'operator'],
  },
  'settings.auth.require_owner_email': {
    title: 'Ask owners for a recovery email',
    summary: 'Ask each owner who has no verified recovery email to add one when they sign in.',
    details:
      'On, an owner without a verified address sees an "add a recovery email" step after signing in. While outgoing mail is not set up (or the last code could not be sent) the step can be postponed; once mail works it cannot be skipped. The step never blocks the API or API keys, and operators and viewers are never asked. Off, nobody is asked; the monitor also stops raising its "owner has no recovery email" alert. A recovery email lets an owner reset a forgotten password from the sign-in page (with two-factor on, that also needs an authenticator or backup code).',
    when: 'Turn it off only if you deliberately manage without email and accept that a forgotten owner password must be reset on the machine itself.',
    risk: 'safe',
    recommended: 'Leave it on and set up outgoing mail, so a forgotten password does not need a shell on the server.',
    related: [
      { label: 'Recovery email', doc: `${SECURITY_DOC}#recovery-email` },
      { label: 'Outgoing mail', page: '/settings/mail' },
      { label: 'Your account', page: '/settings/account' },
    ],
    keywords: ['forgot password', 'account recovery', 'reset', 'email'],
  },
  'settings.auth.session_idle_s': {
    title: 'Idle sign-out',
    summary: 'End a web sign-in that has made no request for this long, before its lifetime is up. 0 = never.',
    details:
      'Every request with the session cookie notes the time (at most once a minute). A session whose last request is older than this is removed at its next use and by the hourly clean-up, and the browser shows the sign-in page. Values from 1 to 299 count as 300, so a session is never cut while it is in use. Applies at once, also to sessions that already exist.',
    when: 'Set it (for example 3600 or 28800) when the web UI is reachable from the internet or used on shared computers.',
    risk: 'safe',
    recommended: '0 on a private machine; 8 hours (28800) when the UI is published.',
    range: { unit: 'seconds', typical: '0 (no idle limit), or 3600 to 28800', low: '0 turns the idle limit off; 1 to 299 count as 300.', high: 'Longer than `session_ttl_s` has no effect.' },
    related: [{ label: 'Session lifetime', setting: 'settings.auth.session_ttl_s' }, { label: 'Your sessions', page: '/settings/account' }],
    keywords: ['idle', 'timeout', 'inactivity', 'logout'],
  },
  'settings.auth.new_address_notice': {
    title: 'Email on sign-in from a new address',
    summary: 'Email a user when someone signs in to their account from an address it has not been used from before.',
    details:
      'The sign-in throttle keeps the last 8 addresses each user signed in from. A sign-in from another address sends the user (when they have a verified recovery email and outgoing mail works) a short email naming the address, the time and the browser. The first sign-in of an account sends nothing. Sending happens after the answer, and a failed send is only audited.',
    when: 'Turn it on when the web UI is reachable from outside your home or office.',
    risk: 'safe',
    recommended: 'On, once outgoing mail is set up.',
    related: [{ label: 'Outgoing mail', setting: 'settings.mail' }, { label: 'Security alerts', setting: 'monitor.alerts.security' }],
    keywords: ['login notification', 'new device', 'alert'],
  },
  'settings.auth.passkeys': {
    title: 'Passkeys',
    summary: 'Let people confirm sign-ins with a passkey (a security key, phone or the computer\'s own authenticator), or sign in with it alone.',
    details:
      '`off`: no passkeys; ones already registered are kept but not asked for. `second_factor`: users can register passkeys under Settings → Account; once a user has one for the host name they sign in on, the sign-in asks for it after the password (a user who also has TOTP may use either). `passwordless`: as `second_factor`, and the sign-in page also offers "Sign in with a passkey" with no user name or password, for the roles in `passkey_passwordless_roles`; the authenticator must then check its PIN or fingerprint. A passkey is bound to the host name (or `passkey_rp_id`) it was made on and to the page\'s origin, so a look-alike site cannot use it. Browsers allow passkeys only over https or on localhost. `require_totp` still asks for TOTP. Applies at once.',
    when: 'Turn on `second_factor` when the web UI is published, so the owner\'s account does not rest on a 6-digit code that can be phished.',
    risk: 'caution',
    risks: [
      'With `passwordless`, anyone holding an unlocked authenticator with the passkey (a phone without a screen lock, a security key without a PIN) can sign in as that user without the password.',
      'Turning passkeys `off` silently drops the passkey step for users who relied on it: accounts without TOTP go back to password only.',
    ],
    examples: [
      'An owner with only a passkey (no TOTP) turns passkeys off to test something: their account is password-only until it is turned back on.',
    ],
    recommended: '`second_factor`, and keep TOTP or backup codes as the way back if the passkey is lost.',
    related: [
      { label: 'Passwordless roles', setting: 'settings.auth.passkey_passwordless_roles' },
      { label: 'Relying-party id', setting: 'settings.auth.passkey_rp_id' },
      { label: 'Your passkeys', page: '/settings/account' },
      { label: 'Passkeys', doc: `${SECURITY_DOC}#passkeys` },
    ],
    keywords: ['webauthn', 'fido2', 'security key', 'yubikey', 'touch id', 'windows hello', 'passwordless', '2fa'],
  },
  'settings.auth.passkey_passwordless_roles': {
    title: 'Passwordless roles',
    summary: 'Roles that may sign in with a passkey alone when passkeys are `passwordless`.',
    details: 'Users of other roles still use their passkey after the password. Only read while `passkeys` is `passwordless`. Applies at once.',
    when: 'Add `operator` or `viewer` if those users have passkeys and you trust their authenticators.',
    risk: 'safe',
    recommended: 'Owners only (the default).',
    related: [{ label: 'Passkeys', setting: 'settings.auth.passkeys' }],
  },
  'settings.auth.passkey_rp_id': {
    title: 'Passkey relying-party id',
    summary: 'The host name passkeys are bound to. Empty: the name the page was opened under.',
    details:
      'A passkey works only on the relying-party id it was made for, and on its subdomains. Empty (the default), each name the UI is opened under (`localhost`, `ai.example.com`) has its own passkeys. Set it to a parent domain (`example.com`) to use one passkey on every name below it; opening the UI under a name outside it then refuses passkeys with a clear error. Changing it makes existing passkeys unusable until registered again. Applies at once.',
    when: 'Only when the web UI is used under several names of one domain.',
    risk: 'safe',
    recommended: 'Empty.',
    related: [{ label: 'Passkeys', setting: 'settings.auth.passkeys' }],
    keywords: ['rp id', 'webauthn domain'],
  },
  'settings.auth.require_totp': {
    title: 'Require two-factor sign-in',
    summary: 'Make owners (or every user) turn on an authenticator app before their session can do anything else.',
    details:
      'With `owners`, an owner who signs in without two-factor sign-in on sees the enrolment step (scan a QR code, confirm the password, type a code) and every other route answers 403 `totp_setup_required` until it is done; signing out, reading their own account and changing the password still work. `all` applies the same to operators and viewers. `off` asks nobody. API keys are never affected, and accounts that already have two-factor sign-in notice nothing. A config without the setting means `off`, so an upgraded server behaves as before; `moonpie-setup` writes `owners` for a new install. While any listener with the `full` profile is published through the tunnel (`settings.network.public_urls`), the Monitor raises `owner_no_totp` for owners without two-factor sign-in whatever this is set to.',
    when: 'Turn it on (at least `owners`) when the web UI is reachable from the internet: an owner session can run commands on this machine, and two-factor sign-in means a guessed or stolen password alone is not enough.',
    risk: 'caution',
    risks: [
      'Each affected user needs a phone or password manager with an authenticator app at their next sign-in. Someone without one cannot use the web UI until an owner sets this back to `off` (Settings, or `config.json` on the machine).',
      'An owner who later loses the authenticator and every backup code needs `moonpie-server reset-password` on the machine (which also turns two-factor off; with this setting on they enrol again at the next sign-in).',
    ],
    examples: [
      'With `owners`, an owner signing in from a new laptop types the password and is then shown the QR code to scan; until a code from the app is accepted, the rest of the web UI answers 403 `totp_setup_required`. An `admin` API key used by a script keeps working throughout.',
    ],
    recommended: '`owners` on any server whose sign-in page is reachable from the internet.',
    related: [
      { label: 'Two-factor sign-in', doc: `${SECURITY_DOC}#sessions` },
      { label: 'Your account', page: '/settings/account' },
    ],
    keywords: ['2fa', 'mfa', 'totp', 'authenticator', 'two-factor', 'enforce'],
  },

  // ---------------------------------------------------------------- limits

  'settings.limits': {
    title: 'Rate and size limits',
    summary: 'Server-wide ceilings on requests per address, failed credentials, request body sizes and open streams.',
    details:
      'These checks run in front of every route, most before a credential is even looked up, and answer 429 (too many) or 413 (too large). Each API key has its own limits on top (requests and tokens per minute, concurrency, quotas: see the key form). Counters are in memory and reset on restart. An IPv6 client is counted by its /64, because one home connection holds that many addresses.',
    when: 'Tune these when a legitimate client hits 429 or 413, or when you publish the server to the internet and want tighter bounds.',
    risk: 'safe',
    recommended: 'The defaults suit a server with a handful of users and clients.',
    related: [
      { label: 'Rate limits', doc: `${SECURITY_DOC}#rate-limits` },
      { label: 'API keys and their own limits', page: '/keys' },
    ],
  },

  'settings.limits.ip_rpm': {
    title: 'Requests per minute per address',
    summary: 'How many requests one client address may make per minute, counted before any credential is checked. 0 turns it off.',
    details:
      'Every request counts: page loads of the web UI, API calls with a valid key, polling, failed attempts. Above the limit the address gets 429 with Retry-After until its sliding one-minute window drops below it. The address is the visitor\'s real address when the request comes through the tunnel, and the TCP peer otherwise. Behind a local proxy that does not send `X-Forwarded-For`, every visitor looks like 127.0.0.1 and they all share one allowance.',
    when: 'Raise it when one busy machine (a batch script, a build server, an office behind one NAT address) gets 429s it should not. Set 0 only on a server nobody else can reach.',
    risk: 'caution',
    risks: [
      '0 removes the only limit that applies to callers without a valid key: anyone who can reach the server can send requests as fast as their connection allows.',
      'A very low value blocks your own web UI, which makes many requests while you use it.',
    ],
    examples: [
      'With 0 and the API published through the tunnel, a scanner hammers `/v1/models` and the sign-in route thousands of times a second; each request is cheap, but together they fill the audit log and take CPU from real work.',
      'With 30, opening the monitor page in two tabs is enough to get 429s.',
    ],
    recommended: 'Keep the default of 600 (10 a second); raise it rather than turning it off.',
    related: [
      { label: 'Rate limits', doc: `${SECURITY_DOC}#rate-limits` },
      { label: 'Client address', doc: `${SECURITY_DOC}#client-address` },
    ],
    riskyWhen: { equals: [0] },
    range: {
      unit: 'requests per minute per client address',
      typical: '300 to 3000',
      low: '0 turns the limit off. Below about 120, the web UI itself starts to hit 429s.',
      high: 'Tens of thousands: effectively off for one client, so a flood from one address is only stopped by the per-key limits after the key check.',
    },
    keywords: ['flood', 'ddos', 'throttle', '429'],
  },

  'settings.limits.ip_auth_failures_per_min': {
    title: 'Failed credentials per minute per address',
    summary: 'Rejected API keys or sessions one address may send per minute before all its requests get 429.',
    details:
      'Counted: requests with no credential to a route that needs one, unknown, disabled or expired API keys, expired sessions, missing CSRF headers, requests a key or role lacks the scope for, keys used from an address outside their `ip_allow`, wrong setup tokens and wrong recovery codes. Once an address reaches the limit within a sliding minute, every request from it (good ones too) gets 429 for about a minute. Wrong passwords at the sign-in page are not counted here: they have their own fixed limit of 10 tries a minute per address and the username lockout. Guessing an API key is hopeless anyway (32 random bytes), so this mainly stops misbehaving clients and probing scanners early.',
    when: 'Raise it if many people share one public address (an office NAT) and one misconfigured client keeps getting everyone blocked. Lower it if your audit log fills with rejected keys from scanners.',
    risk: 'caution',
    risks: [
      'High values let one address keep probing for valid keys, scopes and routes, and every rejection is written to the audit log.',
      'Low values let one client with an outdated key block every other client behind the same address for a minute at a time.',
    ],
    examples: [
      'A script on an office PC still uses a key you rotated and retries in a loop; with the default of 30 it trips the limit in seconds, and every colleague behind the same NAT address gets 429 until the script is fixed.',
      'Set to 100000, a scanner can try every route with leaked-looking keys at full speed, filling the audit log with rejections.',
    ],
    recommended: 'Keep the default of 30.',
    related: [{ label: 'Rate limits', doc: `${SECURITY_DOC}#rate-limits` }],
    range: {
      unit: 'rejected credentials per minute per client address',
      typical: '10 to 100',
      low: 'The minimum is 1: a single bad request (an expired key, a scope the key lacks) blocks that address for about a minute.',
      high: 'Thousands: the limit no longer slows probing; key guessing is still hopeless, but the audit log grows with every try.',
    },
    keywords: ['brute force', 'bad key', 'scanner', '429'],
  },

  'settings.limits.global_rpm': {
    title: 'Generation requests per minute (whole server)',
    summary: 'A ceiling on generation requests from all callers together per minute. 0 turns it off.',
    details:
      'Counts only routes that start work on the GPUs: LLM generation (`/v1/chat/completions`, `/v1/messages`, `/v1/responses`, `/v1/completions`, `/v1/embeddings`), decisions, and the generator create routes (images, 3D, sound, video, voice, avatar). Reading results, polling jobs and the admin API are not counted. Over the limit, every caller gets 429 with Retry-After, whoever they are. It is a blunt overload brake; the queue already makes excess work wait, and per-key limits are the fairer tool.',
    when: 'Set it when the server must never accept more than a known amount of work (to cap power use or protect a shared GPU), and nothing else does that.',
    risk: 'safe',
    recommended: 'Leave it at 0 (off) and use per-key limits and the queue settings instead.',
    related: [
      { label: 'Queue limits', setting: 'settings.queue' },
      { label: 'API keys', page: '/keys' },
    ],
    range: {
      unit: 'generation requests per minute, all callers together',
      typical: '0 (off), or a few hundred to a few thousand',
      low: '0 turns it off. A small number (say 10) makes the whole server answer 429 to everyone after the tenth request in a minute.',
      high: 'Higher than your GPUs can serve: it never triggers and the queue limits take over.',
    },
    keywords: ['overload', 'throttle', 'gpu', 'capacity'],
  },

  'settings.limits.body_bytes': {
    title: 'Default request body limit',
    summary: 'The largest request body most routes accept, and the most anyone without a valid credential may send.',
    details:
      'Applies to every route that does not set its own limit (settings, keys, agents...). It is also the ceiling for requests before the route is known and for public routes such as sign-in when the caller presents no valid key or session, so it bounds what an anonymous client can make the server read. The body is counted as it arrives and the request is cut off with 413 the moment it passes the limit. LLM routes use `llm_body_bytes`; uploads to the generators have their own fixed limit (128 MiB).',
    when: 'Raise it only if a legitimate admin or agent request fails with 413 `payload_too_large`.',
    risk: 'caution',
    risks: ['A large value lets anyone who can reach the server, even without a key, make it receive and hold that much data per request.'],
    examples: [
      'Set to 500 MiB, a few dozen anonymous requests to the sign-in route can push hundreds of megabytes each into server memory at once and make it slow or crash.',
    ],
    recommended: 'Keep the default of 1048576 (1 MiB).',
    related: [
      { label: 'LLM body limit', setting: 'settings.limits.llm_body_bytes' },
      { label: 'Auth before the body is read', doc: `${SECURITY_DOC}#auth-before-the-body-is-read` },
    ],
    riskyWhen: { above: 16_777_216 },
    range: {
      unit: 'bytes',
      typical: '1048576 (1 MiB) to 8388608 (8 MiB)',
      low: 'The minimum is 1024. Below about 256 KiB, saving settings or uploading a small project file fails with 413.',
      high: 'Tens of MiB or more: anonymous clients may send that much per request. At most 536870912 (512 MiB), the server\'s hard ceiling: a larger value is refused.',
    },
    keywords: ['upload', 'payload', '413', 'size'],
  },

  'settings.limits.llm_body_bytes': {
    title: 'LLM request body limit',
    summary: 'The largest request body the LLM routes accept: long conversations and inline images make these big.',
    details:
      'Applies to `/v1/chat/completions`, `/v1/messages`, `/v1/responses`, `/v1/completions`, `/v1/embeddings`, token counting and decisions. The credential is checked before the body is read, so only callers with a valid key or session can send this much. Images sent inline as base64 grow by a third, so a 10 MB photo needs about 14 MB here. Over the limit the request gets 413.',
    when: 'Raise it if clients send many large images or very long documents and get 413. Lower it to bound how much memory one request can take.',
    risk: 'safe',
    recommended: 'Keep the default of 67108864 (64 MiB).',
    related: [{ label: 'Default body limit', setting: 'settings.limits.body_bytes' }],
    range: {
      unit: 'bytes',
      typical: '16777216 (16 MiB) to 134217728 (128 MiB)',
      low: 'The minimum is 1024. Below a few MiB, a single inline image or a long chat history fails with 413.',
      high: 'Hundreds of MiB: one key holder can make the server hold that much per request. At most 536870912 (512 MiB), the server\'s hard ceiling: a larger value is refused.',
    },
    keywords: ['images', 'vision', 'context', 'payload', '413'],
  },

  'settings.limits.streams_per_credential': {
    title: 'Open streams per key or user',
    summary: 'Live streams (server-sent events and WebSockets) one API key or one signed-in user may hold open at once. 0 = unlimited.',
    details:
      'Counted: the monitor stream, pool and model-download events, job progress events (`/v1/jobs/{id}/events`), agent session and fleet events, and the agent session and project workspace WebSockets. Each one holds a socket, memory and a heartbeat for as long as the client keeps it open, so they are bounded by count rather than by rate. The count follows the key or user across addresses and listeners. Over the limit the new stream gets 429 with Retry-After: 5 before it opens. Streaming LLM answers are not counted: they end when the answer ends.',
    when: 'Raise it if a dashboard or desktop agent that watches many jobs at once gets 429 on its streams. Do not set 0 on a server reachable from the internet.',
    risk: 'caution',
    risks: ['With 0, one key (or a leaked one) can open thousands of streams and exhaust the server\'s connections, file descriptors and memory, making it unavailable for everyone.'],
    examples: [
      'A buggy client opens a new progress stream for every poll and never closes the old ones; with 0 it reaches the process\'s open-file limit within an hour and new requests, from anyone, start failing.',
    ],
    recommended: 'Keep the default of 32.',
    related: [
      { label: 'Open streams per address', setting: 'settings.limits.streams_per_ip' },
      { label: 'Open streams', doc: `${SECURITY_DOC}#open-streams` },
    ],
    riskyWhen: { equals: [0] },
    range: {
      unit: 'open streams per API key or signed-in user',
      typical: '16 to 128',
      low: '0 means unlimited. Values below about 8 break the web UI when it is open in a few tabs, since each page holds one or more streams.',
      high: 'Thousands: close to unlimited; one credential can tie up a large share of the server\'s connections.',
    },
    keywords: ['sse', 'websocket', 'connections', 'event stream'],
  },

  'settings.limits.streams_per_ip': {
    title: 'Open streams per address',
    summary: 'Live streams one client address (an IPv6 /64) may hold open at once, whatever credentials it uses. 0 = unlimited.',
    details:
      'The same streams as the per-credential limit, counted by address instead, so a client cannot get around the per-key limit by using many keys. A stream with a credential counts under both. Behind the tunnel the visitor\'s address is used; behind a local proxy that sends no forwarding header, every visitor shares 127.0.0.1 and therefore this one allowance. Over the limit the new stream gets 429 with Retry-After: 5.',
    when: 'Raise it if many people share one address (an office NAT, or a proxy that hides addresses) and their streams get 429. Do not set 0 on a server reachable from the internet.',
    risk: 'caution',
    risks: ['With 0, a client holding several keys, or many visitors behind one address, can open unlimited streams and exhaust connections and memory.'],
    examples: [
      'Ten colleagues behind one office NAT each keep the monitor open in three tabs; with a limit of 16 the later tabs show "too many streams" errors until some are closed.',
    ],
    recommended: 'Keep the default of 64, at least twice the per-credential limit.',
    related: [
      { label: 'Open streams per key or user', setting: 'settings.limits.streams_per_credential' },
      { label: 'Open streams', doc: `${SECURITY_DOC}#open-streams` },
    ],
    riskyWhen: { equals: [0] },
    range: {
      unit: 'open streams per client address (IPv6: per /64)',
      typical: '32 to 256',
      low: '0 means unlimited. Values below the per-credential limit mean one user at one address hits this limit first.',
      high: 'Thousands: one address can tie up a large share of the server\'s connections.',
    },
    keywords: ['sse', 'websocket', 'connections', 'nat'],
  },

  // ---------------------------------------------------------------- CORS

  'settings.cors': {
    title: 'CORS',
    summary: 'Which other websites may call this API from a visitor\'s browser.',
    details:
      'Browsers stop a page on one site from reading answers from another site unless that site allows it (CORS). This list is that permission. It only matters for web pages running in a browser: scripts, curl, SDKs and desktop apps are not affected by it at all. Session cookies are never allowed cross-origin, so another site can only use a key it holds itself.',
    when: 'Add an origin when you build or use a web app on another address that calls this server directly from the browser.',
    risk: 'safe',
    recommended: 'Keep the list empty (same origin only) unless a browser app needs it.',
    related: [{ label: 'Browser protections', doc: `${SECURITY_DOC}#browser-protections` }],
  },

  'settings.cors.origins': {
    title: 'Allowed origins',
    summary: 'Web origins allowed to call the API from a browser. Empty = same origin only; `*` = any website.',
    details:
      'An origin is scheme, host and port exactly as the browser sends it, for example `https://chat.example.com` or `http://localhost:5173` (no path, no trailing slash, no wildcards except a lone `*`). A listed origin gets `Access-Control-Allow-Origin` for its requests and passes the preflight for the methods GET, POST, PUT, PATCH, DELETE and the headers `Authorization`, `x-api-key`, `content-type`, `anthropic-version`, `anthropic-beta`, `x-moonpie-priority` and `x-moonpie-csrf`; an unlisted origin\'s preflight gets 403. `Access-Control-Allow-Credentials` is never sent, so the owner\'s session cookie is never usable cross-origin, with `*` or without. A cross-origin page still needs an API key to call anything that needs one. `*` does not cover the sign-in and recovery routes (`/api/auth/*`): with it any web page could use its visitors\' browsers to guess passwords and recovery codes, so those routes answer cross-origin only to an origin listed by name.',
    when: 'Add the exact origin of a browser app that should call this server with its own key. Use `*` only for a public demo where any site may use keys its users paste in.',
    risk: 'caution',
    risks: [
      '`*` lets any website a visitor opens read answers from this server through the visitor\'s browser, including from inside your LAN, for routes that need no key (health, the active model, sign-in, recovery).',
      'Any page that holds a key (a web app that stores it in the browser) can use it against your server from any site, and a malicious page can make the visitor\'s browser send requests from the visitor\'s own address.',
      'A listed origin that is later compromised (an injected script on that site) can use every key its users enter there.',
    ],
    examples: [
      'With `*`, a page you open on some random site can make your browser, which is inside your home network, call `http://192.168.1.20:8080/api/auth/login` with password guesses and read the answers (unless the browser itself blocks pages from reaching private addresses); the sign-in throttle still applies, but the attempts come from your own computer\'s address.',
      'You list `https://my-chat.example.com`; a cross-site-scripting bug there lets an attacker\'s script read the API key users saved in that app and call your models with it.',
    ],
    recommended: 'Keep it empty. If a browser app needs access, list its exact origin, give it a key with only the scopes it needs, and keep `*` out.',
    related: [
      { label: 'Browser protections', doc: `${SECURITY_DOC}#browser-protections` },
      { label: 'API keys', page: '/keys' },
    ],
    riskyWhen: { contains: ['*'] },
    keywords: ['cross-origin', 'browser', 'web app', 'access-control-allow-origin', 'wildcard'],
  },
};

// ==================================================================== hand-built controls

export const SECURITY_UI_HELP: HelpTable = {
  // ---------------------------------------------------------------- API keys: scopes

  'ui.keys.scopes': {
    title: 'Scopes',
    summary: 'What the key may call. Each route family needs one scope; `admin` implies all of them.',
    details:
      'A request whose key lacks the route\'s scope gets 403 `scope_denied` (and counts as a failed credential for its address). Scopes cover areas, not individual objects: inside an area a non-admin key sees only what it created itself (its jobs, batches, projects, agent sessions, keys). The routes under `/v1/*` are also reachable through a `public-api` listener (the tunnel); the admin API (`/api/settings`, `/api/keys`, users, monitor) exists only on `full` listeners, whatever the key holds.',
    when: 'Give each client its own key with the fewest scopes it needs, so a leak exposes only that.',
    risk: 'safe',
    recommended: 'One key per client and purpose; start from a preset and remove what the client does not use.',
    related: [
      { label: 'API keys', doc: `${SECURITY_DOC}#api-keys` },
      { label: 'What the tunnel can reach', doc: `${SECURITY_DOC}#what-the-tunnel-can-reach` },
    ],
  },

  'ui.keys.scopes.llm': {
    title: 'Scope: Language models',
    summary: 'Chat, completions, responses, messages, embeddings, token counting, batches and the model list.',
    details:
      'Opens `/v1/chat/completions`, `/v1/completions`, `/v1/responses`, `/v1/messages` (and `count_tokens`), `/v1/embeddings`, `/v1/models`, the batch routes `/v1/batches*`, and `/api/llm/capacity` and `/api/llm/swarms` (its own swarms only). The key\'s model allow-list, rate limits, token quota and priority apply. It reads no other caller\'s data: batches are visible only to the key that made them.',
    when: 'For chat clients, coding tools and anything that talks to your language models.',
    risk: 'caution',
    risks: [
      'Uses GPU time and power: a leaked key can keep your GPUs busy and push your own work back in the queue.',
      'Prompts sent with it are stored on the server only if prompt logging is on.',
    ],
    examples: [
      'A key pasted into a public repository is found by a scanner and used to run a free chatbot on your GPUs around the clock; with an `rpm`, `tpm` or monthly quota on the key, the damage stops at that ceiling.',
    ],
    recommended: 'Fine for most client keys; add a monthly token quota and, for anything outside your LAN, an IP allow-list.',
    related: [
      { label: 'Model allow-list', setting: 'ui.keys.models' },
      { label: 'Tokens per month', setting: 'ui.keys.limits.monthly_token_quota' },
    ],
  },

  'ui.keys.scopes.decisions': {
    title: 'Scope: Decisions',
    summary: 'Fast yes/no, pick-one and score answers: `/v1/decide`, `/v1/systemone` (LLM-backed) and `/v1/decisions` (OpenJev).',
    details:
      'Decisions always run on the default language model (a `model` in the request is ignored), so a key whose model allow-list does not include the default model gets 403. Each call is a short LLM generation and counts against the key\'s limits and the global generation rate.',
    when: 'For game logic, routers and classifiers that only need quick structured answers.',
    risk: 'caution',
    risks: ['Uses GPU time on the default model; a leaked key can flood it with requests up to its limits.'],
    examples: ['A leaked decisions-only key is used in a tight loop; your chat users wait behind it until its `rpm` limit or your `ip_rpm` stops it.'],
    recommended: 'Give decision clients this scope alone, not `llm`, and set an `rpm`.',
    related: [{ label: 'Requests per minute', setting: 'ui.keys.limits.rpm' }],
  },

  'ui.keys.scopes.training': {
    title: 'Scope: Training',
    summary: 'The Training studio: datasets, fine-tuning runs, their metrics and exports (`/v1/training/*`).',
    details:
      'A key with this scope can upload and import datasets, have a teacher model write one, start training runs on the GPUs, try and export the results. Runs hold a whole GPU for minutes to hours. Adding an exported model to the LLM library additionally needs an admin key.',
    when: 'For the web or desktop Train tab, and scripts that fine-tune models on this server.',
    risk: 'caution',
    risks: ['A run occupies a GPU for a long time; a leaked key can keep cards busy and fill the disk with datasets and checkpoints.', 'Datasets can hold private text: they are stored on the server.'],
    examples: ['A key shared with a student starts ten 14B runs in a row; the GPUs serve nothing else until they are cancelled.'],
    recommended: 'Give it only to people who train models, not to apps that just chat.',
    related: [{ label: 'Scope: Language models', setting: 'ui.keys.scopes.llm' }],
  },

  'ui.keys.scopes.render': {
    title: 'Scope: Render',
    summary: 'Render Blender scenes with Cycles on the GPUs (`/v1/renders`), and read their pictures, videos and frames.',
    details: 'Opens `/v1/renders` and the shared job routes for its own render jobs. A render runs a scene script in Blender inside the bubblewrap sandbox and can use up to `generators.render.max_gpus` cards at once. Agents use it through the `render_scene` tool.',
    when: 'For people and agents who make 3D pictures and animations.',
    risk: 'caution',
    risks: ['A long animation holds up to three GPUs for hours; a leaked key can keep the cards busy and the power draw high.'],
    examples: ['A leaked render key queues a 2400-frame animation on 3 GPUs; the other models get those cards back only when it is cancelled or done.'],
    recommended: 'Set a daily job quota, and give it to agents only when they should render.',
    related: [{ label: 'Generator jobs per day', setting: 'ui.keys.limits.daily_job_quota' }],
  },

  'ui.keys.scopes.images': {
    title: 'Scope: Images',
    summary: 'Generate images, cut out backgrounds, derive and send images to 3D, and manage its own image library.',
    details:
      'Opens `/v1/images/*` (generations, cutout, library, files, derive, to-3d) and the shared job routes `/v1/jobs*` for its image jobs. Uploads (reference images) may be up to 128 MiB per request. A non-admin key sees and deletes only the images and jobs it created.',
    when: 'For apps and tools that make pictures.',
    risk: 'caution',
    risks: ['Every generation takes a GPU for seconds to minutes; a leaked key can fill the image queue and keep the GPU warm all night.'],
    examples: ['A leaked key runs batches of high-resolution images overnight: your own requests wait in the queue and your power bill shows it. A `daily_job_quota` on the key caps this.'],
    recommended: 'Set a daily job quota on generator keys.',
    related: [{ label: 'Generator jobs per day', setting: 'ui.keys.limits.daily_job_quota' }],
  },

  'ui.keys.scopes.3d': {
    title: 'Scope: 3D models',
    summary: 'Turn pictures into textured 3D models (GLB), export, segment and preview them.',
    details:
      'Opens `/v1/assets` (create), `/v1/engines`, `/v1/exports/*` and the 3D job routes (`/v1/jobs/{id}/glb`, export, segment, parts, preview, thumb, input) plus the shared job routes for its own 3D jobs. 3D jobs are among the heaviest on the GPU (minutes each).',
    when: 'For 3D tools, game pipelines and the 3D studio.',
    risk: 'caution',
    risks: ['Each job holds a large GPU for minutes; a leaked key can monopolise it.'],
    examples: ['A leaked 3D key submits hundreds of jobs; other users\' 3D work waits hours until the per-kind job limit or the key\'s daily quota stops it.'],
    recommended: 'Set a daily job quota and keep these keys off the public internet unless needed.',
    related: [{ label: 'Generator jobs per day', setting: 'ui.keys.limits.daily_job_quota' }],
  },

  'ui.keys.scopes.sound': {
    title: 'Scope: Sound effects',
    summary: 'Make short sounds from text (`/v1/sounds`), clip them and read their audio and waveforms.',
    details: 'Opens `/v1/sounds` and the sound job routes (`/audio`, `/clip`, `/peaks`) plus the shared job routes for its own sound jobs. A non-admin key sees only the sounds it made.',
    when: 'For game audio tools and the sound studio.',
    risk: 'caution',
    risks: ['Uses GPU time per sound; a leaked key can keep the sound model busy.'],
    examples: ['A leaked key generates sounds in a loop until its daily job quota or `rpm` stops it.'],
    recommended: 'Set a daily job quota.',
    related: [{ label: 'Generator jobs per day', setting: 'ui.keys.limits.daily_job_quota' }],
  },

  'ui.keys.scopes.video': {
    title: 'Scope: Video',
    summary: 'Generate video clips from text, images and keyframes (`/v1/videos`), and read their files.',
    details: 'Opens `/v1/videos`, the video job routes (`/video`, `/poster`, `/last-frame`, `/inputs`) and the shared job routes for its own video jobs. Video is the heaviest generator: one clip can hold a large GPU for many minutes.',
    when: 'For the video studio and video pipelines.',
    risk: 'caution',
    risks: ['The most expensive scope in GPU time and power; a leaked key can occupy your largest GPU for hours.'],
    examples: ['A leaked video key queues 200 clips; at several minutes each your biggest GPU is busy for a day, and nothing else that needs it can run.'],
    recommended: 'Give video only to keys that need it, with a small daily job quota.',
    related: [{ label: 'Generator jobs per day', setting: 'ui.keys.limits.daily_job_quota' }],
  },

  'ui.keys.scopes.avatar': {
    title: 'Scope: Avatar',
    summary: 'Lip-synced talking-head videos and avatar conversations (`/v1/avatars/*`).',
    details: 'Opens the avatar routes `/v1/avatars/*` (and the legacy `/avatar/api/*` on `full` listeners) and the shared job routes for its own avatar jobs. A non-admin key sees only the avatars and sessions it created.',
    when: 'For the avatar page and talking-head apps.',
    risk: 'caution',
    risks: ['Uses GPU time for every rendered clip; a leaked key can keep the avatar worker busy.'],
    examples: ['A leaked avatar key renders clips nonstop until its daily job quota or rate limit stops it.'],
    recommended: 'Set a daily job quota.',
    related: [{ label: 'Generator jobs per day', setting: 'ui.keys.limits.daily_job_quota' }],
  },

  'ui.keys.scopes.voice': {
    title: 'Scope: Voice',
    summary: 'Text to speech (`/v1/audio/speech`), speech to text (`/v1/audio/transcriptions`) and the voice list `/v1/audio/voices`.',
    details: 'Opens the OpenAI-style speech routes and the shared job routes for its own voice jobs. Speech is light compared with images or video.',
    when: 'For apps that read text aloud or take dictation (the chat\'s mic and speaker buttons need it too).',
    risk: 'caution',
    risks: ['Uses GPU time per request; a leaked key can be used as a free text-to-speech service.'],
    examples: ['A leaked voice key is used by someone else\'s app to read every article on their site aloud, on your GPU.'],
    recommended: 'Set an `rpm` or daily job quota.',
    related: [{ label: 'Requests per minute', setting: 'ui.keys.limits.rpm' }],
  },

  'ui.keys.scopes.agents': {
    title: 'Scope: Agents',
    summary: 'Run coding agents on the server: agent sessions, fleets, and the agents\' web search and fetch tools.',
    details:
      'Opens `/api/sessions*` (create, message, approve, interrupt, transcript, the session WebSocket), `/api/fleets*`, `/api/agents/info`, and `/v1/tools/web-search` and `/v1/tools/web-fetch` (when web tools are on). An agent session reads and writes files and runs commands in a project, inside the agent sandbox (bubblewrap), with the permission mode capped by `agents.sessions.max_mode` (or `key_max_mode` for this key). Its model calls go through the key\'s model allow-list and limits. The `/api/*` agent routes exist only on `full` listeners unless `agents.expose_public_api` is on.',
    when: 'For desktop agents and automation that should run agents on the server. Usually paired with `projects` and `llm`.',
    risk: 'danger',
    risks: [
      'Whoever holds the key runs commands on your server, confined by the sandbox settings: how much that can reach depends on `agents.sandbox` and on whether unsandboxed runs are allowed.',
      'With the permission mode `bypass`, nobody approves what the agent runs.',
      'The web tools make the server fetch pages from the internet on the caller\'s behalf.',
    ],
    examples: [
      'A leaked agents key starts a session in `bypass` mode and tells the agent to mine cryptocurrency: it runs inside the sandbox until the CPU and time limits stop each command, again and again.',
      'If `agents.allow_unsandboxed` is on and no sandbox is available, the same key runs `cat ~/.ssh/id_ed25519` as the server user and reads every model, key file and the database.',
    ],
    recommended: 'Give it only to clients you trust like a shell account, keep the sandbox on, cap the mode at `auto` or `ask`, and lock the key to your addresses.',
    related: [
      { label: 'Highest permission mode', setting: 'agents.sessions.max_mode' },
      { label: 'Per-key permission mode', setting: 'agents.sessions.key_max_mode' },
      { label: 'Allow unsandboxed', setting: 'agents.allow_unsandboxed' },
      { label: 'Expose agents on the public API', setting: 'agents.expose_public_api' },
      { label: 'The agent sandbox', doc: `${SECURITY_DOC}#the-agent-sandbox` },
    ],
    keywords: ['code execution', 'shell', 'sandbox', 'bubblewrap'],
  },

  'ui.keys.scopes.projects': {
    title: 'Scope: Projects',
    summary: 'Create projects, read and write their files, upload, archive, and use the remote workspace.',
    details:
      'Opens `/api/projects*`: files, tree, upload, archive and restore, templates, and the remote workspace (`/api/projects/{id}/workspace`, HTTP and WebSocket). The workspace lets a desktop agent run commands in the project through the same agent sandbox, when the sandbox can run commands and `agents.workspace.enabled` is on. A non-admin key sees only projects it created. Like the agent routes, these exist only on `full` listeners unless `agents.expose_public_api` is on.',
    when: 'For desktop agents that keep their work on the server. Usually paired with `agents` and `llm`.',
    risk: 'danger',
    risks: [
      'Through the workspace, the key holder runs commands on your server inside the agent sandbox, without any approval step.',
      'It can store files on your disk up to the project quotas.',
    ],
    examples: [
      'A leaked projects key creates a project and uses the workspace to run a port scanner from your server against your LAN, as far as the sandbox\'s network setting allows.',
    ],
    recommended: 'Treat it like `agents`: trusted clients only, with an IP allow-list. Turn the workspace off if no desktop agent uses it.',
    related: [
      { label: 'Remote workspace', setting: 'agents.workspace.enabled' },
      { label: 'Sandbox network', setting: 'agents.sandbox.default_network' },
    ],
    keywords: ['files', 'workspace', 'exec', 'remote'],
  },

  'ui.keys.scopes.monitor:read': {
    title: 'Scope: Monitor (read)',
    summary: 'Read live telemetry, usage, the request log and the audit log. Changes nothing.',
    details:
      'Opens `/api/monitor/*` (snapshot, live stream, series, usage, requests, alerts, switches, audit), `/metrics` (Prometheus), `/api/pool` and its events, `/api/llm` (status), `/api/system` and `/api/services` (read only). These exist only on `full` listeners. The request log shows key and user names, models, routes and client addresses; stored prompt bodies need `admin` as well. The audit log shows sign-ins, failures with addresses and usernames, and admin actions.',
    when: 'For dashboards and alerting (Grafana, Prometheus).',
    risk: 'caution',
    risks: ['It reveals who uses the server, from which addresses, with which keys and models, and when: useful reconnaissance for an attacker.'],
    examples: ['A leaked monitor key shows an attacker the names of every key, which addresses the owner signs in from, and the usernames in failed sign-ins.'],
    recommended: 'Safe to give to a dashboard on your LAN; keep it off the internet.',
    related: [{ label: 'Store request bodies', setting: 'settings.logging.store_bodies' }],
  },

  'ui.keys.scopes.keys:manage': {
    title: 'Scope: Manage keys',
    summary: 'Create, change, rotate and delete the keys it created itself, up to what it holds itself.',
    details:
      'Opens `/api/keys*` (on `full` listeners only). It lists and changes only keys whose creator is this key; it cannot see the key it is itself, or keys others made. It cannot grant a scope it does not hold, and never `admin`. A key (not an operator session) also cannot hand out more than it has: no higher priority, no looser `rpm`, `tpm`, concurrency or quotas, no model outside its allow-list, no address outside its `ip_allow`, no later expiry. So it cannot escalate, but it can multiply itself.',
    when: 'For a provisioning tool that hands out per-user or per-device keys.',
    risk: 'caution',
    risks: [
      'Keys it creates live on after you disable, rotate or delete it: a leaked key can mint copies of itself that stay valid.',
      'If the key itself has no limits, the keys it creates may have none either.',
    ],
    examples: [
      'An attacker with a leaked `llm` + `keys:manage` key creates five new `llm` keys before you notice. Deleting the leaked key does not stop them: you must also find and delete keys whose creator is that key (the key list shows "Created with key ...").',
    ],
    recommended: 'Give it only to provisioning tools, together with limits and an expiry that the keys it makes inherit as ceilings.',
    related: [{ label: 'API keys', doc: `${SECURITY_DOC}#api-keys` }],
  },

  'ui.keys.scopes.downloads:publish': {
    title: 'Scope: Publish desktop builds',
    summary: 'Upload, replace and remove desktop app installers and the update feed under `/downloads`.',
    details: 'Opens `PUT`, `GET` and `DELETE /api/system/downloads/{name}` (on `full` listeners only), which write into the folder set as `web.downloads_dir`. Only release file names are accepted (`Moon-Pie-<version>-<os>-<arch>...`, their `.blockmap`, `latest*.yml` and `SHA256SUMS`), each upload is checked against the sha256 the client names, and every publish and removal is audited. It is meant for a build machine that publishes new desktop releases without GitHub.',
    when: 'Only for the key of a build script that publishes desktop releases to this server. Nothing else needs it.',
    risk: 'danger',
    risks: [
      'The desktop apps that update from this server install what is published here: the holder chooses the program that runs on those computers.',
      'The holder writes both the installer and the update feed with its checksum, so the checksum check does not stop a replaced build. Desktop apps built with an update key also check the feed\'s signature (`latest*.yml.sig`), which only the build machine can make; apps without a key install a server-feed update only after a click.',
      'Removing files breaks downloads and updates for everyone.',
    ],
    examples: [
      'A build machine\'s key leaks from a CI log. The attacker publishes `Moon-Pie-9.9.9-win-x64-setup.exe` with a matching `latest.yml`; every Moon-Pie desktop app pointed at this server offers it as an update and runs it on the user\'s PC.',
    ],
    recommended: 'Give it to one build key only, with an IP allow-list for the build machine and an expiry, and never together with other scopes.',
    related: [{ label: 'Downloads folder', setting: 'web.downloads_dir' }, { label: 'IP allow-list', setting: 'ui.keys.ip_allow' }],
  },

  'ui.keys.scopes.admin': {
    title: 'Scope: Admin',
    summary: 'Everything: implies every other scope, plus settings, users, every key, the pool, backups and services.',
    details:
      'An admin key passes every scope check and sees every caller\'s jobs, projects, agent sessions and batches. On a `full` listener it can also change all settings (including sandbox and network settings), create, reset and delete users (including owners), create keys with any scope, read stored request bodies, download models, load and unload the GPU pool, start or stop the tunnel, restart services, and make and restore backups. The admin API is not served on `public-api` listeners, but there the key still has every generation scope.',
    when: 'Only for automation you trust as much as yourself, such as your own deployment scripts on this machine.',
    risk: 'danger',
    risks: [
      'Full control of the server: the holder can turn off the sandbox, allow unsandboxed agents and then run code as the server user.',
      'It can reset the owner\'s password and take over the web UI, and create more admin keys as backdoors.',
      'It reads every stored prompt and result of every user.',
    ],
    examples: [
      'A leaked admin key is used to `PATCH /api/settings` with `agents.allow_unsandboxed: true`, then start an agent that copies the master key and database off the machine.',
      'The holder resets the owner\'s password with `POST /api/auth/users/{id}/password`, which signs the owner out everywhere. Without two-factor sign-in the attacker now signs in as the owner; either way the owner is locked out until they run `moonpie-server reset-password` on the machine.',
    ],
    recommended: 'Avoid admin keys; sign in as the owner instead. If you need one, give it an expiry and an IP allow-list of this machine or your LAN.',
    related: [
      { label: 'IP allow-list', setting: 'ui.keys.ip_allow' },
      { label: 'Expiry', setting: 'ui.keys.expires_at' },
      { label: 'Owner role', setting: 'ui.users.roles.owner' },
    ],
    keywords: ['superuser', 'root', 'full access'],
  },

  // ---------------------------------------------------------------- API keys: other fields

  'ui.keys.name': {
    title: 'Name and note',
    summary: 'A label for the key (up to 64 characters) and an optional note (up to 1000).',
    details: 'Shown in the key list, the usage charts, the request log and the audit log. They are not secret and grant nothing. The secret itself is shown once at creation or rotation; only its hash is stored.',
    when: 'Name each key after the client or device that uses it, so you know which one to rotate when something looks wrong.',
    risk: 'safe',
    recommended: 'One key per client, named after it ("Laptop chat client", "Build server").',
  },

  'ui.keys.models': {
    title: 'Model allow-list',
    summary: 'Which language models the key may call. Empty = every model, including ones added later.',
    details:
      'Entries are model ids or aliases. A request for a model not on the list gets 403 `model_denied`, and `/v1/models` lists only the allowed ones. The list applies to the LLM routes, agents\' model calls and decisions (which always use the default model). Generators (images, 3D, sound, video, avatar, voice) are not limited by it: their scopes decide. An entry that does not name a model on this server matches nothing.',
    when: 'Limit a key to a small, cheap model when the client does not need the big ones, or keep a large model for your own use.',
    risk: 'safe',
    recommended: 'Empty for your own clients; a short list for keys you give to others.',
    related: [{ label: 'Scope: Language models', setting: 'ui.keys.scopes.llm' }],
  },

  'ui.keys.priority': {
    title: 'Priority class',
    summary: 'The highest queue class the key\'s requests get when the GPUs are busy: interactive, standard or batch.',
    details:
      'When requests wait for a GPU slot, `interactive` ones are served before `standard`, and `standard` before `batch`; inside one class keys take turns, so one key with 100 waiting requests does not push another key\'s one request to the back. A request may ask for a lower class with the `X-MoonPie-Priority` header, never a higher one. Waiting requests are promoted one class after `settings.queue.aging_s` (60 s standard, 300 s batch by default), so batch work is delayed but never starved, and each class has its own longest wait (`settings.queue.max_wait_s`). Signed-in users always get `interactive`.',
    when: '`interactive` for a person waiting at a chat window or desktop app; `standard` for services; `batch` for large unattended runs that can wait.',
    risk: 'safe',
    recommended: '`standard` unless a person is waiting on the answer.',
    related: [
      { label: 'Queue aging', setting: 'settings.queue.aging_s' },
      { label: 'Longest wait per class', setting: 'settings.queue.max_wait_s' },
    ],
    keywords: ['queue', 'interactive', 'standard', 'batch', 'fairness'],
  },

  'ui.keys.limits.rpm': {
    title: 'Requests per minute',
    summary: 'How many requests the key may make per minute, on any route. 0 = unlimited.',
    details: 'Counted on a sliding one-minute window for every request made with the key, including polling job status and opening streams. Over the limit the request gets 429 with Retry-After and shows in the request log as refused.',
    when: 'Set it on every key you give to someone else, and on keys used by scripts that might loop.',
    risk: 'safe',
    recommended: '60 to 600 for client apps; leave 0 only for your own trusted tools.',
    range: {
      unit: 'requests per minute',
      typical: '60 to 600',
      low: '0 means unlimited. Very low values (under 10) break clients that poll job progress.',
      high: 'Thousands: effectively unlimited; only the address limit and the queue bound the key.',
    },
  },

  'ui.keys.limits.tpm': {
    title: 'Tokens per minute',
    summary: 'Language model tokens (prompt plus output) the key may use per minute. 0 = unlimited.',
    details: 'Tokens are known only when a request ends, so they are counted afterwards: a new request is refused with 429 while the last minute\'s tokens are at or above the limit. One long request can therefore overshoot it; the next ones wait. Generators do not use tokens and are not affected.',
    when: 'Set it to stop one client from monopolising the language model with very long prompts or answers.',
    risk: 'safe',
    recommended: 'Leave 0 for your own clients; set it for shared or public keys.',
    range: {
      unit: 'tokens per minute',
      typical: '60000 to 400000',
      low: '0 means unlimited. Below a few thousand, a single long conversation blocks the key for the rest of the minute.',
      high: 'Millions: effectively unlimited.',
    },
  },

  'ui.keys.limits.max_concurrent': {
    title: 'At the same time',
    summary: 'How many of the key\'s requests or generator jobs may run at once. More wait in the queue. 0 = unlimited.',
    details: 'Language model requests and generator jobs beyond this number are not refused: they wait in the queue until one of the key\'s running ones finishes (and fail only if they wait longer than the queue allows). This keeps one key from holding every GPU slot at once.',
    when: 'Set it for keys that send many parallel requests (batch scripts, fleets) so interactive users still get slots.',
    risk: 'safe',
    recommended: '2 to 4 for shared keys; 0 for a single trusted client.',
    range: {
      unit: 'running requests or jobs',
      typical: '1 to 12',
      low: '0 means unlimited. 1 runs everything from the key strictly one at a time.',
      high: 'More than the server\'s slots: no effect beyond the queue\'s own fairness.',
    },
  },

  'ui.keys.limits.monthly_token_quota': {
    title: 'Tokens per month',
    summary: 'Language model tokens the key may use per calendar month (UTC). 0 = unlimited.',
    details: 'Prompt, cached and output tokens all count. When the month\'s total reaches the quota, new LLM requests get 429 `quota_exceeded` until the first of the next month (UTC). The check happens when a request starts (a running answer is never cut off), so every request already running when the line is crossed finishes: the total can end above the quota by up to one answer per request running at once. A key\'s `max_concurrent` bounds that overshoot; a `max_tokens` in the requests bounds each answer.',
    when: 'Set it on any key that leaves your hands, as a hard budget a leak cannot exceed.',
    risk: 'safe',
    recommended: 'Set one for keys used by other people or published apps.',
    range: {
      unit: 'tokens per calendar month',
      typical: '50 million to 2 billion',
      low: '0 means unlimited. A few hundred thousand runs out within a day of normal chat use.',
      high: 'Billions: effectively unlimited for one client.',
    },
  },

  'ui.keys.limits.daily_job_quota': {
    title: 'Generator jobs per day',
    summary: 'Generator jobs (images, 3D, sound, video, avatar, voice) the key may start per UTC day. 0 = unlimited.',
    details: 'Jobs still running count too, so a burst cannot get around it. When the day\'s count is reached, new jobs get 429 `quota_exceeded` until 00:00 UTC. Language model requests are not counted.',
    when: 'Set it on generator keys you give to others, or that run unattended.',
    risk: 'safe',
    recommended: 'A few hundred for shared generator keys.',
    range: {
      unit: 'jobs per UTC day',
      typical: '100 to 1500',
      low: '0 means unlimited. Under about 20, a normal studio session runs out within the hour.',
      high: 'Thousands: effectively unlimited; the per-kind job limits and the queue still apply.',
    },
  },

  'ui.keys.ip_allow': {
    title: 'IP allow-list',
    summary: 'Addresses or ranges (CIDR, IPv4 and IPv6) the key may be used from. Empty = any address.',
    details:
      'Each entry is an address (`203.0.113.7`) or a range (`192.168.1.0/24`, `fd00::/8`); invalid entries are refused when you save. A request with the key from any other address gets 403 `ip_denied` and counts as a failed credential. The address checked is the TCP peer, except when the peer is this machine (127.0.0.1 or ::1): then the `CF-Connecting-IP` or last `X-Forwarded-For` header is believed, which is how the tunnel passes on the visitor\'s real address. So through the tunnel the visitor\'s internet address is matched; a request made on this machine without those headers is 127.0.0.1.',
    when: 'Set it on every admin key and every key used from a fixed place (a server, an office). Not practical for laptops and phones that move around.',
    risk: 'safe',
    recommended: 'Use it wherever the client\'s address is stable; it makes a leaked key useless elsewhere.',
    related: [{ label: 'Client address', doc: `${SECURITY_DOC}#client-address` }],
    keywords: ['cidr', 'whitelist', 'firewall', 'address'],
  },

  'ui.keys.expires_at': {
    title: 'Expiry',
    summary: 'When the key stops working: never, after 7, 30 or 90 days, or at the end of a chosen day (UTC).',
    details: 'From that moment every request with the key gets 401 "this API key has expired"; agents running under it stop at their next model call. The key stays in the list for the audit trail; editing the expiry brings it back. A custom date means the end of that day, 23:59:59 UTC.',
    when: 'Give temporary access (a demo, a contractor) an expiry, and every admin key a short one.',
    risk: 'safe',
    recommended: 'An expiry on every key you give to someone else.',
    keywords: ['expire', 'temporary', 'ttl'],
  },

  'ui.keys.enabled': {
    title: 'Enabled',
    summary: 'Disable a key to stop it at once without deleting it; enable it again with the same secret and limits.',
    details: 'A disabled key gets 401 "this API key is disabled" on its next request. Its usage history and the keys it created stay. Disabling a key does not disable keys it created with `keys:manage`.',
    when: 'Disable a key you suspect has leaked while you investigate; rotate or delete it afterwards.',
    risk: 'safe',
    recommended: 'Disable first, then rotate if the client should keep working with a new secret.',
  },

  'ui.keys.rotate': {
    title: 'Rotate',
    summary: 'Replace the key\'s secret; the id, settings and usage history stay. The old secret stops working at once.',
    details: 'The new secret is shown once. An imported legacy key becomes a normal `mp_` key. Use it after a leak, or on a schedule; every client using the old secret must be given the new one.',
    when: 'Whenever a key may have been exposed: pasted in a chat, committed to a repository, left on a returned laptop.',
    risk: 'safe',
    recommended: 'Rotate on any suspicion; it costs only updating the client.',
  },

  // ---------------------------------------------------------------- users and roles

  'ui.users.roles': {
    title: 'Roles',
    summary: 'What a signed-in person may do: owner, operator or viewer.',
    details: 'A role is a set of key scopes given to the person\'s session: owner has all of them including `admin`, operator all except `admin`, viewer only `monitor:read`. Sessions work only on `full` listeners (the web UI), never through a `public-api` listener. Only owners can create, reset and delete users, and change their role, priority and limits (Settings → Users). The last enabled owner always stays an owner.',
    when: 'Give each person the lowest role that lets them do their work.',
    risk: 'safe',
    recommended: 'One owner (you), operators for people who use the studios and agents, viewers for people who only watch.',
    related: [{ label: 'Roles', doc: `${SECURITY_DOC}#roles` }],
  },

  'ui.users.roles.owner': {
    title: 'Owner',
    summary: 'Everything, including settings, users, every key, the pool, backups and services.',
    details: 'An owner session holds every scope including `admin`: it can change any setting, create and remove users (including other owners), reset anyone\'s password, see every key and every user\'s jobs, projects and agent sessions, and read stored prompt bodies. The last owner cannot be deleted. Owners are asked to add a recovery email when `settings.auth.require_owner_email` is on.',
    when: 'Only for people who should be able to do everything you can, including locking you out.',
    risk: 'danger',
    risks: [
      'An owner can reset your password, delete your keys and change every security setting.',
      'An owner account with a weak password and no two-factor sign-in is the easiest way into the whole server if the web UI is reachable from the internet.',
    ],
    examples: ['A second owner account made "just in case" with a simple password is guessed through the tunnel over a few weeks (the lockout slows, not stops, a patient guesser); the attacker turns on unsandboxed agents and runs code on the machine.'],
    recommended: 'Keep one or two owners, each with a long password and two-factor sign-in.',
    related: [
      { label: 'Admin scope', setting: 'ui.keys.scopes.admin' },
      { label: 'Ask owners for a recovery email', setting: 'settings.auth.require_owner_email' },
    ],
  },

  'ui.users.roles.operator': {
    title: 'Operator',
    summary: 'Uses the server: chat, studios, agents, projects, monitor, and the API keys they created. No settings or users.',
    details: 'An operator session holds every scope except `admin`. They see only their own jobs, projects, agent sessions and keys, can create keys with any non-admin scope; those keys must expire and have a rate and concurrency limit (`settings.auth.operator_key_*`). They cannot open settings, users, backups, the pool controls or other people\'s data. Their agent sessions are bound by `agents.sessions.max_mode`.',
    when: 'For people you trust to use GPU time and run agents, but not to administer the server.',
    risk: 'caution',
    risks: [
      'They can run agents and workspace commands on the server (inside the sandbox).',
      'They can create keys with any non-admin scope, which keep working until they expire (90 days by default) or you delete them.',
    ],
    examples: ['An operator creates an `agents` + `projects` key for a side project and posts it in a public chat; it can run sandboxed commands on your server until you spot it in the key list (keys show "Created by" with their name).'],
    recommended: 'Fine for colleagues and family members who use the studios; review the keys they create from time to time.',
    related: [{ label: 'Scope: Manage keys', setting: 'ui.keys.scopes.keys:manage' }],
  },

  'ui.users.roles.viewer': {
    title: 'Viewer',
    summary: 'The monitor, read only.',
    details: 'A viewer session holds only `monitor:read`: live telemetry, usage, the request log (names, models, client addresses, no prompt bodies) and the audit log. They cannot run models, create keys or change anything.',
    when: 'For someone who should watch load, costs or health without using the GPUs.',
    risk: 'safe',
    recommended: 'The right role for wall dashboards and curious onlookers; remember they can see who uses the server and from where.',
    related: [{ label: 'Scope: Monitor (read)', setting: 'ui.keys.scopes.monitor:read' }],
  },

  'ui.users.must_change_password': {
    title: 'Must choose their own password',
    summary: 'The user must replace the password you gave them at their next sign-in before they can do anything else.',
    details: 'Until they choose a new password, their session may only read their own account, sign out, change the password and manage the recovery email; every other route answers 403 `password_change_required`. API keys are not affected. It is on by default when you create a user or reset a password, because you know the password you typed.',
    when: 'Leave it on. Turn it off only for an account whose password you will keep using yourself (a test account).',
    risk: 'safe',
    recommended: 'On: then only the person knows their password.',
    related: [{ label: 'Handed-out passwords', doc: `${SECURITY_DOC}#handed-out-passwords` }],
  },

  'ui.users.priority': {
    title: 'Priority',
    summary: 'Who goes first when the GPUs are busy: the highest class this person\'s requests get, and their rank inside it (0 first).',
    details: 'Requests wait per model in three classes (interactive, standard, batch). Inside a class a lower rank is always served first; people of the same rank take turns. The owner is rank 0 (first call) by default, new users 5. It covers web chat, the studios, agents and the user\'s API keys. The GPU pool uses the same order when it decides which model to load.',
    when: 'Make a heavy user "Background" so their batch work runs when nobody else needs the GPUs; make someone "VIP" to serve them ahead of normal users.',
    risk: 'safe',
    recommended: 'Leave the owner on First call and everyone else on Normal until someone\'s work gets in the way.',
    related: [{ label: 'Accounts', doc: 'docs/ACCOUNTS.md#who-goes-first' }],
  },

  'ui.users.limits': {
    title: 'Account limits',
    summary: 'Running at once, requests and tokens per minute, tokens per month and jobs per day, for the whole account: sessions and keys together. 0 = no limit.',
    details: 'Over a limit a request answers 429 with Retry-After. The user\'s API keys are held to these too: each key gets the stricter of its own limit and the account\'s. The user sees their limits and usage under Your account.',
    when: 'For people who share a server with you and should not be able to take it over.',
    risk: 'safe',
    recommended: 'A monthly token quota and a concurrency limit for everyone who is not an owner.',
    related: [{ label: 'Accounts', doc: 'docs/ACCOUNTS.md#per-account-access' }],
  },

  'ui.users.disable': {
    title: 'Disable an account',
    summary: 'The person cannot sign in, their sessions end and their API keys stop working, until you enable the account again.',
    details: 'Nothing is removed: enabling the account brings back the sign-in and the keys. Work already waiting or running finishes. You cannot disable your own account or the last enabled owner.',
    when: 'Someone leaves for a while, or you suspect their password or a key of theirs leaked.',
    risk: 'safe',
    recommended: 'Disable rather than delete while you are unsure: nothing is lost, and enabling brings everything back.',
    related: [{ label: 'Accounts', doc: 'docs/ACCOUNTS.md#disabling' }],
  },

  'ui.users.reset_password': {
    title: 'Reset password',
    summary: 'Give another user a new password (at least 10 characters). They are signed out everywhere at once.',
    details: 'Sets the new password, ends every session of that user and voids their pending email codes; their two-factor setting is left as it is. With "must choose their own" on, they replace it at the next sign-in. You change your own password under Your account instead. A user who forgot their password can also reset it themselves with their recovery email.',
    when: 'When someone forgot their password and has no recovery email, or when you suspect their account was used by someone else.',
    risk: 'safe',
    recommended: 'Keep "must choose their own password" on, and pass the temporary password on through a different channel than the username.',
    related: [{ label: 'Account recovery', doc: `${SECURITY_DOC}#account-recovery` }],
  },
};

// ==================================================================== section overviews

export const SECURITY_SECTIONS: Readonly<Record<string, SectionHelp>> = {
  users: {
    intro:
      'The people who share this server. Each has a role, a priority on the GPUs (class and rank), limits for the whole account, a model allow-list and the studios they may use. Their API keys never get more than their account.',
    points: [
      'The owner goes first by default (First call). Put heavy users on Background so their work runs when the GPUs are free.',
      'Limits count the web UI and every key of the account together.',
      'Disabling an account stops its sign-in and its keys at once; enabling it brings both back.',
      'Deleting an account cancels its waiting jobs and stops its keys; finished work and the audit log stay.',
      'Changing an owner account takes a signed-in owner; the last owner always stays.',
    ],
  },
  security: {
    intro:
      'Who may sign in to the web UI and what they may do, how wrong passwords are slowed down, the server-wide request limits, and which other websites may call the API from a browser. API keys have their own page and their own limits.',
    points: [
      'Give people the lowest role that works: viewer to watch, operator to use the GPUs and agents, owner only for administrators. People, their priority and limits are under Settings → Users.',
      'Owners should have a long password, two-factor sign-in and a recovery email, especially if the web UI is reachable through the tunnel.',
      'Keep `cookie_secure` on `auto`; `never` lets a session cookie travel over plain http.',
      'Do not set `ip_rpm`, `streams_per_credential` or `streams_per_ip` to 0 on a server others can reach: 0 means no limit.',
      'Leave the CORS list empty unless a browser app on another site needs it, and avoid `*`.',
      'Lockouts and rate counters live in memory: a restart clears them.',
    ],
  },
  keys: {
    intro:
      'API keys let programs, apps and other machines use the server. Each key carries scopes (what it may call) and its own limits (rate, concurrency, monthly and daily quotas, models, addresses, expiry). The secret is shown once; the server keeps only its hash.',
    points: [
      'One key per client, with only the scopes it needs. `admin` gives everything, including settings and users: avoid it.',
      '`agents` and `projects` let the holder run commands on the server inside the sandbox: treat them like a shell account.',
      'Generator and language-model scopes spend GPU time: set a monthly token quota or a daily job quota on keys that leave your hands.',
      'An IP allow-list makes a leaked key useless from anywhere else; through the tunnel it matches the visitor\'s real address.',
      'Keys made with `keys:manage` keep working when the key that made them is deleted: after a leak, check what it created.',
      'Suspect a leak? Disable the key at once, then rotate it.',
    ],
  },
};

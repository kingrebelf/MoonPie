import type { HelpTable, SectionHelp } from '../types.js';

/**
 * Help for how the server is reached and how it talks out: listeners, host names, the web folder, the Cloudflare
 * tunnel, the network checks and outgoing mail. Written against apps/server/src/http/*, supervisor/tunnel.ts,
 * admin/network-routes.ts, admin/downloads.ts and mail/*.
 */
export const NETWORK_HELP: HelpTable = {
  // ---- listeners ----
  listeners: {
    title: 'Listeners',
    summary: 'The network sockets the server opens: an address, a port and a profile that decides which routes exist on each.',
    details:
      'Each entry is one socket of the same server process. A listener builds its router only from the routes of its profile, so a route its profile does not name is a 404 there, not a 403. At start the server binds every listener; if any address or port cannot be bound, the whole server fails to start. Changes take effect after a restart. The default is one listener, `127.0.0.1:7700`, profile `full`.',
    when: 'Add a listener when you want a second, narrower door: for example a `public-api` listener on another loopback port for a tunnel hostname, or a `studio:<kind>` listener for an old studio address. Leave the list alone if you only use the web UI on this machine or through the tunnel.',
    risk: 'caution',
    risks: [
      'A listener that cannot bind (port in use, a port below 1024 without privileges, an address this machine does not have) stops the whole server from starting.',
      'Each extra listener is another way in: what it exposes depends on its host and profile.',
    ],
    examples: [
      'You add a second listener on port 7700 by mistake. After the restart the server exits with "listener could not bind" and nothing answers until you fix config.json.',
    ],
    recommended: 'Keep the default `full` listener on 127.0.0.1, and add a `public-api` listener on another loopback port for anything a tunnel publishes to the internet.',
    related: [
      { label: 'Listener profiles', doc: 'docs/API.md#listener-profiles' },
      { label: 'Listeners and profiles', doc: 'docs/SECURITY.md#listeners-and-profiles' },
      { label: 'Tunnel', page: '/settings/tunnel' },
    ],
    keywords: ['port', 'bind', 'socket', 'listen', 'interface'],
  },
  'listeners.*.name': {
    summary: 'A label for this listener, shown in the logs, on the Listeners page and in the request log.',
    details:
      'The name has no effect on what is served. It appears in the start log ("listening"), in each request log line and in the list of sockets bound right now. Names are not checked for uniqueness, so give each listener its own to keep the logs readable.',
    when: 'Name a listener after what it is for (`main`, `api`, `images`). Renaming is harmless, but like every listener change it needs a restart.',
    risk: 'safe',
    recommended: 'A short unique name such as `main` or `api`.',
  },
  'listeners.*.host': {
    title: 'Listen address',
    summary: 'The network address this listener binds: 127.0.0.1 for this machine only, or 0.0.0.0 / :: for every network the machine is on.',
    details:
      '`127.0.0.1` (or `::1`) accepts connections from this machine only, which includes a tunnel or reverse proxy running here. `0.0.0.0` (IPv4) and `::` (IPv6) accept connections from every network interface: your LAN, a VPN, and the internet if your router forwards the port or the machine has a public address. What a remote visitor then reaches is decided by the profile. On a `full` listener that is the web UI, the sign-in page, the whole admin API (`/api/*`) and every `/v1` route; on `public-api` it is `/v1/*`, `/health` and `/api/auth/whoami`; on `studio:<kind>` one studio page and its routes. Apart from a few public routes (`/health`, sign-in, account recovery, the setup status, the published downloads and the UI files), every route still needs a valid API key or a signed-in session, and first-run setup needs the one-time setup token.',
    when: 'Use 0.0.0.0 only when other devices on your own network must connect directly (a home lab, a phone on the LAN), and then allow the port from your subnet only in the firewall. To reach the server from the internet, keep 127.0.0.1 and use the tunnel, Tailscale or your own proxy.',
    risk: 'danger',
    risks: [
      'On `full`, the sign-in page and the admin API are open to every machine that can reach the port: password guessing, and any weakness in a user account, becomes reachable from that network.',
      'With port forwarding, or on a machine with a public IP, the listener is on the internet with plain HTTP: passwords, session cookies and API keys cross the network unencrypted.',
      'A request coming straight in is not from loopback, so `X-Forwarded-For` and `CF-Connecting-IP` are ignored for it (good), but the session cookie is not marked `Secure` on plain HTTP with `cookie_secure: auto`.',
      'Every leaked API key can be used from that network, unless the key has an IP allow-list.',
    ],
    examples: [
      'A `full` listener on 0.0.0.0 at a coffee-shop Wi-Fi: anyone on the same network opens http://<your laptop>:7700, sees your sign-in page and can try passwords; your own sign-in crosses the Wi-Fi in clear text.',
      'You forward port 7700 on your router for a friend. Scanners find it within a day and start calling `/v1/chat/completions` with keys from public leaks, and trying the sign-in. Your keys stay safe only as long as none has leaked.',
      'What stays protected even on 0.0.0.0: without a valid key or session nobody can run models, read jobs or change settings, and the first-run setup needs the setup token from `secrets/`.',
    ],
    recommended: 'Keep 127.0.0.1. Publish through the tunnel, which reaches loopback and adds HTTPS, and point internet hostnames at a `public-api` listener.',
    related: [
      { label: 'Profile', setting: 'listeners.*.profile' },
      { label: 'Network checks', page: '/settings/network' },
      { label: 'Client address', doc: 'docs/SECURITY.md#client-address' },
      { label: 'Reaching Moon-Pie', doc: 'docs/NETWORK.md#1-this-machine-and-your-local-network' },
    ],
    riskyWhen: { equals: ['0.0.0.0', '::', '[::]', '*'] },
    keywords: ['0.0.0.0', 'lan', 'public', 'expose', 'firewall', 'internet', 'interface', 'loopback'],
  },
  'listeners.*.port': {
    summary: 'The TCP port this listener accepts connections on.',
    details:
      'Ports are bound when the server starts; a change needs a restart. Tunnel routes, proxy configs, bookmarks and desktop apps name the port, so after a change they must be updated too. If the port is already taken by another program (or by another listener), the whole server fails to start.',
    when: 'Change it when another program already uses the port, or when you add a second listener (7701 for `public-api` is a common choice).',
    risk: 'caution',
    risks: [
      'A taken port stops the server from starting.',
      'Tunnel ingress rules and proxy configs that point at the old port stop working until updated.',
    ],
    examples: [
      'You move `main` from 7700 to 8080 but the Cloudflare route still says `http://127.0.0.1:7700`: every public hostname answers Cloudflare error 502 until you edit the route.',
    ],
    recommended: '7700 for the main listener, 7701 for an API-only listener. Use ports above 1024.',
    range: {
      unit: 'TCP port',
      typical: '7700 to 7799',
      low: 'Ports below 1024 need root or the CAP_NET_BIND_SERVICE capability; without it the bind fails and the server does not start.',
      high: 'Up to 65535. High ports (above about 32768) can collide with the ports the system hands out for outgoing connections.',
    },
  },
  'listeners.*.profile': {
    summary: 'Which routes exist on this listener: `full` (everything), `public-ui` (the web UI without admin), `public-api` (only the API) or `studio:<kind>` (one studio).',
    details:
      '`full` serves the web UI (from `web.dir`), the admin API under `/api/*`, the agent routes, `/metrics`, the published downloads and every `/v1` route (also at `/api/v1/*`); it is the only profile where a session cookie counts. `public-api` serves `/v1/*` (models, chat, jobs, images and the other generators), `/health` and `/api/auth/whoami`, and the agent routes only if `agents.expose_public_api` is on; no UI, no admin route, cookies ignored, so only API keys work. `studio:images`, `studio:3d`, `studio:sound` and `studio:video` serve one single-studio page, the legacy routes and error shapes of that old service, `/docs` and `/openapi.json`, with an API key holding that studio scope. `public-ui` serves the web UI and every route of `full` that is not an admin route: chat, the studios, agents, the library, your own account, keys and sessions; not settings, users, backups and restore, logs and the audit log, model files and downloads, the tunnel, mail or `/metrics` (and no route only `admin` or `downloads:publish` may call). The session cookie counts there too. Routes that a profile does not have answer 404.',
    when: 'Use `full` for the listener you sign in on (loopback or your own network). Use `public-ui` for a public hostname that should show the web UI to your users while administration stays on loopback (or behind Cloudflare Access). Use `public-api` for anything a tunnel or proxy puts on the internet. Use a `studio:<kind>` profile only to keep an old studio address working.',
    risk: 'caution',
    risks: [
      'Switching a listener that a tunnel hostname points at from `public-api` to `full` puts the sign-in page and the whole admin API on that public hostname.',
      'A `full` listener on a public hostname also publishes `/downloads/*` and the UI files, which need no sign-in.',
    ],
    examples: [
      'Your tunnel sends api.example.com to 127.0.0.1:7701, a `public-api` listener. Someone changes it to `full` to "fix" a 404: api.example.com now shows the sign-in page to the internet, and an admin key leaked from a script can change every setting from anywhere.',
    ],
    recommended: '`full` on 127.0.0.1 only, and `public-api` for everything the internet reaches.',
    related: [
      { label: 'full', setting: 'ui.listeners.profiles.full' },
      { label: 'public-api', setting: 'ui.listeners.profiles.public-api' },
      { label: 'public-ui', setting: 'ui.listeners.profiles.public-ui' },
      { label: 'studio', setting: 'ui.listeners.profiles.studio' },
      { label: 'What the tunnel can reach', doc: 'docs/SECURITY.md#what-the-tunnel-can-reach' },
    ],
    riskyWhen: { equals: ['full'] },
    keywords: ['public-api', 'studio', 'full', 'admin', 'route'],
  },

  // ---- hosts ----
  hosts: {
    title: 'Host names',
    summary: 'Maps a `Host` header (lower case, no port) to a profile, so one `full` listener can serve a narrower profile for some names.',
    details:
      'When a request reaches a listener whose profile is `full`, the server looks up its `Host` header (port removed, lower-cased) here and, if found, routes it with the mapped profile instead (`public-api` or `studio:<kind>`). On listeners with any other profile the map is not consulted, so it can only narrow what a `full` listener serves, never widen a narrower one. Keys are compared without regard to case, port or a trailing dot. A server without any `full` listener logs a warning at start, since then no entry can apply. It is read at start: a change needs a restart.',
    when: 'Use it when a single `full` listener sits behind several public names, for example to make api.example.com API-only while ai.example.com shows the UI. Better still is a separate `public-api` listener; the map is for setups where the tunnel or proxy can only reach one port.',
    risk: 'caution',
    risks: [
      'The `Host` header is chosen by the client. It is only trustworthy when a tunnel or proxy in front decides it (Cloudflare only routes your own hostnames). On a listener reached directly, a visitor sends any other Host and gets the full profile.',
      'Removing a mapping makes that hostname serve the full profile again: web UI and admin API.',
    ],
    examples: [
      'A `full` listener on 0.0.0.0 with `{"api.example.com": "public-api"}`: someone who connects to the IP directly with `Host: anything` reaches the admin API, because the map only narrows the names it lists.',
      'You delete the `api.example.com` entry while cleaning up: after the next restart that public name serves the sign-in page and every admin route.',
    ],
    recommended: 'Prefer one listener per profile and point each hostname at its own port. If you use the map, keep the `full` listener on 127.0.0.1 so only the tunnel or proxy sets the Host header.',
    related: [
      { label: 'Listener profile', setting: 'listeners.*.profile' },
      { label: 'Listeners and profiles', doc: 'docs/SECURITY.md#listeners-and-profiles' },
    ],
    keywords: ['host header', 'virtual host', 'hostname', 'domain'],
  },

  // ---- web ----
  web: {
    title: 'Web folder',
    summary: 'Where the server finds the built web UI and the desktop app installers it publishes.',
    details: 'Both folders are served on `full` listeners (and the studio page on `studio:<kind>` listeners) to anyone who can reach them, without sign-in, because the files carry no secret. The section is read at start: changes need a restart.',
    when: 'The installer fills it in. Change it only when you move the install or build the UI yourself.',
    risk: 'safe',
    recommended: 'Leave the installer values.',
  },
  'web.dir': {
    title: 'Web UI folder',
    summary: 'The folder of the built web UI (`index.html`, `studio.html`, `assets/`), served on `full` and `studio:<kind>` listeners.',
    details:
      'Any file below this folder is served to anyone who can reach a `full` listener, without sign-in, and a path that is not a file falls back to `index.html` (or `studio.html` on a studio listener) for the app routes. Paths cannot escape the folder (`..` is refused) and hidden files and folders (`.env`, `.git/`) are never served (only `/.well-known/` is), but everything else inside it is public. Null serves no UI; the API keeps working. `moonpie-server doctor` checks that `index.html` is there. Needs a restart.',
    when: 'Change it only when you build the UI yourself or move the install. Never point it at a folder that holds anything but the built UI.',
    risk: 'danger',
    risks: [
      'Every file in the folder becomes downloadable without a credential by anyone who can reach a `full` listener.',
      'Pointing it at the data directory or a home folder publishes the database, `config.json` and the files in `secrets/`.',
    ],
    examples: [
      'Someone sets `web.dir` to `~/moonpie-data` to "fix" a missing UI. After the restart, `https://ai.example.com/secrets/master.key` and `/db/moonpie.sqlite` download for anyone, with password hashes and the key that opens every sealed secret.',
    ],
    recommended: 'Keep the folder the installer set (the `dist` of the web app). It must contain only the built UI.',
    related: [{ label: 'Listener profile', setting: 'listeners.*.profile' }],
    riskyWhen: { changed: true },
    keywords: ['static', 'ui', 'dist', 'frontend'],
  },
  'web.downloads_dir': {
    title: 'Downloads folder',
    summary: 'A folder of desktop app installers to publish at `/downloads/*` on `full` listeners. Null publishes nothing.',
    details:
      'Only regular files directly in the folder are served, and only with an installer extension (`.AppImage`, `.deb`, `.rpm`, `.exe`, `.msi`, `.dmg`, `.pkg`, `.zip`, `.tar.gz`, `.tar.xz`) or the update feed files (`latest*.yml`, `*.blockmap`, `SHA256SUMS`). Downloads need no sign-in; the list on the Desktop app page needs a signed-in user. The desktop app reads its automatic updates from `<server>/downloads/desktop/`, which is this folder, and trusts that feed by its sha512 checksum (and by code signing only where builds are signed).',
    when: 'Set it when you want people to install the desktop app from this server. Leave it null otherwise.',
    risk: 'caution',
    risks: [
      'Every file with an installer extension in the folder is public, even one you put there by accident (a private `.zip`).',
      'Whoever can write into the folder can publish an "update" that desktop apps updating from this server install.',
    ],
    examples: [
      'The folder is a shared directory other users of the machine can write to. One of them drops a modified installer and a matching `latest.yml`: desktop apps that update from your server install it on your users’ computers.',
    ],
    recommended: 'A folder only the Moon-Pie user can write, holding only release files you built or downloaded yourself.',
    related: [{ label: 'Desktop app guide', doc: 'docs/DESKTOP.md' }],
    keywords: ['desktop', 'installer', 'download', 'update', 'electron'],
  },

  // ---- tunnel ----
  'settings.tunnel': {
    title: 'Tunnel',
    summary: 'The Cloudflare tunnel connector (`cloudflared`) the server can run as its own child process.',
    details: 'Moon-Pie starts `cloudflared`, restarts it if it dies, and reads its status from its loopback metrics port. Which hostname reaches which local port is set in your Cloudflare account (token-run tunnel) or in the `config.yml` named by `config_file` (locally managed tunnel), not here.',
    when: 'Set up by `moonpie-setup network`. Change it only to fix the start-up behaviour or the program path.',
    risk: 'safe',
    recommended: 'Let `moonpie-setup network` fill it in.',
    related: [{ label: 'Reaching Moon-Pie', doc: 'docs/NETWORK.md' }],
  },
  'settings.tunnel.enabled': {
    title: 'Start with the server',
    summary: 'Start the tunnel automatically every time the server starts.',
    details:
      'It is read once at start: when on, and a token or `config_file` is present, the server starts `cloudflared` as it comes up. Saving the setting does not start or stop a running tunnel; use the Start and Stop buttons for that. While it is on, the monitor also watches the tunnel and raises alerts when it is down.',
    when: 'Turn it on once the tunnel works and you want the public hostnames back after every restart or reboot. Leave it off while you set things up or if you start the tunnel by hand.',
    risk: 'caution',
    risks: ['Every public hostname in the tunnel routes comes up again after each restart, without anyone confirming it.'],
    examples: ['You stopped the tunnel by hand to take the server off the internet for a while. A reboot after a system update brings every public hostname back, because this was still on.'],
    recommended: 'On, once the tunnel routes point only at the listeners you mean to publish.',
    related: [{ label: 'Start tunnel', setting: 'ui.tunnel.start' }],
    riskyWhen: { equals: [true] },
    keywords: ['autostart', 'boot', 'cloudflared'],
  },
  'settings.tunnel.binary': {
    title: 'cloudflared program',
    summary: 'The `cloudflared` program to run: a name looked up on the PATH, or a full path.',
    details:
      'The server runs this program as its own user with `tunnel --no-autoupdate --metrics 127.0.0.1:<metrics_port> run` (plus `--config <file>` for a locally managed tunnel) and passes the tunnel token in the `TUNNEL_TOKEN` environment variable. The change applies the next time the tunnel starts. The network checks and `moonpie-server doctor` look for it.',
    when: 'Change it when cloudflared is not on the PATH, for example `<MOONPIE_HOME>/bin/cloudflared` as downloaded by `moonpie-setup network`.',
    risk: 'danger',
    risks: [
      'Whatever program is named here runs as the server user, with access to the data directory, every model and the tunnel token in its environment.',
      'A path in a folder others can write lets them replace the program.',
    ],
    examples: ['The value is changed to a script in /tmp. The next Start tunnel runs that script as the Moon-Pie user, which can read `secrets/` and the database and keep running in the background.'],
    recommended: '`cloudflared` from the PATH, or the copy `moonpie-setup network` downloaded. Only a path only you can write.',
    related: [{ label: 'Services', page: '/settings/services' }],
    riskyWhen: { changed: true },
    keywords: ['cloudflared', 'path', 'executable'],
  },
  'settings.tunnel.metrics_port': {
    title: 'Metrics port',
    summary: 'The loopback port of the own metrics server of cloudflared, which Moon-Pie reads for the tunnel status and routes.',
    details:
      'cloudflared is started with `--metrics 127.0.0.1:<port>`; Moon-Pie asks `/ready` there for the health check and the number of edge connections, and `/config` for the public hostnames. Before starting, the server refuses (409) if something already answers on that port, because another cloudflared there would look like a healthy tunnel. A change applies when the tunnel next starts; until then the status reads the new port and shows no connections.',
    when: 'Change it only when another cloudflared on the machine already holds 20241.',
    risk: 'safe',
    recommended: 'The default 20241, unless the start says the port is in use.',
    range: {
      unit: 'TCP port on 127.0.0.1',
      typical: '20241 to 20250',
      low: 'The minimum is 1024. Low ports often belong to other services, and the tunnel will not start on a port in use.',
      high: 'Up to 65535. High ports can collide with the ports the system hands out for outgoing connections.',
    },
  },
  'settings.tunnel.quick_metrics_port': {
    title: 'Quick tunnel metrics port',
    summary: 'Where to find a Cloudflare quick tunnel that runs beside the server, so Settings → Tunnel can show its trycloudflare.com address.',
    details:
      'A quick tunnel is `cloudflared tunnel --url http://127.0.0.1:<listener port>` with no account: Cloudflare gives it a random `https://<words>.trycloudflare.com` address that changes every time it restarts. Moon-Pie does not run it (a systemd unit or a terminal does); it only reads `/quicktunnel`, `/config` and `/ready` on the metrics port of that cloudflared, and shows the address only when the tunnel forwards to one of this server\'s listeners. Null looks on 20241 to 20245, the ports cloudflared picks by itself. Takes effect at once.',
    when: 'Set it when the quick tunnel is started with `--metrics 127.0.0.1:<port>` on a port outside 20241 to 20245.',
    risk: 'safe',
    recommended: 'Null, or the port given to `--metrics` in the quick tunnel\'s start command.',
    range: {
      unit: 'TCP port on 127.0.0.1',
      typical: '20241 to 20250',
      low: 'The minimum is 1024.',
      high: 'Up to 65535.',
    },
  },
  'settings.tunnel.config_file': {
    title: 'Tunnel config file',
    summary: 'For a locally managed tunnel: the `config.yml` written by `moonpie-setup network`. Null uses the token in `secrets/tunnel-token`.',
    details:
      'When set, cloudflared runs with `--config <file> run` and no token is needed: the file names the tunnel, its credentials file and the ingress rules (which hostname goes to which local port). Starting fails with 409 if the file does not exist. The routes on the Tunnel page are what cloudflared reports from this file. The credentials file it names is as secret as a token.',
    when: 'Set by `moonpie-setup network` ("Cloudflare Tunnel, set up for me"). Change it only if you move the file.',
    risk: 'caution',
    risks: [
      'The ingress rules in the file decide what goes on the internet: a rule to a `full` listener publishes the sign-in page and the admin API, a rule to another local port publishes that service.',
    ],
    examples: ['An edited `config.yml` routes `ai.example.com` to `http://127.0.0.1:22` or to a local database admin page: the tunnel publishes it to the internet as soon as it restarts.'],
    recommended: 'The file `moonpie-setup network` wrote, with rules only to Moon-Pie listeners and a final `http_status:404` rule.',
    related: [{ label: 'Set up for you', doc: 'docs/NETWORK.md#2-cloudflare-tunnel-set-up-for-you' }],
    keywords: ['config.yml', 'ingress', 'locally managed', 'credentials'],
  },

  // ---- network ----
  'settings.network': {
    title: 'Network',
    summary: 'Tells the network checks how this server is published and which public addresses to test.',
    details: 'These two values only steer the checks on the Network page and `moonpie-setup network --check`. Saving them opens or closes nothing.',
    when: 'Fill them in after you set up a tunnel, Tailscale or a proxy, so the checks test the right thing.',
    risk: 'safe',
    recommended: 'Let `moonpie-setup network` fill them in.',
    related: [{ label: 'The checks', doc: 'docs/NETWORK.md#the-checks' }],
  },
  'settings.network.mode': {
    title: 'How it is published',
    summary: 'How people reach this server from outside: `local`, `cloudflare`, `cloudflare-token`, `tailscale` or `reverse-proxy`.',
    details:
      'Used only by the checks: in `local` mode no public address is tested and a loopback-only listener is a warning; in the Cloudflare modes the checks expect cloudflared running and DNS pointing to Cloudflare; `tailscale` checks the Tailscale login and what is served; `reverse-proxy` expects DNS to point at the public IP of this machine. It does not start, stop or configure anything.',
    when: 'Set it to match what you actually set up, so the checks give the right advice.',
    risk: 'safe',
    recommended: 'Whatever `moonpie-setup network` chose; `local` if you reach the server only at home.',
    related: [{ label: 'Network page', page: '/settings/network' }],
  },
  'settings.network.public_urls': {
    title: 'Public addresses',
    summary: 'The addresses people use from outside (https://ai.example.com), which the checks test end to end.',
    details:
      'For each address the checks resolve its DNS, compare it with the public IP of this machine or with Cloudflare, and fetch `<address>/health` with the certificate verified, to spot expired certificates, a tunnel that is down or another service answering. Nothing is published by listing an address here. The checks run only when an admin opens the Network page or presses Check again, and are skipped in `local` mode.',
    when: 'Add each public hostname you set up; remove ones you no longer use.',
    risk: 'safe',
    recommended: 'One entry per public hostname, with `https://`.',
    keywords: ['domain', 'hostname', 'dns', 'url'],
  },

  'settings.network.trusted_proxies': {
    title: 'Trusted proxies',
    summary: 'Who may tell the server the real client address with `CF-Connecting-IP` or `X-Forwarded-For`.',
    details:
      'A request that comes through a tunnel or a reverse proxy arrives from that proxy, so the client address is taken from a forwarding header. Headers are believed only from the peers listed here; from anyone else they are ignored and the connecting address is the client. `tunnel` stands for Moon-Pie\'s own `cloudflared`: on Linux the server asks the kernel which process opened the connection, so another program on this machine cannot pretend to be the tunnel. Other entries are IP addresses or CIDR ranges of your own proxy. The client address decides per-IP rate limits, sign-in throttling, API key IP allow-lists and the audit log. Applies at once.',
    when: 'Add `127.0.0.1` (and `::1`) when Caddy, nginx or `tailscale serve` on this machine forwards to Moon-Pie; otherwise every visitor looks like 127.0.0.1 and shares one rate limit. Keep `tunnel` while Moon-Pie runs the Cloudflare tunnel. A cloudflared you run yourself (not started by Moon-Pie) counts as a proxy: list its address.',
    risk: 'caution',
    risks: [
      'Every program that can connect from a listed address can choose the client address it reports, and with it pass an API key\'s IP allow-list or dodge per-IP limits.',
      'Too few entries: visitors behind your proxy all share the proxy\'s address, so one of them can use up the per-IP limits of everyone.',
    ],
    examples: [
      'With `127.0.0.1` listed, a script run by another user on this machine sends `X-Forwarded-For: 203.0.113.9` and uses a key that is allowed only from that office address.',
      'nginx forwards to Moon-Pie but `127.0.0.1` is not listed: the request log shows every visitor as 127.0.0.1 and ten failed sign-ins from anyone throttle everyone.',
    ],
    recommended: '`tunnel` alone for a Cloudflare tunnel started by Moon-Pie (the default). Add the proxy\'s address only when you run your own reverse proxy, and prefer a dedicated address over a whole range.',
    related: [
      { label: 'Network mode', setting: 'settings.network.mode' },
      { label: 'Security guide', doc: 'docs/SECURITY.md' },
    ],
    keywords: ['x-forwarded-for', 'cf-connecting-ip', 'reverse proxy', 'nginx', 'caddy', 'client ip', 'real ip'],
  },

  'settings.network.host_check': {
    title: 'Host name check',
    summary: 'Answer only to the host names this server is known by, on the listeners that serve the web UI (`full`, `public-ui`).',
    details:
      'A web page on another site can make your browser send requests to `127.0.0.1` under a host name that site controls (DNS rebinding); the browser then lets the page read the answers. With the check on, a request to a `full` or `public-ui` listener whose `Host` header is not a known name is refused with 421 Misdirected Request (WebSocket upgrades too). Known names: `localhost`, `127.0.0.1`, `[::1]`, any `*.localhost`, the host of each `public_urls` entry, every key of `hosts`, the listeners\' own addresses (not 0.0.0.0) and `allowed_hosts`. `report` logs each unknown name once ("a request named a host this server is not known by") and answers as before, so you can see what would be refused. Applies at once.',
    when: 'Set `report` first, use the server for a day (web UI, desktop app, tunnel names, LAN address), add any name the log shows to `allowed_hosts` or `public_urls`, then switch to `enforce`.',
    risk: 'caution',
    risks: [
      'With `enforce`, a name you use but did not list (a LAN address, a second tunnel hostname, the machine\'s own name) gets 421 and the web UI stops loading there.',
    ],
    examples: [
      'The owner opens http://gpu-box.lan:7700 from a laptop after switching to `enforce` without listing `gpu-box.lan`: every request answers 421 until it is added to `allowed_hosts`.',
    ],
    recommended: '`report` for a day, then `enforce`. Off (the default) keeps the behaviour of earlier versions.',
    related: [
      { label: 'Extra allowed names', setting: 'settings.network.allowed_hosts' },
      { label: 'Public URLs', setting: 'settings.network.public_urls' },
      { label: 'Host names', setting: 'hosts' },
    ],
    keywords: ['dns rebinding', 'host header', '421', 'allow-list', 'allowlist'],
  },
  'settings.network.allowed_hosts': {
    title: 'Extra allowed host names',
    summary: 'Host names the host check accepts besides the ones it derives: a LAN name, a LAN address, or `*.example.com`.',
    details:
      'Each entry is a host name (`gpu-box.lan`), an IPv4 address, an IPv6 address in brackets (`[fd00::5]`) or `*.example.com` for every subdomain of example.com (not example.com itself). Compared without case, port or trailing dot. Only read while `host_check` is `report` or `enforce`. Applies at once.',
    when: 'Add the names `report` mode logged that you really use.',
    risk: 'safe',
    recommended: 'Only names you use. A wildcard over a domain where others can create names weakens the check.',
    related: [{ label: 'Host name check', setting: 'settings.network.host_check' }],
    keywords: ['host header', 'allow-list', 'lan name'],
  },

  // ---- built-in updates ----
  'settings.updates': {
    title: 'Updates from GitHub',
    summary: 'Let the owner update this server from Settings → About: check for new commits, then back up, pull, build and restart.',
    details: 'Off by default, and then the server never contacts GitHub. On, it fetches the followed branch every `check_every_hours` (or when "Check now" is pressed) and shows how many commits behind it is, with their titles. "Update now" asks for the owner\'s password, writes a stored backup (database and config), moves the checkout forward (`git merge --ff-only`, never a reset), runs `npm install` and `npm run build`, and restarts when "Restart from the web UI" is on and a supervisor starts the server again; otherwise the new code runs after the next restart. A failed install or build puts the old code back and builds it again. The log of each update is in `logs/update-<time>.log`. Python worker environments are not rebuilt.',
    when: 'Turn it on when this server runs from a git clone of Moon-Pie (the quick start makes one) and you want to update it from the browser.',
    risk: 'danger',
    risks: [
      'An update runs the new code and its npm install scripts as the server user: only follow a repository you trust.',
      'The update builds into the running install; keep the restart close behind it.',
    ],
    examples: ['A fork at https://github.com/someone/MoonPie.git, branch main: the server follows that fork instead of the official repository, as long as it shares Moon-Pie\'s history.'],
    recommended: 'On, following the official repository, on an install made with the quick start. Leave it off on servers deployed some other way.',
    related: [
      { label: 'Restart from the web UI', setting: 'settings.server.allow_ui_restart' },
      { label: 'Upgrades', doc: 'docs/OPERATIONS.md#upgrades' },
    ],
    keywords: ['update', 'upgrade', 'github', 'git pull', 'fork', 'new version'],
  },
  'settings.updates.enabled': {
    title: 'Update from GitHub',
    summary: 'Turns the update check and the "Update now" button in Settings → About on.',
    details: 'Off: the server never calls out to check for updates; `moonpie-setup upgrade` on the machine still works. On: the server fetches the followed branch on a timer and when asked. Nothing is installed without the owner pressing "Update now" and typing their password. Needs the server to run from a git checkout.',
    when: 'On for installs made from a git clone (the quick start). Off for installs deployed another way (release folders, packages, containers).',
    risk: 'danger',
    risks: ['An update runs new code from the followed repository as the server user.'],
    examples: ['On, with the official repository: About shows "3 new commits" a day after they are pushed, and "Update now…" installs them.'],
    recommended: 'On for a quick-start install you want to keep current.',
    riskyWhen: { equals: [true] },
    related: [{ label: 'Where updates come from', setting: 'settings.updates.repo_url' }],
  },
  'settings.updates.repo_url': {
    title: 'Update source',
    summary: 'The repository updates come from: the official Moon-Pie repository, or the address of a fork.',
    details: 'An https:// address (https://github.com/owner/repo.git), ssh://, or git@github.com:owner/repo.git. ssh addresses use the server user\'s own SSH key; addresses with a password or token in them are refused. The fork must share Moon-Pie\'s history: an update only moves forward, so a checkout with commits the fork lacks is not changed.',
    when: 'Change it to follow a fork with fixes or features of its own.',
    risk: 'danger',
    risks: ['Whoever controls this repository decides what code the server runs after the next update.'],
    examples: ['https://github.com/kingrebelf/MoonPie.git (the default)', 'https://github.com/someone/MoonPie.git (a fork)'],
    recommended: 'The default, unless you know and trust the fork.',
  },
  'settings.updates.branch': {
    title: 'Update branch',
    summary: 'The branch of the update source to follow; `main` by default.',
    details: 'The checkout moves forward to the newest commit of this branch. Switching to a branch that does not contain the commit the server runs now is refused at update time ("cannot move forward").',
    when: 'To follow a testing branch of a fork.',
    risk: 'caution',
    risks: ['A testing branch can carry unfinished code; the next update installs whatever it holds.'],
    examples: ['`dev` on a fork, to try its changes before they reach its `main`.'],
    recommended: '`main`.',
  },
  'settings.updates.check_every_hours': {
    title: 'Check for updates every',
    summary: 'Hours between background checks while updates are on; 0 checks only when "Check now" is pressed.',
    details: 'A check fetches the followed branch into a private ref (`refs/moonpie-update/latest`) and compares it with the running commit. It changes no files the server runs.',
    when: 'Lower it to hear about updates sooner; 0 if the server should only call out when you ask.',
    risk: 'safe',
    recommended: '24.',
    range: { unit: 'hours', typical: '6 to 24', low: '0 checks only when "Check now" is pressed.', high: 'Up to 168 (a week).' },
  },
  // ---- mail ----
  'settings.server': {
    title: 'Server',
    summary: 'How the server process itself may be handled from the web UI.',
    details: 'Today one setting: whether the owner may restart the whole server from Settings → Services.',
    when: 'Leave it alone unless you want the restart button.',
    risk: 'safe',
    recommended: 'The default.',
  },
  'settings.server.allow_ui_restart': {
    title: 'Restart from the web UI',
    summary: 'A signed-in owner may restart the whole server from Settings → Services, after typing their password.',
    details:
      'The button first lists what a restart interrupts (running jobs, language-model requests, loaded models, agent sessions mid-run). On confirmation the server stops taking requests, stops its children, and exits with code 75, so that its supervisor starts it again: a systemd unit with `Restart=on-failure` or `always` (the units in deploy/systemd), or any supervisor when the server runs with `MOONPIE_RESTART_ON_EXIT=1`. The server checks its own unit with `systemctl show` and refuses when nothing would start it again; the page then shows the command to run on the machine. Owner sessions only (never an API key), password and two-factor code asked, at most a few tries per 15 minutes, audited as `system.restart`.',
    when: 'Turn it on if you restart the server after settings changes or a restore and would rather not log in to the machine. Leave it off if nobody should be able to take the whole server down from a browser.',
    risk: 'caution',
    risks: [
      'Anyone with the owner password and a signed-in owner session can take every model, job and chat down for the time a restart takes (models load again on first use).',
      'Each restart counts towards systemd\'s start limit (5 starts in 5 minutes in the shipped units); many in a row leave the server stopped until someone starts it on the machine.',
    ],
    examples: [
      'A restart while a long video job runs: the job starts again from the beginning once the server is back, and the time it already ran is lost.',
    ],
    recommended: 'Off, unless you need it. When on, restart at a quiet time: the dialog lists what is running.',
    related: [
      { label: 'What a restart does to work in progress', doc: 'docs/OPERATIONS.md#what-a-restart-does-to-work-in-progress' },
      { label: 'Services', page: '/settings/services' },
    ],
    keywords: ['restart', 'reboot', 'systemd', 'reload'],
  },
  'settings.mail': {
    title: 'Outgoing mail',
    summary: 'The SMTP server Moon-Pie hands its few emails to: recovery and verification codes, reset notices and test messages.',
    details: 'Moon-Pie has its own small SMTP client (TLS 1.2 or later, AUTH PLAIN or LOGIN). It never logs addresses, codes or message bodies. The password is not here: it is sealed with the master key in `secrets/smtp-password`.',
    when: 'Set it up so owners can recover a forgotten password by email. Without it, a lost password can only be reset on the machine (`moonpie-server reset-password`).',
    risk: 'safe',
    recommended: 'Use a quick-setup preset, save, store the password and send a test.',
    related: [{ label: 'Outgoing mail', doc: 'docs/SECURITY.md#outgoing-mail' }],
  },
  'settings.mail.enabled': {
    title: 'Send email',
    summary: 'Switch outgoing email on: recovery codes, verification codes, reset notices and test messages.',
    details:
      'Off, nothing is sent: recovery requests still answer 202 but no code goes out, and the Mail page lists what is missing. On, and with a host and a sender, users can add a recovery email and reset a forgotten password with a code sent there. For an account with two-factor sign-in the mailbox alone is not enough: a TOTP or backup code is also needed.',
    when: 'Turn it on once the SMTP fields and the password are set and a test message arrived.',
    risk: 'caution',
    risks: [
      'The recovery mailbox of a user becomes a way to reset that password: someone who controls the mailbox of a user without two-factor sign-in can take over the account.',
    ],
    examples: ['An owner without two-factor sign-in uses an old email account with a reused password. Whoever breaks into that mailbox asks for a recovery code on your sign-in page and sets a new owner password.'],
    recommended: 'On, with two-factor sign-in turned on for every owner, so the mailbox alone cannot reset their accounts.',
    related: [{ label: 'Account recovery', doc: 'docs/SECURITY.md#account-recovery' }],
    riskyWhen: { equals: [true] },
    keywords: ['email', 'smtp', 'recovery', 'password reset'],
  },
  'settings.mail.host': {
    title: 'SMTP server',
    summary: 'The host name of the SMTP server, for example smtp.gmail.com.',
    details: 'The server connects here for every message and, with a user name set, sends the stored SMTP password to it. With `tls` or `starttls` the certificate must be valid for this name (unless `allow_invalid_cert` is on).',
    when: 'Set it to the outgoing server of your mail provider. The quick-setup buttons fill it in for common providers.',
    risk: 'safe',
    recommended: 'The submission server your provider documents.',
  },
  'settings.mail.port': {
    title: 'SMTP port',
    summary: 'The SMTP port: 587 for STARTTLS, 465 for TLS from the start, 25 for an unencrypted relay.',
    details: 'It must match the `secure` mode: 587 with `starttls`, 465 with `tls`. A mismatch usually shows as a timeout or a refused handshake in the test message.',
    when: 'Change it together with the encryption mode, or when your provider documents another port (some use 2525).',
    risk: 'safe',
    recommended: '587 with `starttls`, or 465 with `tls`.',
    range: {
      unit: 'TCP port',
      typical: '587 or 465 (25 only for a local relay)',
      low: 'Port 25 is often blocked for outgoing connections by home ISPs and cloud providers.',
      high: 'Up to 65535; only meaningful if your provider documents an unusual port.',
    },
  },
  'settings.mail.secure': {
    title: 'Encryption',
    summary: 'How the connection is encrypted: `starttls` (upgrade a plain connection), `tls` (encrypted from the start) or `none`.',
    details:
      '`starttls` connects in plain text and requires STARTTLS: a server that does not offer it is refused, never spoken to in clear. `tls` is TLS from the first byte (port 465). Both need TLS 1.2 or later and verify the certificate. `none` sends everything in plain text: the AUTH command with the user name and password (only base64-encoded), and the messages with their recovery codes and links. So with `none` the host must resolve to loopback or private addresses only (this machine or your local network); a public address is refused before anything is sent.',
    when: 'Use `starttls` or `tls` for any mail provider. Use `none` only for a relay on this same machine (127.0.0.1), such as a local Postfix.',
    risk: 'danger',
    risks: [
      'With `none`, anyone on the network path reads the SMTP password and every message.',
      'Recovery emails carry a code and link that reset a password: whoever reads them in transit can take over an account without two-factor sign-in.',
    ],
    examples: [
      'With `none` and a relay at 192.168.1.20 on a shared Wi-Fi, anyone on that network sees `AUTH PLAIN` with the relay password, and every recovery code sent afterwards. (A public host such as smtp.example.com is refused with `none`.)',
    ],
    recommended: '`starttls` on port 587 (or `tls` on 465). `none` only when the host is 127.0.0.1.',
    related: [{ label: 'Accept invalid certificate', setting: 'settings.mail.allow_invalid_cert' }],
    riskyWhen: { equals: ['none'] },
    keywords: ['tls', 'ssl', 'starttls', 'encryption', 'plain text'],
  },
  'settings.mail.username': {
    title: 'SMTP user name',
    summary: 'The account to sign in to the SMTP server with. Empty sends without signing in.',
    details: 'With a user name, the stored password from `secrets/smtp-password` is sent with AUTH PLAIN (or LOGIN). With a user name and no stored password, the Mail page reports mail as not set up. Empty is for relays that accept mail without a login.',
    when: 'Set it to your mailbox address for Gmail, Microsoft 365 and most providers.',
    risk: 'safe',
    recommended: 'The mailbox account, with an app password stored below.',
  },
  'settings.mail.from': {
    title: 'Sender',
    summary: 'The sender address of every email, for example `Moon-Pie <moonpie@example.com>`.',
    details: 'Mail is not sent without a valid sender. Gmail and Microsoft 365 accept only the address of the account itself (or one of its aliases) and refuse or rewrite others.',
    when: 'Set it to the mailbox you sign in with, or an alias of it.',
    risk: 'safe',
    recommended: 'The same address as the user name, with a display name.',
  },
  'settings.mail.reply_to': {
    title: 'Reply-To',
    summary: 'Where replies to these emails go. Empty adds no Reply-To header.',
    details: 'Only changes where a reply lands when someone answers a recovery or verification email. It has no effect on delivery.',
    when: 'Set it when the sender is a no-reply mailbox and you want replies to reach a person.',
    risk: 'safe',
    recommended: 'Empty, or an address you read.',
  },
  'settings.mail.base_url': {
    title: 'Address in emails',
    summary: 'The address people open Moon-Pie at (https://ai.example.com), used for the links in emails.',
    details:
      'Recovery emails link to `<base_url>/recover?token=...` and verification emails to `<base_url>/verify-email?token=...`; the test message names this address. Empty: verification emails link to the address the request came to, and recovery emails carry only the code, never a link built from the Host header of a request (which could point at any site). A wrong value sends people, with their one-time token in the link, to the wrong site.',
    when: 'Set it to your main public address once you have one. Leave it empty while the server is only reachable at home.',
    risk: 'caution',
    risks: [
      'A typo makes every link in recovery emails dead (the code in the email still works).',
      'An address you do not control receives the one-time recovery tokens of everyone who clicks the link.',
    ],
    examples: ['base_url says https://ai.exmaple.com (a typo of a domain someone else can register). A user who clicks the recovery link hands its token to that site, which can use it to reset a password on your server for an account without two-factor sign-in.'],
    recommended: 'Your real public address with `https://`, copied from the browser bar.',
    related: [{ label: 'Public addresses', setting: 'settings.network.public_urls' }],
    keywords: ['link', 'url', 'domain', 'reset link'],
  },
  'settings.mail.allow_invalid_cert': {
    title: 'Accept an invalid certificate',
    summary: 'Accept an SMTP server certificate that does not verify, for a self-signed relay on your own network.',
    details:
      'Normally the certificate must be valid for `host`, so the password and codes go only to that server. On, any certificate is accepted: the connection is still encrypted, but to whoever answers, including a machine in the middle that presents its own certificate.',
    when: 'Only for your own relay with a self-signed certificate, on a network you trust. Never for a public mail provider.',
    risk: 'danger',
    risks: [
      'A machine in the network path can impersonate the mail server and receive the SMTP password and every recovery code.',
    ],
    examples: ['On a hotel network with this on, a rogue gateway answers for smtp.gmail.com with its own certificate. The server hands it your app password with AUTH PLAIN and the next recovery code.'],
    recommended: 'Off. For a self-signed relay, prefer giving it a real certificate.',
    related: [{ label: 'Encryption', setting: 'settings.mail.secure' }],
    riskyWhen: { equals: [true] },
    keywords: ['self-signed', 'certificate', 'tls verify'],
  },
  'settings.mail.timeout_s': {
    title: 'Timeout',
    summary: 'Seconds the connection, the TLS handshake or any single SMTP reply may take before the send fails.',
    details: 'Each step has its own timer of this length. A send that times out fails with "the mail server did not answer within N s"; for a recovery request the codes issued for it are voided.',
    when: 'Raise it only for a slow relay. Lower it if you want a wrong host to fail faster on the test.',
    risk: 'safe',
    recommended: 'The default 20 seconds.',
    range: {
      unit: 'seconds',
      typical: '10 to 60',
      low: 'At 1 to 5 s, a slow but working server fails now and then and codes do not arrive.',
      high: 'Up to 120 s: a wrong host makes the test button hang that long before it reports.',
    },
  },
};

export const NETWORK_UI_HELP: HelpTable = {
  // ---- Listeners page ----
  'ui.listeners.profiles.full': {
    title: 'Profile: full',
    summary: 'Everything: the web UI, sign-in, the admin API, agents, downloads and every /v1 API. The only profile where a session cookie counts.',
    details:
      'A `full` listener serves the UI files from `web.dir`, all `/api/*` admin and account routes, `/metrics`, `/downloads/*`, and every `/v1` route (also at `/api/v1/*`, which the UI uses). Each route still checks its credential: a signed-in session with the right role, or an API key with the right scope. The `hosts` map can narrow it for some Host names.',
    when: 'The listener you sign in on. Keep it on 127.0.0.1, or on your own network behind a firewall.',
    risk: 'danger',
    risks: [
      'On a public address or hostname, the sign-in page and the admin API are reachable from the internet, protected only by passwords, two-factor sign-in and key scopes.',
    ],
    examples: ['A tunnel route sends ai.example.com to a `full` listener so you can use the UI away from home. It works, and the sign-in page is now on the internet: turn on two-factor sign-in and consider a Cloudflare Access policy in front.'],
    recommended: 'One `full` listener on 127.0.0.1:7700.',
    related: [{ label: 'What the tunnel can reach', doc: 'docs/SECURITY.md#what-the-tunnel-can-reach' }],
  },
  'ui.listeners.profiles.public-api': {
    title: 'Profile: public-api',
    summary: 'Only the API: `/v1/*`, `/health` and `/api/auth/whoami`. No UI, no admin routes, cookies ignored.',
    details:
      'Only API keys work here, each limited to its scopes, models and rate limits. The admin, account and monitor routes do not exist (404). The agent routes are added only when `agents.expose_public_api` is on. A leaked key can still use what its scopes allow: run models, generators and web tools.',
    when: 'For every hostname a tunnel or proxy puts on the internet for apps and scripts.',
    risk: 'safe',
    recommended: 'Use it for public API hostnames, on its own loopback port such as 7701.',
    related: [{ label: 'Expose agent routes', setting: 'agents.expose_public_api' }],
  },
  'ui.listeners.profiles.public-ui': {
    title: 'Profile: public-ui',
    summary: 'The web UI for your users, without administration: chat, studios, agents, library, own account, keys and sessions. Cookies count.',
    details:
      'Every route of `full` that is not an admin route. Left out: settings, users, backups and restore, logs and the audit log, model files, uploads and downloads, the tunnel, mail, `/metrics`, first-run setup, and every route only `admin` or `downloads:publish` may call. An owner signed in here sees those pages answer "not found"; administration happens on a `full` listener on loopback, or behind Cloudflare Access. Put a public hostname here (its own listener, or `hosts` → `public-ui` on a `full` listener).',
    when: 'When people should use the web UI from the internet but the admin pages should not be reachable there.',
    risk: 'caution',
    risks: ['The sign-in page and the non-admin API are on the internet: a stolen password of any user, without two-factor or a passkey, is enough to use what that user may.'],
    examples: ['ai.example.com points at a `public-ui` listener: an operator\'s phished password gives the attacker chat and the studios, but not settings, keys of others, or backups.'],
    recommended: 'Use it instead of `full` for a public UI hostname, with two-factor or passkeys required.',
    related: [{ label: 'Passkeys', setting: 'settings.auth.passkeys' }, { label: 'Host name check', setting: 'settings.network.host_check' }],
  },
  'ui.listeners.profiles.studio': {
    title: 'Profile: studio:<kind>',
    summary: 'One studio (images, 3d, sound or video): its single page at `/`, its legacy routes and error shapes, `/docs` and `/openapi.json`.',
    details:
      'For addresses of the old separate studio services. The page talks to `/api/studio/*` with an API key holding that studio scope, and a key sees only its own jobs of that kind. No sign-in, no admin routes, cookies ignored.',
    when: 'Only to keep an old studio hostname or port working.',
    risk: 'safe',
    recommended: 'Not needed for a new install.',
  },

  // ---- Tunnel page ----
  'ui.tunnel.start': {
    title: 'Start tunnel',
    summary: 'Starts `cloudflared`, which connects out to Cloudflare and serves your public hostnames.',
    details:
      'Needs a token in `secrets/tunnel-token` or a `config_file`; it answers 409 if neither exists, if the config file is missing, or if the metrics port is already taken. The connector runs as a child of the server, is restarted if it dies, and its connection attempts continue in the background. The action is audited (`tunnel.start`). It does not change `settings.tunnel.enabled`.',
    when: 'After adding the token, or to bring public hostnames back after a stop.',
    risk: 'caution',
    risks: ['Every hostname routed to this tunnel goes live at once, pointing at whatever local ports the routes name.'],
    examples: ['A route left over from testing still sends dev.example.com to a `full` listener: starting the tunnel publishes that sign-in page too. Check Public hostnames after starting.'],
    recommended: 'Start it, then read the Public hostnames list and make sure each route reaches the listener you meant.',
    related: [{ label: 'Start with the server', setting: 'settings.tunnel.enabled' }],
  },
  'ui.tunnel.stop': {
    title: 'Stop tunnel',
    summary: 'Stops `cloudflared`: every public hostname goes dark at once.',
    details: 'Outside clients lose their connections, running streams included. Local listeners keep working. It is audited (`tunnel.stop`) and the tunnel comes back at the next server start if `settings.tunnel.enabled` is on.',
    when: 'To take the server off the internet quickly, or before changing the tunnel setup.',
    risk: 'caution',
    risks: ['Everyone using the server from outside is cut off, including running agent sessions and long generations.'],
    examples: ['You stop the tunnel while away from home to test something, and can no longer reach the server to start it again until you are back on the local network.'],
    recommended: 'Stop it from the local network, or have another way in (SSH, Tailscale) first.',
  },
  'ui.tunnel.token': {
    title: 'Tunnel token',
    summary: 'The Cloudflare tunnel token, kept in `secrets/tunnel-token` on the server and never entered through the web UI.',
    details:
      'You copy it from the Cloudflare Zero Trust dashboard and save it on the server as `secrets/tunnel-token`, mode 0600. It is passed to cloudflared in its environment (not on the command line, where `ps` would show it) and blanked out of its log. It is not sealed, and it is never in a backup. A locally managed tunnel uses its credentials file instead, which is just as secret.',
    when: 'Once, when you set up a token-run tunnel. Replace it (and rotate it in Cloudflare) if it may have leaked.',
    risk: 'danger',
    risks: [
      'Whoever has the token can run a connector for your tunnel on their own machine: Cloudflare then sends part of the traffic of your hostnames to them.',
      'Through it they can serve their own content on your hostnames and see what visitors send: passwords at sign-in, API keys, prompts.',
    ],
    examples: ['The token is pasted into a chat to get help. Someone runs `cloudflared tunnel run --token ...` on a laptop; some visitors of ai.example.com now reach that laptop, which shows a copy of your sign-in page and keeps the passwords typed into it.'],
    recommended: 'Keep it only in `secrets/tunnel-token` (0600). If it leaks, rotate the tunnel token in the Cloudflare dashboard and replace the file.',
    related: [
      { label: 'Secrets at rest', doc: 'docs/SECURITY.md#secrets-at-rest' },
      { label: 'Token-run tunnel', doc: 'docs/NETWORK.md#3-cloudflare-tunnel-with-a-token' },
    ],
    keywords: ['secret', 'cloudflare', 'token', 'credentials'],
  },
  'ui.tunnel.status': {
    title: 'Tunnel status',
    summary: 'Off, Starting, Online or a problem, with the number of edge connections and restarts.',
    details: 'Read every few seconds from the supervisor and from `/ready` on the metrics port of cloudflared. Online means the process runs and reports ready connections to Cloudflare (usually 4). Restarts count how often the supervisor had to start it again; its log is on the Services page.',
    when: 'Look here when a public hostname does not answer.',
    risk: 'safe',
    recommended: 'Online with several edge connections and no growing restart count.',
  },
  'ui.tunnel.quick': {
    title: 'Quick tunnel address',
    summary: 'The current public address of a Cloudflare quick tunnel that runs beside the server: a random `https://<words>.trycloudflare.com`.',
    details:
      'Read every few seconds from the metrics server of that cloudflared (`/quicktunnel`). The address is new each time the quick tunnel restarts, so share it again after a restart or reboot. Quick tunnels need no Cloudflare account, have no uptime guarantee and are meant for testing; for an address that never changes use a named tunnel with your own domain, or Tailscale. Moon-Pie does not start or stop the quick tunnel.',
    when: 'To find the address to give people, or to check that it changed after a restart.',
    risk: 'caution',
    risks: ['Anyone who has the address reaches the page it forwards to, sign-in page included: it is public, only hard to guess.'],
    examples: ['The address is posted in a group chat to help a friend in. Everyone in that chat, and anyone they forward it to, can now try passwords on the sign-in page until the quick tunnel restarts.'],
    recommended: 'Point it at a listener whose sign-in you trust, and use a named tunnel or Tailscale for anything long-lived.',
    related: [{ label: 'Quick tunnel metrics port', setting: 'settings.tunnel.quick_metrics_port' }],
  },
  'ui.tunnel.routes': {
    title: 'Public hostnames',
    summary: 'The ingress rules cloudflared reports: each public hostname (and path) and the local address it reaches.',
    details: 'Shown only while the tunnel is up and read from the `/config` endpoint of cloudflared; nothing is stored on this server. For a token-run tunnel they are edited in the Cloudflare dashboard; for a locally managed one, in the `config.yml`.',
    when: 'Check after every change that each hostname points at the listener you meant: `public-api` for the internet, `full` only if you need the UI from outside.',
    risk: 'safe',
    recommended: 'Internet hostnames to a `public-api` listener, and a final catch-all that answers 404.',
  },

  // ---- Network page ----
  'ui.network.checks': {
    title: 'Network checks',
    summary: 'Runs the checks: the local listener, the LAN, the public IP, cloudflared or Tailscale, DNS, TLS and `/health` through every public address.',
    details: 'Run on the server when you open the page or press Check again (admin only). They make outgoing requests: to `1.1.1.1` and `api.ipify.org` for the public IP, DNS lookups, and an HTTPS request to each public address. Each finding says what was seen and what to do.',
    when: 'After setting up or changing how the server is published, or when a public address stops working.',
    risk: 'safe',
    recommended: 'Run them after every network change.',
  },

  // ---- Backup page ----
  'ui.backup.download': {
    title: 'Back up and download',
    summary: 'Streams a gzip archive with the database, `config.json` and a manifest, plus the options you chose.',
    details:
      'The database is copied consistently while the server runs (`VACUUM INTO`). It holds users with their password hashes (scrypt), API key hashes (SHA-256), session id hashes, usage, jobs with their parameters, the audit log, two-factor secrets and MCP credentials (both sealed with the master key), and stored request bodies if body logging is on. `config.json` holds no secret. The server keeps no copy; the download is audited (`system.backup`).',
    when: 'Before upgrades, before big changes, and regularly to another disk.',
    risk: 'caution',
    risks: ['The archive holds every account and key hash, the prompts of jobs and any stored request bodies: it is private data.'],
    examples: ['A backup left in a synced Downloads folder ends up on a shared cloud drive: whoever opens it sees every user, every job prompt and the audit log, and can try to crack weak passwords offline.'],
    recommended: 'Keep backups encrypted or offline, on another disk than the server.',
    related: [{ label: 'Backups', doc: 'docs/SECURITY.md#backups' }, { label: 'Backup and restore', doc: 'docs/OPERATIONS.md#backup-and-restore' }],
  },
  'ui.backup.include_secrets': {
    title: 'Include the master key',
    summary: 'Adds `secrets/master.key` (32 bytes), the key that opens every value sealed in the database, to the archive.',
    details:
      'This is the only file of `secrets/` a backup can hold. With it, the archive can open the two-factor (TOTP) secrets of every user and the `env` and `headers` values of the MCP servers of projects (often API tokens of other services), and it lets the restored server keep those values. Not included, even with this on: the SMTP password file, the tunnel token, the setup token, the Hugging Face token and the upstream API key files of models. Passwords and API keys are only stored as hashes, so they are not revealed either way.',
    when: 'Turn it on for a backup you will restore on another machine (or after losing this disk) and want two-factor sign-in and MCP credentials to survive. Leave it off for routine copies kept anywhere less safe than the server itself.',
    risk: 'danger',
    risks: [
      'Whoever holds the archive can generate valid two-factor codes for every user, so two-factor sign-in no longer protects against a stolen password.',
      'They can read the MCP credentials stored in projects, which are often tokens of GitHub, databases or other paid services.',
    ],
    examples: ['A backup with the master key is mailed to yourself. Someone who gets into that mailbox opens the archive, decrypts the TOTP secret of the owner and only has to guess or phish the password to sign in as owner.'],
    recommended: 'Off for routine backups. On only for a migration archive that you encrypt and delete after use.',
    related: [{ label: 'Secrets at rest', doc: 'docs/SECURITY.md#secrets-at-rest' }],
    riskyWhen: { equals: [true] },
    keywords: ['master key', 'encryption key', 'totp', 'mcp'],
  },
  'ui.backup.metrics': {
    title: 'Include monitor history',
    summary: 'Adds `db/metrics.sqlite`, the history behind the charts of the Monitor page.',
    details: 'Only samples and rollups of the monitor (GPU, CPU, memory, queue numbers). It can be large; it holds no prompts or credentials.',
    when: 'When you want the charts on the restored server. Leave it off for smaller archives.',
    risk: 'safe',
    recommended: 'Off, unless you need the history.',
  },
  'ui.backup.projects': {
    title: 'Include agent projects',
    summary: 'Adds `projects/`, `agents/` and `skills/`: agent workspaces, transcripts, per-owner memory, saved rules and skills.',
    details: 'Can be many gigabytes. Regular files and folders only; links are left out because they could point anywhere. Files are read while the archive is sent, so a file an agent is writing may be caught half-written: stop running agents first for an exact copy. Workspaces may hold code, keys or data the agents worked with.',
    when: 'For a full migration, or to keep agent work safe.',
    risk: 'caution',
    risks: ['Transcripts and workspaces may contain source code, pasted secrets and private documents.'],
    examples: ['An agent once printed a `.env` file into its transcript; the backup carries that file and the transcript to wherever the archive is stored.'],
    recommended: 'Include it for migrations; store such archives like the projects themselves.',
  },
  'ui.backup.restore': {
    title: 'Restore from a backup',
    summary: 'Uploads an archive (up to 512 MB), checks it and stages it; the server applies it at the next start.',
    details:
      'The database is always staged, and the master key too when the archive has one. At the next start they replace the live files (the old ones are kept as `*.before-restore-<time>`): users, API keys, sessions, usage, jobs and the audit log go back to the archive, and keys created since stop working. A restored master key makes sealed values of this server that are not in the archive (the stored SMTP password) unreadable until set again. Entries are only extracted below the project folders; `..`, absolute paths and links are refused. Audited (`system.restore`).',
    when: 'To roll back after a mistake or move to a new machine. Only with an archive you made yourself.',
    risk: 'danger',
    risks: [
      'The archive decides who the users and API keys are: a crafted or foreign archive can bring its own owner account and admin keys.',
      'Everything newer than the archive in the database is lost.',
    ],
    examples: ['Someone sends you a "fixed" backup to restore. After the restart it contains an extra owner account whose password they know, and an admin key they hold.'],
    recommended: 'Restore only archives you downloaded from your own server, and download a fresh backup first.',
    related: [{ label: 'Backup and restore', doc: 'docs/OPERATIONS.md#backup-and-restore' }],
  },
  'ui.backup.restore_config': {
    title: 'Also replace the settings',
    summary: 'Takes `config.json` from the archive at the next start, instead of keeping the current settings.',
    details: 'The archive config is validated before staging. If `config.json` is changed again before the restart, the newer live file wins and the archive copy is set aside next to it.',
    when: 'When moving to a new machine or rolling back a settings change. Leave it off to keep the current listeners, tunnel and sandbox settings.',
    risk: 'danger',
    risks: [
      'The settings decide what is published and what agents may do: listener addresses and profiles, the tunnel program, the web folder, sandbox rules and model command lines.',
    ],
    examples: ['An archive from a test machine has a `full` listener on 0.0.0.0 and agents allowed to run unsandboxed: restoring its settings brings both to your production server.'],
    recommended: 'Off, unless you checked the settings in the archive.',
    riskyWhen: { equals: [true] },
  },
  'ui.backup.restore_projects': {
    title: 'Also replace agent projects',
    summary: 'Replaces `projects/`, `agents/` and `skills/` as a whole with the copies in the archive.',
    details: 'The current folders are kept as `*.before-restore-<time>` next to the restored ones. File permission bits are kept (scripts stay executable), never setuid or setgid.',
    when: 'For a migration or to roll back agent work.',
    risk: 'caution',
    risks: ['Work done since the backup is replaced (it stays in the `.before-restore` folder).', 'Skills and saved rules from a foreign archive change what your agents do.'],
    examples: ['A restored skill from an untrusted archive tells agents to upload workspace files to an outside address.'],
    recommended: 'Only with your own archives.',
  },
  'ui.backup.restore_metrics': {
    title: 'Also replace monitor history',
    summary: 'Replaces the chart history of the Monitor page with the one in the archive.',
    details: 'Only monitor samples and rollups. The current file is kept as `*.before-restore-<time>`.',
    when: 'When you want the old charts back.',
    risk: 'safe',
    recommended: 'Off, unless you need the history.',
  },
  'ui.backup.cancel_restore': {
    title: 'Cancel the staged restore',
    summary: 'Removes the staged files, so the next start changes nothing.',
    details: 'The uploaded archive is not kept; to restore later, upload it again. Audited (`system.restore_cancel`).',
    when: 'When you staged the wrong archive or changed your mind.',
    risk: 'safe',
    recommended: 'Cancel any restore you are not sure about before the next restart.',
  },

  // ---- Mail page ----
  'ui.mail.password': {
    title: 'SMTP password',
    summary: 'The password of the SMTP account, stored sealed with the master key in `secrets/smtp-password` and never shown again.',
    details:
      'Write-only: the API only reports whether one is stored. It is sealed with AES-256-GCM under the master key; if the master key changes (a restore with another key), it must be entered again. It is sent to the SMTP server at every send, so how well it is protected in transit depends on the encryption mode and certificate check. Storing and removing it are audited. It is not in backups.',
    when: 'After setting the user name. For Gmail and Microsoft 365 use an app password, not the account password.',
    risk: 'caution',
    risks: ['Whoever gets it can send mail as your account, and with a full account password also read the mailbox, including recovery codes sent there.'],
    examples: ['The main password of a Gmail account is used instead of an app password and leaks through a `none` connection: the attacker reads the mailbox and every recovery code in it.'],
    recommended: 'An app password limited to sending, from a mailbox used only for this server.',
    related: [{ label: 'Encryption', setting: 'settings.mail.secure' }],
    keywords: ['smtp password', 'app password', 'secret'],
  },
  'ui.mail.password_remove': {
    title: 'Remove the SMTP password',
    summary: 'Deletes `secrets/smtp-password`.',
    details: 'With a user name still set, mail then counts as not set up and nothing is sent. Audited.',
    when: 'When you change provider or the password may have leaked (change it at the provider too).',
    risk: 'safe',
    recommended: 'Remove it when the account is no longer used.',
  },
  'ui.mail.test': {
    title: 'Send a test email',
    summary: 'Sends one short message with the saved settings, to the address you type or your recovery email.',
    details: 'Admin only and rate limited. The result shows the error of the SMTP server when sending fails, and the Mail page shows the last attempt. It uses the saved settings, so save first.',
    when: 'After every change to the mail settings or password.',
    risk: 'safe',
    recommended: 'Send one to yourself after any change, and check the spam folder.',
  },
  'ui.mail.presets': {
    title: 'Quick setup',
    summary: 'Fills in host, port, encryption, user name and sender for common providers.',
    details: 'Only changes the form; nothing is saved until you press Save. The password is stored separately.',
    when: 'When setting up mail with a common provider.',
    risk: 'safe',
    recommended: 'Use it, then check the fields and send a test.',
  },

  // ---- Services page ----
  'ui.services.list': {
    title: 'Services',
    summary: 'Every child process the server runs: llama-server replicas, generator workers and the tunnel, with state, PID, restarts and log file.',
    details: 'Visible with `monitor:read`. External models run on their own and do not appear. Log files are on the server, rotated at 20 MB, five kept.',
    when: 'Look here when a model, generator or the tunnel does not answer.',
    risk: 'safe',
    recommended: 'All rows healthy, restart counts not growing.',
  },
  'ui.services.restart': {
    title: 'Restart a service',
    summary: 'Stops one child process and starts it again (admin only).',
    details: 'Requests it is serving fail; a model has to load again before it answers; restarting `cloudflared` drops public connections for a moment. Audited (`service.restart`).',
    when: 'When a process is stuck or not answering its health check.',
    risk: 'caution',
    risks: ['Running requests and streams on that process fail.'],
    examples: ['Restarting a large model replica during the day cuts every chat on it and leaves the model unavailable for the minute it takes to load again.'],
    recommended: 'Restart at a quiet time, or when the process is already failing.',
  },
  'ui.system.update': {
    title: 'Update now',
    summary: 'Backs up, pulls the new commits, installs, builds and restarts (owner only, password asked).',
    details: 'Checks the followed branch again first. Then: a stored backup (database and config), `git merge --ff-only`, `npm install`, `npm run build`, and a restart when the server can restart itself. The page shows each step and its output, and reloads when the server is back. Audited (`system.update`).',
    when: 'When About says new commits are available, at a quiet time.',
    risk: 'caution',
    risks: ['The restart at the end interrupts running work like "Restart server" does.', 'Python worker environments are not rebuilt; a release note says when one needs it.'],
    examples: ['An update during a long video job: the build runs beside it, the restart then starts the job again from the beginning.'],
    recommended: 'Read the commit list first; update at a quiet time.',
    related: [{ label: 'Updates from GitHub', setting: 'settings.updates' }],
  },
  'ui.system.restart': {
    title: 'Restart the server',
    summary: 'Stops the whole server and lets its supervisor start it again (owner only, password asked).',
    details: 'Lists first what a restart interrupts. Then the server drains its requests, stops every child (models, workers, the tunnel) and exits with code 75; systemd starts it again after 5 seconds. The page waits for `/health` and reloads. Only when `settings.server.allow_ui_restart` is on and the server runs under a supervisor that restarts it. Audited (`system.restart`).',
    when: 'After a change marked "needs a restart", or to apply a staged restore.',
    risk: 'caution',
    risks: ['Every running request, job and agent turn is interrupted; models load again on first use.'],
    examples: ['A restart during a chat cuts the answer off; the chat retries once the server is back.'],
    recommended: 'Restart at a quiet time; check the list in the dialog first.',
    related: [{ label: 'Restart from the web UI', setting: 'settings.server.allow_ui_restart' }],
  },
};

export const NETWORK_SECTIONS: Readonly<Record<string, SectionHelp>> = {
  tunnel: {
    intro: 'The tunnel is how the server goes on the internet without opening a port on your router: `cloudflared` connects out to Cloudflare and Cloudflare sends your public hostnames back through it. Which hostname reaches which local port is set in your Cloudflare account (or the `config.yml` of a locally managed tunnel), not on this page.',
    points: [
      'Point internet hostnames at a `public-api` listener; a route to a `full` listener puts the sign-in page and admin API online.',
      'The tunnel token in `secrets/tunnel-token` is a secret: whoever has it can serve your hostnames.',
      '"Start with the server" only decides what happens at the next start; Start and Stop act now.',
      'The cloudflared program runs as the server user, so only name a program you trust.',
    ],
  },
  network: {
    intro: 'This page shows where the server can be reached now and runs checks on DNS, TLS, the tunnel and every public address. The mode and the public addresses only tell the checks what to test: saving them opens nothing.',
    points: [
      'The checks run only when you open the page or press Check again.',
      '`moonpie-setup network` on the server sets up a tunnel, Tailscale or a proxy for you.',
      'To let other devices at home connect, the main listener must listen on 0.0.0.0, which also exposes it to everything else on that network.',
    ],
  },
  mail: {
    intro: 'Moon-Pie sends very little mail: the code that confirms a recovery email, the code that resets a forgotten password, a notice after a reset, and test messages. With mail set up, owners can recover a forgotten password without access to the machine.',
    points: [
      'Use `starttls` (587) or `tls` (465). `none` and "accept an invalid certificate" expose the SMTP password and recovery codes.',
      'The password is stored sealed and never shown again; use an app password.',
      'Turn on two-factor sign-in for owners: then the mailbox alone cannot reset their passwords.',
      'Set the address in emails to your real public address, or leave it empty.',
    ],
  },
  listeners: {
    intro: 'A listener is a network address and port the server accepts connections on, with a profile that decides which routes exist there. Host names can narrow a `full` listener for some names, and the web folder is where the UI files come from. Every change here needs a restart.',
    points: [
      '127.0.0.1 is this machine only (and the tunnel). 0.0.0.0 or :: opens the listener to every network the machine is on.',
      '`full` serves the UI and the admin API; `public-api` serves only the API and is the one for the internet.',
      'A Host-name mapping only narrows; on a listener reached directly a client can send any Host.',
      'Everything inside the web folder is public: point it only at the built UI.',
    ],
  },
  backup: {
    intro: 'A backup is a download: one gzip archive with the database and the settings, built while the server runs. A restore is staged and applied at the next start. The server keeps no backups itself.',
    points: [
      'Every backup holds password and key hashes, jobs and the audit log: keep it private.',
      'Including the master key lets the archive open every two-factor secret and MCP credential; leave it off for routine backups.',
      'The tunnel token, SMTP password, Hugging Face token and model API keys are never in a backup.',
      'Restore only archives you made: an archive decides who the users and API keys are.',
    ],
  },
  services: {
    intro: 'The child processes the server runs: one per managed llama-server replica, each generator worker, and the tunnel. The supervisor restarts them when they die and checks their health.',
    points: [
      'A restart cuts the requests that process is serving; a model must load again.',
      'Restarting needs the admin scope; viewing needs `monitor:read`.',
      'Each row names its log file on the server.',
    ],
  },
};

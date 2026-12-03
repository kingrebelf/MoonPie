# AI setup brief: taking a Moon-Pie install online

**This page is written for an AI coding agent** (Claude, or any other) that a person has pointed at their Moon-Pie
server with a request like "make this reachable from the internet" or "set it up like the reference install". It
tells you what Moon-Pie is, how it is put together, what "done" looks like for each way online, the exact steps
with Moon-Pie's own tools, how to verify each step, how to undo it, and what you must ask the human first.

People: you do not need to read this. Run `moonpie-server setup-brief` (or Settings → Network → **Copy brief for
your AI assistant**) and give the output, together with this file, to your assistant.

Every host name here is a placeholder: `ai.example.com` (the web UI and API), `api.example.com` (an optional
API-only name), `example.com` (the person's domain). Replace them with the human's real names only once they tell
you.

---

## 0. Before anything else

1. **Get the current state.** On the server:

   ```sh
   apps/server/bin/moonpie-server setup-brief          # in the Moon-Pie checkout; `moonpie-server` if it is on PATH
   apps/server/bin/moonpie-server setup-brief --json   # the same, for you to parse
   ```

   It prints the version, the listeners and whether each answers, the network mode, the public addresses, the
   tunnel and its routing, the `hosts` map, cookie/CORS settings, desktop downloads, chat bots, owner and key
   hygiene, the doctor's findings, a ✔/✘ checklist and the **next recommended step**. It is read-only and holds no
   secret. If you cannot run commands on the server, ask the human to paste it (or to use the button in
   Settings → Network).
2. **Ask the human which goal they want** (section 3), unless they already said. Do not pick one for them.
3. **Work one checklist item at a time.** After each: verify (section 5), regenerate the brief, move on.

### Hard rules

| Never | Instead |
|---|---|
| Ask for, print, paste, log or commit a password, API key, tunnel token, TOTP code, backup code, SMTP password or the content of `<data>/secrets/` | The human types secrets into Moon-Pie's own prompts (`moonpie-setup network`, `moonpie-server mail-password`, the web UI). Refer to them by file name (`secrets/tunnel-token`) only |
| Put the `full` listener on the internet while the owner has no own password and no two-factor sign-in | Checklist items `owner-password` and `owner-2fa` first; public `/v1` traffic goes to the `public-api` listener |
| Open router ports, change DNS at a registrar, buy or transfer a domain, sign up for anything, spend money | Explain what is needed and why, and wait for the human (section 7) |
| Start a second `cloudflared` by hand, or install a system-wide cloudflared service for Moon-Pie | Moon-Pie runs cloudflared as its own child process (Settings → Tunnel) |
| Bind a listener to `0.0.0.0` "to make it work" | Tunnels and proxies on the same machine reach `127.0.0.1` |
| Hand-edit `config.json` while a Moon-Pie tool can make the change | `moonpie-setup network`, the web UI's Settings, `PATCH /api/settings`. If you must edit: copy the file first (`cp config.json config.json.bak-$(date +%s)`) |
| Restart the server, reboot, install packages with `sudo`, or change the firewall without saying so | Ask; a restart drops running requests and agent sessions |
| Turn on `settings.cors.origins: ["*"]`, `agents.allow_unsandboxed`, `settings.logging.store_bodies`, or create `admin` keys to get past an error | Find the real cause; these are listed as "danger" in Settings |

---

## 1. What Moon-Pie is

A self-hosted AI server: OpenAI- and Anthropic-compatible LLM API (`/v1/chat/completions`, `/v1/messages`, ...),
image, 3D, sound and video generation, a GPU pool, API keys with scopes and quotas, a monitor, server-side coding
agents, chat bots (Telegram, Discord, Slack, Matrix), and a desktop app that connects to it. One Node.js process
(`moonpie-server`, Fastify) serves everything and supervises its children (llama-server replicas, generator
workers, cloudflared).

## 2. Architecture an agent must respect

### Where things are

| What | Where |
|---|---|
| Checkout (code, docs, the CLIs) | wherever the human cloned or unpacked it; `apps/server/bin/moonpie-server`, `installer/bin/moonpie-setup` |
| Data directory (`MOONPIE_HOME`) | default `~/moonpie-data` |
| Config (one file, no secrets) | `<data>/config.json`. Watched: a valid edit applies at once; `listeners`, `hosts`, `web` need a restart |
| Secrets (never read them) | `<data>/secrets/` (0700): `master.key`, `tunnel-token`, `smtp-password`, `setup-token`, `hf-token`, `github-token` |
| Database | `<data>/db/moonpie.sqlite` |
| Logs | `<data>/logs/server.log`, `<data>/logs/cloudflared.log`, one per worker |
| Locally managed tunnel | `<data>/cloudflared/config.yml` and `<tunnel id>.json` (credentials, 0600) |
| Generated proxy configs | `<data>/install/proxy/` (Caddyfile, nginx) |
| Installer answers | `<data>/install/answers.json` |
| Desktop installers and update feed | `<data>/downloads/desktop/` (`web.downloads_dir`), served at `<server>/downloads/` (`latest*.yml` is the feed) |
| Service | systemd **user** unit `moonpie-server.service`: `systemctl --user status moonpie-server` |

### Listeners and profiles

`config.json` → `listeners`: each has `host`, `port`, `profile`. The profile decides which routes exist on it; a
route that is not in the profile is a 404 there.

| Profile | Serves | Credential | Default |
|---|---|---|---|
| `full` | web UI, `/api/*` (admin, settings, keys), `/v1/*`, and every `/v1/*` route again under `/api/v1/*`, `/downloads/*`, `/health` | owner/user session cookie (+ `X-MoonPie-CSRF` on writes) or API key | `127.0.0.1:7700` |
| `public-api` | `/v1/*`, `/health`, `GET /api/auth/whoami`, swarm sizing; no UI, no admin | API keys only (a cookie is not a credential here) | often `127.0.0.1:7701` |
| `studio:images` / `3d` / `sound` / `video` | the legacy studio pages and APIs | keys | optional |

Why `/api/v1` exists: the web UI calls `/api/v1/*`, so a tunnel may send `/v1/*` of the UI's host name to the
`public-api` listener without breaking the UI.

### The reference routing

One public host name, two rows, in this order (Cloudflare Tunnel ingress or proxy rules):

| Host name | Path | Service |
|---|---|---|
| `ai.example.com` | `^/v1(/.*)?$` | `http://127.0.0.1:<public-api port>` (7701) |
| `ai.example.com` | (everything else) | `http://127.0.0.1:<full port>` (7700) |
| (catch-all) | | `http_status:404` |

So `https://ai.example.com/` is the web UI (behind the owner login), `https://ai.example.com/v1/...` is the API
through the key-only listener, and the UI's own calls go to `https://ai.example.com/api/v1/...` on the full
listener. An optional separate API-only name (`api.example.com`) goes entirely to the `public-api` port.

### Settings that matter for going online

| Setting | What | For going online |
|---|---|---|
| `settings.network.mode` | `local`, `cloudflare`, `cloudflare-token`, `tailscale`, `reverse-proxy` | what the checks test; set by `moonpie-setup network` |
| `settings.network.public_urls` | `["https://ai.example.com"]` | what the checks test end to end |
| `settings.tunnel.enabled`, `.binary`, `.config_file`, `.metrics_port` | the cloudflared child | `config_file` set = locally managed; null = token in `secrets/tunnel-token` |
| `hosts` | `{ "api.example.com": "public-api" }`: Host header → profile | narrows a host name that reaches a `full` listener (it can only narrow). Restart needed |
| `settings.cors.origins` | exact browser origins allowed | leave empty (same origin) unless a browser app elsewhere needs the API; `*` is keys-only |
| `settings.auth.cookie_secure` | `auto` (default), `always`, `never` | keep `auto`: Secure whenever the request came over HTTPS |
| `settings.network.trusted_proxies` | `["tunnel"]` (default): whose `CF-Connecting-IP` / `X-Forwarded-For` name the client | `tunnel` = Moon-Pie's own cloudflared (checked by process); add `127.0.0.1`, `::1` for Caddy, nginx or `tailscale serve` on this machine (`moonpie-setup network` does) |
| `web.downloads_dir` | the desktop installers folder | served at `<server>/downloads/`; installed apps update from `<server>/downloads/latest*.yml` of the server they are connected to, so it works through the public address with nothing else to set |
| `settings.mail.base_url` | address used in email links | set it to the public URL once online |
| `channels.public_base_url` | public https address | only for Telegram in webhook mode; every bot works without it (outbound connections) |

How to change settings, best first: the human in the web UI (Settings); `installer/bin/moonpie-setup network`;
`PATCH /api/settings` with an owner session (JSON Merge Patch: objects merge, arrays replace, `null` removes a key; its answer lists `restart_required`);
editing `config.json` (copy it first; the server validates and ignores an invalid edit, see `logs/server.log`).

### Tools you should use

| Tool | Does |
|---|---|
| `moonpie-server setup-brief [--json] [--full]` | this install's state, checklist, next step (read-only, no secrets) |
| `moonpie-server doctor [--json]` | read-only health of the install (exit 0 ok, 1 problems, 2 not initialised) |
| `moonpie-setup network` | guided: Cloudflare Tunnel (set up for you, or with a token), Tailscale, reverse proxy; writes configs, sets `settings.network` / `settings.tunnel` |
| `moonpie-setup network --check [--json]` | DNS, public IP, tunnel, TLS and `/health` through every public address, with fixes |
| `moonpie-setup update-desktop` | fetch (or `--source build`) the desktop installers into `web.downloads_dir` |
| `moonpie-server publish-desktop --dir <folder>` | publish release files you have into `web.downloads_dir` |
| Settings → Network / Tunnel / Listeners / Security / Account (web UI) | the same, for the human |
| `GET /api/tunnel`, `POST /api/tunnel/start`, `POST /api/tunnel/stop`, `GET /api/tunnel/routes` | the cloudflared child (admin) |

---

## 3. The goal states

Ask the human which one they want. Recommend **C** for "properly online like the reference install".

| Goal | Who can reach it | Needs from the human | Open ports | Cost |
|---|---|---|---|---|
| **A. LAN only** | this machine, or the home network | nothing | none (LAN: the Moon-Pie port, LAN-only firewall rule) | none |
| **B. Tailscale / VPN** | their own devices (serve), or the public without a domain (funnel) | a Tailscale account, logging this machine in | none | free tier |
| **C. Cloudflare Tunnel + own domain** (recommended) | anyone, at `https://ai.example.com` | a domain on Cloudflare, one browser login | none | the domain (~10/year); Cloudflare free plan |
| **D. Own reverse proxy (Caddy/nginx) + Let's Encrypt** | anyone | a domain, a public IP (no CGNAT), router port forwarding 80/443 | 80, 443 | the domain |

What "done" means for C (the reference install):

- `full` listener on `127.0.0.1:7700`, `public-api` listener on `127.0.0.1:7701`, nothing on `0.0.0.0`.
- Owner has their own password and two-factor sign-in on; a recovery email is set (optional but recommended).
- `settings.network.mode = cloudflare` (or `cloudflare-token`), `public_urls = ["https://ai.example.com"]`.
- Moon-Pie runs cloudflared itself (`settings.tunnel.enabled = true`), connected (Settings → Tunnel shows
  connections).
- Ingress: `^/v1` → 7701, everything else → 7700, catch-all 404.
- `https://ai.example.com/` shows the login page; `https://ai.example.com/v1/models` answers 401 without a key and
  200 with one; the UI's calls to `/api/v1/*` work.
- Desktop installers and the update feed (`latest*.yml`) at `https://ai.example.com/downloads/`.
- `moonpie-setup network --check` is all ok; `moonpie-server setup-brief` has no ✘.

---

## 4. Step by step

Each step: **do**, **verify**, **roll back**. Prerequisites for B, C and D are the same first two steps.

### Step 1. Owner account hardened (all goals that leave the machine)

- Do: the **human** signs in to the web UI, chooses their own password if asked, then Settings → Account →
  Two-factor sign-in (authenticator app). Optional: Settings → Mail and a verified recovery email.
- Verify: brief items `owner-password` and `owner-2fa` are ✔.
- Roll back: not needed. If they are locked out: `moonpie-server reset-password --username <name>` on the
  machine (the human types the new password; it also turns two-factor off).

### Step 2. An API-only listener (B, C, D)

- Do: Settings → Listeners → add `{"name":"api","host":"127.0.0.1","port":7701,"profile":"public-api"}` (pick a
  free port), save. A restart is needed: ask, then `systemctl --user restart moonpie-server`.
- Verify: `curl -s http://127.0.0.1:7701/health` → `"service":"moonpie"`;
  `curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:7701/` → `404` (no UI there).
- Roll back: remove the listener, restart.

### A. LAN only

- Do: `moonpie-setup network` → "Open it to my local network" (sets the main listener to `0.0.0.0`). Restart.
  Firewall to the LAN only: `sudo ufw allow from 192.168.0.0/16 to any port 7700 proto tcp` (ask first: sudo).
- Verify: from another device `http://<lan ip>:7700/health`. Brief: `goal` stays ✘ by design (mode `local`).
- Roll back: set the listener host back to `127.0.0.1`, restart; `sudo ufw delete allow from 192.168.0.0/16 to any port 7700 proto tcp`.

### B. Tailscale

- Do: the human installs Tailscale and runs `sudo tailscale up` (browser login), and turns on HTTPS certificates
  in the Tailscale admin console (DNS). Then `moonpie-setup network` → "Tailscale": it runs
  `sudo tailscale serve --bg 7700` (tailnet only) or `sudo tailscale funnel --bg 7700` (public; ask), and sets
  `settings.network` (`mode: tailscale`, `public_urls: ["https://<machine>.<tailnet>.ts.net"]`).
- Verify: `tailscale serve status`; section 5 against the ts.net address.
- Roll back: `sudo tailscale serve reset` (or `sudo tailscale funnel reset`), set `settings.network.mode` back to `local`.

### C. Cloudflare Tunnel with the human's domain (recommended)

Prerequisite (human): a domain whose name servers are Cloudflare's. If they have none, buying one and moving
its name servers are **their** decisions (money, registrar).

**C1. Locally managed tunnel (preferred, routes kept in a file on this machine).**

- Do: `installer/bin/moonpie-setup network` → "Cloudflare Tunnel, set up for me". It installs cloudflared if
  needed (asks), runs `cloudflared tunnel login` (prints a link: **the human** opens it and picks the domain),
  creates the tunnel, writes `<data>/cloudflared/config.yml` with the reference routing for the host names you
  give it, creates the DNS records (`cloudflared tunnel route dns`, proxied CNAMEs), sets `settings.tunnel` and
  `settings.network`, and offers to restart and check.
- If a DNS record with that name already exists, it says so: replacing it is a DNS change, **ask**.
- Verify: Settings → Tunnel shows connections; `moonpie-setup network --check`; section 5.
- Roll back: Settings → Tunnel → Stop tunnel (or `POST /api/tunnel/stop`); set `settings.tunnel.enabled=false`
  and `settings.network.mode=local`. The DNS record and the tunnel stay in the Cloudflare account until the human
  removes them (`cloudflared tunnel route dns` cannot delete; `cloudflared tunnel delete <name>` removes the
  tunnel; the CNAME is deleted in the dashboard).

**C2. Token tunnel (routes kept in the Cloudflare dashboard).**

- Do: the human creates the tunnel in the dashboard (Zero Trust → Networks → Tunnels → Create, cloudflared) and
  pastes the token at `moonpie-setup network` → "Cloudflare Tunnel with a token" (stored in
  `secrets/tunnel-token`, never shown). The human then adds the Public Hostnames rows from section 2 in the
  dashboard, in that order. Moon-Pie starts cloudflared (Settings → Tunnel → Start tunnel).
- Verify: `GET /api/tunnel/routes` (admin) shows the rows cloudflared received; section 5.
- Roll back: Stop tunnel; delete the token file only if the human asks; remove the Public Hostnames in the dashboard.

Optional for C: a separate API host name (`api.example.com` → `http://127.0.0.1:7701`, everything). If a host
name must reach the `full` listener but should serve only the API, map it in `hosts`
(`{"api.example.com": "public-api"}`) and restart.

### D. Own reverse proxy (Caddy or nginx) with Let's Encrypt

Prerequisites (all **human** decisions): a domain, an A/AAAA record to the public IP at their DNS provider, router
forwarding of TCP 80 and 443 to this machine, and no CGNAT (`moonpie-setup network` detects and explains it).

- Do: `moonpie-setup network` → "My own reverse proxy": writes `<data>/install/proxy/Caddyfile` and an nginx
  site, and prints the DNS record and port forwarding with the real addresses. Caddy (simplest):
  `sudo apt install caddy`, copy the Caddyfile to `/etc/caddy/Caddyfile`, `sudo systemctl reload caddy` (ask: sudo).
  For the reference routing add `reverse_proxy /v1/* 127.0.0.1:7701 { flush_interval -1 }` inside the site block
  (Caddy tries the more specific path first); with nginx, a `location /v1/ { proxy_pass http://127.0.0.1:7701; ... }`
  with the same proxy headers as `location /`.
  The proxy should run on this machine, and `settings.network.trusted_proxies` must list it (`127.0.0.1`, `::1`;
  `moonpie-setup network` adds them), or every visitor looks like 127.0.0.1.
- Firewall: `sudo ufw allow 80,443/tcp` (ask).
- Verify: section 5; `curl -vI https://ai.example.com 2>&1 | grep -E 'subject|issuer|expire'`.
- Roll back: restore the previous Caddyfile/nginx site and reload; remove the port forwarding (human); delete the
  ufw rule; `settings.network.mode=local`.

### After any public goal

| Item | Do | Verify | Roll back |
|---|---|---|---|
| Public address | Settings → Network: `public_urls` (done by `moonpie-setup network`) | `moonpie-setup network --check` | remove it |
| Mail links | Settings → Mail: `base_url = https://ai.example.com` | send a test: `moonpie-server mail-test --to <the human's address>` (ask for the address) | empty it |
| Desktop app | `moonpie-setup update-desktop`; then on the Downloads page the human creates an app key (scopes `llm`, `agents`, `projects`) | `curl -sI https://ai.example.com/downloads/latest.yml` → 200 | `web.downloads_dir: null` (restart) |
| Chat bots | none need a public address (long polling, gateway, Socket Mode, sync). Only Telegram **webhook** mode needs `channels.public_base_url = https://ai.example.com` | Settings → Channels shows connected | set the connector back to polling |
| Keys | one key per client, least scopes, `ip_allow` for fixed servers, no `admin` keys | brief item `keys` ✔ | revoke on the Keys page |
| CORS | leave `settings.cors.origins` empty unless a browser app on another origin needs it | brief item `cors` ✔ | empty it |

---

## 5. Verification checklist

Replace the host names and ports; `$KEY` is a key the **human** exports in their own shell
(`read -rs KEY; export KEY`), never one you print.

```sh
# Local, both listeners
curl -s http://127.0.0.1:7700/health                         # {"status":"ok","service":"moonpie",...}
curl -s http://127.0.0.1:7701/health                         # same, on the API-only listener
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:7701/          # 404: no web UI on public-api
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:7701/api/settings  # 404: no admin API on public-api
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:7700/api/v1/models # 401: the UI's /api/v1 alias exists

# Public, through the tunnel or proxy
curl -s https://ai.example.com/health                         # "service":"moonpie"
curl -s -o /dev/null -w '%{http_code}\n' https://ai.example.com/v1/models    # 401 without a key
curl -s -o /dev/null -w '%{http_code}\n' -H "Authorization: Bearer $KEY" https://ai.example.com/v1/models  # 200
curl -s -o /dev/null -w '%{http_code}\n' https://ai.example.com/api/v1/models # 401: /v1 on the UI host works via /api/v1
curl -s https://ai.example.com/ | grep -c '<html'             # 1: the UI (login page) on the UI host
curl -s -o /dev/null -w '%{http_code}\n' https://api.example.com/            # 404 if you have an API-only host: no UI there
curl -s -o /dev/null -w '%{http_code}\n' https://api.example.com/api/settings # 404 there too
curl -sI https://ai.example.com/v1/models | grep -i strict-transport          # HSTS over HTTPS
curl -vI https://ai.example.com 2>&1 | grep -E 'SSL certificate verify ok|expire date'   # valid TLS

# Moon-Pie's own checks
installer/bin/moonpie-setup network --check
apps/server/bin/moonpie-server doctor
apps/server/bin/moonpie-server setup-brief                    # no ✘ left
```

## 6. Security checklist

- [ ] The `full` listener is only on loopback (or the LAN with a LAN-only firewall rule); `ss -ltnp | grep -E ':77[0-9]{2}'`.
- [ ] The web UI is public only with: own owner password, two-factor on, backup codes stored offline. Consider a
      Cloudflare Access policy in front of the UI host (the human's decision).
- [ ] Public `/v1` goes to the `public-api` listener; the API-only host name serves no UI and no `/api/settings`.
- [ ] Keys: one per client, least scopes, quotas/limits set, no `admin` keys handed out, `ip_allow` where possible.
- [ ] No secret in chat, in a shell history you wrote, in a file in the repository, or in logs you pasted.
- [ ] No port opened that the goal does not need (C and B need none; D needs 80 and 443 only).
- [ ] `settings.auth.cookie_secure` is `auto` or `always`; CORS empty or exact origins.
- [ ] `moonpie-server doctor` reports `secrets/` private; `settings.logging.store_bodies` off.
- [ ] `monitor.alerts.webhook_url` set if the human wants `auth_failures` and `tunnel_down` alerts.
- [ ] SECURITY.md, "Hardening checklist", read once.

## 7. Ask the human before

- buying, renewing or transferring a domain, or anything else that costs money;
- changing name servers or DNS records at a registrar or in the Cloudflare dashboard (including replacing a record
  that `moonpie-setup network` found already exists);
- opening or forwarding router ports, changing the firewall, disabling CGNAT with their provider;
- creating accounts (Cloudflare, Tailscale, Let's Encrypt email) or logging in anywhere (they open the links);
- installing system packages, using `sudo`, adding systemd units;
- restarting or stopping Moon-Pie, cloudflared, Caddy or nginx;
- turning on Tailscale Funnel or Telegram webhooks (they make things public);
- creating, rotating or revoking API keys, or changing users and roles;
- deleting anything (tunnels, DNS records, files in the data directory).

## 8. When something fails

| Symptom | Likely cause | Look at |
|---|---|---|
| Cloudflare 530 / error 1033 | the tunnel is not connected | Settings → Tunnel; `<data>/logs/cloudflared.log`; port 7844 outbound |
| 502/503/504 through the tunnel/proxy | wrong service port, or Moon-Pie down | ingress rows vs `listeners`; `curl 127.0.0.1:<port>/health` |
| `/v1` works, the UI does not (or the reverse) | rows misordered (the `^/v1` row must be above the catch-all) | brief item `routing` |
| UI loads, every call 401 after login | cookie not Secure-compatible, or `cookie_secure: never` over HTTPS / `always` over HTTP | `settings.auth.cookie_secure` |
| Rate limits hit everyone at once | the proxy is not in `settings.network.trusted_proxies`, so every request looks like the proxy's IP | add the proxy's address there (brief item `trusted-proxies`) |
| cloudflared will not start: port in use | another cloudflared holds the metrics port | `settings.tunnel.metrics_port` |
| Certificate errors (D) | ports 80/443 not reaching the proxy, wrong name | `moonpie-setup network --check` names the fix |

More: [NETWORK.md](NETWORK.md) (every way online in detail), [SECURITY.md](SECURITY.md),
[CONFIGURATION.md](CONFIGURATION.md), [OPERATIONS.md](OPERATIONS.md), [DESKTOP.md](DESKTOP.md), [CHANNELS.md](CHANNELS.md).

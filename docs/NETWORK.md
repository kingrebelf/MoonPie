# Reaching Moon-Pie: LAN, tunnels, DNS

Moon-Pie starts reachable from its own machine, and from your local network if you say so. Nothing in the install
depends on a domain or DNS. When you want it on the internet, pick one of four ways below. `moonpie-setup network`
does most of the work for each, and **Settings → Network** in the web UI runs the same checks live.

| Way | Needs | Open ports | Good for |
|---|---|---|---|
| [This machine / LAN only](#1-this-machine-and-your-local-network) | nothing | none (LAN: the Moon-Pie port, LAN only) | trying it out, a home lab |
| [Cloudflare Tunnel, set up for you](#2-cloudflare-tunnel-set-up-for-you) | a free Cloudflare account and a domain on it | none | the usual public setup |
| [Cloudflare Tunnel with a token](#3-cloudflare-tunnel-with-a-token) | the same; routes kept in the Cloudflare dashboard | none | people who manage tunnels in the dashboard |
| [Tailscale](#4-tailscale) | a Tailscale account | none | your own devices (serve), or public without a domain (funnel) |
| [Your own reverse proxy](#5-your-own-reverse-proxy-caddy-or-nginx) | a domain, a public IP, ports 80/443 forwarded | 80, 443 | people who already run nginx or Caddy |

Every example uses `example.com`. Replace it with your own domain.

## 1. This machine and your local network

After the install the wizard prints where Moon-Pie answers, with a QR code of the LAN address:

```
On this machine     http://127.0.0.1:7700
On your network     http://192.168.1.20:7700
Desktop app         http://192.168.1.20:7700/downloads   (installers for Windows, macOS and Linux)

█▀▀▀▀▀█ ▄▀ ▄ █▀▀▀▀▀█
...                                     (QR code of http://192.168.1.20:7700)
Scan to open http://192.168.1.20:7700 on a phone or tablet.

Firewall: if other devices cannot connect, allow the port from your network only:
    sudo ufw allow from 192.168.0.0/16 to any port 7700 proto tcp
```

The LAN line appears only when the main listener listens on `0.0.0.0` (wizard step 5, "Any machine on my
network"). To switch later: `moonpie-setup network` → "Open it to my local network", then restart the server.
The web UI and the admin API are behind the owner's sign-in either way; on a shared network add the `ufw` rule
above so only your own subnet can connect.

## 2. Cloudflare Tunnel, set up for you

`cloudflared` connects out to Cloudflare; nothing on your router is opened. You need a Cloudflare account (free)
and a domain whose name servers point to Cloudflare.

```sh
installer/bin/moonpie-setup network        # choose "Cloudflare Tunnel, set up for me"
```

What it does, step by step:

1. Finds `cloudflared` on the PATH, or downloads the official binary from
   `github.com/cloudflare/cloudflared/releases` into `<MOONPIE_HOME>/bin/cloudflared` (it asks first).
2. Runs `cloudflared tunnel login`. It prints a link: open it in any browser, sign in, pick your domain. This writes
   `~/.cloudflared/cert.pem` once; later runs skip this step.
3. Creates a named tunnel (`moonpie-ai-example-com`), or reuses it, and copies its credentials file to
   `<MOONPIE_HOME>/cloudflared/<tunnel id>.json` (mode 0600).
4. Writes `<MOONPIE_HOME>/cloudflared/config.yml`, a *locally managed* config whose ingress maps your host names to
   Moon-Pie's listeners:

   ```yaml
   tunnel: 6ff42ae2-765d-4adf-8112-31c55c1551ef
   credentials-file: /home/you/moonpie-data/cloudflared/6ff42ae2-765d-4adf-8112-31c55c1551ef.json
   ingress:
     - hostname: ai.example.com
       service: http://127.0.0.1:7700
     - hostname: images.example.com          # optional: one host name per legacy studio listener
       service: http://127.0.0.1:9181
     - service: http_status:404
   ```

5. Runs `cloudflared tunnel route dns <tunnel> <host>` for each host name (a proxied CNAME to
   `<tunnel id>.cfargotunnel.com`). If a record with that name already exists it tells you, and how to replace it.
6. Sets `settings.tunnel` (`enabled`, `binary`, `config_file`) and `settings.network` (`mode: cloudflare`,
   `public_urls`) in `config.json`. Moon-Pie then runs `cloudflared tunnel --config <file> run` as its own child,
   restarts it if it dies, and shows it in Settings → Tunnel and Settings → Services.
7. Offers to restart the server, then checks every host name from outside (see [The checks](#the-checks)).

The wizard can do the same at the end of an install (step 5, "Cloudflare Tunnel, set up for me"). An unattended
install (`--yes`) cannot open a browser: it configures everything and tells you to run `moonpie-setup network`
once, unless `~/.cloudflared/cert.pem` already exists.

## 3. Cloudflare Tunnel with a token

For a tunnel you created in the dashboard (Zero Trust → Networks → Tunnels → Create, type Cloudflared). Copy the
token from the "Install connector" page (the long string after `--token`).

```sh
installer/bin/moonpie-setup network        # choose "Cloudflare Tunnel with a token"
# unattended installs: MOONPIE_TUNNEL_TOKEN=... or network.public.token_file in the answers
```

The token is stored only in `<MOONPIE_HOME>/secrets/tunnel-token` (0600) and handed to `cloudflared` in its
environment. Such a tunnel is *remotely managed*: its routes live in your Cloudflare account. On the tunnel's
**Public Hostnames** tab add the rows the installer prints:

| Hostname | Path | Service | Note |
|---|---|---|---|
| `ai.example.com` | `^/v1(/.*)?$` | `http://127.0.0.1:7701` | Optional, only with an API-only listener: `/v1` through a listener that has no UI and no admin routes. Keep it above the next row |
| `ai.example.com` | (empty) | `http://127.0.0.1:7700` | The web UI, `/api` and `/v1`, behind the owner login |
| `images.example.com` | (empty) | `http://127.0.0.1:9181` | Optional: a legacy studio listener |

The web UI calls the API at `/api/v1`, so it keeps working whether or not you add the `/v1` row: without it, `/v1`
of the main host name simply goes to the main listener too.

## 4. Tailscale

No domain needed. Install Tailscale (`https://tailscale.com/download/linux`), run `sudo tailscale up`, and turn on
HTTPS certificates for your tailnet (admin console → DNS). Then:

```sh
sudo tailscale serve --bg 7700     # your own devices on the tailnet: https://<machine>.<tailnet>.ts.net
sudo tailscale funnel --bg 7700    # or: public on the internet
```

`moonpie-setup network` → "Tailscale" checks that Tailscale is installed and logged in, offers to run the command,
and records `https://<machine>.<tailnet>.ts.net` as the public address for the checks.

## 5. Your own reverse proxy (Caddy or nginx)

You need: a domain, a public IP address, and ports 80 and 443 forwarded from your router to this machine. Moon-Pie
stays on `127.0.0.1`; the proxy runs on the same machine, and `settings.network.trusted_proxies` lists it
(`127.0.0.1`, `::1`; `moonpie-setup network` adds them) so that Moon-Pie believes its `X-Forwarded-For`.

`moonpie-setup network` → "My own reverse proxy" writes both configs to `<MOONPIE_HOME>/install/proxy/` and prints
the DNS and router steps with your real public and LAN addresses:

- **DNS**: an `A` record `ai.example.com → <your public IPv4>` (and `AAAA` for IPv6) at your DNS provider.
- **Router**: forward TCP 80 and 443 to this machine's LAN address. Port 80 is needed for the Let's Encrypt challenge.
- **Firewall**: `sudo ufw allow 80,443/tcp`.
- **CGNAT**: if your router's WAN address is in 100.64.0.0/10, or differs from your public address, incoming
  connections cannot work. Use a Cloudflare Tunnel or Tailscale Funnel instead.

Caddy gets and renews the certificate by itself:

```
ai.example.com {
    encode zstd gzip
    request_body {
        max_size 64MB          # inline images in chat requests
    }
    reverse_proxy 127.0.0.1:7700 {
        flush_interval -1      # token streaming (SSE)
        transport http {
            read_timeout 3600s  # long agent runs
        }
    }
}
```

```sh
sudo apt install caddy
sudo cp ~/moonpie-data/install/proxy/Caddyfile /etc/caddy/Caddyfile && sudo systemctl reload caddy
```

nginx with certbot: `nginx-ai.example.com.conf` (HTTP → HTTPS redirect, ACME webroot, `proxy_buffering off`,
WebSocket upgrade headers, a one-hour read time-out, a 64 MB body limit). Its header says how to get the
certificate (`sudo certbot certonly --webroot -w /var/www/letsencrypt -d ai.example.com`).

## The checks

`moonpie-setup network --check` (add `--json` for scripts, `--explain` for the model's words) and **Settings →
Network** run the same rules (`packages/shared/src/network.ts`). Each finding says what was seen and what to do:

| Check | It finds |
|---|---|
| Moon-Pie on this machine | the server is down, or another program holds its port |
| Local network | the main listener is loopback-only (other devices cannot connect) |
| Internet connection | the public address (`1.1.1.1/cdn-cgi/trace`, then `api.ipify.org`), or no internet |
| cloudflared | not installed; not running for Moon-Pie; running without a connection (port 7844 blocked, bad credentials) |
| Tailscale | not installed; not logged in; nothing served |
| DNS of each host name | no record (with the exact command or dashboard step to create it); a record that does not point to Cloudflare in a tunnel mode; an A record that is not this machine's public IP; a private address |
| Moon-Pie through each host name | `GET https://<host>/health` end to end: expired, wrong-name or self-signed certificates; refused or timed-out connections (port forwarding, firewall, CGNAT); Cloudflare 530/1033 (tunnel down); 502/503/504 (wrong service in the ingress); another service answering |

A real run on a fresh install in LAN mode (test port 7720):

```
$ installer/bin/moonpie-setup network --check --home ~/moonpie-data
On this machine     http://127.0.0.1:7720
Desktop app         http://127.0.0.1:7720/downloads

Only this machine can connect. For other devices at home: moonpie-setup network → "my local network".
From elsewhere: moonpie-setup network → Cloudflare Tunnel, Tailscale or your own proxy.

 ok   Moon-Pie on this machine: http://127.0.0.1:7720/health answers.
WARN  Local network: The server listens on 127.0.0.1 only: other devices cannot reach it directly.
      → To use it from other computers at home, run `moonpie-setup network` and choose "my local network" (listen on 0.0.0.0), then allow the port in the firewall.

1 warning(s). First: Local network: The server listens on 127.0.0.1 only: other devices cannot reach it directly. To use it from other computers at home, run `moonpie-setup network` and choose "my local network" (listen on 0.0.0.0), then allow the port in the firewall.
```

**The model's explanation.** With `--explain`, and a running server with a default model and an API key in
`MOONPIE_API_KEY`, the failed checks are also sent to your own model (on this machine, through `/v1/chat/completions`)
to be explained in plain words. It is optional: the rules above already say what to do, and nothing leaves the
machine for it.

## Where things are

| | |
|---|---|
| `settings.network.mode`, `.public_urls` | what the checks test (Settings → Network) |
| `settings.tunnel.enabled`, `.binary`, `.config_file`, `.metrics_port` | the tunnel Moon-Pie supervises |
| `<MOONPIE_HOME>/cloudflared/config.yml`, `<id>.json` | a locally managed tunnel |
| `<MOONPIE_HOME>/secrets/tunnel-token` | a token-run tunnel |
| `<MOONPIE_HOME>/install/proxy/` | generated Caddy and nginx configs |
| `<MOONPIE_HOME>/logs/cloudflared.log` | the tunnel's log |
| `~/.cloudflared/cert.pem` | your Cloudflare login (made by `cloudflared tunnel login`) |

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import * as p from '@clack/prompts';
import pc from 'picocolors';
import { ingressRoutes, isHostname, proxyDnsSteps, tailscaleCommands, type ListenerLite } from '@moonpie/shared';
import { layoutOf, saveAnswers, type Answers, type Layout } from '../answers.js';
import type { Ui } from '../apply.js';
import { answersFor } from '../commands.js';
import { run, writeFileAtomic } from '../util.js';
import { trustedProxiesFor } from '../config.js';
import { checkoutVersion, detectGithubRepo, installDesktopApps, storeGithubToken } from './desktop.js';
import {
  diagnose, ensureCloudflared, explain, lanAddresses, localAccessText, patchConfig, publicIpProbe, readConfig, reportText, setupManagedTunnel, tailscaleProbe,
  tunnelNameFor, tunnelRowsText, writeProxyFiles, type Ask,
} from './network.js';

class Cancelled extends Error {}

function must<T>(value: T | symbol): T {
  if (p.isCancel(value)) throw new Cancelled('cancelled');
  return value as T;
}

/** The prompts of steps/network.ts on a terminal. */
export const terminalAsk: Ask = {
  text: async (message, initial, validate) => (must(await p.text({ message, placeholder: initial, defaultValue: initial, validate: validate ? (value) => validate(value || initial) : undefined })) || initial).trim(),
  select: async (message, options, initial) => must(await p.select({ message, options: options as never, initialValue: initial })),
  confirm: async (message, initial) => must(await p.confirm({ message, initialValue: initial })),
  password: async (message) => must(await p.password({ message })) ?? '',
  note: (text, title) => p.note(text, title),
  info: (text) => p.log.info(text),
  warn: (text) => p.log.warn(text),
};

function listenersOf(layout: Layout): ListenerLite[] {
  return readConfig(layout).listeners ?? [{ name: 'main', host: '127.0.0.1', port: 7700, profile: 'full' }];
}

const mainPort = (listeners: ListenerLite[]): number => (listeners.find((listener) => listener.profile === 'full') ?? listeners[0])?.port ?? 7700;

async function serverUp(listeners: ListenerLite[]): Promise<boolean> {
  return fetch(`http://127.0.0.1:${mainPort(listeners)}/health`, { signal: AbortSignal.timeout(2500) }).then((res) => res.ok, () => false);
}

/** How the person restarts the server so new listeners or a new tunnel take effect. Asked, never done silently. */
async function offerRestart(answers: Answers, ask: Ask, why: string): Promise<void> {
  const command = answers.service.mode === 'system' ? ['sudo', 'systemctl', 'restart', 'moonpie-server'] : answers.service.mode === 'user' ? ['systemctl', '--user', 'restart', 'moonpie-server'] : null;
  if (!command) return ask.info(`${why}: restart the server (stop it and run moonpie-server start again).`);
  if (await ask.confirm(`${why}. Restart the server now (${command.join(' ')})?`, true)) {
    const done = await run(command[0]!, command.slice(1), { timeoutMs: 180_000 });
    if (done.ok) ask.info('restarted');
    else ask.warn(`${command.join(' ')} failed: ${(done.stderr || done.stdout).trim()}. Restart it yourself.`);
  } else ask.info(`Later: ${command.join(' ')}`);
}

export interface NetworkCommandOptions {
  check: boolean;
  json: boolean;
  interactive: boolean;
  explain: boolean;
}

/** `moonpie-setup network`: the LAN addresses, a guided way to the internet, then the checks. `--check`: checks only. */
export async function networkCommand(home: string, repo: string, options: NetworkCommandOptions, out: (line: string) => void): Promise<number> {
  const answers = answersFor(home, repo);
  const layout = layoutOf(answers, repo);
  if (!existsSync(layout.config)) {
    out(`${layout.config} does not exist: install first (moonpie-setup).`);
    return 1;
  }
  if (options.check || !options.interactive) {
    const report = await diagnose(layout);
    if (options.json) out(JSON.stringify(report, null, 2));
    else {
      out(await localAccessText(listenersOf(layout)));
      out('');
      out(reportText(report));
      if (options.explain) {
        const words = await explain(report, `http://127.0.0.1:${mainPort(listenersOf(layout))}`);
        if (words) out(`\nIn other words (the local model):\n${words}`);
      }
    }
    return report.ok ? 0 : 1;
  }
  try {
    p.intro(`${pc.bgMagenta(pc.black(' Moon-Pie '))} network`);
    await guidedNetwork(answers, layout, terminalAsk);
    const spinner = p.spinner();
    spinner.start('Checking DNS, TLS and Moon-Pie through every address');
    const report = await diagnose(layout);
    spinner.stop('Checked');
    p.note(reportText(report), report.ok ? 'All good' : 'What the checks found');
    if (options.explain || !report.ok) {
      const words = await explain(report, `http://127.0.0.1:${mainPort(listenersOf(layout))}`);
      if (words) p.note(words, 'In other words (the local model)');
    }
    p.outro(report.ok ? pc.green('Done. Run `moonpie-setup network --check` any time; Settings → Network shows the same live.') : pc.yellow('Fix the points above, then run `moonpie-setup network --check`.'));
    return report.ok ? 0 : 1;
  } catch (error) {
    if (error instanceof Cancelled) {
      p.cancel('Cancelled.');
      return 130;
    }
    throw error;
  }
}

/** The interactive part, shared by the command and the end of the wizard. */
export async function guidedNetwork(answers: Answers, layout: Layout, ask: Ask, preset?: Answers['network']['public']['mode']): Promise<void> {
  let listeners = listenersOf(layout);
  ask.note(await localAccessText(listeners), 'Reach Moon-Pie now');
  const port = mainPort(listeners);
  const main = listeners.find((listener) => listener.profile === 'full') ?? listeners[0];
  const action =
    preset ??
    (await ask.select<'keep' | 'lan' | Answers['network']['public']['mode']>(
      'What would you like to do?',
      [
        { value: 'keep', label: 'Nothing: just check how it is reachable' },
        ...(main && main.host.startsWith('127.') ? [{ value: 'lan' as const, label: 'Open it to my local network (listen on 0.0.0.0)', hint: 'other computers and phones at home' }] : []),
        { value: 'cloudflare-managed', label: 'Cloudflare Tunnel, set up for me', hint: 'a domain on Cloudflare; you log in once in a browser' },
        { value: 'cloudflare', label: 'Cloudflare Tunnel with a token from the dashboard' },
        { value: 'tailscale', label: 'Tailscale (serve or funnel)' },
        { value: 'reverse-proxy', label: 'My own reverse proxy (Caddy or nginx, Let\'s Encrypt)' },
        { value: 'none', label: 'Stop publishing it (local only)' },
      ],
      'keep',
    ));
  const saveMode = (mode: Answers['network']['public']['mode'], hostname?: string): void => {
    answers.network.public.mode = mode;
    if (hostname) answers.network.public.hostname = hostname;
    saveAnswers(layout.answers, answers);
  };
  if (action === 'keep') return;
  if (action === 'lan') {
    patchConfig(layout, { listeners: listeners.map((listener) => (listener === main ? { ...listener, host: '0.0.0.0' } : listener)) });
    answers.network.bind = 'lan';
    saveAnswers(layout.answers, answers);
    listeners = listenersOf(layout);
    ask.note(await localAccessText(listeners), 'After a restart');
    return offerRestart(answers, ask, 'Listeners change only with a restart');
  }
  if (action === 'none') {
    patchConfig(layout, { settings: { tunnel: { enabled: false }, network: { mode: 'local', public_urls: [] } } });
    saveMode('none');
    return offerRestart(answers, ask, 'The tunnel stops with a restart');
  }
  if (action === 'tailscale') {
    const ts = await tailscaleProbe();
    if (!ts.installed) return ask.warn('Tailscale is not installed. Install it (https://tailscale.com/download/linux), run `sudo tailscale up`, then run this again.');
    if (!ts.running) return ask.warn('This machine is not logged in to a tailnet. Run `sudo tailscale up`, open the link, then run this again.');
    const funnel = await ask.confirm('Also make it public on the internet with Tailscale Funnel? (No: your own devices on the tailnet only.)', false);
    const commands = tailscaleCommands(port, funnel);
    if (await ask.confirm(`Run ${commands[0]} now? (uses sudo)`, true)) {
      const [cmd, ...args] = commands[0]!.split(' ');
      const done = await run(cmd!, args, { timeoutMs: 60_000 });
      if (!done.ok) ask.warn(`${commands[0]} failed: ${(done.stderr || done.stdout).trim()}. HTTPS certificates must be on for the tailnet (admin console → DNS), and Funnel allowed in its policy.`);
    } else ask.info(`Run it yourself: ${commands.join(' && ')}`);
    const url = ts.dns_name ? `https://${ts.dns_name}` : null;
    patchConfig(layout, { settings: { network: { mode: 'tailscale', trusted_proxies: trustedProxiesFor('tailscale'), public_urls: url ? [url] : [] } } });
    saveMode('tailscale', ts.dns_name ?? undefined);
    return;
  }
  const hostname = await ask.text('Public host name (a domain you control)', answers.network.public.hostname && !answers.network.public.hostname.endsWith('.ts.net') ? answers.network.public.hostname : 'ai.example.com', (value) => (isHostname(value) ? undefined : 'a host name such as ai.example.com'));
  const studios: Record<string, string> = {};
  for (const listener of listeners.filter((item) => item.profile.startsWith('studio:'))) {
    const kind = listener.profile.slice('studio:'.length);
    if (action !== 'cloudflare-managed') continue;
    const host = await ask.text(`Host name for the ${kind} studio (empty = none)`, answers.network.public.studio_hostnames[kind] ?? ' ');
    if (host.trim() && isHostname(host.trim())) studios[kind] = host.trim();
  }
  const routes = ingressRoutes(hostname, listeners, { studios });
  const publicUrls = [hostname, ...Object.values(studios)].map((host) => `https://${host}`);
  if (action === 'cloudflare') {
    ask.note(tunnelRowsText(routes), 'Cloudflare Tunnel (token)');
    const token = await ask.password('Tunnel token (stored only in secrets/tunnel-token; Enter keeps the current one)');
    if (token) writeFileAtomic(join(layout.secrets, 'tunnel-token'), `${token}\n`, 0o600);
    const binary = await ensureCloudflared(layout, ask.info, { download: await ask.confirm('Download cloudflared into the data directory if it is not installed?', true) });
    patchConfig(layout, { settings: { tunnel: { enabled: true, config_file: null, ...(binary ? { binary } : {}) }, network: { mode: 'cloudflare-token', public_urls: publicUrls } } });
    saveMode('cloudflare', hostname);
    return offerRestart(answers, ask, 'The tunnel starts with the server');
  }
  if (action === 'cloudflare-managed') {
    const binary = await ensureCloudflared(layout, ask.info, { download: await ask.confirm('Download cloudflared into the data directory if it is not installed?', true) });
    if (!binary) return ask.warn('cloudflared is not available for this machine. Install it from https://pkg.cloudflare.com/ and run this again.');
    const result = await setupManagedTunnel({ layout, cloudflared: binary, hostnames: [hostname, ...Object.values(studios)], routes, tunnelName: tunnelNameFor(hostname), say: ask.info });
    for (const problem of result.problems) ask.warn(problem);
    patchConfig(layout, { settings: { tunnel: { enabled: true, binary, config_file: result.configFile }, network: { mode: 'cloudflare', public_urls: publicUrls } } });
    answers.network.public.studio_hostnames = studios;
    answers.network.public.cloudflared = binary;
    saveMode('cloudflare-managed', hostname);
    return offerRestart(answers, ask, 'Moon-Pie starts the tunnel with the server');
  }
  // reverse-proxy
  const email = await ask.text('Email for Let\'s Encrypt expiry notices (empty = none)', ' ');
  const files = writeProxyFiles(layout, hostname, port, email.trim() || undefined);
  const publicIp = await publicIpProbe();
  ask.note(
    `${proxyDnsSteps(hostname, publicIp, lanAddresses()[0] ?? null).map((line) => `- ${line}`).join('\n')}\n\nCaddy (simplest; renews certificates by itself):\n    sudo apt install caddy\n    sudo cp ${files.caddy} /etc/caddy/Caddyfile && sudo systemctl reload caddy\n\nnginx + certbot:\n    sudo apt install nginx certbot\n    sudo cp ${files.nginx} /etc/nginx/sites-available/moonpie (see the comments at its top)\n\nKeep Moon-Pie on 127.0.0.1: the proxy runs on this machine.`,
    'Your own reverse proxy',
  );
  patchConfig(layout, { settings: { network: { mode: 'reverse-proxy', trusted_proxies: trustedProxiesFor('reverse-proxy'), public_urls: publicUrls } } });
  saveMode('reverse-proxy', hostname);
}

/** After an install: carry out what the wizard chose for the internet (it needs the browser login, so only on a terminal). */
export async function afterInstallNetwork(answers: Answers, repo: string, interactive: boolean, ui: Ui): Promise<void> {
  const layout = layoutOf(answers, repo);
  const mode = answers.network.public.mode;
  if (mode === 'cloudflare-managed') {
    if (!interactive && !existsSync(join(process.env.HOME ?? '', '.cloudflared', 'cert.pem'))) return ui.warn('The Cloudflare tunnel needs a browser login once: run `moonpie-setup network` on a terminal.');
    await guidedNetwork(answers, layout, terminalAsk, 'cloudflare-managed');
  } else if (mode === 'reverse-proxy' && answers.network.public.hostname) {
    const files = writeProxyFiles(layout, answers.network.public.hostname, mainPort(listenersOf(layout)));
    ui.info(`proxy configs: ${files.caddy}, ${files.nginx} (moonpie-setup network explains DNS and port forwarding)`);
  }
}

/** `moonpie-setup update-desktop` (also run by `upgrade`): fetch or build the installers again for this version. */
export async function updateDesktop(home: string, repo: string, ui: Ui, options: { dryRun: boolean; interactive: boolean; source?: string }): Promise<string[]> {
  const answers = answersFor(home, repo);
  if (options.source) answers.desktop.source = options.source as Answers['desktop']['source'];
  if (answers.desktop.source === 'skip') answers.desktop.source = 'release';
  const layout = layoutOf(answers, repo);
  ui.step(`Desktop app ${checkoutVersion(layout.repo)} (${answers.desktop.repo ?? (await detectGithubRepo(layout.repo)) ?? 'no GitHub remote'})`);
  const result = await installDesktopApps(answers, layout, ui, {
    dryRun: options.dryRun,
    ...(options.interactive
      ? {
          askToken: async () => {
            const token = must(await p.password({ message: 'GitHub token with read access to the repository (stored only in secrets/github-token; Enter to skip)' })) ?? '';
            if (token) storeGithubToken(layout, token);
            return token || null;
          },
        }
      : {}),
  });
  if (!options.dryRun && (result.source === 'release' || result.source === 'build')) {
    // Make sure the server publishes the folder (an install made before this step existed has no downloads_dir).
    const config = readConfig(layout) as { web?: { downloads_dir?: string | null } };
    if ((config as { web?: { downloads_dir?: string | null } }).web?.downloads_dir !== result.dir) {
      patchConfig(layout, { web: { downloads_dir: result.dir } });
      ui.info('web.downloads_dir set; the web section changes with a restart of the server');
    }
  }
  return result.problems;
}

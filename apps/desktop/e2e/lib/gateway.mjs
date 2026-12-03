// A private Moon-Pie server for the tests: its own data folder, a port in 7780-7789, the local llama-server
// registered as an `external` model under both product model ids, and API keys made with the server CLI.
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { desktopDir } from './launch.mjs';

const repo = resolve(desktopDir, '../..');
const bin = resolve(repo, 'apps/server/bin/moonpie-server');
export const UPSTREAM = process.env.MOONPIE_E2E_UPSTREAM ?? 'http://127.0.0.1:18500';

export async function startGateway(home, port, upstream = UPSTREAM) {
  rmSync(home, { recursive: true, force: true });
  mkdirSync(home, { recursive: true });
  writeFileSync(
    resolve(home, 'config.json'),
    JSON.stringify({
      listeners: [{ name: 'main', host: '127.0.0.1', port, profile: 'full' }],
      models: {
        default_llm: 'qwen3.8-27b',
        llm: [
          { id: 'qwen3.8-27b', type: 'external', url: upstream, slots: 3, upstream_model: 'moonpie-dev' },
          { id: 'qwen3.8-27b-uncensored', type: 'external', url: upstream, slots: 1, upstream_model: 'moonpie-dev' },
        ],
      },
    }),
  );
  const env = { ...process.env, MOONPIE_HOME: home, MOONPIE_OWNER_PASSWORD: 'desktop-e2e-owner-password' };
  const cli = (args) => execFileSync(bin, args, { env, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
  cli(['create-owner', '--username', 'owner']);
  const keys = {
    full: cli(['create-key', '--name', 'e2e-full', '--scopes', 'llm,agents,projects,monitor:read,keys:manage']),
    plain: cli(['create-key', '--name', 'e2e-plain', '--scopes', 'llm']),
    admin: cli(['create-key', '--name', 'e2e-admin', '--scopes', 'admin']),
  };
  const child = spawn(bin, ['start', '--log', 'file'], { env, stdio: 'ignore', detached: false });
  const url = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 20_000;
  for (;;) {
    try {
      if ((await fetch(`${url}/health`)).ok) break;
    } catch {
      /* not up yet */
    }
    if (child.exitCode !== null) throw new Error(`gateway exited with ${child.exitCode}`);
    if (Date.now() > deadline) throw new Error('gateway did not start');
    await new Promise((r) => setTimeout(r, 200));
  }
  return { url, keys, pid: child.pid, stop: () => child.kill('SIGTERM') };
}

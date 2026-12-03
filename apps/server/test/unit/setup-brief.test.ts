/**
 * The AI setup brief (`moonpie-server setup-brief`, `GET /api/system/setup-brief`): the checklist rules on hand-made
 * facts, the ingress parser against the config Moon-Pie itself writes, and the redaction: an install seeded with
 * secrets in every place one could hide (config values, URLs, secret files, the database, the tunnel config) must
 * produce a brief that contains none of them.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cloudflaredConfig, ingressRoutes } from '@moonpie/shared';
import { openCore } from '../../src/app.js';
import { buildSetupBrief, gatherSetupFacts, guardKnownSecrets, originOnly, parseIngress, scrubText, setupChecklist, type SetupFacts } from '../../src/admin/setup-brief.js';
import type { DoctorReport } from '../../src/doctor.js';

/** Every seeded secret contains this marker; the brief must contain it nowhere. */
const MARK = 'SEKRIT';

function facts(over: Partial<SetupFacts> = {}): SetupFacts {
  return {
    generated_at: '2026-01-01T00:00:00.000Z',
    version: '0.1.0',
    node: 'v22.5.0',
    home: '~/moonpie-data',
    config: { found: true, valid: true, error: null },
    listeners: [{ name: 'main', host: '127.0.0.1', port: 7700, profile: 'full', answering: true, serves_ui: null, api_v1_alias: true }],
    hosts: [],
    network: { mode: 'local', public_urls: [] },
    tunnel: { enabled: false, binary_found: false, kind: 'none', config_file_exists: null, ingress: null, connections: null, running: null },
    cors_origins: [],
    trusted_proxies: ['tunnel'],
    cookie_secure: 'auto',
    downloads: { dir_set: true, dir_exists: true, installers: 4, feed: true },
    mail: { enabled: false, host_set: false, password_set: false, base_url: null },
    channels: { public_base_url: null, connectors: [] },
    owner: { exists: true, totp: false, must_change_password: false, recovery_email: true },
    users: { owner: 1, operator: 0, viewer: 0 },
    keys: { enabled: 1, admin: 0, unrestricted: 1 },
    setup_complete: true,
    doctor: { exit_code: 0, ok: 10, warn: [], fail: [] },
    ...over,
  };
}

const REFERENCE_LISTENERS = [
  { name: 'main', host: '127.0.0.1', port: 7700, profile: 'full', answering: true, serves_ui: null, api_v1_alias: true },
  { name: 'api', host: '127.0.0.1', port: 7701, profile: 'public-api', answering: true, serves_ui: false, api_v1_alias: null },
];

const status = (list: ReturnType<typeof setupChecklist>, id: string) => list.find((item) => item.id === id)?.status;

describe('setup brief: the checklist', () => {
  it('warns when a reverse proxy is not a trusted proxy, and not for the tunnel', () => {
    expect(status(setupChecklist(facts({ network: { mode: 'reverse-proxy', public_urls: [] } })), 'trusted-proxies')).toBe('warn');
    expect(status(setupChecklist(facts({ network: { mode: 'tailscale', public_urls: [] }, trusted_proxies: ['tunnel', '127.0.0.1'] })), 'trusted-proxies')).toBe('ok');
    expect(status(setupChecklist(facts({ network: { mode: 'cloudflare', public_urls: [] } })), 'trusted-proxies')).toBeUndefined();
  });

  it('a fresh LAN install: the next step is to ask the human which way online', () => {
    const brief = buildSetupBrief(facts());
    expect(status(brief.checklist, 'server')).toBe('ok');
    expect(status(brief.checklist, 'owner-2fa')).toBe('warn');
    expect(status(brief.checklist, 'tunnel')).toBe('n/a');
    expect(brief.next_step?.id).toBe('goal');
    expect(brief.next_step?.ask_human).toBe(true);
    expect(brief.markdown).toContain('# Moon-Pie: AI setup brief');
    expect(brief.markdown).toContain('✘ **Way online chosen**');
    expect(brief.markdown).toContain('docs/AI-SETUP-BRIEF.md');
    expect(brief.markdown).toContain('## Next recommended step');
  });

  it('the reference setup (tunnel, ^/v1 to public-api, the rest to full, 2FA on) has nothing left to do', () => {
    const yaml = cloudflaredConfig({ tunnel: 'id', credentialsFile: '/x/id.json', routes: ingressRoutes('ai.example.com', REFERENCE_LISTENERS) });
    const brief = buildSetupBrief(facts({
      listeners: REFERENCE_LISTENERS,
      network: { mode: 'cloudflare', public_urls: ['https://ai.example.com'] },
      tunnel: { enabled: true, binary_found: true, kind: 'config_file', config_file_exists: true, ingress: parseIngress(yaml), connections: 4, running: true },
      owner: { exists: true, totp: true, must_change_password: false, recovery_email: true },
    }));
    const open = brief.checklist.filter((item) => item.status === 'todo' || item.status === 'warn');
    expect(open).toEqual([]);
    expect(brief.next_step).toBeNull();
    expect(status(brief.checklist, 'routing')).toBe('ok');
  });

  it('online without two-factor, with the UI on the API listener, misordered routes and a missing API listener', () => {
    const online = { network: { mode: 'cloudflare' as const, public_urls: ['https://ai.example.com'] } };
    expect(status(setupChecklist(facts(online)), 'owner-2fa')).toBe('todo');
    expect(status(setupChecklist(facts(online)), 'public-api')).toBe('warn');
    const uiLeak = setupChecklist(facts({ ...online, listeners: [REFERENCE_LISTENERS[0]!, { ...REFERENCE_LISTENERS[1]!, serves_ui: true }] }));
    expect(status(uiLeak, 'public-api')).toBe('todo');
    const misordered = setupChecklist(facts({
      ...online,
      listeners: REFERENCE_LISTENERS,
      tunnel: { enabled: true, binary_found: true, kind: 'config_file', config_file_exists: true, connections: 2, running: true, ingress: [
        { hostname: 'ai.example.com', path: null, service: 'http://127.0.0.1:7700' },
        { hostname: 'ai.example.com', path: '^/v1(/.*)?$', service: 'http://127.0.0.1:7701' },
        { hostname: null, path: null, service: 'http_status:404' },
      ] },
    }));
    expect(misordered.find((item) => item.id === 'routing')?.detail).toContain('comes after the catch-all');
  });

  it('a tunnel set up by hand while the mode still says local is judged as the tunnel it is', () => {
    const list = setupChecklist(facts({
      listeners: REFERENCE_LISTENERS,
      tunnel: { enabled: true, binary_found: true, kind: 'token', config_file_exists: null, connections: 4, running: true, ingress: [
        { hostname: 'ai.example.com', path: '^/v1(/.*)?$', service: 'http://127.0.0.1:7701' },
        { hostname: 'ai.example.com', path: null, service: 'http://127.0.0.1:7700' },
        { hostname: 'images.example.com', path: null, service: 'http://127.0.0.1:9181' },
        { hostname: null, path: null, service: 'http_status:404' },
      ] },
    }));
    expect(status(list, 'goal')).toBe('warn');
    expect(status(list, 'routing')).toBe('ok');
    expect(list.find((item) => item.id === 'public-url')?.fix).toContain('https://ai.example.com, https://images.example.com');
  });

  it('a token tunnel that is missing asks the human (the token is never typed into chat)', () => {
    const list = setupChecklist(facts({ network: { mode: 'cloudflare-token', public_urls: ['https://ai.example.com'] }, tunnel: { enabled: false, binary_found: false, kind: 'none', config_file_exists: null, ingress: null, connections: null, running: false } }));
    const tunnel = list.find((item) => item.id === 'tunnel')!;
    expect(tunnel.status).toBe('todo');
    expect(tunnel.ask_human).toBe(true);
    expect(tunnel.fix).toContain('never in chat');
  });

  it('Telegram in webhook mode needs an https channels.public_base_url; the other bots need nothing', () => {
    expect(status(setupChecklist(facts({ channels: { public_base_url: null, connectors: [{ platform: 'discord', enabled: true, webhook: false }] } })), 'bots')).toBe('ok');
    expect(status(setupChecklist(facts({ channels: { public_base_url: null, connectors: [{ platform: 'telegram', enabled: true, webhook: true }] } })), 'bots')).toBe('todo');
  });
});

describe('setup brief: parsing and scrubbing', () => {
  it('reads back the ingress Moon-Pie writes, and keeps only host name, path and a loopback service', () => {
    const yaml = cloudflaredConfig({ tunnel: 'id', credentialsFile: '/x/id.json', routes: ingressRoutes('ai.example.com', REFERENCE_LISTENERS) });
    expect(parseIngress(yaml)).toEqual([
      { hostname: 'ai.example.com', path: '^/v1(/.*)?$', service: 'http://127.0.0.1:7701' },
      { hostname: 'ai.example.com', path: null, service: 'http://127.0.0.1:7700' },
      { hostname: null, path: null, service: 'http_status:404' },
    ]);
    expect(parseIngress(`ingress:\n  - hostname: x.example.com\n    service: https://user:${MARK}@remote.example.net/\n`)).toEqual([{ hostname: 'x.example.com', path: null, service: '(another service)' }]);
  });

  it('keeps only the origin of a URL and scrubs free text', () => {
    expect(originOnly(`https://user:${MARK}@ai.example.com/path?token=${MARK}#${MARK}`)).toBe('https://ai.example.com');
    expect(originOnly('ftp://example.com')).toBeNull();
    const text = scrubText(`model x (external https://u:${MARK}pw@llm.example.com/v1?api_key=${MARK}) token=${MARK}abc Bearer: ${MARK} mp_${MARK}0123456789abcdef0123456789`);
    expect(text).not.toContain(MARK);
    expect(text).toContain('https://llm.example.com/v1');
  });
});

describe('setup brief: a live install seeded with secrets', () => {
  const homes: string[] = [];
  afterEach(() => {
    for (const dir of homes.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('contains none of them, whatever it is asked for', async () => {
    const home = mkdtempSync(join(tmpdir(), 'moonpie-brief-'));
    homes.push(home);
    const tunnelDir = join(home, 'cloudflared');
    mkdirSync(tunnelDir, { recursive: true });
    const tunnelYaml = join(tunnelDir, 'config.yml');
    writeFileSync(join(tunnelDir, 'tid.json'), JSON.stringify({ AccountTag: `acct-${MARK}`, TunnelSecret: `tsecret-${MARK}`, TunnelID: 'tid' }));
    writeFileSync(tunnelYaml, `# token: tok-${MARK}\ntunnel: tid-${MARK}\ncredentials-file: ${join(tunnelDir, 'tid.json')}\ningress:\n  - hostname: ai.example.com\n    path: "^/v1(/.*)?$"\n    service: http://127.0.0.1:7701\n  - hostname: ai.example.com\n    service: http://127.0.0.1:7700\n  - hostname: leak.example.com\n    service: https://admin:${MARK}@10.0.0.5:8443/?k=${MARK}\n  - service: http_status:404\n`);
    writeFileSync(join(home, 'config.json'), JSON.stringify({
      listeners: [
        { name: 'main', host: '127.0.0.1', port: 7700, profile: 'full' },
        { name: 'api', host: '127.0.0.1', port: 7701, profile: 'public-api' },
      ],
      hosts: { 'api.example.com': 'public-api', [`${MARK}-not-a-host!`]: 'public-api' },
      models: { llm: [{ id: 'up', type: 'external', url: `https://user:${MARK}@llm.example.com/v1?api_key=${MARK}`, api_key_secret: 'upstream-key' }] },
      channels: { public_base_url: `https://bot:${MARK}@ai.example.com/?secret=${MARK}` },
      settings: {
        network: { mode: 'cloudflare', public_urls: [`https://u:${MARK}@ai.example.com/?token=${MARK}`] },
        tunnel: { enabled: true, config_file: tunnelYaml, binary: '/nonexistent/cloudflared' },
        cors: { origins: [`https://app.example.com/?key=${MARK}`, '*'] },
        mail: { enabled: true, host: `smtp-${MARK}.example.com`, username: `mailuser-${MARK}`, from: `Moon <from-${MARK}@example.com>`, base_url: `https://ai.example.com/?t=${MARK}` },
      },
    }));

    // The database: an owner with a TOTP secret, an admin key, a chat connector with tokens.
    const core = openCore(home);
    await core.users.create('owner', `password-${MARK}-long`, 'owner');
    core.db.exec(`UPDATE users SET totp_secret = 'totp-${MARK}', totp_enabled = 1, email = 'owner-${MARK}@example.com'`);
    const { key } = core.keys.create({ name: `key-${MARK}`, scopes: ['admin'], note: `note-${MARK}` } as never, 'system');
    core.db.exec(`CREATE TABLE IF NOT EXISTS channel_connectors (id TEXT PRIMARY KEY, platform TEXT NOT NULL, name TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, owner_only INTEGER NOT NULL DEFAULT 1, options TEXT NOT NULL DEFAULT '{}', allow TEXT NOT NULL DEFAULT '{}', token_sealed TEXT, app_token_sealed TEXT, webhook_secret_sealed TEXT, bot TEXT, state TEXT NOT NULL DEFAULT '{}', created_by TEXT, created_at REAL NOT NULL, updated_at REAL NOT NULL)`);
    core.db.exec(`INSERT INTO channel_connectors (id, platform, name, options, token_sealed, webhook_secret_sealed, bot, created_at, updated_at) VALUES ('c1', 'telegram', 'bot-${MARK}', '{"mode":"webhook","api_base":"https://x:${MARK}@api.example.com"}', 'tok-${MARK}', 'wh-${MARK}', '{"username":"bot_${MARK}"}', 0, 0)`);
    core.setup.complete();
    core.db.close();

    // Plain secret files: whatever the allow-list misses, the guard must catch.
    writeFileSync(join(home, 'secrets', 'tunnel-token'), `eyJ${MARK}tunneltokenvalue0123456789`);
    writeFileSync(join(home, 'secrets', 'smtp-password'), `smtp-${MARK}-password`);
    writeFileSync(join(home, 'secrets', 'upstream-key'), `upstream-${MARK}-bearer`);

    // A doctor whose free text carries secrets (an external model URL with credentials, a token in a message).
    const doctor: DoctorReport = { home, initialised: true, exitCode: 1, findings: [
      { level: 'warn', what: `model up (external https://user:${MARK}@llm.example.com/v1?api_key=${MARK})`, detail: 'not answering /health' },
      { level: 'fail', what: 'tunnel token', detail: `secrets/tunnel-token holds eyJ${MARK}tunneltokenvalue0123456789` },
    ] };

    const gathered = await gatherSetupFacts({ home, version: '0.1.0', probe: false, doctor });
    const real = await gatherSetupFacts({ home, version: '0.1.0', probe: false });
    for (const one of [gathered, real]) {
      for (const full of [false, true]) {
        const brief = buildSetupBrief(one, { guide: full ? '# guide' : null });
        // The allow-list alone keeps them out: the guard (defence in depth) is not needed for this.
        const everything = JSON.stringify(brief) + JSON.stringify(one);
        expect(everything).not.toContain(MARK);
        expect(everything).not.toContain(key);
        expect(everything).not.toContain(key.slice(0, 12));
      }
    }
    // The guard blanks the content of a secret file wherever it would appear.
    expect(guardKnownSecrets(`x smtp-${MARK}-password y upstream-${MARK}-bearer`, home)).toBe('x [redacted] y [redacted]');
    // ...and the brief still says what is useful.
    const brief = buildSetupBrief(gathered);
    expect(brief.markdown).toContain('https://ai.example.com');
    expect(brief.markdown).toContain('api.example.com → public-api');
    expect(brief.markdown).toContain('| ai.example.com | `^/v1(/.*)?$` | http://127.0.0.1:7701 |');
    expect(brief.markdown).toContain('(another service)');
    expect(gathered.owner).toEqual({ exists: true, totp: true, must_change_password: false, recovery_email: true });
    expect(gathered.keys).toMatchObject({ enabled: 1, admin: 1 });
    expect(gathered.channels.connectors).toEqual([{ platform: 'telegram', enabled: true, webhook: true }]);
    expect(gathered.tunnel.kind).toBe('config_file');
    expect(status(brief.checklist, 'keys')).toBe('warn');
    expect(status(brief.checklist, 'cors')).toBe('warn');
  });
});

/**
 * Mock admin routes, route for route as `apps/server/src/admin/system-routes.ts`: settings (validated with the real
 * `ConfigSchema`, so a bad PATCH fails exactly as on the server), the LLM model registry, LLM replicas, services,
 * the tunnel, the audit log, system info, backup / restore and the published desktop downloads.
 */
import { z } from 'zod';
import { ConfigSchema, LlmModelSchema, RESTART_COMMANDS, RESTART_EXIT_CODE, RESTART_REQUIRED_SECTIONS, WatchdogConfigSchema, applyMergePatch } from '../types';
import type {
  AuditEntry, Config, DownloadArtifact, DownloadsResponse, LlmModel, LlmStatus, ReplicaSnapshot, ServiceStatus, SettingsResponse, SettingsSchemaResponse,
  NetworkReport, RestartPreview, SystemInfo, TunnelRoutes, TunnelStatus, UpdateCheck, UpdateRun,
} from '../types';
import { validate as validateAgainst, type SchemaNode } from '../../pages/settings/schema';
import { makeRng } from './rng';
import { N, binary, err, json, noContent } from './router';
import type { MockFlags, Router } from './router';
import { authMock, parseBody, worldSeconds } from './routes-auth';
import { registerModelDownloads } from './routes-downloads';
import { MOCK_DRAFT, registerLibrary } from './routes-library';
import { mergePreload, preloadStore } from './routes-preload';
import { mergeThermal, thermalStore } from './routes-thermal';
import { bandwidthMock, mergeWatchdog, watchdogStore } from './routes-watchdog';
import { backupsStore } from './routes-backups';
import SECTION_SCHEMAS from './section-schemas.json';
import { mockState, recordAudit, resetAudit, seedAudit } from './state';

const HOME = '/home/moonpie/moonpie-data';
const VERSION = '0.1.0';
const LLM_DEFAULT = 'qwen3.8-27b';
const LLM_UNCENSORED = 'qwen3.8-27b-uncensored';

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** What `PATCH /api/settings` does on the server: a JSON Merge Patch (objects merge, `null` removes the key). */
const deepMerge = (base: unknown, patch: unknown): unknown => (patch === undefined ? base : applyMergePatch(base, patch));

/** A short hash of a text (FNV-1a), the mock's settings `revision`. */
function revisionOf(text: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < text.length; i++) {
    h1 = Math.imul(h1 ^ text.charCodeAt(i), 0x01000193);
    h2 = Math.imul(h2 ^ text.charCodeAt(i), 0x811c9dc5);
  }
  return ((h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0'));
}

function hex(seed: string, len = 64): string {
  const rng = makeRng(`sha:${seed}`);
  let s = '';
  for (let i = 0; i < len; i++) s += '0123456789abcdef'[rng.int(0, 15)];
  return s;
}

function initialConfig(flags: MockFlags): Config {
  const managed = (id: string, label: string, aliases: string[], file: string, home: number, parallel: number, max: number) => ({
    id, label, aliases, type: 'llama-server' as const, gguf: `/models/llm/${file}`, mmproj: '/models/llm/Qwen3.8-27B-mmproj-f16.gguf',
    ctx_per_slot: 32768, parallel, home: [home], vram_mb: 20400, host_ram_mb: 5200, min_replicas: 1, max_replicas: max, idle_ttl_s: 900,
  });
  if (flags.empty) return ConfigSchema.parse({});
  return ConfigSchema.parse({
    listeners: [
      { name: 'main', host: '127.0.0.1', port: 7700, profile: 'full' },
      { name: 'public', host: '127.0.0.1', port: 8182, profile: 'public-api' },
      { name: 'studio-images', host: '127.0.0.1', port: 9181, profile: 'studio:images' },
      { name: 'studio-3d', host: '127.0.0.1', port: 9180, profile: 'studio:3d' },
    ],
    hosts: { 'api.moonpie.example.com': 'public-api' },
    web: { dir: '/opt/moonpie/apps/web/dist', downloads_dir: `${HOME}/downloads` },
    models: {
      llm: [
        { ...managed(LLM_DEFAULT, 'Standard', ['qwen3.8-flash-next'], 'Qwen3.8-27B-Q4_K_M.gguf', 0, 4, 3), draft: { model: MOCK_DRAFT, spec_type: 'draft-mtp' } },
        managed(LLM_UNCENSORED, 'Uncensored', ['qwen3.8-27b-obliterated'], 'Qwen3.8-27B-OBLITERATED-Q4_K_M.gguf', 3, 2, 1),
        { id: 'small', label: 'Small (external)', type: 'external', url: 'http://127.0.0.1:18500', slots: 4, upstream_model: 'moonpie-dev' },
      ],
      default_llm: LLM_DEFAULT,
    },
    pool: {
      gpus: [0, 1, 2, 3].map((index) => ({ index, vram_mb: 32768 })),
      min_residency_s: 60, max_service_s: 300, host_ram_reserve_mb: 4096, scale_in_idle_s: 120, scale_out_wait_s: 3,
      models: {
        image: { home: [2], eligible: [2, 1, 3, 0], vram_mb: 22500, idle_ttl_s: 0, priority: 90 },
        '3d': { home: [1], vram_mb: 24000, idle_ttl_s: 0 },
        sound: { home: [3], vram_mb: 9000 },
        video: { pairs: [[2, 1]], solo_after_s: 180 },
      },
      drained: [], pinned: [],
    },
    generators: { max_attempts: 2, retention: { failed_days: 7 } },
    monitor: { price_per_kwh: 0.14, prices: { currency: 'USD' } },
    agents: { sessions: { default_mode: 'ask' } },
  });
}

/**
 * The sections the server's extensions own (`pool`, `generators`, `monitor`, `agents`), with the schemas a real
 * server serves for them (`scripts/capture-settings-schema.mjs`). A change to one is checked against its schema, as
 * `ConfigStore.validate` does on the server, and answered in the same words.
 */
const SECTIONS = SECTION_SCHEMAS as unknown as Record<string, SchemaNode>;
const serverWords = (message: string): string => {
  let m = /^must be at least (.+)$/.exec(message);
  if (m) return `Too small: expected number to be >=${m[1]}`;
  m = /^must be at most (.+)$/.exec(message);
  if (m) return `Too big: expected number to be <=${m[1]}`;
  m = /^must be one of (.+)$/.exec(message);
  if (m) return `Invalid option: expected one of ${(m[1] as string).split(', ').map((v) => `"${v}"`).join('|')}`;
  if (message === 'must be a number') return 'Invalid input: expected number, received string';
  return message;
};

function configIssues(config: Config, changedFrom?: Config): string[] {
  const issues: string[] = [];
  for (const [section, schema] of Object.entries(SECTIONS)) {
    const value = (config as unknown as Record<string, unknown>)[section];
    if (changedFrom && JSON.stringify((changedFrom as unknown as Record<string, unknown>)[section]) === JSON.stringify(value)) continue;
    for (const problem of validateAgainst(schema, value, [section])) issues.push(`${problem.path}: ${serverWords(problem.message)}`);
  }
  for (const model of config.models.llm) {
    if (model.type === 'llama-server' && model.max_replicas < model.min_replicas) issues.push(`models.llm.${model.id}: max_replicas is below min_replicas`);
  }
  if (config.models.default_llm && !config.models.llm.some((model) => model.id === config.models.default_llm)) {
    issues.push(`models.default_llm: "${config.models.default_llm}" is not a model id`);
  }
  const binds = new Set<string>();
  const names = new Set<string>();
  for (const listener of config.listeners) {
    const bind = `${listener.host}:${listener.port}`;
    if (binds.has(bind)) issues.push(`listeners: ${bind} is bound twice`);
    if (names.has(listener.name)) issues.push(`listeners: the name "${listener.name}" is used twice`);
    binds.add(bind);
    names.add(listener.name);
  }
  return issues;
}

const DOWNLOAD_FILES: [name: string, size: number, platform: DownloadArtifact['platform'], arch: DownloadArtifact['arch'], format: string, variant: DownloadArtifact['variant']][] = [
  ['Moon-Pie-0.1.0-linux-x64.AppImage', 127_229_589, 'linux', 'x64', 'AppImage', null],
  ['Moon-Pie-0.1.0-linux-amd64.deb', 102_746_240, 'linux', 'x64', 'deb', null],
  ['Moon-Pie-0.1.0-win-x64-setup.exe', 104_857_600, 'windows', 'x64', 'exe', 'installer'],
  ['Moon-Pie-0.1.0-win-x64-portable.exe', 104_600_000, 'windows', 'x64', 'exe', 'portable'],
  ['Moon-Pie-0.1.0-win-arm64-setup.exe', 101_000_000, 'windows', 'arm64', 'exe', 'installer'],
  ['Moon-Pie-0.1.0-linux-arm64.AppImage', 125_000_000, 'linux', 'arm64', 'AppImage', null],
  ['Moon-Pie-0.1.0-mac-arm64.dmg', 118_000_000, 'macos', 'arm64', 'dmg', null],
  ['Moon-Pie-0.1.0-mac-x64.dmg', 123_000_000, 'macos', 'x64', 'dmg', null],
];

const AUDIT_SEED: [action: string, target: string | null, detail: Record<string, unknown>, ok: boolean, who: 'owner' | 'operator' | 'anon' | 'system'][] = [
  ['auth.login', null, {}, true, 'owner'],
  ['settings.update', null, { sections: ['settings'], restart_required: [] }, true, 'owner'],
  ['key.create', 'a1b2c3d4', { name: 'laptop', scopes: ['llm', 'agents', 'projects'] }, true, 'owner'],
  ['auth.login_failed', 'owner', { reason: 'bad_password' }, false, 'anon'],
  ['pool.gpu.drain', '1', {}, true, 'owner'],
  ['pool.gpu.resume', '1', {}, true, 'owner'],
  ['auth.login', null, {}, true, 'operator'],
  ['auth.scope_denied', 'GET /api/settings', { needs: 'admin' }, false, 'operator'],
  ['pool.model.load', 'image', {}, true, 'owner'],
  ['model.upsert', LLM_DEFAULT, { type: 'llama-server' }, true, 'owner'],
  ['auth.key_rejected', 'POST /v1/chat/completions', { reason: 'unknown', key_id: null }, false, 'anon'],
  ['system.backup', null, { bytes: 1_482_112, with_master_key: false }, true, 'owner'],
  ['service.restart', 'worker-image-gpu2', {}, true, 'owner'],
  ['user.create', 'usr_viewer', { username: 'viewer', role: 'viewer' }, true, 'owner'],
  ['setup.complete', null, {}, true, 'system'],
];

export function registerAdmin(router: Router, world: unknown, flags: MockFlags): void {
  const now = (): number => worldSeconds(world);
  const startedAt = now() - 3 * 86_400 - 4_100;
  let config = initialConfig(flags);
  const pendingRestart = new Set<string>();
  authMock.lockoutThreshold = () => config.settings.auth.lockout_threshold;
  authMock.requireOwnerEmail = () => config.settings.auth.require_owner_email;
  authMock.requireTotp = () => config.settings.auth.require_totp;
  authMock.mail = () => config.settings.mail;

  // ---- audit seed ----
  resetAudit();
  if (!flags.empty) {
    const rng = makeRng('audit');
    const total = 64;
    for (let i = total; i > 0; i--) {
      const row = AUDIT_SEED[(i * 7 + rng.int(0, 2)) % AUDIT_SEED.length] as (typeof AUDIT_SEED)[number];
      const [action, target, detail, ok, who] = row;
      seedAudit({
        time: now() - i * 1700 - rng.int(0, 900),
        actor: who === 'owner' ? 'user:usr_owner' : who === 'operator' ? 'user:usr_operator' : who === 'system' ? 'system' : 'anonymous',
        actor_label: who === 'owner' ? 'owner' : who === 'operator' ? 'operator' : null,
        action, target, ip: who === 'system' ? null : who === 'anon' ? '203.0.113.57' : '192.168.1.24', ok, detail,
      });
    }
  }

  // ---- settings ----
  // `preload` and `thermal` are extension sections the core schema does not know: they live in routes-preload and
  // routes-thermal, served with the rest.
  const settingsResponse = (): SettingsResponse => {
    const full = { ...config, preload: preloadStore.config, thermal: thermalStore.config, watchdog: watchdogStore.config, backups: backupsStore.config } as typeof config;
    return { config: full, restart_required: [...pendingRestart], revision: revisionOf(JSON.stringify(full)) };
  };
  /** Merge, validate and keep; `null` when accepted, else the 400 the server would send. */
  const applyPatch = (patch: unknown): Response | null => {
    if (!isObj(patch)) return err(400, 'invalid_request', 'send a JSON object');
    const preload = 'preload' in patch ? mergePreload(deepMerge(preloadStore.config, patch['preload'])) : null;
    if (preload && !preload.ok) return err(400, 'invalid_request', `config is not valid: ${preload.issues.join('; ')}`);
    const thermal = 'thermal' in patch ? mergeThermal(deepMerge(thermalStore.config, patch['thermal'])) : null;
    if (thermal && !thermal.ok) return err(400, 'invalid_request', `config is not valid: ${thermal.issues.join('; ')}`);
    const watchdog = 'watchdog' in patch ? mergeWatchdog(deepMerge(watchdogStore.config, patch['watchdog'])) : null;
    if (watchdog && !watchdog.ok) return err(400, 'invalid_request', `config is not valid: ${watchdog.issues.join('; ')}`);
    const result = ConfigSchema.safeParse(deepMerge(config, patch));
    const issues = result.success ? configIssues(result.data, config) : result.error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`);
    if (!result.success || issues.length) return err(400, 'invalid_request', `config is not valid: ${issues.join('; ')}`);
    for (const section of RESTART_REQUIRED_SECTIONS) if (JSON.stringify(config[section]) !== JSON.stringify(result.data[section])) pendingRestart.add(section);
    config = result.data;
    if (preload?.ok) preloadStore.config = preload.config;
    if (thermal?.ok) thermalStore.config = thermal.config;
    if (watchdog?.ok) watchdogStore.config = watchdog.config;
    bandwidthMock.limitMbS = config.settings.models.download_max_mb_s;
    bandwidthMock.maxConnections = config.settings.models.download_max_connections;
    if (isObj(patch['backups'])) backupsStore.config = { ...backupsStore.config, ...(patch['backups'] as Partial<typeof backupsStore.config>) };
    return null;
  };

  /** The core's schema with the extensions' sections put in, as `ConfigStore.jsonSchema` builds it. */
  const fullSchema = (): Record<string, unknown> => {
    const schema = z.toJSONSchema(ConfigSchema, { io: 'input', unrepresentable: 'any' }) as Record<string, unknown> & { properties?: Record<string, unknown> };
    schema.properties = { ...schema.properties, ...Object.fromEntries(Object.entries(SECTIONS).map(([name, body]) => [name, { ...body, default: {} }])) };
    // `watchdog` is registered by its extension with `WatchdogConfigSchema` (apps/server/src/watchdog/index.ts).
    const { $schema: _drop, ...watchdog } = z.toJSONSchema(WatchdogConfigSchema, { io: 'input', unrepresentable: 'any' }) as Record<string, unknown>;
    schema.properties['watchdog'] = { ...watchdog, default: {} };
    return schema;
  };
  router.get('/api/settings', () => json(settingsResponse()));
  router.patch('/api/settings', (ctx) => {
    const before = [...pendingRestart];
    const expected = ctx.headers.get('if-match')?.trim().replace(/^W\//, '').replace(/^"(.*)"$/, '$1');
    if (expected && expected !== '*') {
      const current = settingsResponse();
      if (expected !== current.revision) {
        return json({ error: { code: 'conflict', message: 'The settings changed on the server since this page loaded them. Review the new values, then save again.' }, settings: current }, 409);
      }
    }
    const bad = applyPatch(ctx.body);
    if (bad) return bad;
    recordAudit('settings.update', null, { sections: Object.keys(ctx.body), restart_required: [...pendingRestart].filter((s) => !before.includes(s)) });
    return json(settingsResponse());
  });
  router.get('/api/settings/schema', () =>
    json({
      schema: fullSchema(),
      restart_required_sections: RESTART_REQUIRED_SECTIONS,
    } satisfies SettingsSchemaResponse),
  );

  // ---- LLM model registry ----
  const defaultModel = (): string | null => config.models.default_llm ?? config.models.llm.find((m) => m.enabled)?.id ?? null;
  router.get('/api/models', () => json({ models: config.models.llm, default_llm: defaultModel() }));
  router.put('/api/models/:id', (ctx) => {
    const id = ctx.params['id'] ?? '';
    const parsed = parseBody(LlmModelSchema, ctx.body);
    if (!parsed.ok) return parsed.response;
    const model: LlmModel = parsed.data;
    if (model.id !== id) return err(400, 'invalid_request', 'id: must match the id in the path');
    const bad = applyPatch({ models: { llm: [...config.models.llm.filter((entry) => entry.id !== id), model] } });
    if (bad) return bad;
    recordAudit('model.upsert', id, { type: model.type });
    return json(model);
  });
  router.delete('/api/models/:id', (ctx) => {
    const id = ctx.params['id'] ?? '';
    if (!config.models.llm.some((entry) => entry.id === id)) return err(404, 'model_not_found', `no model named ${id}`);
    applyPatch({ models: { llm: config.models.llm.filter((entry) => entry.id !== id), default_llm: config.models.default_llm === id ? null : config.models.default_llm } });
    replicas = replicas.filter((r) => r.model !== id);
    recordAudit('model.delete', id);
    return noContent();
  });
  router.post('/api/models/:id/verify', (ctx) => {
    const id = ctx.params['id'] ?? '';
    const model = config.models.llm.find((entry) => entry.id === id);
    if (!model) return err(404, 'model_not_found', `no model named ${id}`);
    const checks: { name: string; ok: boolean; detail: string }[] = [];
    if (model.type === 'llama-server') {
      const binary = model.binary ?? config.settings.llm.binary;
      checks.push({ name: 'binary', ok: true, detail: binary.includes('/') ? binary : `/usr/local/bin/${binary}` });
      const missing = !model.gguf.startsWith('/models/');
      checks.push({ name: 'gguf', ok: !missing, detail: missing ? `${model.gguf} does not exist` : `${model.gguf} (16.82 GB)` });
      if (model.mmproj) checks.push({ name: 'mmproj', ok: true, detail: `${model.mmproj} (0.86 GB)` });
    } else if (model.type === 'lora') {
      checks.push({ name: 'base', ok: config.models.llm.some((entry) => entry.id === model.base && entry.type === 'llama-server'), detail: `runs on ${model.base}` });
      for (const adapter of model.adapters) checks.push({ name: 'adapter', ok: true, detail: adapter.gguf });
    } else {
      checks.push({ name: 'upstream', ok: true, detail: `${model.url} answers /health` });
    }
    return json({ ok: checks.every((check) => check.ok), checks });
  });

  const downloads = registerModelDownloads(router, {
    config: () => config,
    now,
    empty: !!flags.empty,
    // A finished download with `register` adds the managed model, as the server does.
    register: (model) => {
      const parsed = LlmModelSchema.safeParse(model);
      if (!parsed.success) return null;
      if (applyPatch({ models: { llm: [...config.models.llm.filter((entry) => entry.id !== parsed.data.id), parsed.data] } })) return null;
      recordAudit('model.upsert', parsed.data.id, { type: parsed.data.type, via: 'download' });
      return parsed.data.id;
    },
  });
  registerLibrary(router, { config: () => config, applyPatch, now, empty: !!flags.empty, download: (id) => downloads.get(id), replicas: () => replicas });

  // ---- LLM replicas and queues ----
  const replicaOf = (model: Exclude<LlmModel, { type: 'lora' }>, gpu: number | null, startedAgoS: number): ReplicaSnapshot => ({
    id: model.type === 'external' ? `${model.id}@external` : `${model.id}@${gpu === null ? 'cpu' : `gpu${gpu}`}`,
    model: model.id, type: model.type, gpu: model.type === 'external' ? null : gpu, state: 'ready',
    capacity: model.type === 'external' ? model.slots : model.parallel, busy: 0, healthy: true,
    pid: model.type === 'external' ? null : 2100 + (gpu ?? 9) * 37, port: model.type === 'external' ? null : config.settings.llm.port_base + (gpu ?? 9),
    started_at: now() - startedAgoS, load_s: model.type === 'external' ? 0 : 41.3, last_used_at: now() - 12, restarts: 0, last_error: null,
  });
  let replicas: ReplicaSnapshot[] = config.models.llm.flatMap((model, i) => (model.type === 'lora' ? [] : [replicaOf(model, model.type === 'llama-server' ? (model.home[0] ?? null) : null, 9000 + i * 600)]));
  const first = replicas[0];
  if (first) first.busy = Math.min(2, first.capacity);
  const llmStatus = (): LlmStatus => ({
    replicas,
    queues: config.models.llm.map((model) => {
      const mine = replicas.filter((r) => r.model === model.id && r.state === 'ready');
      const capacity = mine.reduce((sum, r) => sum + r.capacity, 0);
      const running = mine.reduce((sum, r) => sum + r.busy, 0);
      return { model: model.id, waiting: 0, running, waiting_by_class: { interactive: 0, standard: 0, batch: 0 }, capacity, free_slots: capacity - running, oldest_wait_s: 0, entries: [] };
    }),
  });
  router.get('/api/llm', () => {
    for (const r of replicas) if (r.state === 'starting' && r.started_at !== null && now() - r.started_at > 4) Object.assign(r, { state: 'ready', healthy: true, load_s: 4 });
    return json(llmStatus());
  });
  router.post('/api/llm/models/:id/start', (ctx) => {
    const id = ctx.params['id'] ?? '';
    const model = config.models.llm.find((entry) => entry.id === id);
    const gpu = ctx.body['gpu'] === undefined || ctx.body['gpu'] === null ? null : N(ctx.body['gpu'], -1);
    if (gpu !== null && (!Number.isInteger(gpu) || gpu < 0)) return err(400, 'invalid_request', 'gpu: Invalid input: expected number, received string', undefined, 'gpu');
    recordAudit('llm.replica_start', id, { gpu });
    if (model && model.type === 'llama-server') {
      const fresh = { ...replicaOf(model, gpu ?? model.home[0] ?? null, 0), state: 'starting' as const, healthy: false, load_s: null, last_used_at: null };
      if (!replicas.some((r) => r.id === fresh.id)) replicas = [...replicas, fresh];
    }
    return json(llmStatus());
  });
  router.post('/api/llm/replicas/:id/stop', (ctx) => {
    const id = ctx.params['id'] ?? '';
    const target = replicas.find((r) => r.id === id);
    if (target?.type === 'external') return err(409, 'conflict', 'external models are never stopped by Moon-Pie');
    replicas = replicas.filter((r) => r.id !== id);
    recordAudit('llm.replica_stop', id);
    return json(llmStatus());
  });

  // ---- audit, system ----
  /** The filters of the audit routes, as the server reads them (`apps/server/src/auth/audit.ts`, `auditWhere`). */
  const auditMatches = (query: URLSearchParams): ((e: AuditEntry) => boolean) => {
    const action = query.get('action') ?? '';
    const who = query.get('actor') ?? '';
    const since = query.get('since') ? Number(query.get('since')) : undefined;
    const until = query.get('until') ? Number(query.get('until')) : undefined;
    const ok = query.get('ok');
    const words = (query.get('q') ?? '').trim().toLowerCase().split(/\s+/).filter(Boolean);
    return (e) =>
      (!action || e.action.startsWith(action)) && (!who || e.actor === who) && (since === undefined || e.time >= since) && (until === undefined || e.time < until) &&
      (ok === null || ok === '' || e.ok === (ok === '1')) &&
      words.every((w) => [e.action, e.target ?? '', e.actor_label ?? '', e.actor, e.ip ?? '', JSON.stringify(e.detail)].some((f) => f.toLowerCase().includes(w)));
  };
  const auditHandler = (ctx: { query: URLSearchParams }): Response => {
    const limit = Math.min(Math.max(Number(ctx.query.get('limit') ?? 100) || 100, 1), 1000);
    const before = Number(ctx.query.get('before')) || undefined;
    const match = auditMatches(ctx.query);
    const rows: AuditEntry[] = mockState.audit.filter((e) => (before === undefined || e.id < before) && match(e));
    const entries = rows.slice(0, limit);
    return json({ entries, next_before: entries.length === limit ? (entries[entries.length - 1]?.id ?? null) : null });
  };
  router.get('/api/audit/export', (ctx) => {
    const match = auditMatches(ctx.query);
    const esc = (v: string) => (/^[=+\-@]/.test(v) ? `'${v}` : v).replace(/^(.*[",\n].*)$/s, (m) => `"${m.replace(/"/g, '""')}"`);
    const lines = ['id,time,actor,actor_label,action,target,ip,outcome,detail', ...mockState.audit.filter(match).map((e) => [String(e.id), new Date(e.time * 1000).toISOString(), e.actor, e.actor_label ?? '', e.action, e.target ?? '', e.ip ?? '', e.ok ? 'ok' : 'failed', JSON.stringify(e.detail)].map(esc).join(','))];
    recordAudit('audit.export', null, {});
    return binary(new TextEncoder().encode(`${lines.join('\n')}\n`), 'text/csv; charset=utf-8', { 'Content-Disposition': 'attachment; filename="moonpie-audit-mock.csv"' });
  });
  router.get('/api/audit', auditHandler);
  router.get('/api/monitor/audit', auditHandler);

  const systemInfo = (): SystemInfo => ({
    name: 'moonpie', version: VERSION, node: 'v22.23.4', started_at: startedAt, uptime_s: now() - startedAt, home: HOME, schema_version: 2,
    setup_complete: authMock.setup.complete, listeners: config.listeners.map((l) => ({ name: l.name, host: l.host, port: l.port, profile: l.profile })),
  });
  router.get('/api/system', () => json(systemInfo()));
  // Built-in updates (settings.updates): a checkout three commits behind; an update walks its steps over ~8 s.
  let updateChecked: number | null = null;
  let updateRun: UpdateRun | null = null;
  const updateSettings = () => (config.settings as { updates?: { enabled?: boolean; repo_url?: string; branch?: string } }).updates ?? {};
  const updateStatus = (): UpdateCheck => {
    const u = updateSettings();
    if (!u.enabled) return { current: VERSION, latest: null, checked: false, enabled: false, run: updateRun };
    if (updateRun?.state === 'running') {
      const steps = ['backup', 'pull', 'install', 'build', 'restart'];
      const i = Math.min(steps.length, Math.floor((now() - updateRun.started_at) / 1.6));
      if (i >= steps.length) Object.assign(updateRun, { state: 'done', step: 'finished', finished_at: now(), to: 'c0ffee1234567890', restart: 'manual' });
      else if (updateRun.step !== steps[i]) { updateRun.step = steps[i]!; updateRun.log.push(`== ${steps[i]}`); }
    }
    const done = updateRun?.state === 'done';
    const behind = updateChecked === null || done ? (done ? 0 : null) : 3;
    const repo = u.repo_url ?? 'https://github.com/kingrebelf/MoonPie.git';
    return {
      current: VERSION, latest: updateChecked === null ? null : '0.2.1', checked: updateChecked !== null, enabled: true,
      source: { repo_url: repo, branch: u.branch ?? 'main', official: repo === 'https://github.com/kingrebelf/MoonPie.git' },
      checkout: { dir: '/home/moonpie/MoonPie', commit: 'abc1234def5678', branch: 'main', dirty: 0 },
      latest_commit: updateChecked === null ? null : 'c0ffee1234567890', behind, ahead: updateChecked === null ? null : 0,
      commits: behind ? [
        { hash: 'c0ffee1234567890', subject: 'Settings: built-in updates from GitHub', author: 'Moon-Pie', date: now() - 3600 },
        { hash: 'beef0011223344', subject: 'Chat: auto-scroll checkbox', author: 'Moon-Pie', date: now() - 86400 },
        { hash: 'feed5566778899', subject: 'Pool: keep the chat model pinned', author: 'Moon-Pie', date: now() - 2 * 86400 },
      ] : [],
      checked_at: updateChecked, error: null,
      can_update: !!behind && updateRun?.state !== 'running', blocked: updateChecked === null ? 'Not checked yet: press "Check now".' : behind ? null : 'Already up to date.',
      can_restart: false, run: updateRun,
    };
  };
  router.get('/api/system/update-check', () => json(updateStatus()));
  router.post('/api/system/update-check', () => {
    if (!updateSettings().enabled) return err(409, 'conflict', 'updates from GitHub are off: turn on settings.updates.enabled first');
    updateChecked = now();
    return json(updateStatus());
  });
  router.post('/api/system/update', (ctx) => {
    if (mockState.user?.role !== 'owner') return err(403, 'forbidden', 'only a signed-in owner can update the server; an API key cannot');
    const password = typeof ctx.body['current_password'] === 'string' ? ctx.body['current_password'] : '';
    if (password.length < 4 || password.startsWith('wrong')) return err(403, 'forbidden', 'the password is wrong', undefined, 'current_password');
    const status = updateStatus();
    if (!status.can_update) return err(409, 'conflict', status.blocked ?? 'nothing to update');
    updateRun = { state: 'running', step: 'preflight', started_at: now(), finished_at: null, from: 'abc1234def5678', to: null, backup: 'moonpie-backup-mock.tar.gz', restart: 'none', error: null, log: ['Updating…'] };
    recordAudit('system.update', status.source?.repo_url ?? null, { branch: status.source?.branch });
    return json(updateStatus(), 202);
  });
  router.post('/api/system/backup', (ctx) => {
    const withKey = ctx.query.get('include_secrets') === '1';
    const withMetrics = ctx.query.get('include_metrics') === '1';
    const withProjects = ctx.query.get('include_projects') === '1';
    // A gzip header and padding: enough for the browser to save a file. Each opt-in part makes it larger.
    const bytes = new Uint8Array(2048 + (withKey ? 64 : 0) + (withMetrics ? 8192 : 0) + (withProjects ? 16_384 : 0));
    bytes.set([0x1f, 0x8b, 0x08, 0, 0, 0, 0, 0, 0, 0x03]);
    recordAudit('system.backup', null, { with_master_key: withKey, with_metrics: withMetrics, with_projects: withProjects });
    const stamp = new Date(now() * 1000).toISOString().slice(0, 19).replace(/[:T]/g, '-');
    return binary(bytes, 'application/gzip', { 'Content-Disposition': `attachment; filename="moonpie-backup-${stamp}.tar.gz"` });
  });
  // A restore is staged and waits for a restart the mock never has: it stays pending until cancelled.
  let pendingRestore: { staged_at: number; restored: string[] } | null = null;
  router.post('/api/system/restore', (ctx) => {
    const mode = ctx.query.get('config') ?? 'keep';
    if (mode !== 'keep' && mode !== 'replace') return err(400, 'invalid_request', 'config: use keep or replace');
    const projects = ctx.query.get('projects') === '1';
    const metrics = ctx.query.get('metrics') === '1';
    const restored = ['db/moonpie.sqlite', ...(mode === 'replace' ? ['config.json'] : []), ...(projects ? ['projects', 'agents', 'skills'] : []), ...(metrics ? ['db/metrics.sqlite'] : [])];
    const skipped = [...(mode === 'replace' ? [] : ['config.json (config=replace)']), ...(projects ? [] : ['projects, agents, skills (projects=1)']), ...(metrics ? [] : ['db/metrics.sqlite (metrics=1)'])];
    pendingRestore = { staged_at: now(), restored };
    recordAudit('system.restore', null, { restored, skipped, bytes: 2048 });
    return json({ restored, skipped, restart_required: true });
  });
  router.get('/api/system/restore', () => json({ pending: pendingRestore, last_applied: null }));
  router.delete('/api/system/restore', () => {
    const cancelled = pendingRestore !== null;
    pendingRestore = null;
    recordAudit('system.restore_cancel', null, { cancelled });
    return json({ cancelled });
  });
  router.get('/api/system/downloads', () => {
    const body: DownloadsResponse = {
      configured: config.web.downloads_dir !== null,
      artifacts: flags.empty || config.web.downloads_dir === null
        ? []
        : DOWNLOAD_FILES.map(([name, size_bytes, platform, arch, format, variant]) => ({ name, url: `/downloads/${name}`, size_bytes, sha256: hex(name), modified_at: startedAt - 86_400 * 2, platform, arch, format, version: VERSION, variant })),
    };
    return json(body);
  });

  router.get('/api/system/network', () => {
    const body: NetworkReport = {
      checked_at: now(),
      mode: 'cloudflare',
      public_ip: '198.51.100.7',
      local_urls: ['http://127.0.0.1:7700', 'http://192.168.1.20:7700'],
      public_urls: ['https://ai.example.com'],
      ok: !flags.empty,
      summary: flags.empty ? '1 problem(s). First: DNS of ai.example.com: ai.example.com does not resolve (ENOTFOUND).' : 'Everything checks out: Moon-Pie is reachable at https://ai.example.com.',
      checks: [
        { id: 'local', target: 'http://127.0.0.1:7700', status: 'ok', title: 'Moon-Pie on this machine', detail: 'http://127.0.0.1:7700/health answers.', fix: null },
        { id: 'lan', target: null, status: 'ok', title: 'Local network', detail: 'Other devices on your network can open http://192.168.1.20:7700.', fix: null },
        { id: 'public-ip', target: null, status: 'ok', title: 'Internet connection', detail: 'This machine reaches the internet; its public address is 198.51.100.7.', fix: null },
        { id: 'cloudflared', target: null, status: 'ok', title: 'cloudflared', detail: 'Running, 4 connection(s) to Cloudflare.', fix: null },
        flags.empty
          ? { id: 'dns', target: 'ai.example.com', status: 'fail', title: 'DNS of ai.example.com', detail: 'ai.example.com does not resolve (ENOTFOUND).', fix: 'Create the record: `cloudflared tunnel route dns <tunnel> ai.example.com` (moonpie-setup network does it).' }
          : { id: 'dns', target: 'ai.example.com', status: 'ok', title: 'DNS of ai.example.com', detail: 'ai.example.com resolves to 104.21.3.4 (Cloudflare).', fix: null },
        { id: 'https', target: 'https://ai.example.com/health', status: flags.empty ? 'skip' : 'ok', title: 'Moon-Pie through ai.example.com', detail: flags.empty ? 'Not tried without DNS.' : 'https://ai.example.com/health answers, with a valid certificate.', fix: null },
      ],
    };
    return json(body);
  });

  // The sanitised AI setup brief (owner only on the real server; the mock signs in as the owner).
  router.get('/api/system/setup-brief', () => {
    const next = { id: 'owner-2fa', status: 'todo' as const, title: 'Owner two-factor sign-in', detail: 'off', fix: 'The human turns it on: Settings → Account → Two-factor.', ask_human: true };
    return json({
      generated_at: new Date(now() * 1000).toISOString(),
      version: VERSION,
      markdown: `# Moon-Pie: AI setup brief\n\n(mock)\n\n## Next recommended step\n\n**${next.title}**: ${next.fix}\n`,
      checklist: [next],
      next_step: next,
    });
  });

  // ---- services ----
  const service = (id: string, kind: string, pid: number, agoS: number): ServiceStatus => ({
    id, kind, state: 'running', healthy: true, pid, started_at: now() - agoS, restarts: 0, last_exit: null, log_file: `${HOME}/logs/${id}.log`,
  });
  const services: ServiceStatus[] = flags.empty
    ? []
    : [
        service(`llama-${LLM_DEFAULT}-gpu0`, 'llama-server', 2100, 9000),
        service(`llama-${LLM_UNCENSORED}-gpu3`, 'llama-server', 2211, 8400),
        service('worker-image-gpu2', 'worker:image', 2330, 5200),
        { ...service('worker-3d-gpu1', 'worker:3d', 2412, 300), restarts: 2, last_exit: { code: 1, signal: null, at: now() - 320 } },
        service('worker-sound-gpu3', 'worker:sound', 2518, 7100),
      ];
  router.get('/api/services', () => {
    for (const s of services) if (s.state === 'starting' && s.started_at !== null && now() - s.started_at > 3) Object.assign(s, { state: 'running', healthy: true });
    if (tunnelService?.state === 'starting' && tunnelService.started_at !== null && now() - tunnelService.started_at > 3) Object.assign(tunnelService, { state: 'running', healthy: true });
    return json({ services: tunnelService ? [...services, tunnelService] : services });
  });
  // Restarting the whole server (UI-F02): the mock runs as a systemd user unit with Restart=on-failure.
  const restartPreview = (): RestartPreview => {
    const on = (config.settings as { server?: { allow_ui_restart?: boolean } }).server?.allow_ui_restart === true;
    const owner = mockState.user?.role === 'owner';
    const running = services.filter((s) => s.state !== 'stopped');
    return {
      allowed: on && owner,
      blocked: !owner ? 'Only a signed-in owner can restart the server.' : on ? null : 'Restarting from the web UI is off (settings.server.allow_ui_restart).',
      setting_on: on,
      supervisor: { kind: 'systemd', unit: 'moonpie-server.service', scope: 'user', restart_policy: 'on-failure', restarts_on_exit: true, detail: 'The user unit moonpie-server.service has Restart=on-failure: systemd starts the server again a few seconds after it exits.' },
      commands: { user: RESTART_COMMANDS.user, system: RESTART_COMMANDS.system },
      running: {
        jobs: { running: 2, queued: 3 },
        llm_requests: { running: 1, waiting: 0 },
        services: running.map((s) => ({ id: s.id, kind: s.kind, state: s.state })),
        agent_sessions: 1,
      },
      pending: { sections: [...pendingRestart], restore: pendingRestore !== null },
    };
  };
  router.get('/api/system/restart', () => (mockState.user?.role === 'owner' ? json(restartPreview()) : err(403, 'forbidden', 'only a signed-in owner can restart the server; an API key cannot')));
  router.post('/api/system/restart', (ctx) => {
    if (mockState.user?.role !== 'owner') return err(403, 'forbidden', 'only a signed-in owner can restart the server; an API key cannot');
    const password = typeof ctx.body['current_password'] === 'string' ? ctx.body['current_password'] : '';
    const preview = restartPreview();
    if (!preview.setting_on) return err(403, 'forbidden', 'restarting from the web UI is off: turn on settings.server.allow_ui_restart, or run the restart command on the machine');
    if (password.length < 4 || password.startsWith('wrong')) {
      recordAudit('system.restart', null, { reason: 'wrong_password' }, false);
      return err(403, 'forbidden', 'the password is wrong', undefined, 'current_password');
    }
    recordAudit('system.restart', 'moonpie-server.service', { supervisor: 'systemd', jobs: preview.running.jobs });
    return json({ restarting: true, exit_code: RESTART_EXIT_CODE, started_at: now() }, 202);
  });
  router.post('/api/services/:id/restart', (ctx) => {
    const id = ctx.params['id'] ?? '';
    const target = id === 'tunnel' ? tunnelService : services.find((s) => s.id === id);
    if (!target) return err(404, 'not_found', `no service named ${id}`);
    recordAudit('service.restart', id);
    Object.assign(target, { state: 'starting', healthy: false, restarts: target.restarts + 1, started_at: now(), last_exit: { code: null, signal: 'SIGTERM', at: now() } });
    return json(target);
  });

  // ---- tunnel ----
  let tunnelService: ServiceStatus | null = null;
  const tokenPresent = !flags.empty;
  const tunnelStatus = (): TunnelStatus => {
    if (tunnelService?.state === 'starting' && tunnelService.started_at !== null && now() - tunnelService.started_at > 3) Object.assign(tunnelService, { state: 'running', healthy: true });
    // With no token (`?mockEmpty=1`), a quick tunnel runs beside the server, as on a fresh install shared with a friend.
    const quick = tokenPresent ? null : { url: 'https://amber-river-lantern-hills.trycloudflare.com', target: 'http://127.0.0.1:7700', metrics_port: 20242, connections: 4 };
    return { enabled: config.settings.tunnel.enabled, token_present: tokenPresent, service: tunnelService, connections: tunnelService?.state === 'running' ? 4 : null, quick };
  };
  if (!flags.empty && config.settings.tunnel.enabled) tunnelService = service('tunnel', 'tunnel', 2390, 86_000);
  router.get('/api/tunnel', () => json(tunnelStatus()));
  router.post('/api/tunnel/start', () => {
    if (!tokenPresent) return err(409, 'conflict', 'no tunnel token: write it to secrets/tunnel-token first');
    if (!tunnelService) tunnelService = { ...service('tunnel', 'tunnel', 2390, 0), state: 'starting', healthy: false };
    recordAudit('tunnel.start');
    return json(tunnelStatus());
  });
  router.post('/api/tunnel/stop', () => {
    tunnelService = null;
    recordAudit('tunnel.stop');
    return json(tunnelStatus());
  });
  router.get('/api/tunnel/routes', () => {
    const up = tunnelService?.state === 'running';
    const body: TunnelRoutes = {
      available: up,
      ingress: up
        ? [
            { hostname: 'moonpie.example.com', service: 'http://127.0.0.1:7700', path: null },
            { hostname: 'api.moonpie.example.com', service: 'http://127.0.0.1:8182', path: null },
            { hostname: 'images.moonpie.example.com', service: 'http://127.0.0.1:9181', path: null },
            { hostname: null, service: 'http_status:404', path: null },
          ]
        : [],
    };
    return json(body);
  });
}

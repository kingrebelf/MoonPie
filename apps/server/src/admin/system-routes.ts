import { accessSync, constants, existsSync, statSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';
import { Readable } from 'node:stream';
import { z } from 'zod';
import {
  ConfigSchema, HEADER_IF_MATCH, UpdateRequestSchema, HEADER_SETUP_TOKEN, LlmModelSchema, changedPaths, riskyChanges, RESTART_EXIT_CODE, RESTART_REQUIRED_SECTIONS, RestartRequestSchema, ROUTES, SetupOwnerSchema,
  type LlmModel, type RestartAccepted, type RestartPreview, type LlmStatus, type SessionInfo, type SettingsResponse, type SettingsSchemaResponse, type SetupStatus, type SystemInfo, type TunnelStatus,
} from '@moonpie/shared';
import type { AuditFilter } from '../auth/audit.js';
import { ConfigError } from '../config/store.js';
import type { AppContext } from '../context.js';
import { ApiError } from '../http/errors.js';
import { ADMIN_PROFILES, type RouteContext, type RouteDef } from '../http/registry.js';
import { openSession } from './auth-routes.js';
import { cancelStagedRestore, createBackupStream, lastAppliedRestore, pendingRestore, stageRestore } from './backup.js';
import { audit, param, parseBody, principalOf, query, requireOwnerSession } from './helpers.js';
import { confirmIdentity } from './confirm-identity.js';
import { RestartControl, restartPreview } from './restart.js';
import { Updater } from './updater.js';
import { BackupService } from '../backups/service.js';
import { backupEncryptor, backupsConfig, refuseEncryptedArchive } from '../backups/service.js';
import { BUILD } from '../util/build.js';

function findBinary(name: string): string | null {
  const candidates = isAbsolute(name) || name.includes('/') ? [name] : (process.env.PATH ?? '').split(delimiter).map((dir) => join(dir, name));
  for (const candidate of candidates) {
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Try the next directory.
    }
  }
  return null;
}

function fileCheck(name: string, file: string): { name: string; ok: boolean; detail: string } {
  if (!existsSync(file)) return { name, ok: false, detail: `${file} does not exist` };
  try {
    accessSync(file, constants.R_OK);
  } catch {
    return { name, ok: false, detail: `${file} is not readable by the server` };
  }
  return { name, ok: true, detail: `${file} (${(statSync(file).size / 1e9).toFixed(2)} GB)` };
}

/** The revision an `If-Match` header names (`"abc"`, `W/"abc"`, `abc` or `*`); `null` when there is none. */
export function ifMatchRevision(header: string | string[] | undefined): string | null {
  const raw = (Array.isArray(header) ? header[0] : header)?.trim();
  if (!raw) return null;
  return raw.replace(/^W\//, '').replace(/^"(.*)"$/, '$1');
}

/** The filters of the audit routes: `action`, `actor`, `q`, `since`, `until` (unix seconds), `ok` (`1`/`0`). */
export function auditFilter(rc: RouteContext): AuditFilter {
  const seconds = (name: string): number | undefined => {
    const raw = query(rc, name);
    if (raw === undefined || raw === '') return undefined;
    const value = Number(raw);
    if (!Number.isFinite(value) || value < 0) throw new ApiError(400, 'invalid_request', `${name}: unix seconds, 0 or more`);
    return value;
  };
  const q = query(rc, 'q');
  if (q !== undefined && q.length > 200) throw new ApiError(400, 'invalid_request', 'q: at most 200 characters');
  const ok = query(rc, 'ok');
  if (ok !== undefined && ok !== '' && ok !== '1' && ok !== '0' && ok !== 'true' && ok !== 'false') throw new ApiError(400, 'invalid_request', 'ok: 1 or 0');
  return {
    action: query(rc, 'action') || undefined,
    actor: query(rc, 'actor') || undefined,
    q: q?.trim() || undefined,
    since: seconds('since'),
    until: seconds('until'),
    ok: ok === '1' || ok === 'true' ? true : ok === '0' || ok === 'false' ? false : undefined,
  };
}

function configFault(error: unknown): never {
  if (error instanceof ConfigError) {
    throw new ApiError(400, 'invalid_request', error.issues.length ? `${error.message}: ${error.issues.join('; ')}` : error.message);
  }
  throw error;
}

/** Settings, model registry, LLM status, audit, system, services, tunnel and first-run setup (ARCHITECTURE section 12). */
export function systemRoutes(ctx: AppContext): RouteDef[] {
  const admin = { scope: 'admin' } as const;
  // The tunnel Moon-Pie runs, plus a quick tunnel run beside it that forwards to one of its listeners.
  const tunnelStatus = async (): Promise<TunnelStatus> => {
    const ports = [...new Set([...ctx.listeners.map((l) => l.port), ...ctx.config.value.listeners.map((l) => l.port)])];
    const [status, quick] = await Promise.all([ctx.tunnel.status(), ctx.tunnel.quick(ports).catch(() => null)]);
    return { ...status, quick };
  };
  const monitor = { scope: 'monitor:read' } as const;

  const restartControl = (): RestartControl => (ctx.restartControl ??= new RestartControl());
  // One updater per app; tests put their own (fake git and npm) on ctx.updater before the first request.
  ctx.updater ??= new Updater(ctx, {
    backup: async () => (await new BackupService(ctx).write({}, false)).name,
    canRestart: async () => (await restartPreview(ctx, restartControl())).allowed,
  });
  const updater = (): Updater => ctx.updater!;
  const settingsResponse = (): SettingsResponse => ({ config: ctx.config.value, restart_required: ctx.config.restartRequired, revision: ctx.config.revision });
  const llmStatus = (): LlmStatus => ({
    replicas: ctx.replicas.listReplicas(),
    queues: ctx.queue.snapshot(ctx.models.list().map((model) => model.id)),
  });
  const systemInfo = (): SystemInfo => ({
    name: 'moonpie',
    version: ctx.version,
    build: BUILD,
    node: process.version,
    started_at: ctx.startedAt,
    uptime_s: Date.now() / 1000 - ctx.startedAt,
    home: ctx.paths.home,
    schema_version: ctx.db.schemaVersion(),
    setup_complete: ctx.setup.isComplete(),
    listeners: ctx.listeners,
  });
  const setupStatus = (rc: RouteContext): SetupStatus => {
    const token = rc.req.headers[HEADER_SETUP_TOKEN];
    const complete = ctx.setup.isComplete();
    // Public, so it says only whether setup is open and whether the token this request carried is the right one.
    // A wrong token counts as a failed credential, or this route would be a free oracle for guessing it.
    const presented = Array.isArray(token) ? token[0] : token;
    const allowed = !complete && ctx.setup.tokenMatches(presented);
    if (!complete && presented && !allowed) {
      ctx.audit.record({ action: 'auth.setup_rejected', actor: null, target: `GET ${ROUTES.setupStatus}`, ip: rc.client.ip, ok: false, detail: { presented: 'wrong' } });
      ctx.limits.noteAuthFailure(rc.client.ip);
    }
    return { setup_complete: complete, allowed, token_required: !complete, ...(complete && ctx.passkeys.mode() === 'passwordless' ? { passkey_signin: true } : {}) };
  };

  return [
    // ---- settings ----
    { method: 'GET', path: ROUTES.settings, profiles: ADMIN_PROFILES, auth: admin, handler: settingsResponse },
    {
      method: 'PATCH',
      path: ROUTES.settings,
      profiles: ADMIN_PROFILES,
      auth: admin,
      handler: (rc) => {
        // Optimistic concurrency: an edit made against an older revision would overwrite what was saved since.
        const expected = ifMatchRevision(rc.req.headers[HEADER_IF_MATCH]);
        if (expected !== null && expected !== '*' && expected !== ctx.config.revision) {
          throw new ApiError(409, 'conflict', 'The settings changed on the server since this page loaded them. Review the new values, then save again.', {
            extra: { settings: settingsResponse() },
          });
        }
        try {
          const change = ctx.config.patch(rc.req.body, { mergePatch: true });
          // The audit entry names each setting that changed, and the dangerous ones it turned on (help registry).
          const settings = changedPaths(change.previous, change.current);
          const danger = riskyChanges(change.previous, change.current).map((c) => c.path.join('.'));
          audit(ctx, rc, 'settings.update', settings.length === 1 ? settings[0]! : null, {
            sections: Object.keys(rc.req.body as object), settings: settings.slice(0, 100), ...(settings.length > 100 ? { settings_more: settings.length - 100 } : {}),
            ...(danger.length ? { danger } : {}), restart_required: change.restartRequired,
          });
        } catch (error) {
          configFault(error);
        }
        return settingsResponse();
      },
    },
    {
      method: 'GET',
      path: ROUTES.settingsSchema,
      profiles: ADMIN_PROFILES,
      auth: admin,
      handler: (): SettingsSchemaResponse => ({
        schema: ctx.config.jsonSchema(),
        restart_required_sections: RESTART_REQUIRED_SECTIONS,
      }),
    },

    // ---- model registry ----
    {
      method: 'GET',
      path: ROUTES.modelRegistry,
      profiles: ADMIN_PROFILES,
      auth: admin,
      handler: () => ({ models: ctx.models.all(), default_llm: ctx.models.defaultModel()?.id ?? null }),
    },
    {
      method: 'PUT',
      path: ROUTES.modelRegistryEntry,
      profiles: ADMIN_PROFILES,
      auth: admin,
      handler: (rc): LlmModel => {
        const id = param(rc, 'id');
        const model = parseBody(LlmModelSchema, rc.req.body);
        if (model.id !== id) throw new ApiError(400, 'invalid_request', 'id: must match the id in the path');
        const others = ctx.config.value.models.llm.filter((entry) => entry.id !== id);
        try {
          ctx.config.patch({ models: { llm: [...others, model] } });
        } catch (error) {
          configFault(error);
        }
        audit(ctx, rc, 'model.upsert', id, { type: model.type });
        return model;
      },
    },
    {
      method: 'DELETE',
      path: ROUTES.modelRegistryEntry,
      profiles: ADMIN_PROFILES,
      auth: admin,
      handler: (rc) => {
        const id = param(rc, 'id');
        const current = ctx.config.value.models;
        if (!current.llm.some((entry) => entry.id === id)) throw new ApiError(404, 'model_not_found', `no model named ${id}`);
        ctx.config.patch({ models: { llm: current.llm.filter((entry) => entry.id !== id), default_llm: current.default_llm === id ? null : current.default_llm } });
        audit(ctx, rc, 'model.delete', id);
      },
    },
    {
      method: 'POST',
      path: ROUTES.modelVerify,
      profiles: ADMIN_PROFILES,
      auth: admin,
      handler: async (rc) => {
        const id = param(rc, 'id');
        const model = ctx.models.all().find((entry) => entry.id === id);
        if (!model) throw new ApiError(404, 'model_not_found', `no model named ${id}`);
        const checks: { name: string; ok: boolean; detail: string }[] = [];
        if (model.type === 'llama-server') {
          const binary = model.binary ?? ctx.config.settings.llm.binary;
          const found = findBinary(binary);
          checks.push({ name: 'binary', ok: found !== null, detail: found ?? `${binary} was not found or is not executable` });
          checks.push(fileCheck('gguf', model.gguf));
          if (model.mmproj) checks.push(fileCheck('mmproj', model.mmproj));
          if (model.draft?.model) checks.push(fileCheck('draft', model.draft.model));
        } else if (model.type === 'lora') {
          const base = ctx.models.all().find((entry) => entry.id === model.base);
          checks.push({ name: 'base', ok: base?.type === 'llama-server' && base.enabled, detail: base?.type === 'llama-server' ? `runs on ${base.id}${base.enabled ? '' : ' (disabled)'}` : `${model.base} is not a managed library model` });
          for (const adapter of model.adapters) checks.push(fileCheck('adapter', adapter.gguf));
        } else {
          const healthy = await fetch(`${model.url.replace(/\/+$/, '')}/health`, { signal: AbortSignal.timeout(3000) }).then((res) => res.ok, () => false);
          checks.push({ name: 'upstream', ok: healthy, detail: healthy ? `${model.url} answers /health` : `${model.url} did not answer /health` });
        }
        return { ok: checks.every((check) => check.ok), checks };
      },
    },

    // ---- LLM replicas and queues ----
    { method: 'GET', path: ROUTES.llmStatus, profiles: ADMIN_PROFILES, auth: monitor, handler: llmStatus },
    {
      method: 'POST',
      path: ROUTES.llmReplicaStart,
      profiles: ADMIN_PROFILES,
      auth: admin,
      handler: async (rc) => {
        const id = param(rc, 'id');
        const { gpu } = parseBody(z.object({ gpu: z.number().int().min(0).nullable().default(null) }), rc.req.body);
        audit(ctx, rc, 'llm.replica_start', id, { gpu });
        // Loading takes a while; the call returns at once and the replica shows up as `starting`.
        void ctx.replicas.ensureReplica(id, gpu, 'admin').catch((error: unknown) => ctx.log.warn({ err: error, model: id }, 'replica start failed'));
        return llmStatus();
      },
    },
    {
      method: 'POST',
      path: ROUTES.llmReplicaStop,
      profiles: ADMIN_PROFILES,
      auth: admin,
      handler: async (rc) => {
        const id = param(rc, 'id');
        await ctx.replicas.stopReplica(id, { drain: query(rc, 'drain') === '1', cause: 'admin' });
        audit(ctx, rc, 'llm.replica_stop', id);
        return llmStatus();
      },
    },

    // ---- audit, system ----
    {
      method: 'GET',
      path: ROUTES.audit,
      profiles: ADMIN_PROFILES,
      auth: admin,
      handler: (rc) =>
        ctx.audit.list({
          limit: Number(query(rc, 'limit') ?? 100) || 100,
          before: Number(query(rc, 'before')) || undefined,
          ...auditFilter(rc),
        }),
    },
    {
      // Every matching entry as CSV, not only the page loaded in the browser (UI-F09). Read in pages, sent as it goes.
      method: 'GET',
      path: ROUTES.auditExport,
      profiles: ADMIN_PROFILES,
      auth: admin,
      handler: (rc) => {
        const filter = auditFilter(rc);
        audit(ctx, rc, 'audit.export', null, { filter: { ...filter, q: filter.q ? `${filter.q.length} chars` : undefined } });
        const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
        void rc.reply.header('Content-Type', 'text/csv; charset=utf-8').header('Content-Disposition', `attachment; filename="moonpie-audit-${stamp}.csv"`).header('Cache-Control', 'no-store');
        return Readable.from(ctx.audit.csv(filter));
      },
    },
    { method: 'GET', path: ROUTES.system, profiles: ADMIN_PROFILES, auth: monitor, handler: systemInfo },
    {
      method: 'GET',
      path: ROUTES.systemUpdateCheck,
      profiles: ADMIN_PROFILES,
      auth: admin,
      // Never calls out: what the last check found. With settings.updates off: only the running version.
      handler: () => updater().status(),
    },
    {
      method: 'POST',
      path: ROUTES.systemUpdateCheck,
      profiles: ADMIN_PROFILES,
      auth: admin,
      // Asks the followed repository (settings.updates.repo_url) for its newest commits. Reads only.
      handler: async (rc) => {
        await updater().check();
        const status = await updater().status();
        audit(ctx, rc, 'system.update_check', status.source?.repo_url ?? null, { branch: status.source?.branch, behind: status.behind, error: status.error });
        return status;
      },
    },
    {
      method: 'POST',
      path: ROUTES.systemUpdate,
      profiles: ADMIN_PROFILES,
      auth: admin,
      handler: async (rc) => {
        // New code runs as the server user: the owner's call, from a signed-in browser, with the password.
        requireOwnerSession(rc, 'only a signed-in owner can update the server; an API key cannot');
        const principal = principalOf(rc);
        if (principal.kind !== 'session') throw new ApiError(403, 'forbidden', 'sign in as the owner');
        const body = parseBody(UpdateRequestSchema, rc.req.body);
        if (!ctx.config.settings.updates.enabled) throw new ApiError(403, 'forbidden', 'updates from GitHub are off: turn on settings.updates.enabled first');
        await confirmIdentity(ctx, rc, principal, { password: body.current_password, totp: body.totp, backupCode: body.backup_code }, 'system.update');
        const run = await updater().begin({ restart: body.restart ?? true });
        const status = await updater().status();
        audit(ctx, rc, 'system.update', status.source?.repo_url ?? null, { branch: status.source?.branch, from: run.from, to: status.latest_commit, restart: body.restart ?? true });
        void rc.reply.code(202);
        return status;
      },
    },
    {
      method: 'POST',
      path: ROUTES.systemBackup,
      profiles: ADMIN_PROFILES,
      auth: admin,
      handler: (rc) => {
        // Everything beyond the database and the config is opt-in: the master key (sensitive), metrics and projects (large).
        const options = {
          includeSecrets: query(rc, 'include_secrets') === '1', includeMetrics: query(rc, 'include_metrics') === '1', includeProjects: query(rc, 'include_projects') === '1',
          includeVoices: query(rc, 'include_voices') === '1', includeFavourites: query(rc, 'include_favourites') === '1',
        };
        // `backups.encrypt_to`: a download is encrypted to the owner's age keys like a stored backup.
        const recipients = backupsConfig(ctx).encrypt_to;
        const encrypt = recipients.length > 0 ? backupEncryptor(recipients) : null;
        const { stream, manifest } = createBackupStream(ctx.paths, ctx.db, ctx.version, options);
        audit(ctx, rc, 'system.backup', null, {
          with_master_key: manifest.includes_secrets, with_metrics: manifest.includes_metrics, with_projects: manifest.includes_projects, with_voices: manifest.includes_voices, favourites: manifest.includes_favourites ? manifest.favourites : null,
          ...(encrypt ? { encrypted_to: recipients.length } : {}),
        });
        const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
        void rc.reply
          .header('Content-Type', encrypt ? 'application/octet-stream' : 'application/gzip')
          .header('Content-Disposition', `attachment; filename="moonpie-backup-${stamp}.tar.gz${encrypt ? '.age' : ''}"`);
        if (!encrypt) return stream;
        stream.once('error', (error) => encrypt.destroy(error));
        return stream.pipe(encrypt);
      },
    },
    {
      method: 'POST',
      path: ROUTES.systemRestore,
      profiles: ADMIN_PROFILES,
      auth: admin,
      bodyLimit: 512 * 1024 * 1024,
      handler: async (rc) => {
        // A restore replaces the users, the keys and (with the archive's) the master key: an owner's call, not a key's.
        requireOwnerSession(rc, 'only a signed-in owner can restore a backup; an API key cannot');
        const body: unknown = rc.req.body;
        if (!Buffer.isBuffer(body) || body.length === 0) throw new ApiError(400, 'invalid_request', 'send the backup archive as the request body (application/gzip)');
        refuseEncryptedArchive(body);
        const config = query(rc, 'config') ?? 'keep';
        if (config !== 'keep' && config !== 'replace') throw new ApiError(400, 'invalid_request', 'config: use keep or replace');
        // Safe defaults: the database (and the master key, if the archive has it). The config, the project trees and
        // the metrics are only replaced when asked for.
        const result = await stageRestore(ctx.paths, body, {
          schemaVersion: ctx.db.schemaVersion(), config, projects: query(rc, 'projects') === '1', metrics: query(rc, 'metrics') === '1', voices: query(rc, 'voices') === '1', favourites: query(rc, 'favourites') === '1',
        });
        audit(ctx, rc, 'system.restore', null, { ...result, bytes: body.length });
        return { ...result, restart_required: true };
      },
    },
    {
      method: 'GET',
      path: ROUTES.systemRestore,
      profiles: ADMIN_PROFILES,
      auth: admin,
      handler: () => ({ pending: pendingRestore(ctx.paths), last_applied: lastAppliedRestore(ctx.paths) }),
    },
    {
      method: 'DELETE',
      path: ROUTES.systemRestore,
      profiles: ADMIN_PROFILES,
      auth: admin,
      handler: (rc) => {
        const cancelled = cancelStagedRestore(ctx.paths);
        audit(ctx, rc, 'system.restore_cancel', null, { cancelled });
        return { cancelled };
      },
    },

    // ---- restarting the whole server (UI-F02) ----
    {
      method: 'GET',
      path: ROUTES.systemRestart,
      profiles: ADMIN_PROFILES,
      auth: admin,
      handler: async (rc): Promise<RestartPreview> => {
        requireOwnerSession(rc, 'only a signed-in owner can restart the server; an API key cannot');
        return restartPreview(ctx, restartControl());
      },
    },
    {
      method: 'POST',
      path: ROUTES.systemRestart,
      profiles: ADMIN_PROFILES,
      auth: admin,
      handler: async (rc): Promise<RestartAccepted> => {
        // An owner's call, from a signed-in browser, with the password: an admin key (a script, a leaked token) cannot.
        requireOwnerSession(rc, 'only a signed-in owner can restart the server; an API key cannot');
        const principal = principalOf(rc);
        if (principal.kind !== 'session') throw new ApiError(403, 'forbidden', 'sign in as the owner');
        const body = parseBody(RestartRequestSchema, rc.req.body);
        if (!ctx.config.settings.server.allow_ui_restart) {
          throw new ApiError(403, 'forbidden', 'restarting from the web UI is off: turn on settings.server.allow_ui_restart, or run the restart command on the machine');
        }
        await confirmIdentity(ctx, rc, principal, { password: body.current_password, totp: body.totp, backupCode: body.backup_code }, 'system.restart');
        const preview = await restartPreview(ctx, restartControl());
        if (!preview.allowed || !ctx.requestRestart) {
          audit(ctx, rc, 'system.restart_refused', null, { reason: preview.blocked });
          throw new ApiError(409, 'conflict', preview.blocked ?? 'this server cannot restart itself', { extra: { commands: preview.commands } });
        }
        audit(ctx, rc, 'system.restart', preview.supervisor.unit, {
          supervisor: preview.supervisor.kind, jobs: preview.running.jobs, llm_requests: preview.running.llm_requests,
          services: preview.running.services.length, agent_sessions: preview.running.agent_sessions, pending: preview.pending,
        });
        // Answer first, then drain and exit: the supervisor starts the server again.
        const restart = ctx.requestRestart;
        setTimeout(() => restart(RESTART_EXIT_CODE), 500).unref?.();
        void rc.reply.code(202);
        return { restarting: true, exit_code: RESTART_EXIT_CODE, started_at: Date.now() / 1000 };
      },
    },

    // ---- services, tunnel ----
    { method: 'GET', path: ROUTES.services, profiles: ADMIN_PROFILES, auth: monitor, handler: () => ({ services: ctx.supervisor.list() }) },
    {
      method: 'POST',
      path: ROUTES.serviceRestart,
      profiles: ADMIN_PROFILES,
      auth: admin,
      handler: (rc) => {
        const id = param(rc, 'id');
        const child = ctx.supervisor.get(id);
        if (!child) throw new ApiError(404, 'not_found', `no service named ${id}`);
        audit(ctx, rc, 'service.restart', id);
        void child.restart().catch((error: unknown) => ctx.log.warn({ err: error, service: id }, 'service restart failed'));
        return child.status();
      },
    },
    { method: 'GET', path: ROUTES.tunnel, profiles: ADMIN_PROFILES, auth: admin, handler: () => tunnelStatus() },
    {
      method: 'POST',
      path: ROUTES.tunnelStart,
      profiles: ADMIN_PROFILES,
      auth: admin,
      handler: async (rc) => {
        await ctx.tunnel.start();
        audit(ctx, rc, 'tunnel.start', null);
        return tunnelStatus();
      },
    },
    {
      method: 'POST',
      path: ROUTES.tunnelStop,
      profiles: ADMIN_PROFILES,
      auth: admin,
      handler: async (rc) => {
        await ctx.tunnel.stop();
        audit(ctx, rc, 'tunnel.stop', null);
        return tunnelStatus();
      },
    },
    { method: 'GET', path: ROUTES.tunnelRoutes, profiles: ADMIN_PROFILES, auth: admin, handler: () => ctx.tunnel.routes() },

    // ---- first-run setup ----
    { method: 'GET', path: ROUTES.setupStatus, profiles: ADMIN_PROFILES, auth: 'public', handler: setupStatus },
    {
      method: 'POST',
      path: ROUTES.setupOwner,
      profiles: ADMIN_PROFILES,
      auth: 'setup',
      handler: async (rc): Promise<SessionInfo> => {
        const body = parseBody(SetupOwnerSchema, rc.req.body);
        if (ctx.users.hasOwner()) throw new ApiError(409, 'conflict', 'an owner already exists; sign in instead');
        const owner = await ctx.users.create(body.username, body.password, 'owner');
        ctx.audit.record({ action: 'setup.owner_created', actor: 'system', target: owner.id, ip: rc.client.ip, detail: { username: owner.username } });
        return openSession(ctx, rc, owner);
      },
    },
    {
      method: 'POST',
      path: ROUTES.setupComplete,
      profiles: ADMIN_PROFILES,
      auth: 'setup',
      handler: (rc): SetupStatus => {
        if (!ctx.users.hasOwner()) throw new ApiError(409, 'conflict', 'create the owner account first');
        ctx.setup.complete();
        ctx.audit.record({ action: 'setup.complete', actor: 'system', ip: rc.client.ip });
        return { setup_complete: true, allowed: false, token_required: false };
      },
    },
  ];
}

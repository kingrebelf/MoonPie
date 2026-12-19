import { EventEmitter } from 'node:events';
import type { Logger } from 'pino';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from 'node:http';
import { createServer } from 'node:net';
import { adapterFilesFor, deviceEnv, HardwareStateSchema, isUpstreamTokenSecretName, ninferProblems, type LlmModel, type ManagedLlmModel, type ReplicaSnapshot, type ReplicaState } from '@moonpie/shared';
import type { Secrets } from '../config/secrets.js';
import type { ConfigStore } from '../config/store.js';
import type { Database } from '../db/database.js';
import { ApiError } from '../http/errors.js';
import type { SupervisedChild } from '../supervisor/child.js';
import type { Supervisor } from '../supervisor/supervisor.js';
import { randomToken } from '../util/crypto.js';
import { errorMessage, nowS } from '../util/misc.js';
import { backupInBackground, restoreFromBackup } from './backup.js';
import { buildLlamaCommand } from './command.js';
import { buildNinferCommand } from './ninfer.js';
import { offloadPlanFor } from './offload.js';
import type { ModelRegistry } from './models.js';

/** A slot on a replica, bound to one request until `release()`. */
export interface SlotLease {
  replicaId: string;
  model: string;
  /** Upstream origin, for example `http://127.0.0.1:7751`. */
  baseUrl: string;
  /** Model name to send upstream. */
  upstreamModel: string;
  /** `Authorization` header value for upstreams that need one. */
  authorization: string | null;
  /** LoRA adapter files the replica loaded, in `--lora` order (a request's `lora[].id` is the index). */
  loras?: string[];
  /** Idempotent. */
  release(): void;
}

export interface ReplicaEvents {
  /** A model gained a free slot (a replica became ready or a lease was released). */
  capacity: [model: string];
  /** Slot use of a replica changed. */
  occupancy: [replicaId: string, busy: number, capacity: number];
  /** A replica changed state. */
  state: [snapshot: ReplicaSnapshot];
  /** A replica failed to start or died for good; `model` has no replica left when `last` is true. */
  failed: [model: string, error: string, last: boolean];
}

/**
 * The narrow surface the scheduler (default policy, or the pool team's) drives. It decides WHICH GPU gets a replica
 * and WHEN; this class only knows HOW to start, stop and hand out slots.
 */
export interface ReplicaControl extends EventEmitter<ReplicaEvents> {
  /**
   * Start a replica of `modelId` on `gpu` (null = CPU / external; a list = one replica across those GPUs), or return
   * the one already there. A `split_gpus` model given one GPU spans all of its home GPUs. Resolves when ready.
   */
  ensureReplica(modelId: string, gpu: number | number[] | null, cause?: string): Promise<ReplicaSnapshot>;
  /** Stop a replica. With `drain`, wait for its running requests first; without, they are cut off. */
  stopReplica(id: string, options?: { drain?: boolean; cause?: string }): Promise<void>;
  /** Stop handing out slots on a replica (or resume). Running requests continue. */
  setDraining(id: string, draining: boolean): void;
  listReplicas(): ReplicaSnapshot[];
  /** Ready, non-draining slots not bound to a request. */
  freeSlots(modelId: string): number;
  /** Total slots across ready and starting replicas of a model. */
  capacity(modelId: string): number;
}

interface Replica {
  id: string;
  model: string;
  type: 'llama-server' | 'external';
  gpu: number | null;
  /** Every GPU of the replica (primary first); empty for CPU-only and external replicas. */
  gpus: number[];
  state: ReplicaState;
  capacity: number;
  busy: number;
  port: number | null;
  baseUrl: string;
  upstreamModel: string;
  authorization: string | null;
  /** External upstreams: the `secrets/` file the bearer token is read from, at every use (a replaced file applies at once). */
  apiKeySecret?: string | null;
  startedAt: number | null;
  loadS: number | null;
  lastUsedAt: number | null;
  lastError: string | null;
  child: SupervisedChild | null;
  /** LoRA adapter files loaded at start (`--lora`, in id order). */
  loras: string[];
  /** The split-mode plan of this load (docs/OFFLOAD.md), or null. */
  offload?: ReplicaSnapshot['offload'] | null;
  /** NInfer replicas: the config file holding the replica's key, removed when the replica goes. */
  configFile?: string | null;
  ready: Promise<void>;
  idleWaiters: (() => void)[];
  healthy: boolean;
}

/**
 * The GPUs a replica of `model` gets when started on `gpu`: none for CPU, the given list, or, for a `split_gpus`
 * model, every home GPU (the requested one first), so every caller that names one GPU starts the same group.
 */
export function replicaGpus(model: ManagedLlmModel, gpu: number | number[] | null): number[] {
  if (gpu === null) return [];
  if (Array.isArray(gpu)) return [...new Set(gpu)];
  if (model.split_gpus && model.home.length > 1 && model.home.includes(gpu)) return [gpu, ...model.home.filter((index) => index !== gpu)];
  return [gpu];
}

function portFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = createServer();
    probe.once('error', () => resolve(false));
    probe.listen(port, '127.0.0.1', () => probe.close(() => resolve(true)));
  });
}

/**
 * Whether the server on `port` is the one started with `key`: `GET /props` (llama-server; `/v1/models` for
 * ninfer-serve, which has no `/props`) with a wrong key must be refused
 * (401) and with the right one answered (200). A process that took the port first knows no key: it either refuses
 * both or answers both.
 */
export async function proveReplica(port: number, key: string, timeoutMs = 5000, path = '/props'): Promise<boolean> {
  const status = (authorization: string): Promise<number> =>
    new Promise((resolve) => {
      const req = request({ host: '127.0.0.1', port, path, method: 'GET', agent: false, timeout: timeoutMs, headers: { authorization, connection: 'close' } }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on('timeout', () => req.destroy());
      req.on('error', () => resolve(0));
      req.end();
    });
  const wrong = await status(`Bearer ${randomToken(24)}`);
  if (wrong !== 401) return false;
  return (await status(`Bearer ${key}`)) === 200;
}

/** Starts and stops llama-server replicas, registers external upstreams, and tracks slot occupancy. */
export class ReplicaManager extends EventEmitter<ReplicaEvents> implements ReplicaControl {
  private readonly replicas = new Map<string, Replica>();
  private readonly reservedPorts = new Set<number>();

  /**
   * llama.cpp built for ROCm or Vulkan finds AMD and Intel cards by their own numbering: the scan in
   * `state/hardware.json` maps Moon-Pie's GPU numbers to it. Without the file, CUDA_VISIBLE_DEVICES alone, as before.
   */
  private cardEnv(gpus: readonly number[]): Record<string, string> {
    if (!gpus.length) return {};
    try {
      const file = join(this.stateDir, 'hardware.json');
      if (!existsSync(file)) return {};
      const state = HardwareStateSchema.parse(JSON.parse(readFileSync(file, 'utf8')));
      return state.gpus.length ? deviceEnv(gpus, state.gpus, state.hsa_override) : {};
    } catch {
      return {};
    }
  }

  constructor(
    private readonly config: ConfigStore,
    private readonly models: ModelRegistry,
    private readonly supervisor: Supervisor,
    private readonly secrets: Secrets,
    private readonly db: Database,
    private readonly log?: Logger,
    /** The data directory's `state/`: NInfer replicas' config files go in `state/ninfer/`. */
    private readonly stateDir: string = join(tmpdir(), `moonpie-state-${process.pid}`),
  ) {
    super();
  }

  /** Register every enabled `external` model, and drop replicas of externals that left the config. */
  syncExternal(): void {
    const wanted = new Map(this.models.list().filter((model) => model.type === 'external').map((model) => [model.id, model]));
    for (const replica of [...this.replicas.values()]) {
      if (replica.type !== 'external') continue;
      const model = wanted.get(replica.model);
      if (!model || model.type !== 'external' || model.url.replace(/\/+$/, '') !== replica.baseUrl) {
        this.removeExternal(replica);
      } else {
        replica.capacity = model.slots;
        replica.upstreamModel = model.upstream_model ?? model.id;
        replica.apiKeySecret = model.api_key_secret ?? null;
        wanted.delete(replica.model);
        this.emit('capacity', replica.model);
      }
    }
    for (const model of wanted.values()) {
      if (model.type === 'external') this.addExternal(model);
    }
  }

  private addExternal(model: Extract<LlmModel, { type: 'external' }>): void {
    const replica: Replica = {
      id: `${model.id}@external`,
      model: model.id,
      type: 'external',
      gpu: null,
      gpus: [],
      state: 'ready',
      capacity: model.slots,
      busy: 0,
      port: null,
      baseUrl: model.url.replace(/\/+$/, ''),
      upstreamModel: model.upstream_model ?? model.id,
      authorization: null,
      apiKeySecret: model.api_key_secret ?? null,
      startedAt: nowS(),
      loadS: 0,
      lastUsedAt: null,
      lastError: null,
      child: null,
      loras: [],
      ready: Promise.resolve(),
      idleWaiters: [],
      healthy: true,
    };
    this.replicas.set(replica.id, replica);
    this.emit('state', this.snapshot(replica));
    this.emit('capacity', replica.model);
  }

  private removeExternal(replica: Replica): void {
    replica.state = 'stopped';
    this.replicas.delete(replica.id);
    this.emit('state', this.snapshot(replica));
  }

  private snapshot(replica: Replica): ReplicaSnapshot {
    return {
      id: replica.id,
      model: replica.model,
      type: replica.type,
      gpu: replica.gpu,
      gpus: replica.gpus,
      state: replica.state,
      capacity: replica.capacity,
      busy: replica.busy,
      healthy: replica.healthy,
      pid: replica.child?.pid ?? null,
      port: replica.port,
      started_at: replica.startedAt,
      load_s: replica.loadS,
      last_used_at: replica.lastUsedAt,
      restarts: replica.child?.status().restarts ?? 0,
      last_error: replica.lastError,
      ...(replica.loras.length ? { loras: [...replica.loras] } : {}),
      ...(replica.offload ? { offload: replica.offload } : {}),
    };
  }

  listReplicas(): ReplicaSnapshot[] {
    return [...this.replicas.values()].map((replica) => this.snapshot(replica));
  }

  freeSlots(modelId: string): number {
    let free = 0;
    for (const replica of this.replicas.values()) {
      if (replica.model === modelId && replica.state === 'ready') free += Math.max(0, replica.capacity - replica.busy);
    }
    return free;
  }

  capacity(modelId: string): number {
    let total = 0;
    for (const replica of this.replicas.values()) {
      if (replica.model === modelId && (replica.state === 'ready' || replica.state === 'starting')) total += replica.capacity;
    }
    return total;
  }

  /** True when a replica of the model is ready or on its way. */
  hasLiveReplica(modelId: string): boolean {
    return [...this.replicas.values()].some(
      (replica) => replica.model === modelId && (replica.state === 'ready' || replica.state === 'starting'),
    );
  }

  private async allocatePort(): Promise<number> {
    const base = this.config.settings.llm.port_base;
    for (let port = base; port < base + 200; port += 1) {
      if (this.reservedPorts.has(port)) continue;
      if (await portFree(port)) {
        this.reservedPorts.add(port);
        return port;
      }
    }
    throw new Error(`no free loopback port in ${base}-${base + 199} for a replica`);
  }

  private logSwitch(replica: Replica, action: 'load' | 'unload' | 'evict', cause: string, durationMs: number | null, ok: boolean): void {
    this.db.run(
      'INSERT INTO switches (time, model, replica, gpu, action, cause, duration_ms, ok) VALUES (?,?,?,?,?,?,?,?)',
      nowS(),
      replica.model,
      replica.id,
      replica.gpu,
      action,
      cause,
      durationMs,
      ok ? 1 : 0,
    );
  }

  async ensureReplica(modelId: string, gpu: number | number[] | null, cause = 'requested'): Promise<ReplicaSnapshot> {
    const model = this.models.get(modelId);
    if (!model) throw new ApiError(404, 'model_not_found', `no model named ${modelId}`);
    if (model.type === 'lora') throw new ApiError(400, 'invalid_request', `${model.id} is a LoRA adapter: it runs on the replicas of ${model.base}`);
    if (model.type === 'external') {
      const replica = this.replicas.get(`${model.id}@external`);
      if (!replica) throw new ApiError(503, 'model_unavailable', `${modelId} is an external model that is not registered`);
      return this.snapshot(replica);
    }
    const gpus = replicaGpus(model, gpu);
    const id = `${model.id}@${gpus.length === 0 ? 'cpu' : `gpu${gpus.join('+')}`}`;
    const existing = this.replicas.get(id);
    if (existing && (existing.state === 'ready' || existing.state === 'starting' || existing.state === 'draining')) {
      if (existing.state === 'draining') this.setDraining(id, false);
      await existing.ready;
      return this.snapshot(existing);
    }
    if (existing) await this.dropReplica(existing);
    const replica = await this.spawnReplica(id, model, gpus, cause);
    await replica.ready;
    return this.snapshot(replica);
  }

  private async spawnReplica(id: string, model: ManagedLlmModel, gpus: number[], cause: string): Promise<Replica> {
    const ninfer = model.engine === 'ninfer';
    // Every adapter registered on this model now (a later one waits for the next start: "restart to apply"). A file
    // that went missing is left out, so one lost adapter never keeps the base model from loading.
    const loras = adapterFilesFor(this.models.all(), model.id).filter((file) => existsSync(file));
    if (ninfer) {
      // What NInfer cannot do is refused before anything starts, with the reason (docs/NINFER.md).
      const problems = ninferProblems({ ...model, home: gpus.length ? gpus : [] }, loras.length);
      if (gpus.length > 1) problems.push('NInfer runs one replica on one GPU');
      if (problems.length) throw new ApiError(400, 'invalid_request', `${model.id} cannot run on NInfer: ${problems.join('; ')}`);
    }
    const port = await this.allocatePort();
    // A file missing on the model's own drive comes back from its backup copy first (docs/OFFLOAD.md).
    const restored = await restoreFromBackup(model).catch((error: unknown) => {
      this.log?.warn({ model: model.id, backup_dir: model.backup_dir, err: errorMessage(error) }, 'restoring model files from the backup copy failed');
      return [] as string[];
    });
    if (restored.length) this.log?.info({ model: model.id, files: restored, backup_dir: model.backup_dir }, 'model files restored from the backup copy');
    // Split mode: where the experts go for this load, from the file and the RAM free right now.
    const split = gpus.length && !ninfer ? await offloadPlanFor(model) : { plan: null, warnings: [] as string[] };
    if (split.error) this.log?.warn({ model: model.id }, split.error);
    for (const warning of split.warnings) this.log?.warn({ model: model.id }, warning);
    if (split.plan) this.log?.info({ model: model.id, cpu_moe_layers: split.plan.cpu_moe_layers, expert_cache_mb: split.plan.expert_cache_mb, placement: split.plan.placement, notes: split.plan.notes }, 'split mode plan');
    // Every replica has a key of its own: llama-server on loopback is otherwise open to any local user (inference
    // without a key, quota or record; `/slots`, `/metrics`; prompt-cache probing). It goes in the environment (llama.cpp)
    // or a 0600 config file (NInfer), never argv, and only the gateway, the monitor and the model test send it.
    // `/health` stays open in both servers.
    const apiKey = randomToken(24);
    const authorization = `Bearer ${apiKey}`;
    const command = ninfer
      ? buildNinferCommand(model, { port, gpu: gpus[0] as number, apiKey, defaultBinary: this.config.settings.llm.ninfer_binary, configDir: join(this.stateDir, 'ninfer'), replicaId: id })
      : { ...buildLlamaCommand(model, { port, gpu: gpus.length ? gpus : null, defaultBinary: this.config.settings.llm.binary, loras, offload: split.plan }), configFile: null };
    const childId = `llm-${id.replace(/[^A-Za-z0-9._-]/g, '-')}`;
    await this.supervisor.remove(childId);
    const child = this.supervisor.add({
      id: childId,
      kind: 'llm',
      cmd: command.cmd,
      args: command.args,
      env: ninfer ? command.env : { ...command.env, ...this.cardEnv(gpus), LLAMA_API_KEY: apiKey },
      redact: [apiKey],
      health: {
        url: `http://127.0.0.1:${port}/health`,
        intervalMs: 5000,
        startTimeoutMs: model.load_timeout_s * 1000,
        // What answered /health must be this replica: it knows the key (and refuses a wrong one).
        verify: () => proveReplica(port, apiKey, 5000, ninfer ? '/v1/models' : '/props'),
      },
      restart: { enabled: true, minDelayMs: 2000, maxDelayMs: 60_000, maxRestarts: 3, onlyAfterHealthy: true },
      stopTimeoutMs: 15_000,
    });
    const replica: Replica = {
      id,
      model: model.id,
      type: 'llama-server',
      gpu: gpus[0] ?? null,
      gpus,
      state: 'starting',
      capacity: model.parallel,
      busy: 0,
      port,
      baseUrl: `http://127.0.0.1:${port}`,
      upstreamModel: model.id,
      authorization,
      startedAt: nowS(),
      loadS: null,
      lastUsedAt: null,
      lastError: null,
      child,
      loras: ninfer ? [] : loras,
      offload: split.plan ? { ...split.plan, warnings: split.warnings } : null,
      configFile: command.configFile,
      ready: Promise.resolve(),
      idleWaiters: [],
      healthy: false,
    };
    this.replicas.set(id, replica);
    this.emit('state', this.snapshot(replica));
    const startedAt = Date.now();

    child.on('healthy', (loadS) => {
      if (replica.state !== 'starting') return;
      replica.loadS = loadS;
      replica.healthy = true;
      replica.state = 'ready';
      replica.lastError = null;
      this.logSwitch(replica, 'load', cause, Date.now() - startedAt, true);
      this.emit('state', this.snapshot(replica));
      this.emit('capacity', replica.model);
      // Keep the backup copy current once the model is up (the load reads the SSD first).
      void backupInBackground(model, (copied, error) => {
        if (error) this.log?.warn({ model: model.id, backup_dir: model.backup_dir, err: error.message }, 'backup copy of the model failed');
        else if (copied.length) this.log?.info({ model: model.id, files: copied }, 'model files copied to the backup drive');
      });
    });
    child.on('state', (state) => {
      if (replica.state === 'stopping' || replica.state === 'stopped') return;
      if (state === 'backoff' || state === 'starting') {
        // The process died and is being restarted: its in-flight requests are gone with it.
        replica.healthy = false;
        if (replica.state === 'ready' || replica.state === 'draining') {
          replica.state = 'starting';
          this.emit('state', this.snapshot(replica));
        }
      } else if (state === 'unhealthy') {
        replica.healthy = false;
        this.emit('state', this.snapshot(replica));
      } else if (state === 'running') {
        replica.healthy = true;
      } else if (state === 'failed') {
        replica.state = 'failed';
        replica.healthy = false;
        replica.lastError = `${ninfer ? 'ninfer-serve' : 'llama-server'} did not stay up; see ${child.status().log_file ?? 'its log'}`;
        this.logSwitch(replica, 'load', cause, Date.now() - startedAt, false);
        // The record stays (state and error for the pool and the UI), but it owns nothing any more: the port goes back
        // to the free list and the child, whose argv still names that port, is forgotten, so neither a restart of it
        // nor dropping the record later can touch a port another replica has been given since (2026-12-14: a failed
        // replica's later drop freed the port of the replica that had taken it, and the retry was given it again).
        this.reservedPorts.delete(port);
        replica.port = null;
        replica.child = null;
        void this.supervisor.remove(child.id).catch((error: unknown) => this.log?.warn({ replica: id, err: errorMessage(error) }, 'removing a failed replica\'s child failed'));
        this.emit('state', this.snapshot(replica));
        this.emit('failed', replica.model, replica.lastError, !this.hasLiveReplica(replica.model));
      }
    });

    replica.ready = new Promise<void>((resolve, reject) => {
      const onState = (snapshot: ReplicaSnapshot): void => {
        if (snapshot.id !== id) return;
        if (snapshot.state === 'ready') {
          this.off('state', onState);
          resolve();
        } else if (snapshot.state === 'failed' || snapshot.state === 'stopped' || snapshot.state === 'stopping') {
          this.off('state', onState);
          reject(new ApiError(503, 'model_unavailable', `${model.id} could not be started: ${snapshot.last_error ?? snapshot.state}`));
        }
      };
      this.on('state', onState);
    });
    // Callers that do not await `ready` must not crash the process on a failed load.
    replica.ready.catch(() => undefined);
    child.start().catch((error: unknown) => {
      replica.lastError = errorMessage(error);
    });
    return replica;
  }

  setDraining(id: string, draining: boolean): void {
    const replica = this.replicas.get(id);
    if (!replica) return;
    if (draining && replica.state === 'ready') replica.state = 'draining';
    else if (!draining && replica.state === 'draining') replica.state = 'ready';
    else return;
    this.emit('state', this.snapshot(replica));
    if (!draining) this.emit('capacity', replica.model);
  }

  async stopReplica(id: string, options: { drain?: boolean; cause?: string } = {}): Promise<void> {
    const replica = this.replicas.get(id);
    if (!replica) return;
    if (replica.type === 'external') throw new ApiError(409, 'conflict', 'external models are never stopped by Moon-Pie');
    if (options.drain && replica.busy > 0) {
      this.setDraining(id, true);
      await new Promise<void>((resolve) => replica.idleWaiters.push(resolve));
    }
    if (replica.state === 'stopping' || replica.state === 'stopped') return;
    const startedAt = Date.now();
    replica.state = 'stopping';
    this.emit('state', this.snapshot(replica));
    await this.dropReplica(replica);
    this.logSwitch(replica, options.cause?.startsWith('evict') ? 'evict' : 'unload', options.cause ?? 'requested', Date.now() - startedAt, true);
  }

  private async dropReplica(replica: Replica): Promise<void> {
    if (replica.child) await this.supervisor.remove(replica.child.id);
    if (replica.port !== null) this.reservedPorts.delete(replica.port);
    // An NInfer replica's config file holds its key: gone with the process.
    if (replica.configFile) rmSync(replica.configFile, { force: true });
    replica.state = 'stopped';
    replica.healthy = false;
    this.replicas.delete(replica.id);
    this.emit('state', this.snapshot(replica));
  }

  /**
   * Bind a free slot of the least-loaded ready replica, or null when every slot is busy. With `constraint.loras` (a
   * LoRA library entry), only a replica that loaded all of those adapter files.
   */
  tryAcquire(modelId: string, constraint?: { loras?: string[] }): SlotLease | null {
    let best: Replica | null = null;
    const needs = constraint?.loras ?? [];
    for (const replica of this.replicas.values()) {
      if (replica.model !== modelId || replica.state !== 'ready' || replica.busy >= replica.capacity) continue;
      if (needs.some((file) => !replica.loras.includes(file))) continue;
      if (!best || replica.busy / replica.capacity < best.busy / best.capacity) best = replica;
    }
    if (!best) return null;
    const replica = best;
    replica.busy += 1;
    replica.lastUsedAt = nowS();
    this.emit('occupancy', replica.id, replica.busy, replica.capacity);
    let released = false;
    return {
      replicaId: replica.id,
      model: replica.model,
      baseUrl: replica.baseUrl,
      upstreamModel: replica.upstreamModel,
      authorization: this.authorizationOf(replica),
      loras: replica.loras,
      release: () => {
        if (released) return;
        released = true;
        replica.busy = Math.max(0, replica.busy - 1);
        replica.lastUsedAt = nowS();
        this.emit('occupancy', replica.id, replica.busy, replica.capacity);
        if (replica.busy === 0) {
          for (const waiter of replica.idleWaiters.splice(0)) waiter();
        }
        if (replica.state === 'ready') this.emit('capacity', replica.model);
      },
    };
  }

  /**
   * The `Authorization` header for a replica. An external model's token is read from its `secrets/` file each time, so
   * replacing the file (a rotated upstream key) applies to the next request without a restart or a config change.
   */
  private authorizationOf(replica: Replica): string | null {
    if (!replica.apiKeySecret) return replica.authorization;
    // Checked again here, not only in the config schema: one of Moon-Pie's own secrets is never sent upstream.
    if (!isUpstreamTokenSecretName(replica.apiKeySecret)) return null;
    const token = this.secrets.read(replica.apiKeySecret);
    return token ? `Bearer ${token}` : null;
  }

  /** The `Authorization` header a replica takes (its own key, or an external's token); null for an unknown id. */
  authorizationFor(replicaId: string): string | null {
    const replica = this.replicas.get(replicaId);
    return replica ? this.authorizationOf(replica) : null;
  }

  /** Address of a ready replica, for calls that do not occupy a slot. */
  endpoint(modelId: string): { baseUrl: string; upstreamModel: string; authorization: string | null } | null {
    for (const replica of this.replicas.values()) {
      if (replica.model === modelId && replica.state === 'ready') {
        return { baseUrl: replica.baseUrl, upstreamModel: replica.upstreamModel, authorization: this.authorizationOf(replica) };
      }
    }
    return null;
  }

  /** Stop every managed replica (shutdown). External replicas are left alone. */
  async stopAll(): Promise<void> {
    const managed = [...this.replicas.values()].filter((replica) => replica.type === 'llama-server');
    await Promise.all(managed.map((replica) => this.stopReplica(replica.id, { cause: 'shutdown' }).catch(() => undefined)));
  }
}

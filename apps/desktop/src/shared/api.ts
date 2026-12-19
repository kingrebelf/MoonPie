/**
 * The IPC contract. One entry per channel: a zod schema for the request (validated in the main process on every
 * call) and the TypeScript type of the response. The renderer calls `window.moonpie.invoke(channel, request)`.
 */
import { z } from 'zod';
import { MAX_INSTRUCTIONS, SamplingOverrideSchema } from './agent-prefs.js';
import { MAX_FLEET_CONCURRENCY } from './types.js';
import { CHECKPOINT_TURN_ID, type AgentCheckpointList, type AgentRevertReport, type FrontierApprovalsResponse } from '@moonpie/shared';
import { AdminPasswordResetSchema, AgentProfileListSchema, UserCreateSchema, UserUpdateSchema, type User, type UserImpact, type UserList } from '@moonpie/shared';
import { MEMORY_IMPORT_CONFLICTS, MemoryImportCommitSchema, MemoryImportPreviewSchema, type MemoryImportPreview, type MemoryImportResult } from '@moonpie/shared';
import type {
  ApiKeyBrief,
  Approval,
  Bootstrap,
  ComputerCapabilities,
  ConnectionTest,
  DesktopSessionContext,
  DirListing,
  FleetDetail,
  FleetInfo,
  HarnessEvent,
  ImageData,
  InstructionsDoc,
  McpLogLine,
  McpServerView,
  MemoryDoc,
  MemorySearchHit,
  MemorySyncStatus,
  MemoryItem,
  ModelInfo,
  PermissionLogEntry,
  PermissionsState,
  ProjectsResult,
  ServerOverview,
  ServerProfile,
  ServerProject,
  SessionInfo,
  SessionOpenResult,
  Settings,
  SkillDoc,
  SkillImportResult,
  SkillInfo,
  SshHost,
  SshImportCandidate,
  SshStatus,
  SshTestResult,
  UpdateStatus,
  PreviousVersion,
} from './types.js';
import { AutoModeInputSchema } from './auto-mode.js';
import { scheduleChannels } from './schedules-api.js';
import { webhookChannels } from './webhooks-api.js';
import { trainingChannels } from './training-api.js';
import { avatarStudioChannels } from './avatar-studio-api.js';
import { AgentTuningPatchSchema, MAX_PRIORITY, MIN_PRIORITY } from './agent-tuning.js';
import { ServerSessionOptionsSchema, serverProjectChannels } from './server-projects-api.js';
import { mediaApi } from './media.js';
import { voiceIoApi } from './voice-io.js';
import { liveApi } from './live-api.js';
import { fileLinkApi } from './file-links.js';
import { containerApi, ContainerImageSchema } from './container.js';
import { browserApi } from './browser.js';
import { MAX_VERSIONS, type SessionVersions } from './branches.js';
import { hooksApi } from './hooks.js';
import { acceleratorProblem, extrasApi } from './desktop-extras.js';
import { modelsApi } from './models-api.js';

/* ------------------------------------------------------------ building blocks */

const id = z.string().min(1).max(200);
const text = (max: number) => z.string().max(max);
const absPath = z.string().min(1).max(4096);
export const PermissionModeSchema = z.enum(['plan', 'ask', 'auto', 'bypass']);

export const EnvSpecSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('local'), cwd: absPath }),
  z.object({ kind: z.literal('ssh'), hostId: id, cwd: absPath }),
  z.object({ kind: z.literal('project'), serverId: id, projectId: id, projectName: text(200) }),
  z.object({ kind: z.literal('container'), cwd: absPath, image: ContainerImageSchema, network: z.boolean() }),
]);

export const RuleSetSchema = z.object({
  allow: z.array(text(500)).max(500),
  ask: z.array(text(500)).max(500),
  deny: z.array(text(500)).max(500),
});

export const PermissionResponseSchema = z.object({
  decision: z.enum(['allow_once', 'allow_always', 'deny']),
  /** `workspace` is handled by the app: the rule is saved for this workspace and applied to the running session. */
  scope: z.enum(['session', 'persistent', 'workspace']).optional(),
  rule: text(500).optional(),
  feedback: text(4000).optional(),
});
export type PermissionAnswer = z.infer<typeof PermissionResponseSchema>;

export const AttachmentSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('image'),
    name: text(260),
    mimeType: z.enum(['image/png', 'image/jpeg', 'image/webp', 'image/gif']),
    /** About 12 MB of image at most. */
    dataBase64: z.string().max(16_000_000).regex(/^[A-Za-z0-9+/=]*$/),
  }),
  z.object({ kind: z.literal('file'), name: text(260), path: absPath }),
  z.object({ kind: z.literal('text'), name: text(260), text: text(400_000) }),
]);

const httpUrl = z
  .string()
  .max(2000)
  .refine((v) => {
    try {
      const u = new URL(v);
      return (u.protocol === 'http:' || u.protocol === 'https:') && !u.username && !u.password;
    } catch {
      return false;
    }
  }, 'must be an http(s) URL without credentials');

const SshHostInput = z.object({
  id: id.optional(),
  name: z.string().trim().min(1).max(80),
  host: z.string().trim().min(1).max(255).regex(/^[A-Za-z0-9._:%\-[\]]+$/, 'not a valid host name or address'),
  port: z.number().int().min(1).max(65535),
  username: z.string().trim().min(1).max(64).regex(/^[^\s:@/\\]+$/, 'not a valid user name'),
  auth: z.enum(['key', 'agent', 'password']),
  keyPath: absPath.nullable(),
  jumpHostId: id.nullable(),
  keepaliveSec: z.number().int().min(0).max(3600),
  defaultCwd: absPath.nullable(),
  /** Password or key passphrase. `undefined` keeps what is stored, `null` clears it. */
  secret: z.string().max(4096).nullable().optional(),
});
export type SshHostInput = z.infer<typeof SshHostInput>;

const McpServerInput = z.object({
  originalName: z.string().max(64).optional(),
  name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$/, 'letters, digits, dash and underscore; at most 48 characters'),
  transport: z.enum(['stdio', 'http']),
  command: text(1000).nullable(),
  args: z.array(text(2000)).max(64),
  cwd: absPath.nullable(),
  url: httpUrl.nullable(),
  enabled: z.boolean(),
  /** Values to store in the keychain. A key that is listed in `envKeys` / `headerKeys` but absent here keeps its value. */
  env: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), text(8000)).optional(),
  headers: z.record(z.string().regex(/^[A-Za-z0-9-]+$/), text(8000)).optional(),
  envKeys: z.array(z.string().max(100)).max(64),
  headerKeys: z.array(z.string().max(100)).max(64),
});
export type McpServerInput = z.infer<typeof McpServerInput>;

const MemoryScopeRefSchema = z.discriminatedUnion('scope', [
  z.object({ scope: z.literal('global') }),
  z.object({ scope: z.literal('project'), env: EnvSpecSchema }),
]);

/** Deep-partial settings patch. Server profiles, SSH hosts and MCP servers have their own channels. */
export const SwarmModeSchema = z.enum(['off', 'auto', 'always']);

export const SettingsPatchSchema = z
  .object({
    onboarded: z.boolean(),
    activeServerId: id.nullable(),
    defaults: z
      .object({
        model: z.string().min(1).max(200),
        permissionMode: PermissionModeSchema,
        contextWindow: z.number().int().min(2048).max(2_000_000),
        maxTurns: z.number().int().min(0).max(100_000),
      })
      .partial(),
    /** Global sampling: every field of a sampling layer (shared/agent-prefs.ts). */
    sampling: SamplingOverrideSchema,
    models: z.record(
      z.string().max(200),
      z.object({ contextWindow: z.number().int().min(2048).max(2_000_000).optional(), vision: z.boolean().nullable().optional(), sampling: SamplingOverrideSchema.optional() }),
    ),
    /** Custom instructions. `workspaces` replaces the whole map (keys are `workspaceKey` values). */
    instructions: z
      .object({
        global: z.string().max(MAX_INSTRUCTIONS),
        workspaces: z.record(z.string().min(1).max(4096), z.string().max(MAX_INSTRUCTIONS)).refine((r) => Object.keys(r).length <= 500, 'too many workspaces'),
      })
      .partial(),
    appearance: z
      .object({
        /** The design system's theme choice. Kept small: a few options and at most 24 custom palettes of three colours. */
        theme: z
          .record(z.string().max(40), z.unknown())
          .nullable()
          .refine((v) => v === null || JSON.stringify(v).length <= 16_000, 'theme is too large'),
        bg: z.object({ dark: z.string().regex(/^#[0-9a-fA-F]{6}$/), light: z.string().regex(/^#[0-9a-fA-F]{6}$/) }).nullable(),
      })
      .partial()
      .strict(),
    tools: z.object({ disabled: z.array(z.string().max(200)).max(500) }),
    shell: z.object({ path: absPath.nullable() }),
    memory: z.object({ auto: z.boolean(), syncServerId: z.string().min(1).max(200).nullable(), syncAuto: z.boolean(), saveBeforeCompaction: z.boolean(), sessionRecall: z.boolean() }).partial(),
    computer: z
      .object({
        confirmInAsk: z.boolean(),
        maxWidth: z.number().int().min(640).max(3840),
        maxHeight: z.number().int().min(480).max(2160),
        panicHotkey: z.string().min(1).max(64),
        displayId: z.string().min(1).max(64).nullable(),
      })
      .partial(),
    browser: z.object({ showWindow: z.boolean(), autoSubmit: z.boolean() }).partial(),
    // skipVersion can only be cleared from the window ("Allow it again"); the main process sets it on a rollback.
    updates: z.object({ source: z.enum(['auto', 'server', 'github', 'off']), channel: z.enum(['stable', 'prerelease']), autoDownload: z.boolean(), skipVersion: z.null() }).partial(),
    notifications: z.object({ approval: z.boolean(), finished: z.boolean(), chats: z.boolean(), serverAlerts: z.boolean() }).partial(),
    fleet: z.object({ defaultConcurrency: z.number().int().min(1).max(64) }).partial(),
    security: z.object({ allowWeakSecretStorage: z.boolean() }).partial(),
    container: z.object({ runtime: z.enum(['auto', 'docker', 'podman']), defaultImage: ContainerImageSchema, defaultNetwork: z.boolean(), stopOnQuit: z.boolean() }).partial(),
    swarm: z
      .object({
        mode: SwarmModeSchema,
        maxParallel: z.number().int().min(0).max(64),
        maxGpus: z.number().int().min(1).max(16).nullable(),
        isolation: z.enum(['locks', 'worktrees']),
        budget: z.object({ maxAgents: z.number().int().min(2).max(64), maxTokens: z.number().int().min(10_000).max(100_000_000), maxMinutes: z.number().int().min(1).max(1440) }).partial(),
        orchestratorModel: z.string().min(1).max(200).nullable(),
        workerModel: z.string().min(1).max(200).nullable(),
      })
      .partial(),
    agentTuning: AgentTuningPatchSchema,
    desktop: z
      .object({
        openAtLogin: z.boolean(),
        startHidden: z.boolean(),
        keepAwake: z.enum(['off', 'runs', 'runs-and-schedules']),
        quickAskHotkey: z
          .string()
          .max(64)
          .refine((v) => acceleratorProblem(v) === null, 'not a usable shortcut')
          .nullable(),
        quickAskFolder: absPath.nullable(),
      })
      .partial()
      .strict(),
    /** Sub-agent profiles (docs/AGENT-PROFILES.md); `custom` replaces the whole list. */
    agentProfiles: z.object({ builtins: z.boolean(), custom: AgentProfileListSchema }).partial(),
  })
  .partial()
  .strict();
export type SettingsPatch = z.infer<typeof SettingsPatchSchema>;

const FleetPriority = z.number().int().min(MIN_PRIORITY).max(MAX_PRIORITY);

const FleetTaskInput = z.object({
  label: text(200),
  prompt: z.string().min(1).max(200_000),
  env: EnvSpecSchema,
  /** Higher runs first among the fleet's queued tasks. Default 0. */
  priority: FleetPriority.optional(),
});

const KeyFields = z
  .object({
    name: z.string().trim().min(1).max(64),
    scopes: z.array(z.string().max(40)).min(1).max(20),
    models: z.array(z.string().max(200)).max(50),
    rpm: z.number().int().min(0),
    tpm: z.number().int().min(0),
    max_concurrent: z.number().int().min(0),
    monthly_token_quota: z.number().int().min(0),
    daily_job_quota: z.number().int().min(0),
    /** CIDR allow-list; empty = any address. */
    ip_allow: z.array(z.string().regex(/^[0-9A-Fa-f:.]+(\/\d{1,3})?$/, 'not an address or CIDR range').max(60)).max(50),
    /** Epoch seconds, or null for no expiry. */
    expires_at: z.number().positive().nullable(),
    priority: z.enum(['interactive', 'standard', 'batch']),
    enabled: z.boolean(),
    note: text(1000),
  })
  .partial();

/* ------------------------------------------------------------------ channels */

interface ChannelDef<S extends z.ZodType, R> {
  schema: S;
  /** Phantom: the response type. */
  readonly __res?: R;
}
function ch<R>() {
  return <S extends z.ZodType>(schema: S): ChannelDef<S, R> => ({ schema });
}
const none = z.undefined().or(z.null()).optional();

export const api = {
  /* app */
  'app.bootstrap': ch<Bootstrap>()(none),
  'app.window': ch<void>()(z.object({ action: z.enum(['minimize', 'maximize', 'close', 'fullscreen', 'devtools']) })),
  'app.openExternal': ch<boolean>()(z.object({ url: z.string().max(4000) })),
  /** A server address from a `moonpie://connect` link that has not been shown yet (read once, then cleared). */
  'app.pendingConnect': ch<{ server: string } | null>()(none),
  /** A server address on the clipboard, offered as a suggestion on the onboarding screen. Read only when asked. */
  'app.clipboardServer': ch<{ server: string } | null>()(none),
  'app.pickFolder': ch<string | null>()(z.object({ title: text(120).optional(), defaultPath: absPath.optional() })),
  'app.pickFile': ch<string | null>()(
    z.object({ title: text(120).optional(), defaultPath: absPath.optional(), extensions: z.array(z.string().regex(/^[A-Za-z0-9]+$/)).max(20).optional() }),
  ),
  'app.openFolder': ch<boolean>()(z.object({ path: absPath })),
  'app.diagnostics': ch<{ path: string | null }>()(none),
  /**
   * Change the data folder (null = back to the default). `copy` copies the current data there and verifies it;
   * `use-existing` only points the app at the folder (it uses what is there, or starts fresh). The old folder is
   * never deleted. Takes effect after a restart.
   */
  'app.setDataDir': ch<{ restartRequired: boolean; copied: { files: number; bytes: number } | null }>()(z.object({ path: absPath.nullable(), mode: z.enum(['copy', 'use-existing']).default('copy') })),
  'app.relaunch': ch<void>()(none),
  'app.panic': ch<{ stopped: number }>()(none),
  'app.notifyTest': ch<boolean>()(none),
  /** Save a small text file the user asked to export (a theme file) through the native save dialog. */
  'app.saveText': ch<{ path: string | null }>()(z.object({ name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,80}$/), content: z.string().max(200_000) })),
  /** Small UI state restored at the next start: last screen, open session, panel sizes. */
  'app.saveUi': ch<void>()(z.object({ state: z.record(z.string().max(64), z.union([z.string().max(2000), z.number(), z.boolean(), z.null()])) })),

  /* settings */
  'settings.get': ch<Settings>()(none),
  'settings.update': ch<Settings>()(SettingsPatchSchema),

  /* server profiles */
  'servers.test': ch<ConnectionTest>()(
    z.union([z.object({ serverId: id }), z.object({ url: httpUrl, apiKey: z.string().max(400).optional() })]),
  ),
  'servers.save': ch<ServerProfile>()(
    z.object({
      id: id.optional(),
      name: z.string().trim().min(1).max(80),
      url: httpUrl,
      /** `undefined` keeps the stored key. */
      apiKey: z.string().min(1).max(400).optional(),
      scopes: z.array(z.string().max(40)).max(40).optional(),
      makeActive: z.boolean().optional(),
    }),
  ),
  'servers.remove': ch<void>()(z.object({ serverId: id })),
  'servers.models': ch<{ models: ModelInfo[]; defaultModel: string | null; error?: string }>()(z.object({ serverId: id })),
  'servers.testVision': ch<{ vision: boolean | null; detail: string }>()(z.object({ serverId: id, model: z.string().min(1).max(200) })),

  /* server panel (monitor / admin) */
  'server.overview': ch<ServerOverview>()(z.object({ serverId: id })),
  'server.keys.list': ch<{ keys: ApiKeyBrief[] }>()(z.object({ serverId: id })),
  'server.keys.create': ch<{ key: string; api_key: ApiKeyBrief }>()(z.object({ serverId: id, fields: KeyFields.required({ name: true, scopes: true }) })),
  'server.keys.update': ch<ApiKeyBrief>()(z.object({ serverId: id, keyId: id, fields: KeyFields })),
  'server.keys.rotate': ch<{ key: string; api_key: ApiKeyBrief }>()(z.object({ serverId: id, keyId: id })),
  'server.keys.remove': ch<void>()(z.object({ serverId: id, keyId: id })),
  /* server user accounts (docs/ACCOUNTS.md; needs an `admin` key, and owner accounts stay a signed-in owner's) */
  'server.users.list': ch<UserList>()(z.object({ serverId: id })),
  'server.users.create': ch<User>()(z.object({ serverId: id, body: UserCreateSchema })),
  'server.users.update': ch<User>()(z.object({ serverId: id, userId: id, body: UserUpdateSchema })),
  'server.users.impact': ch<UserImpact>()(z.object({ serverId: id, userId: id })),
  'server.users.remove': ch<void>()(z.object({ serverId: id, userId: id, deleteKeys: z.boolean() })),
  'server.users.resetPassword': ch<void>()(z.object({ serverId: id, userId: id, body: AdminPasswordResetSchema })),
  'server.llm.start': ch<void>()(z.object({ serverId: id, model: z.string().min(1).max(200), gpu: z.number().int().min(0).max(64).nullable() })),
  'server.llm.stop': ch<void>()(z.object({ serverId: id, replicaId: id })),
  'server.pool.scene': ch<void>()(z.object({ serverId: id, scene: z.string().regex(/^[a-z0-9][a-z0-9-]{0,47}$/) })),
  'server.pool.action': ch<void>()(
    z.object({
      serverId: id,
      action: z.enum(['model.load', 'model.unload', 'gpu.drain', 'gpu.resume']),
      target: z.string().min(1).max(200),
    }),
  ),

  /* server projects */
  'projects.list': ch<ProjectsResult>()(z.object({ serverId: id })),
  'projects.create': ch<ServerProject>()(
    z.object({
      serverId: id,
      name: z.string().trim().min(1).max(80),
      description: text(1000),
      origin: z.discriminatedUnion('type', [
        z.object({ type: z.literal('empty') }),
        z.object({ type: z.literal('template'), template: z.string().min(1).max(80) }),
        z.object({ type: z.literal('git'), url: z.string().min(1).max(2000) }),
      ]),
    }),
  ),
  'projects.remove': ch<void>()(z.object({ serverId: id, projectId: id })),
  'projects.startSession': ch<SessionInfo>()(
    z.object({ serverId: id, projectId: id, projectName: text(200), prompt: z.string().min(1).max(200_000), model: z.string().min(1).max(200), permissionMode: PermissionModeSchema, incognito: z.boolean().optional(), options: ServerSessionOptionsSchema.optional() }),
  ),

  /* environments */
  'env.browse': ch<DirListing>()(
    z.object({
      target: z.discriminatedUnion('kind', [
        z.object({ kind: z.literal('local') }),
        z.object({ kind: z.literal('ssh'), hostId: id }),
        z.object({ kind: z.literal('project'), serverId: id, projectId: id }),
      ]),
      /** Empty = home directory (or the workspace root for a project). */
      path: z.string().max(4096),
    }),
  ),
  'env.searchFiles': ch<{ files: string[]; truncated: boolean }>()(z.object({ env: EnvSpecSchema, query: text(200), limit: z.number().int().min(1).max(100).optional() })),
  'env.addRecent': ch<string[]>()(z.object({ path: absPath })),

  /* ssh hosts */
  'ssh.save': ch<SshHost>()(SshHostInput),
  'ssh.remove': ch<void>()(z.object({ hostId: id })),
  'ssh.test': ch<SshTestResult>()(z.object({ hostId: id })),
  'ssh.status': ch<SshStatus[]>()(none),
  'ssh.disconnect': ch<void>()(z.object({ hostId: id })),
  'ssh.importScan': ch<{ path: string; candidates: SshImportCandidate[]; error?: string }>()(z.object({ path: absPath.optional() })),
  'ssh.importApply': ch<SshHost[]>()(z.object({ path: absPath.optional(), aliases: z.array(z.string().max(255)).min(1).max(500) })),
  'ssh.hostkeyAnswer': ch<void>()(z.object({ requestId: id, trust: z.boolean() })),
  'ssh.knownHosts': ch<{ path: string; entries: { host: string; keyType: string; fingerprint: string }[] }>()(none),
  'ssh.forgetHostKey': ch<number>()(z.object({ host: z.string().min(1).max(300) })),

  /* sessions */
  'sessions.list': ch<SessionInfo[]>()(none),
  'sessions.create': ch<SessionInfo>()(
    z.object({
      /** Where it works; may be left out only for an incognito session in a temporary folder (`scratch`). */
      env: EnvSpecSchema.optional(),
      /** Incognito (docs/INCOGNITO.md): kept in memory only and discarded when it closes. */
      incognito: z.boolean().optional(),
      /** Incognito only: work in a fresh temporary folder (deleted when the session closes) instead of `env`. */
      scratch: z.boolean().optional(),
      serverId: id.optional(),
      model: z.string().min(1).max(200).optional(),
      permissionMode: PermissionModeSchema.optional(),
      title: text(200).optional(),
      /** Required to create a session that starts in bypass mode. */
      confirmBypass: z.boolean().optional(),
      /** `orchestrator`: a coordinator session that runs workers (docs/SWARM.md). */
      kind: z.enum(['agent', 'orchestrator']).optional(),
      orchestratorModel: z.string().min(1).max(200).nullable().optional(),
      workerModel: z.string().min(1).max(200).nullable().optional(),
    }).refine((b) => !!b.env || (b.incognito === true && b.scratch === true), 'choose where the session works'),
  ),
  'sessions.open': ch<SessionOpenResult>()(z.object({ sessionId: id })),
  'sessions.send': ch<{ steered: boolean }>()(z.object({ sessionId: id, text: text(400_000), attachments: z.array(AttachmentSchema).max(20).optional() })),
  'sessions.interrupt': ch<boolean>()(z.object({ sessionId: id })),
  'sessions.rename': ch<SessionInfo>()(z.object({ sessionId: id, title: z.string().trim().min(1).max(200) })),
  'sessions.pin': ch<SessionInfo>()(z.object({ sessionId: id, pinned: z.boolean() })),
  'sessions.archive': ch<SessionInfo>()(z.object({ sessionId: id, archived: z.boolean() })),
  'sessions.delete': ch<void>()(z.object({ sessionId: id })),
  'sessions.fork': ch<SessionInfo>()(z.object({ sessionId: id, upToMessage: z.number().int().min(0).optional(), atMessage: id.optional() })),
  /* edit, regenerate, versions (shared/branches.ts, main/branches.ts) */
  'sessions.versions': ch<SessionVersions>()(z.object({ sessionId: id })),
  'sessions.editMessage': ch<SessionVersions>()(z.object({ sessionId: id, messageId: id, text: z.string().trim().min(1).max(400_000) })),
  'sessions.regenerate': ch<SessionVersions>()(z.object({ sessionId: id, messageId: id })),
  'sessions.switchVersion': ch<SessionVersions>()(z.object({ sessionId: id, key: id, index: z.number().int().min(0).max(MAX_VERSIONS) })),
  'sessions.deleteExchange': ch<SessionVersions>()(z.object({ sessionId: id, messageId: id })),
  'sessions.setMode': ch<SessionInfo>()(z.object({ sessionId: id, mode: PermissionModeSchema, confirmBypass: z.boolean().optional() })),
  'sessions.setModel': ch<SessionInfo>()(z.object({ sessionId: id, model: z.string().min(1).max(200) })),
  'sessions.setEnv': ch<SessionInfo>()(z.object({ sessionId: id, env: EnvSpecSchema })),
  'sessions.setComputerUse': ch<SessionInfo>()(z.object({ sessionId: id, enabled: z.boolean() })),
  'sessions.compact': ch<boolean>()(z.object({ sessionId: id })),
  /** The context meter and session info panel: tokens in context and their split, environment, MCP servers. */
  'sessions.context': ch<DesktopSessionContext>()(z.object({ sessionId: id })),
  /**
   * Custom instructions and sampling of one session (`null` clears the session's own value). An idle agent is rebuilt
   * at its next message; a running one has to finish first.
   */
  'sessions.setAgentPrefs': ch<SessionInfo>()(
    z.object({ sessionId: id, instructions: z.string().max(MAX_INSTRUCTIONS).nullable().optional(), sampling: SamplingOverrideSchema.nullable().optional() }),
  ),
  /** Swarm mode of one session (`inherit` follows Settings), and the models of an orchestrator session. */
  'sessions.setSwarm': ch<SessionInfo>()(
    z.object({ sessionId: id, swarm: z.enum(['inherit', 'off', 'auto', 'always']).optional(), orchestratorModel: z.string().min(1).max(200).nullable().optional(), workerModel: z.string().min(1).max(200).nullable().optional() }),
  ),
  /** A message from the user to one worker of an orchestrator or swarm session (its tab's composer). */
  'sessions.messageWorker': ch<{ delivered: string }>()(z.object({ sessionId: id, workerId: id, text: text(200_000) })),
  'sessions.stopTeam': ch<boolean>()(z.object({ sessionId: id })),
  /** `GET /api/llm/capacity` of a server: replicas, slots and what the pool could add (the swarm view). */
  'server.capacity': ch<unknown>()(z.object({ serverId: id.nullable() })),
  /** Approvals of the frontier CLIs on the active server (docs/FRONTIER-CLIS.md); `wait` long-polls. Null: none there. */
  'frontier.approvals': ch<FrontierApprovalsResponse | null>()(z.object({ since: z.number().int().min(0).nullable(), wait: z.number().int().min(0).max(25) })),
  'frontier.answer': ch<boolean>()(z.object({ id, decision: z.enum(['allow_once', 'allow_always', 'deny']), feedback: z.string().max(2000).optional() })),
  'sessions.permission': ch<boolean>()(z.object({ sessionId: id, requestId: id, response: PermissionResponseSchema })),
  'sessions.answer': ch<boolean>()(
    z.object({ sessionId: id, requestId: id, answer: z.union([text(20_000), z.array(text(2000)).max(50)]), cancelled: z.boolean().optional() }),
  ),
  'sessions.toolImages': ch<ImageData[]>()(z.object({ sessionId: id, toolCallId: id })),
  /** Undo for agent file edits (docs/AGENT-UNDO.md): the turns with saved file changes, and reverting them. */
  'sessions.checkpoints': ch<AgentCheckpointList>()(z.object({ sessionId: id })),
  'sessions.revertCheckpoint': ch<AgentRevertReport>()(
    z
      .object({ sessionId: id, turnId: z.string().regex(CHECKPOINT_TURN_ID).optional(), all: z.literal(true).optional(), skipConflicts: z.boolean().optional() })
      .refine((b) => (b.turnId ? !b.all : b.all === true), 'give a turn or all'),
  ),
  'sessions.export': ch<{ path: string | null }>()(z.object({ sessionId: id, format: z.enum(['md', 'json']) })),

  /* fleet */
  'fleet.list': ch<FleetInfo[]>()(none),
  'fleet.create': ch<FleetInfo>()(
    z.object({
      name: z.string().trim().min(1).max(120),
      tasks: z.array(FleetTaskInput).min(1).max(500),
      concurrency: z.number().int().min(1).max(MAX_FLEET_CONCURRENCY),
      model: z.string().min(1).max(200),
      serverId: id.optional(),
      permissionMode: PermissionModeSchema,
      confirmBypass: z.boolean().optional(),
      /** `server`: run as a server fleet (`/api/fleets`). Every task must use the same server project. */
      runOn: z.enum(['local', 'server']).default('local'),
    }),
  ),
  'fleet.get': ch<FleetDetail>()(z.object({ fleetId: id })),
  'fleet.agentEvents': ch<{ events: HarnessEvent[] }>()(z.object({ fleetId: id, taskId: id })),
  'fleet.steer': ch<boolean>()(z.object({ fleetId: id, taskId: id, text: z.string().min(1).max(100_000) })),
  'fleet.cancel': ch<number>()(z.object({ fleetId: id, taskId: id.optional() })),
  'fleet.retry': ch<number>()(z.object({ fleetId: id, taskIds: z.array(id).max(500).optional() })),
  'fleet.setConcurrency': ch<FleetInfo>()(z.object({ fleetId: id, concurrency: z.number().int().min(1).max(MAX_FLEET_CONCURRENCY) })),
  /**
   * Change the permission mode of one agent (`taskId`) or of the whole fleet (no `taskId`: every task, running or
   * queued, and every retry). A running agent switches before its next tool call. `bypass` needs `confirmBypass`.
   */
  'fleet.setPermissionMode': ch<FleetInfo>()(z.object({ fleetId: id, taskId: id.optional(), mode: PermissionModeSchema, confirmBypass: z.boolean().optional() })),
  /** Change a task's priority. A queued task moves in the queue at once; a running one keeps it for retries. */
  'fleet.setPriority': ch<FleetInfo>()(z.object({ fleetId: id, taskId: id, priority: FleetPriority })),
  'fleet.remove': ch<void>()(z.object({ fleetId: id })),
  'fleet.export': ch<{ path: string | null; content: string }>()(z.object({ fleetId: id, format: z.enum(['md', 'json']), save: z.boolean().optional() })),
  'fleet.answer': ch<boolean>()(
    z.object({ fleetId: id, taskId: id, requestId: id, answer: z.union([text(20_000), z.array(text(2000)).max(50)]), cancelled: z.boolean().optional() }),
  ),

  /* approvals inbox */
  'approvals.list': ch<Approval[]>()(none),
  'approvals.resolve': ch<number>()(z.object({ keys: z.array(z.string().max(600)).min(1).max(1000), response: PermissionResponseSchema })),

  /* permissions */
  'permissions.get': ch<PermissionsState>()(none),
  'permissions.setRules': ch<PermissionsState>()(z.object({ scope: z.string().min(1).max(5000), rules: RuleSetSchema })),
  'permissions.removeWorkspace': ch<PermissionsState>()(z.object({ scope: z.string().min(1).max(5000) })),
  'permissions.setProtected': ch<PermissionsState>()(
    z.object({ enabled: z.boolean(), extra: z.array(text(500)).max(200), autoApproveWebFetch: z.boolean().optional() }),
  ),
  'permissions.setAuto': ch<PermissionsState>()(AutoModeInputSchema),
  'permissions.checkRule': ch<{ ok: boolean; error?: string }>()(z.object({ rule: text(500) })),
  'permissions.log': ch<{ entries: PermissionLogEntry[] }>()(z.object({ limit: z.number().int().min(1).max(2000).optional() })),
  'permissions.clearLog': ch<void>()(none),

  /* memory */
  'memory.list': ch<{ items: MemoryItem[]; dir: string; error?: string }>()(MemoryScopeRefSchema),
  'memory.read': ch<MemoryDoc | null>()(z.object({ ref: MemoryScopeRefSchema, name: z.string().min(1).max(200) })),
  'memory.write': ch<MemoryItem>()(
    z.object({
      ref: MemoryScopeRefSchema,
      /** Set when renaming: the old memory is removed after the new one is written. */
      previousName: z.string().max(200).optional(),
      name: z.string().trim().min(1).max(120),
      description: text(500),
      type: z.enum(['user', 'feedback', 'project', 'reference']),
      content: text(200_000),
    }),
  ),
  'memory.delete': ch<boolean>()(z.object({ ref: MemoryScopeRefSchema, name: z.string().min(1).max(200) })),
  /** Delete several memories at once; answers the names that were deleted. */
  'memory.deleteMany': ch<{ deleted: string[]; failed: { name: string; error: string }[] }>()(
    z.object({ ref: MemoryScopeRefSchema, names: z.array(z.string().min(1).max(200)).min(1).max(2000) }),
  ),
  /** Keyword search over names, descriptions and bodies, best match first. */
  'memory.search': ch<{ hits: MemorySearchHit[]; error?: string }>()(z.object({ ref: MemoryScopeRefSchema, query: z.string().max(500), limit: z.number().int().min(1).max(200).optional() })),
  /** Every memory of a scope as Moon-Pie JSON or Markdown (docs/MEMORY-IMPORT-EXPORT.md); `save` opens the save dialog. */
  'memory.export': ch<{ path: string | null; content: string }>()(z.object({ ref: MemoryScopeRefSchema, format: z.enum(['json', 'markdown']), save: z.boolean().optional() })),
  /** What an import would add, duplicates flagged; nothing is saved. Text (a file or a paste) or items read already. */
  'memory.import.preview': ch<MemoryImportPreview>()(z.object({ ref: MemoryScopeRefSchema, input: MemoryImportPreviewSchema })),
  /** Save the memories the user chose. */
  'memory.import.commit': ch<MemoryImportResult>()(z.object({ ref: MemoryScopeRefSchema, items: MemoryImportCommitSchema.shape.items, onConflict: z.enum(MEMORY_IMPORT_CONFLICTS) })),
  /** Global memory sync with a server (docs/MEMORY-SYNC.md). */
  'memory.sync.status': ch<MemorySyncStatus>()(none),
  'memory.sync.run': ch<MemorySyncStatus>()(z.object({ serverId: id.optional() })),
  'memory.instructions.get': ch<InstructionsDoc>()(z.object({ env: EnvSpecSchema })),
  'memory.instructions.set': ch<InstructionsDoc>()(z.object({ env: EnvSpecSchema, content: text(400_000) })),

  /* skills */
  'skills.list': ch<{ skills: SkillInfo[]; globalDir: string }>()(z.object({ env: EnvSpecSchema.optional() })),
  'skills.read': ch<SkillDoc | null>()(z.object({ name: z.string().min(1).max(200), env: EnvSpecSchema.optional() })),
  'skills.setEnabled': ch<void>()(z.object({ name: z.string().min(1).max(200), enabled: z.boolean() })),
  'skills.create': ch<SkillInfo>()(
    z.object({
      name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/, 'lower-case letters, digits and dashes'),
      description: z.string().trim().min(1).max(600),
      template: z.enum(['blank', 'checklist', 'workflow', 'reference']),
    }),
  ),
  'skills.save': ch<SkillDoc>()(z.object({ name: z.string().min(1).max(200), raw: text(400_000) })),
  'skills.remove': ch<void>()(z.object({ name: z.string().min(1).max(200) })),
  'skills.import': ch<SkillImportResult>()(z.object({ kind: z.enum(['folder', 'zip']), path: absPath.optional(), overwrite: z.boolean().optional() })),
  'skills.openFolder': ch<boolean>()(z.object({ name: z.string().max(200).optional() })),

  /* mcp */
  'mcp.list': ch<{ servers: McpServerView[] }>()(none),
  'mcp.save': ch<McpServerView>()(McpServerInput),
  'mcp.remove': ch<void>()(z.object({ name: z.string().min(1).max(64) })),
  'mcp.setEnabled': ch<void>()(z.object({ name: z.string().min(1).max(64), enabled: z.boolean() })),
  'mcp.reconnect': ch<void>()(z.object({ name: z.string().min(1).max(64) })),
  'mcp.setToolEnabled': ch<void>()(z.object({ fullName: z.string().min(1).max(300), enabled: z.boolean() })),
  'mcp.logs': ch<{ lines: McpLogLine[] }>()(z.object({ name: z.string().max(64).optional() })),

  /* computer control */
  'computer.capabilities': ch<ComputerCapabilities>()(none),
  'computer.testScreenshot': ch<{ ok: boolean; dataUrl?: string; width?: number; height?: number; error?: string }>()(none),
  /** macOS: open System Settings at the Accessibility or Screen Recording list. */
  'computer.openPrivacySettings': ch<boolean>()(z.object({ pane: z.enum(['accessibility', 'screen']) })),

  /* updates */
  'updates.check': ch<UpdateStatus>()(none),
  /** Restart into a downloaded update. `force` restarts even while agents run (they are interrupted). */
  'updates.install': ch<{ ok: boolean; running: number }>()(z.object({ force: z.boolean().optional() }).optional()),
  /** Download an available update now (when "only tell me" is on). */
  'updates.download': ch<UpdateStatus>()(none),
  /** Open the page or file for an update the app cannot install itself. */
  'updates.openDownload': ch<boolean>()(none),
  /** Fetch this system's latest*.yml from the active server's update address (or `url`) and say what it offers. */
  'updates.test': ch<{ ok: boolean; url: string; version: string | null; files: string[]; error: string | null }>()(z.object({ url: httpUrl.optional() }).optional()),
  /** Look for the version before this one on the update feeds ("Reinstall the previous version"). Downloads nothing. */
  'updates.previous': ch<PreviousVersion>()(none),
  /**
   * Go back to `version` (the one `updates.previous` found): download it and install it on restart. Needs
   * `confirm: true` (the window asks first). Versions up to the running one are then skipped by automatic updates.
   */
  'updates.rollback': ch<UpdateStatus>()(z.object({ version: z.string().max(64).regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?$/), confirm: z.literal(true) })),
  /** Open the previous version's file, for installs that cannot reinstall themselves (portable exe, .deb, .rpm). */
  'updates.openPrevious': ch<boolean>()(none),
  /** Set (or clear, with null) a server profile's custom update address. */
  'servers.setUpdateUrl': ch<ServerProfile>()(z.object({ id, url: httpUrl.nullable() })),

  /* scheduled agent tasks (./schedules-api.ts) */
  ...scheduleChannels,
  /* a server's incoming webhooks (./webhooks-api.ts) */
  ...webhookChannels,
  /* the Studio's Train tab: /v1/training/* on the active server (./training-api.ts) */
  ...trainingChannels,
  /* the Studio's Avatar studio: /v1/avatars/profiles* and /v1/avatars/videos* (./avatar-studio-api.ts) */
  ...avatarStudioChannels,
  /* server project settings, files, trash and server sessions (./server-projects-api.ts) */
  ...serverProjectChannels,

  /* media tools and the Studio screen (./media.ts) */
  ...mediaApi,

  /* file links in the transcript (./file-links.ts) */
  ...fileLinkApi,

  /* dictation and read-aloud (./voice-io.ts) */
  ...voiceIoApi,
  /* Live mode (./live-api.ts) */
  ...liveApi,
  /* Docker/Podman container workspaces (./container.ts) */
  ...containerApi,
  /* the agent browser (./browser.ts) */
  ...browserApi,
  /* agent hooks (./hooks.ts) */
  ...hooksApi,
  ...extrasApi,
  /* the Models screen (./models-api.ts) */
  ...modelsApi,
} as const;

export type Channel = keyof typeof api;
export type Req<K extends Channel> = z.input<(typeof api)[K]['schema']>;
export type Res<K extends Channel> = (typeof api)[K] extends ChannelDef<z.ZodType, infer R> ? R : never;
export const CHANNELS = Object.keys(api) as Channel[];

/** IPC wire names. */
export const IPC_INVOKE = 'mp:invoke';
export const IPC_EVENT = 'mp:event';

export interface InvokeOk<T> {
  ok: true;
  value: T;
}
export interface InvokeErr {
  ok: false;
  error: { code: string; message: string };
}
export type InvokeResult<T> = InvokeOk<T> | InvokeErr;

/** Validate a request for a channel. Throws a ZodError when it does not match. */
export function parseRequest<K extends Channel>(channel: K, payload: unknown): unknown {
  return api[channel].schema.parse(payload);
}

export function isChannel(name: unknown): name is Channel {
  return typeof name === 'string' && Object.prototype.hasOwnProperty.call(api, name);
}

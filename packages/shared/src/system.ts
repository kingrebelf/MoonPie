import { z } from 'zod';

/**
 * How to restart the Moon-Pie server (docs/OPERATIONS.md, "Start, stop, restart"): the unit is `moonpie-server`, a
 * systemd user unit of the service account, or a system unit. The web UI shows these; the docs say the same.
 */
export const RESTART_COMMANDS = {
  /** The usual install: a user unit of the service account (with linger). */
  user: 'systemctl --user restart moonpie-server',
  /** A system unit with a dedicated `moonpie` user. */
  system: 'sudo systemctl restart moonpie-server',
} as const;

/**
 * The exit code with which the server asks its supervisor for a restart (`POST /api/system/restart`, UI-F02):
 * EX_TEMPFAIL. A systemd unit with `Restart=on-failure` (the templates in deploy/systemd) or `always` starts the
 * server again after it; the server offers the restart only when its unit does so.
 */
export const RESTART_EXIT_CODE = 75;

/** Who would start the server again after it exits for a restart. */
export const RestartSupervisorSchema = z.object({
  /** `systemd`: a systemd unit (read with `systemctl show`); `env`: `MOONPIE_RESTART_ON_EXIT=1` says so; `none`: started by hand. */
  kind: z.enum(['systemd', 'env', 'none']),
  /** The unit name, when systemd runs the server. */
  unit: z.string().nullable(),
  scope: z.enum(['user', 'system']).nullable(),
  /** The unit's `Restart=` (`on-failure`, `always`, `no`, ...), when known. */
  restart_policy: z.string().nullable(),
  /** Exiting with `RESTART_EXIT_CODE` makes the supervisor start the server again. */
  restarts_on_exit: z.boolean(),
  /** In words, for the dialog. */
  detail: z.string(),
});
export type RestartSupervisor = z.infer<typeof RestartSupervisorSchema>;

/** `GET /api/system/restart` (owner): what a restart would interrupt, and whether this server can restart itself. */
export const RestartPreviewSchema = z.object({
  /** The owner may restart from the web UI now. */
  allowed: z.boolean(),
  /** Why not, in words; null when allowed. */
  blocked: z.string().nullable(),
  /** `settings.server.allow_ui_restart`. */
  setting_on: z.boolean(),
  supervisor: RestartSupervisorSchema,
  /** The commands to run on the machine instead (docs/OPERATIONS.md). */
  commands: z.object({ user: z.string(), system: z.string() }),
  running: z.object({
    /** Generator jobs (pictures, sound, 3D, ...): `running` ones start again once, `queued` ones wait again. */
    jobs: z.object({ running: z.number(), queued: z.number() }),
    /** Language-model requests in flight (cut off) and waiting. */
    llm_requests: z.object({ running: z.number(), waiting: z.number() }),
    /** Loaded models and other children (llama-server replicas, workers, the tunnel): stopped, loaded again on demand. */
    services: z.array(z.object({ id: z.string(), kind: z.string(), state: z.string() })),
    /** Agent sessions mid-run (they become `interrupted`). */
    agent_sessions: z.number(),
  }),
  /** Why a restart is due: settings sections saved since start, a staged restore. */
  pending: z.object({ sections: z.array(z.string()), restore: z.boolean() }),
});
export type RestartPreview = z.infer<typeof RestartPreviewSchema>;

/** `POST /api/system/restart`: the owner's password (and a second factor when two-factor is on). */
export const RestartRequestSchema = z.strictObject({
  current_password: z.string().min(1).max(1024),
  totp: z.string().max(16).optional(),
  backup_code: z.string().max(64).optional(),
});
export type RestartRequest = z.infer<typeof RestartRequestSchema>;

/** Answer of `POST /api/system/restart` (202): the server drains and exits; poll `/health` until it answers again. */
export const RestartAcceptedSchema = z.object({ restarting: z.literal(true), exit_code: z.number(), started_at: z.number() });
export type RestartAccepted = z.infer<typeof RestartAcceptedSchema>;

export const AuditEntrySchema = z.object({
  id: z.number(),
  time: z.number(),
  /** `user:<id>`, `key:<id>`, `system` or `anonymous`. */
  actor: z.string(),
  actor_label: z.string().nullable(),
  action: z.string(),
  target: z.string().nullable(),
  ip: z.string().nullable(),
  ok: z.boolean(),
  /** Never contains secrets. */
  detail: z.record(z.string(), z.unknown()),
});
export type AuditEntry = z.infer<typeof AuditEntrySchema>;

export const SERVICE_STATES = ['starting', 'running', 'unhealthy', 'backoff', 'stopping', 'stopped', 'failed'] as const;
export const ServiceStatusSchema = z.object({
  id: z.string(),
  kind: z.string(),
  state: z.enum(SERVICE_STATES),
  healthy: z.boolean(),
  pid: z.number().nullable(),
  started_at: z.number().nullable(),
  restarts: z.number(),
  last_exit: z.object({ code: z.number().nullable(), signal: z.string().nullable(), at: z.number() }).nullable(),
  log_file: z.string().nullable(),
});
export type ServiceStatus = z.infer<typeof ServiceStatusSchema>;

export const TunnelStatusSchema = z.object({
  enabled: z.boolean(),
  token_present: z.boolean(),
  service: ServiceStatusSchema.nullable(),
  /** Edge connections cloudflared reports ready, when its metrics server answers. */
  connections: z.number().nullable(),
  /**
   * A Cloudflare quick tunnel (`cloudflared tunnel --url http://127.0.0.1:<port>`) run beside the server, found on its
   * metrics port. Its random `*.trycloudflare.com` address changes every time it restarts. Null when none answers;
   * missing from servers older than this field.
   */
  quick: z
    .object({
      /** `https://<random>.trycloudflare.com` */
      url: z.string(),
      /** The local address it forwards to (`http://127.0.0.1:7700`), as cloudflared reports it. */
      target: z.string().nullable(),
      /** The loopback metrics port it was found on. */
      metrics_port: z.number(),
      /** Edge connections it reports ready. */
      connections: z.number().nullable(),
    })
    .nullable()
    .optional(),
});
export type TunnelStatus = z.infer<typeof TunnelStatusSchema>;

export const TunnelRoutesSchema = z.object({
  available: z.boolean(),
  /** Ingress rules as cloudflared reports them (the configuration is managed remotely). */
  ingress: z.array(z.object({ hostname: z.string().nullable(), service: z.string().nullable(), path: z.string().nullable() })),
});
export type TunnelRoutes = z.infer<typeof TunnelRoutesSchema>;

export const SystemInfoSchema = z.object({
  name: z.literal('moonpie'),
  version: z.string(),
  /** The git commit the server runs and its time (unix seconds); null where the install has no git checkout. */
  build: z.object({ commit: z.string(), committed_at: z.number() }).nullable().optional(),
  node: z.string(),
  started_at: z.number(),
  uptime_s: z.number(),
  home: z.string(),
  schema_version: z.number(),
  setup_complete: z.boolean(),
  listeners: z.array(z.object({ name: z.string(), host: z.string(), port: z.number(), profile: z.string() })),
});
export type SystemInfo = z.infer<typeof SystemInfoSchema>;

export const SetupStatusSchema = z.object({
  setup_complete: z.boolean(),
  /** True when this request may run setup: it carried the valid one-time setup token (`X-MoonPie-Setup-Token`). */
  allowed: z.boolean(),
  /** True while setup is open: every `/api/setup/*` mutation needs the token, from this machine too. */
  token_required: z.boolean().optional(),
  /** Signing in with a passkey alone is on (`settings.auth.passkeys: passwordless`), so the sign-in page offers it. */
  passkey_signin: z.boolean().optional(),
});
export type SetupStatus = z.infer<typeof SetupStatusSchema>;

export const SetupOwnerSchema = z.object({
  username: z.string().trim().regex(/^[a-zA-Z0-9._-]{2,64}$/),
  password: z.string().min(10).max(1024),
});
export type SetupOwner = z.infer<typeof SetupOwnerSchema>;

/** `GET /health` and `GET /api/health` (the old Strata gateway's shape, kept). */
export const HealthSchema = z.object({
  status: z.enum(['ok', 'loading']),
  service: z.literal('moonpie'),
  model: z.string().nullable(),
  loaded: z.boolean(),
  max_context: z.number().nullable(),
  images: z.boolean(),
  api_key: z.boolean(),
});
export type Health = z.infer<typeof HealthSchema>;

/** `GET /v1/active-model` (the old Strata gateway's shape, kept). */
export const ActiveModelSchema = z.object({
  name: z.string().nullable(),
  label: z.string(),
  backend: z.string().nullable(),
  since: z.number().nullable(),
  healthy: z.boolean(),
});
export type ActiveModel = z.infer<typeof ActiveModelSchema>;

/** One commit an update would bring in. */
export const UpdateCommitSchema = z.object({ hash: z.string(), subject: z.string(), author: z.string(), date: z.number() });
export type UpdateCommit = z.infer<typeof UpdateCommitSchema>;

/** The last (or the running) built-in update: its steps as they happen, and how it ended. */
export const UpdateRunSchema = z.object({
  state: z.enum(['running', 'done', 'failed']),
  /** `preflight`, `backup`, `pull`, `install`, `build`, `restart`, `rollback`, `finished`. */
  step: z.string(),
  started_at: z.number(),
  finished_at: z.number().nullable(),
  /** Commit before the update. */
  from: z.string(),
  /** Commit after the pull, null until then. */
  to: z.string().nullable(),
  /** File name of the stored backup made first (`backups.dir`), or null when none was made. */
  backup: z.string().nullable(),
  /** `scheduled`: the server restarts on the new code; `manual`: the new code runs after the next restart. */
  restart: z.enum(['none', 'scheduled', 'manual']),
  error: z.string().nullable(),
  /** The last lines of what each step printed. The whole log is in `logs/update-<time>.log`. */
  log: z.array(z.string()),
});
export type UpdateRun = z.infer<typeof UpdateRunSchema>;

/**
 * `GET /api/system/update-check` (what the last check found, never calls out) and `POST` (check now).
 * Without `settings.updates.enabled` only `current`, `latest: null`, `checked: false` and `enabled: false` are set.
 */
export const UpdateCheckSchema = z.object({
  current: z.string(),
  /** Version in the followed branch's `apps/server/package.json`, once checked. */
  latest: z.string().nullable(),
  checked: z.boolean(),
  /** `settings.updates.enabled`. Absent from older servers. */
  enabled: z.boolean().optional(),
  /** Where updates come from. */
  source: z.object({ repo_url: z.string(), branch: z.string(), official: z.boolean() }).nullable().optional(),
  /** The checkout the server runs from: its folder and commit, or null when it is not a git checkout. */
  checkout: z.object({ dir: z.string(), commit: z.string(), branch: z.string().nullable(), dirty: z.number(), dirty_files: z.array(z.string()).optional() }).nullable().optional(),
  /** Newest commit of the followed branch, once checked. */
  latest_commit: z.string().nullable().optional(),
  /** Commits the branch has that this checkout lacks; null until checked. */
  behind: z.number().nullable().optional(),
  /** Commits this checkout has that the branch lacks (an update then cannot fast-forward). */
  ahead: z.number().nullable().optional(),
  /** The newest of the commits an update brings in (at most 30). */
  commits: z.array(UpdateCommitSchema).optional(),
  checked_at: z.number().nullable().optional(),
  /** Why the last check failed. */
  error: z.string().nullable().optional(),
  /** Whether "Update now" may run now; `blocked` says why not. */
  can_update: z.boolean().optional(),
  blocked: z.string().nullable().optional(),
  /** Whether the server can restart itself afterwards (`settings.server.allow_ui_restart` and a supervisor). */
  can_restart: z.boolean().optional(),
  run: UpdateRunSchema.nullable().optional(),
});
export type UpdateCheck = z.infer<typeof UpdateCheckSchema>;

/** `POST /api/system/update` (owner session): back up, pull, install, build and (when it can) restart. */
export const UpdateRequestSchema = z.strictObject({
  current_password: z.string().min(1).max(1024),
  totp: z.string().max(16).optional(),
  backup_code: z.string().max(64).optional(),
  /** Restart on the new code when the build is done (default true; needs `settings.server.allow_ui_restart`). */
  restart: z.boolean().optional(),
});
export type UpdateRequest = z.infer<typeof UpdateRequestSchema>;

/** One file under `web.downloads_dir`, served at `url` (`/downloads/<name>`). */
export const DownloadArtifactSchema = z.object({
  /** File name, also the last segment of `url`. */
  name: z.string(),
  url: z.string(),
  size_bytes: z.number(),
  /** Lower-case hex. */
  sha256: z.string(),
  /** Epoch seconds. */
  modified_at: z.number(),
  /** Guessed from the file name: `linux`, `windows`, `macos`, or null. */
  platform: z.enum(['linux', 'windows', 'macos']).nullable(),
  /** `x64`, `arm64`, or null when the name does not say. */
  arch: z.enum(['x64', 'arm64', 'universal']).nullable(),
  /** Package format from the extension: `AppImage`, `deb`, `rpm`, `exe`, `msi`, `dmg`, `zip`, `tar.gz`, ... */
  format: z.string(),
  /** Windows: `installer` (setup.exe, msi) or `portable`; null where the name does not say. Absent from older servers. */
  variant: z.enum(['installer', 'portable']).nullable().optional(),
  /** Version found in the file name (`1.2.3`), or null. */
  version: z.string().nullable(),
});
export type DownloadArtifact = z.infer<typeof DownloadArtifactSchema>;

/** `GET /api/system/downloads`. `configured` is false when `web.downloads_dir` is unset or missing. */
export const DownloadsResponseSchema = z.object({ configured: z.boolean(), artifacts: z.array(DownloadArtifactSchema) });
export type DownloadsResponse = z.infer<typeof DownloadsResponseSchema>;

/** Query flags of `POST /api/system/backup`. Everything is off by default: the archive then holds the database and the config. */
export interface BackupRequestOptions {
  /** `secrets/master.key`: needed to read sealed values on another machine; guard the archive like the key. */
  include_secrets?: boolean;
  /** `db/metrics.sqlite`: the monitor's charts. */
  include_metrics?: boolean;
  /** `projects/`, `agents/` and `skills/`: agent workspaces, transcripts, memory. Can be many gigabytes. */
  include_projects?: boolean;
  /** `outputs/avatar/voices/`: the voice library (cloned voices and blends). */
  include_voices?: boolean;
  /** The files of starred (favourite) studio results. No other generated files. */
  include_favourites?: boolean;
}

/** Query options of `POST /api/system/restore`. */
export interface RestoreRequestOptions {
  /** `keep` (default) leaves `config.json` as it is; `replace` takes the archive's at the next start. */
  config?: 'keep' | 'replace';
  projects?: boolean;
  metrics?: boolean;
  /** Add the archive's voice library files that are missing here (existing files are kept). */
  voices?: boolean;
  /** Add the archive's starred-result files that are missing here (existing files are kept). */
  favourites?: boolean;
}

export interface RestoreResponse {
  /** Staged; applied at the next start. */
  restored: string[];
  /** In the archive but left out, each with the option that includes it. */
  skipped: string[];
  restart_required: boolean;
}

/**
 * `GET /api/mail` (admin): whether outgoing mail can send, and what is missing when it cannot. The SMTP password is
 * never returned: `password_set` says only whether `secrets/smtp-password` holds one.
 */
export const MailStatusSchema = z.object({
  enabled: z.boolean(),
  /** Enabled, with a host and a sender, and a password when a user name is set. */
  configured: z.boolean(),
  password_set: z.boolean(),
  /** What keeps mail from being sent, in words ("no sender address", ...). Empty when configured. */
  problems: z.array(z.string()),
  /** The last delivery attempt: when, whether it worked, and the SMTP server's reason when not. */
  last: z.object({ time: z.number(), ok: z.boolean(), error: z.string().nullable() }).nullable(),
  /** Owners who have no verified recovery email (they cannot recover the account by email). */
  owners_without_email: z.array(z.string()),
});
export type MailStatus = z.infer<typeof MailStatusSchema>;

/** `PUT /api/mail/password`: the SMTP password, stored sealed in `secrets/smtp-password`. */
export const MailPasswordSchema = z.object({ password: z.string().min(1).max(1024) });

/** `POST /api/mail/test`: send a test message to `to`, or to the caller's verified recovery address. */
export const MailTestSchema = z.object({ to: z.string().trim().max(254).pipe(z.email()).optional() });
export const MailTestResultSchema = z.object({ sent_to: z.string(), message_id: z.string() });
export type MailTestResult = z.infer<typeof MailTestResultSchema>;

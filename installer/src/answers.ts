import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import { expandHome, writeFileAtomic } from './util.js';

/**
 * Everything the wizard asks, as one JSON document. The interactive wizard fills it in; `--config answers.json`
 * supplies it for an unattended install. It holds NO secrets: the owner password, the tunnel token and the Hugging
 * Face token come from environment variables or from files named here.
 */

const Choice = z.enum(['install', 'existing', 'skip']);

const LlmAnswer = z.object({
  /** Catalogue id (`installer/catalog/llm.json`). */
  id: z.string(),
  choice: Choice.default('install'),
  variant: z.string().optional().describe('Quantisation id from the catalogue. Default: the largest that fits.'),
  path: z.string().optional().describe('With `existing`: the GGUF file to use.'),
  link: z.boolean().default(true).describe('With `existing`: link the file into models/llm instead of pointing the config at the original path.'),
  mmproj: z.object({ choice: Choice.default('skip'), path: z.string().optional() }).prefault({}),
  mtp: z.object({ choice: Choice.default('skip'), path: z.string().optional() }).prefault({}),
  ctx_per_slot: z.number().int().min(256).optional(),
  parallel: z.number().int().min(1).max(64).optional(),
  max_replicas: z.number().int().min(1).optional(),
  enabled: z.boolean().default(true),
  /** Make it the default model (`default` in the API) instead of the catalogue's default. */
  default: z.boolean().optional(),
});
export type LlmAnswer = z.infer<typeof LlmAnswer>;

const ExternalLlm = z.object({
  id: z.string(),
  url: z.url(),
  slots: z.number().int().min(1).default(1),
  upstream_model: z.string().optional(),
  aliases: z.array(z.string()).default([]),
  context_window: z.number().int().min(256).default(32768),
  default: z.boolean().default(false),
});

const GeneratorAnswer = z.object({
  choice: Choice.default('skip'),
  /** `build` = create the Python environment; `existing` = use the one at `env_path`; `skip` = leave it for later. */
  env: z.enum(['build', 'existing', 'skip']).default('skip'),
  env_path: z.string().optional(),
  /** Download the optional weights too (for example Pixal3D for the 3D worker). */
  optional_downloads: z.boolean().default(false),
});
export type GeneratorAnswer = z.infer<typeof GeneratorAnswer>;

const ListenerAnswer = z.object({ name: z.string(), host: z.string(), port: z.number().int().min(1).max(65535), profile: z.string() });

export const AnswersSchema = z.object({
  version: z.literal(1).default(1),
  home: z.string().default('~/moonpie-data').describe('Data directory (MOONPIE_HOME).'),
  repo: z.string().optional().describe('The Moon-Pie checkout. Default: the one this installer runs from.'),
  storage: z
    .object({
      models_dir: z
        .string()
        .optional()
        .describe(
          'Where model files and worker environments live, when not in the data directory: a folder on a fast drive with room for them. `<home>/models` becomes a link to `<models_dir>/models`, and the worker runtime goes to `<models_dir>/runtime` (unless `runtime.root` says otherwise).',
        ),
    })
    .prefault({}),
  service: z
    .object({
      /** `user` = a systemd user unit of `user` (with linger); `system` = a system unit running as `user`; `none` = no unit. */
      mode: z.enum(['user', 'system', 'none']).default('user'),
      user: z.string().default(() => userInfo().username),
      /** Write the unit files into systemd and enable them. False = render them into `<home>/install/units` only. */
      install: z.boolean().default(false),
      start: z.boolean().default(false),
      units_out: z.string().optional().describe('Where rendered units go. Default `<home>/install/units`.'),
    })
    .prefault({}),
  hardware: z
    .object({
      /** Do not call nvidia-smi at run time: `gpus` is the machine (development and tests; no GPU is touched). */
      simulate: z.boolean().default(false),
      gpus: z.array(z.object({ index: z.number().int().min(0), vram_mb: z.number().int().min(0), name: z.string().default('GPU') })).optional(),
      /** VRAM held by processes Moon-Pie does not manage. */
      externals: z.array(z.object({ id: z.string(), gpu: z.number().int().min(0), vram_mb: z.number().int().min(0) })).default([]),
      /** Model id -> home GPUs, where the user changed the proposal. */
      homes: z.record(z.string(), z.array(z.number().int().min(0))).default({}),
      /** Build NInfer for these cards (docs/NINFER.md, docs/GPU-SUPPORT.md): `volta`, `ampere` or `blackwell`. Null: no NInfer. */
      ninfer: z.enum(['volta', 'ampere', 'blackwell']).nullable().default(null),
      /** An ninfer-serve that is already built; null: the one scripts/install-ninfer.sh builds under the runtime folder. */
      ninfer_binary: z.string().nullable().default(null),
      /** Build stable-diffusion.cpp's sd-cli for the image-vulkan model with this backend. */
      sdcpp_backend: z.enum(['vulkan', 'rocm', 'cuda', 'cpu']).nullable().default(null),
    })
    .prefault({}),
  runtime: z
    .object({
      /** Holds `envs/`, `src/`, `models/` and `tools/` of the Python workers. Default `<home>/runtime`. */
      root: z.string().optional(),
      /** Hugging Face cache used by the workers. Default `<home>/models/hf`. */
      hf_home: z.string().optional(),
      hf_token_file: z.string().optional().describe('A file holding a Hugging Face token (for gated repos). Or set HF_TOKEN.'),
      download_concurrency: z.number().int().min(1).max(8).default(2),
    })
    .prefault({}),
  llm: z
    .object({
      binary: z.string().nullable().default(null).describe('llama-server binary. Null = find it on PATH and in the usual build directories.'),
      models: z.array(LlmAnswer).default([]),
      externals: z.array(ExternalLlm).default([]),
    })
    .prefault({}),
  generators: z.record(z.string(), GeneratorAnswer).default({}),
  network: z
    .object({
      bind: z.enum(['loopback', 'lan']).default('loopback'),
      port: z.number().int().min(1).max(65535).default(7700),
      public_api_port: z.number().int().min(1).max(65535).nullable().default(null).describe('A second listener that serves only /v1 and /health (the one a tunnel or proxy should target).'),
      studio_ports: z.record(z.string(), z.number().int().min(1).max(65535)).default({}).describe('Legacy studio listeners: { "images": 9181, "3d": 9180, "sound": 9183, "video": 9185 }.'),
      extra_listeners: z.array(ListenerAnswer).default([]),
      hosts: z.record(z.string(), z.string()).default({}),
      cors_origins: z.array(z.string()).default([]),
      public: z
        .object({
          /** `cloudflare` = a tunnel run with a token (routes in the dashboard); `cloudflare-managed` = a locally managed tunnel that `moonpie-setup network` creates; `tailscale`; `reverse-proxy`. */
          mode: z.enum(['none', 'cloudflare', 'cloudflare-managed', 'tailscale', 'reverse-proxy']).default('none'),
          hostname: z.string().optional().describe('Public host name, for example ai.example.com.'),
          studio_hostnames: z.record(z.string(), z.string()).default({}).describe('Studio kind -> its own public host name (images.example.com), for a locally managed tunnel.'),
          token_file: z.string().optional().describe('Cloudflare Tunnel token file. It is copied to secrets/tunnel-token. Or set MOONPIE_TUNNEL_TOKEN.'),
          cloudflared: z.string().optional(),
        })
        .prefault({}),
    })
    .prefault({}),
  security: z
    .object({
      owner_username: z.string().default('owner'),
      owner_password_file: z.string().optional().describe('A file holding the owner password. Or set MOONPIE_OWNER_PASSWORD. Never put the password in this file.'),
      owner_must_change_password: z.boolean().optional().describe('Whether the owner must choose a new password at first sign-in. Absent: yes for a password from MOONPIE_OWNER_PASSWORD or owner_password_file (a script made it). The wizard sets it: no for a password typed there, yes for a generated one.'),
      totp: z.boolean().default(false),
      session_days: z.number().min(1).max(365).default(14),
      key_defaults: z.object({ rpm: z.number().int().min(0).default(0), tpm: z.number().int().min(0).default(0), max_concurrent: z.number().int().min(0).default(0) }).prefault({}),
      store_bodies: z.boolean().default(false),
      /** `none`, `show` (print the ufw commands) or `apply` (run them; interactive confirmation still applies). */
      firewall: z.enum(['none', 'show', 'apply']).default('show'),
      agents_max_mode: z.enum(['ask', 'auto', 'bypass']).default('auto'),
      allow_unsandboxed: z.boolean().default(false),
    })
    .prefault({}),
  monitor: z
    .object({
      price_per_kwh: z.number().min(0).default(0.12),
      currency: z.string().default('USD'),
      sensors: z.boolean().default(false).describe('Install the optional root sensors helper (wall power, CPU power, fans).'),
      webhook_url: z.string().nullable().default(null),
    })
    .prefault({}),
  mail: z
    .object({
      /** Outgoing mail for recovery codes. Off: nothing is written to settings.mail. */
      enabled: z.boolean().default(false),
      /** Fills host, port and secure: gmail (smtp.gmail.com, app password), microsoft365 (smtp.office365.com), generic. */
      preset: z.enum(['gmail', 'microsoft365', 'generic']).optional(),
      host: z.string().optional(),
      port: z.number().int().min(1).max(65535).optional(),
      secure: z.enum(['starttls', 'tls', 'none']).optional(),
      /** SMTP user name; with gmail and microsoft365 the mailbox address (defaults to `from`). */
      username: z.string().default(''),
      from: z.string().default('').describe('Sender address, for example "Moon-Pie <moonpie@example.com>". Gmail and Microsoft 365 accept only the account\'s own address.'),
      reply_to: z.string().default(''),
      base_url: z.string().default('').describe('Where people open Moon-Pie (https://ai.example.com), for links in emails. Default: https://<network.public.hostname> when one is set.'),
      password_file: z.string().optional().describe('A file holding the SMTP password. Or set MOONPIE_SMTP_PASSWORD. Never put the password in this file.'),
      /** Send a test message here at the end of the install. */
      test_to: z.string().optional(),
    })
    .prefault({}),
  desktop: z
    .object({
      /**
       * Desktop app installers this server publishes at /downloads (installer/src/steps/desktop.ts):
       * `release` = fetch the GitHub Release of this version from the repository this checkout came from, checked against
       * its SHA256SUMS (falls back to `build` when `fallback_build`); `build` = build the Linux packages here; `skip`.
       */
      source: z.enum(['release', 'build', 'skip']).default('release'),
      fallback_build: z.boolean().default(true).describe('When the release cannot be fetched, build the Linux packages from this checkout instead (needs a few minutes and about 2 GB).'),
      repo: z.string().optional().describe('owner/name on GitHub. Default: read from `git remote get-url origin`.'),
      version: z.string().optional().describe('Release to fetch (tag v<version>). Default: the version of this checkout.'),
      api_url: z.string().default('https://api.github.com'),
      token_file: z.string().optional().describe('A file holding a GitHub token, for a private repository. Or set MOONPIE_GITHUB_TOKEN. Copied to secrets/github-token.'),
    })
    .prefault({}),
  first_key: z
    .object({
      create: z.boolean().default(true),
      name: z.string().default('first-key'),
      scopes: z.array(z.string()).default(['llm', 'decisions', 'images', '3d', 'sound', 'video', 'voice', 'avatar', 'agents', 'projects', 'monitor:read']),
      /** Write the key to this file (0600) instead of only showing it. */
      save_to: z.string().optional(),
    })
    .prefault({}),
  smoke_test: z.boolean().default(true),
});
export type Answers = z.infer<typeof AnswersSchema>;
export type AnswersInput = z.input<typeof AnswersSchema>;

export function defaultAnswers(overrides: AnswersInput = {}): Answers {
  return AnswersSchema.parse(overrides);
}

export function loadAnswers(file: string): Answers {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new Error(`could not read the answers file ${file}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const parsed = AnswersSchema.safeParse(raw);
  if (!parsed.success) throw new Error(`the answers file ${file} is not valid: ${parsed.error.issues.map((issue) => `${issue.path.join('.') || 'value'}: ${issue.message}`).join('; ')}`);
  return parsed.data;
}

export function saveAnswers(file: string, answers: Answers): void {
  writeFileAtomic(file, `${JSON.stringify(answers, null, 2)}\n`, 0o600);
}

/** Absolute paths derived from the answers. */
export interface Layout {
  home: string;
  repo: string;
  /** `<home>/models`: where everything refers to model files (a link to `storage` + `/models` when that is set). */
  models: string;
  /** The folder on another drive that holds `models/` (and by default `runtime/`); null = all in the data directory. */
  storage: string | null;
  llm_dir: string;
  runtime: string;
  hf_home: string;
  secrets: string;
  install: string;
  units: string;
  answers: string;
  config: string;
  server_bin: string;
}

export function layoutOf(answers: Answers, repo: string): Layout {
  const home = resolve(expandHome(answers.home));
  const install = join(home, 'install');
  const storage = answers.storage.models_dir ? resolve(expandHome(answers.storage.models_dir)) : null;
  return {
    home,
    repo: resolve(expandHome(answers.repo ?? repo)),
    models: join(home, 'models'),
    storage: storage && storage !== home ? storage : null,
    llm_dir: join(home, 'models', 'llm'),
    runtime: resolve(expandHome(answers.runtime.root ?? join(storage && storage !== home ? storage : home, 'runtime'))),
    hf_home: resolve(expandHome(answers.runtime.hf_home ?? join(home, 'models', 'hf'))),
    secrets: join(home, 'secrets'),
    install,
    units: resolve(expandHome(answers.service.units_out ?? join(install, 'units'))),
    answers: join(install, 'answers.json'),
    config: join(home, 'config.json'),
    server_bin: join(resolve(expandHome(answers.repo ?? repo)), 'apps', 'server', 'bin', 'moonpie-server'),
  };
}

/** Secrets never live in the answers file. This reads them from the environment or the files the answers name. */
export function readSecretInput(envName: string, file: string | undefined): string | null {
  const fromEnv = process.env[envName];
  if (fromEnv && fromEnv.trim()) return fromEnv.trim();
  if (file) {
    const path = expandHome(file);
    if (existsSync(path)) return readFileSync(path, 'utf8').trim() || null;
  }
  return null;
}

export const DEFAULT_HOME = join(homedir(), 'moonpie-data');

/** Where the owner password came from: typed in the wizard, generated by it, or given to an unattended install. */
export type OwnerPasswordSource = 'typed' | 'generated' | 'env' | 'file';

/**
 * Must the owner choose a new password at first sign-in? Not when they typed it themselves in the wizard; yes when it
 * was generated or handed over by a script (environment or file), unless the answers say otherwise.
 */
export function ownerMustChange(source: OwnerPasswordSource, override?: boolean): boolean {
  if (source === 'typed') return false;
  if (source === 'generated') return true;
  return override ?? true;
}

/** A strong random owner password: 20 characters without look-alikes (about 115 bits). */
export function generateOwnerPassword(): string {
  const alphabet = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = randomBytes(20);
  let out = '';
  for (const byte of bytes) out += alphabet[byte % alphabet.length];
  return `${out.slice(0, 5)}-${out.slice(5, 10)}-${out.slice(10, 15)}-${out.slice(15)}`;
}

import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { ConfigSchema, HardwareStateSchema, workerVerdict, type Config, type ConfigInput, type HardwareState, type LlmModelInput } from '@moonpie/shared';
import type { Answers, Layout } from './answers.js';
import { detectLlmFiles, fitGenerator, isOptionalDownload, llmGpus, pickVariant, type Catalog, type GeneratorModel, type HfFile, type LlmEntry, type WorkerManifestLite } from './catalog.js';
import type { Machine } from './hardware.js';
import { planLlmFrom, proposePlan, type Plan, type PlanGenerator, type PlanLlm } from './plan.js';
import { expandHome, fill, globSimple, which } from './util.js';
import { expandWorkerPaths } from './worker-paths.js';

export type MailPreset = 'gmail' | 'microsoft365' | 'generic';

/** What each preset fills in, and what the person has to do at the provider first. */
export const MAIL_PRESETS: Record<MailPreset, { label: string; host: string; port: number; secure: 'starttls' | 'tls' | 'none'; note: string }> = {
  gmail: {
    label: 'Gmail (app password)',
    host: 'smtp.gmail.com',
    port: 587,
    secure: 'starttls',
    note: 'Turn on 2-Step Verification for the Google account, then make an app password at https://myaccount.google.com/apppasswords. The user name and the sender are the Gmail address itself.',
  },
  microsoft365: {
    label: 'Microsoft 365 / Outlook',
    host: 'smtp.office365.com',
    port: 587,
    secure: 'starttls',
    note: 'SMTP AUTH must be enabled for the mailbox (Microsoft 365 admin center → Users → the user → Mail → Manage email apps → Authenticated SMTP). With multi-factor sign-in use an app password where your tenant allows them. The user name and the sender are the mailbox address.',
  },
  generic: {
    label: 'Another SMTP server',
    host: '',
    port: 587,
    secure: 'starttls',
    note: 'Port 587 with STARTTLS is the usual choice; 465 is TLS from the start; "none" only for a relay on this machine.',
  },
};

/** `settings.mail` from the answers (null when mail is off), with problems that block the install and warnings. */
export function resolveMail(answers: Answers): { settings: Record<string, unknown>; errors: string[]; warnings: string[] } | null {
  const mail = answers.mail;
  if (!mail.enabled) return null;
  const preset = MAIL_PRESETS[mail.preset ?? 'generic'];
  const errors: string[] = [];
  const warnings: string[] = [];
  const host = (mail.host ?? preset.host).trim();
  const from = mail.from.trim();
  const fromAddress = (/<([^<>\s]+)>\s*$/.exec(from)?.[1] ?? from).trim();
  const username = mail.username.trim() || (mail.preset === 'gmail' || mail.preset === 'microsoft365' ? fromAddress : '');
  if (!host) errors.push('mail: no SMTP server (mail.host)');
  if (!from) errors.push('mail: no sender address (mail.from)');
  else if (!/^[^\s@<>]+@[^\s@<>]+$/.test(fromAddress)) errors.push(`mail: the sender ${JSON.stringify(from)} is not an email address`);
  if ((mail.preset === 'gmail' || mail.preset === 'microsoft365') && username && fromAddress && username.toLowerCase() !== fromAddress.toLowerCase()) {
    warnings.push(`mail: ${preset.label} sends only as the account itself (or an alias of it); the sender ${fromAddress} differs from the user name ${username}`);
  }
  const hostname = answers.network.public.hostname;
  const baseUrl = mail.base_url.trim() || (hostname ? `https://${hostname}` : '');
  if (!baseUrl) warnings.push('mail: no base_url and no public host name, so recovery emails carry a code but no link');
  return {
    settings: { enabled: true, host, port: mail.port ?? preset.port, secure: mail.secure ?? preset.secure, username, from, reply_to: mail.reply_to.trim(), base_url: baseUrl },
    errors,
    warnings,
  };
}

/** One file to fetch. `dest` is absolute. */
export interface DownloadItem {
  model: string;
  url: string;
  dest: string;
  size_bytes: number | null;
  sha256: string | null;
  gated: boolean;
  optional: boolean;
}

export interface LinkItem {
  model: string;
  /** The symlink to create. */
  link: string;
  /** What it points at (the existing file). */
  target: string;
}

export interface EnvItem {
  model: string;
  name: string;
  path: string;
  action: 'build' | 'reuse' | 'missing';
  tool: 'uv' | 'micromamba';
  python: string;
  /** Commands that build it, shown to the user and run only on confirmation. */
  commands: string[];
  special: string[];
}

export interface Resolved {
  plan: Plan;
  config: Config;
  configInput: ConfigInput;
  downloads: DownloadItem[];
  links: LinkItem[];
  envs: EnvItem[];
  /** Git checkouts the workers need. */
  sources: { model: string; name: string; git: string; dest: string; commit: string | null; present: boolean; note: string }[];
  warnings: string[];
  /** Problems that make the result unusable (a named file does not exist, ...). */
  errors: string[];
  llama_server: string | null;
  /** Written to `state/hardware.json` (docs/GPU-SUPPORT.md); null without a real GPU scan (simulated machines). */
  hardware_state: HardwareState | null;
  selected: { llm: string[]; generators: string[] };
}

/** Where scripts/install-ninfer.sh puts ninfer-serve for a flavour (apply.ts builds it there). */
export function ninferBinaryPath(layout: Pick<Layout, 'runtime'>, flavor: 'volta' | 'ampere' | 'blackwell'): string {
  return join(layout.runtime, 'bin', 'ninfer-serve');
}

/** Which GPU stack a llama-server binary was built with, from the ggml libraries beside it; null when unknown. */
export function llamaBackendOf(binary: string | null): HardwareState['llm_backend'] {
  if (!binary) return null;
  let dir: string;
  try {
    dir = dirname(realpathSync(binary));
  } catch {
    return null;
  }
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch {
    return null;
  }
  if (names.some((name) => name.startsWith('libggml-cuda'))) return 'cuda';
  if (names.some((name) => name.startsWith('libggml-hip'))) return 'rocm';
  if (names.some((name) => name.startsWith('libggml-vulkan'))) return 'vulkan';
  // A static build carries no libraries: unknown (the installer's choice stands).
  return names.some((name) => name.startsWith('libggml-cpu')) && !names.some((name) => /^libggml-(cuda|hip|vulkan|sycl|metal)/.test(name)) ? 'cpu' : null;
}

export const hfUrl = (file: Pick<HfFile, 'repo' | 'revision' | 'path'>, base = process.env.MOONPIE_HF_ENDPOINT ?? 'https://huggingface.co'): string =>
  `${base.replace(/\/+$/, '')}/${file.repo}/resolve/${file.revision ?? 'main'}/${file.path.split('/').map(encodeURIComponent).join('/')}`;

/** Where a file of a Hugging Face repo lives in the standard cache layout (real files under snapshots/<revision>). */
export function hfCachePath(hfHome: string, repo: string, revision: string, path: string): string {
  return join(hfHome, 'hub', `models--${repo.replace(/\//g, '--')}`, 'snapshots', revision, path);
}

// ~/.local/share/moonpie/llama.cpp is where install.sh puts the official prebuilt binary when it downloads one.
const USUAL_LLAMA = ['~/llama.cpp/build/bin/llama-server', '~/.local/share/moonpie/llama.cpp/llama-server', '~/llama.cpp-qwen38/build/bin/llama-server', '/opt/llama.cpp/build/bin/llama-server', '/usr/local/bin/llama-server', '{home}/bin/llama-server', '{home}/runtime/src/llama.cpp/build/bin/llama-server'];

export function findLlamaServer(explicit: string | null, home: string): string | null {
  if (explicit) return which(expandHome(explicit));
  const onPath = which('llama-server');
  if (onPath) return onPath;
  for (const candidate of USUAL_LLAMA) {
    const found = which(expandHome(fill(candidate, { home })));
    if (found) return found;
  }
  return null;
}

const fileSize = (path: string): number | null => {
  try {
    return statSync(path).size;
  } catch {
    return null;
  }
};

function rewrite(value: string, catalog: Catalog, layout: Layout): string {
  return value.split(catalog.legacy_hf_home).join(layout.hf_home).split(catalog.legacy_root).join(layout.runtime);
}

function envCommands(model: GeneratorModel, envPath: string, layout: Layout, workerDir: string): string[] {
  const recipe = model.env;
  const python = join(envPath, 'bin', 'python');
  const commands: string[] = [];
  // Requirement files name local source trees as file://${MOONPIE_RUNTIME}/src/...; pip and uv expand the variable.
  const pipEnv = `MOONPIE_RUNTIME=${layout.runtime} `;
  if (recipe.tool === 'uv') {
    commands.push(`uv venv --python ${recipe.python} ${envPath}`);
    for (const file of recipe.requirements) commands.push(`${pipEnv}uv pip install --python ${python}${recipe.torch_index ? ` --extra-index-url ${recipe.torch_index}` : ''} -r ${join(workerDir, file)}`);
  } else {
    commands.push(`micromamba create -y -p ${envPath} -c conda-forge python=${recipe.python} pip`);
    for (const file of recipe.requirements) commands.push(`${pipEnv}${python} -m pip install${recipe.torch_index ? ` --extra-index-url ${recipe.torch_index}` : ''} -r ${join(workerDir, file)}`);
  }
  for (const source of recipe.sources) {
    const dest = fill(source.dest, { root: layout.runtime });
    commands.push(`git clone ${source.git} ${dest}${source.commit ? ` && git -C ${dest} checkout ${source.commit}` : ''}`);
    if (source.editable) commands.push(recipe.tool === 'uv' ? `uv pip install --python ${python} -e ${join(dest, source.editable)}` : `${python} -m pip install -e ${join(dest, source.editable)}`);
  }
  return commands;
}

function manifestDownloads(model: GeneratorModel, catalog: Catalog, layout: Layout, includeOptional: boolean): DownloadItem[] {
  const items: DownloadItem[] = [];
  const relocated = layout.runtime !== catalog.legacy_root || layout.hf_home !== catalog.legacy_hf_home;
  // A directory outside the legacy root (another disk) moves with the worker variable that names it.
  const movedDir = (dir: string): string => {
    if (!relocated) return dir;
    for (const [name, template] of Object.entries(model.path_env)) {
      const legacy = model.manifest.spawn?.env?.[name];
      const fresh = fill(template, { root: layout.runtime });
      if (!legacy) continue;
      if (dir === legacy || dir.startsWith(`${legacy}/`)) return fresh + dir.slice(legacy.length);
      if (legacy.startsWith(`${dir}/`)) return fresh.slice(0, fresh.length - (legacy.length - dir.length));
    }
    return rewrite(dir, catalog, layout);
  };
  for (const download of model.manifest.downloads ?? []) {
    if (download.repo.startsWith('git:')) continue;
    const optional = isOptionalDownload(model, download);
    if (optional && !includeOptional) continue;
    const gated = model.gated_repos.includes(download.repo);
    if (/^https?:\/\//.test(download.repo)) {
      const dest = join(expandHome((download.dest ?? '~/.cache/moonpie').replace(/\/$/, '')), basename(download.repo));
      items.push({ model: model.id, url: download.repo, dest, size_bytes: download.size_bytes ?? null, sha256: null, gated: false, optional });
      continue;
    }
    const revision = download.revision ?? 'main';
    const rawDest = download.dest ?? '$HF_HOME/hub';
    const intoCache = /HF_HOME/.test(rawDest);
    const files = download.files ?? [];
    for (const path of files) {
      const dest = intoCache
        ? hfCachePath(layout.hf_home, download.repo, revision, path)
        : join(movedDir(rawDest.replace('<models>', join(catalog.legacy_root, 'models'))), path);
      items.push({
        model: model.id,
        url: hfUrl({ repo: download.repo, revision: download.revision ?? null, path }),
        dest,
        // The manifest records one size for the whole set; per-file sizes come from the server at download time.
        size_bytes: files.length === 1 ? (download.size_bytes ?? null) : null,
        sha256: download.sha256?.[path] ?? null,
        gated,
        optional,
      });
    }
  }
  return items;
}

/**
 * `settings.network.trusted_proxies` for a way online: Moon-Pie's own tunnel always; a proxy on this machine (Caddy,
 * nginx, `tailscale serve`) by its loopback address, or every visitor would look like 127.0.0.1.
 */
export function trustedProxiesFor(mode: keyof typeof NETWORK_MODE_OF): string[] {
  return mode === 'tailscale' || mode === 'reverse-proxy' ? ['tunnel', '127.0.0.1', '::1'] : ['tunnel'];
}

/** answers.network.public.mode -> settings.network.mode. */
export const NETWORK_MODE_OF = { none: 'local', cloudflare: 'cloudflare-token', 'cloudflare-managed': 'cloudflare', tailscale: 'tailscale', 'reverse-proxy': 'reverse-proxy' } as const;

/** Turn the answers into a plan, a validated config and the list of things to fetch, link and build. Pure apart from reading the disk. */
/**
 * `settings.auth.require_totp` for the config being written: `owners` on a new install; on a data directory that
 * already has a config.json, whatever it says (absent = `off`), so re-running setup never starts demanding two-factor
 * sign-in from owners who have been signing in without it.
 */
export function requireTotpFor(configFile: string): 'off' | 'owners' | 'all' {
  if (!existsSync(configFile)) return 'owners';
  try {
    const value = (JSON.parse(readFileSync(configFile, 'utf8')) as { settings?: { auth?: { require_totp?: unknown } } }).settings?.auth?.require_totp;
    return value === 'owners' || value === 'all' ? value : 'off';
  } catch {
    return 'off';
  }
}

export function resolveInstall(answers: Answers, catalog: Catalog, machine: Machine, layout: Layout): Resolved {
  const warnings: string[] = [];
  const errors: string[] = [];
  const downloads: DownloadItem[] = [];
  const links: LinkItem[] = [];
  const envs: EnvItem[] = [];
  const sources: Resolved['sources'] = [];
  const gpus = answers.hardware.gpus?.map((gpu) => ({ index: gpu.index, name: gpu.name, vram_mb: gpu.vram_mb, power_limit_w: null, temp_c: null, used_mb: null })) ?? machine.gpus;
  const effective: Machine = { ...machine, gpus };
  // Cards each engine can use (docs/GPU-SUPPORT.md). Known only after a real scan; otherwise every card, as before.
  const scanned = machine.detected.length > 0 && !answers.hardware.simulate;
  const llmAllowed = scanned ? llmGpus(effective).map((gpu) => gpu.index) : null;
  const biggestGpu = gpus.length > 0 ? Math.max(...gpus.map((gpu) => gpu.vram_mb)) : 0;

  // ---- LLMs ----
  const planLlms: PlanLlm[] = [];
  const llmFiles = new Map<string, { entry: LlmEntry; gguf: string; mmproj?: string; mtp?: string; answer: Answers['llm']['models'][number] }>();
  const linkNames = new Map<string, string>();
  const placeFile = (model: string, kind: 'install' | 'existing', file: HfFile, existingPath: string | undefined, link: boolean): string | null => {
    if (kind === 'install') {
      const dest = join(layout.llm_dir, basename(file.path));
      const have = fileSize(dest);
      // Two entries may share one file (the 1M-context Qwen 4 uses the same artifact): download it once.
      if (have !== file.size_bytes && !downloads.some((item) => item.dest === dest)) downloads.push({ model, url: hfUrl(file), dest, size_bytes: file.size_bytes, sha256: file.sha256, gated: false, optional: false });
      return dest;
    }
    if (!existingPath) {
      errors.push(`${model}: "use existing files" needs a path`);
      return null;
    }
    const target = expandHome(existingPath);
    if (!existsSync(target)) {
      errors.push(`${model}: ${target} does not exist`);
      return null;
    }
    if (!link || target.startsWith(`${layout.llm_dir}/`)) return target;
    let name = basename(target);
    if (linkNames.has(name) && linkNames.get(name) !== target) name = `${model}-${name}`;
    linkNames.set(name, target);
    const linkPath = join(layout.llm_dir, name);
    links.push({ model, link: linkPath, target });
    return linkPath;
  };

  for (const answer of answers.llm.models) {
    if (answer.choice === 'skip') continue;
    const entry = catalog.llm.find((item) => item.id === answer.id);
    if (!entry) {
      errors.push(`llm ${answer.id}: not in the catalogue (installer/catalog/llm.json)`);
      continue;
    }
    const detected = detectLlmFiles(entry, { models: layout.models }, fileSize);
    const variant = entry.variants.find((item) => item.id === answer.variant) ?? (answer.choice === 'existing' ? entry.variants.find((item) => item.recommended) : null) ?? pickVariant(entry, biggestGpu) ?? [...entry.variants].sort((a, b) => a.file.size_bytes - b.file.size_bytes)[0]!;
    if (answer.variant && variant.id !== answer.variant) warnings.push(`${entry.id}: variant "${answer.variant}" is not in the catalogue; using ${variant.id}`);
    const gguf = placeFile(entry.id, answer.choice, variant.file, answer.path ?? detected.variants[variant.id]?.path, answer.link);
    if (!gguf) continue;
    // The other parts of a split GGUF: llama.cpp finds them beside the first by name.
    if (answer.choice === 'install') for (const part of variant.parts) placeFile(entry.id, 'install', part, undefined, false);
    else if (answer.link && variant.parts.length > 0) {
      const first = expandHome(answer.path ?? detected.variants[variant.id]?.path ?? '');
      for (const part of variant.parts) placeFile(entry.id, 'existing', part, join(dirname(first), basename(part.path)), true);
    }
    const record: { entry: LlmEntry; gguf: string; mmproj?: string; mtp?: string; answer: typeof answer } = { entry, gguf, answer };
    const extras: string[] = [];
    for (const extraId of ['mmproj', 'mtp'] as const) {
      const wish = answer[extraId];
      if (wish.choice === 'skip') continue;
      const extra = entry.extras.find((item) => item.id === extraId);
      if (!extra && wish.choice === 'install') {
        warnings.push(`${entry.id}: the catalogue has no ${extraId} file for this model; skipped`);
        continue;
      }
      const placed = placeFile(entry.id, wish.choice, extra?.file ?? variant.file, wish.path ?? detected.extras[extraId]?.path, answer.link);
      if (placed) {
        record[extraId] = placed;
        extras.push(extraId);
      }
    }
    llmFiles.set(entry.id, record);
    const need = planLlmFrom(entry, variant.id, extras);
    if (answer.choice === 'existing') {
      const size = fileSize(expandHome(answer.path ?? detected.variants[variant.id]?.path ?? ''));
      if (size) need.weights_mb = Math.ceil((size / 1048576) * 1.03);
    }
    if (entry.llm.engine === 'ninfer') {
      // NInfer takes the whole card it runs on: plan it as filling the card.
      need.weights_mb = Math.max(need.weights_mb, variant.min_gpu_vram_mb);
      need.vram_per_1k_ctx_mb = 0;
    }
    const allowed = entry.llm.engine === 'ninfer' ? (scanned ? (machine.ninfer?.gpus ?? []) : null) : llmAllowed;
    planLlms.push({ ...need, default: answer.default ?? entry.llm.default, ...(allowed ? { gpus_allowed: allowed } : {}) });
  }
  // One default: an answer that asks for it wins over the catalogue's.
  const askedDefault = answers.llm.models.find((model) => model.choice !== 'skip' && model.default)?.id;
  if (askedDefault) for (const model of planLlms) model.default = model.id === askedDefault;
  if (planLlms.length > 0 && !planLlms.some((model) => model.default)) planLlms[0]!.default = true;

  // ---- Generators ----
  // Only the models chosen here reach config.pool.models, so only they are registered by the server and offered to
  // agent sessions (GET /v1/capabilities). A dependency left out of the answers comes along with the model that needs
  // it (3D needs cutout, avatar needs voice); one the answers skip explicitly is a problem to fix.
  const generatorAnswers: Record<string, Answers['generators'][string]> = { ...answers.generators };
  for (let changed = true; changed; ) {
    changed = false;
    for (const model of catalog.generators) {
      const own = generatorAnswers[model.id];
      if (!own || own.choice === 'skip') continue;
      for (const needed of model.also_needs) {
        const dep = generatorAnswers[needed];
        if (dep && dep.choice !== 'skip') continue;
        if (dep) {
          if (!errors.some((line) => line.startsWith(`${model.id} needs ${needed}`))) errors.push(`${model.id} needs ${needed}, which the answers skip: install ${needed} too, or skip ${model.id}`);
          continue;
        }
        generatorAnswers[needed] = { choice: own.choice, env: own.env, optional_downloads: false };
        warnings.push(`${needed} is added: ${model.id} needs it`);
        changed = true;
      }
    }
  }
  const picked = catalog.generators.filter((model) => (generatorAnswers[model.id]?.choice ?? 'skip') !== 'skip');
  // Two engines for one job (image and image-vulkan) are never registered together: the main one wins where the
  // cards can run it, the alternative where they cannot.
  const runsHere = (model: GeneratorModel): boolean => !scanned || workerVerdict(model.gpu_support, machine.detected).ok;
  const chosen = picked.filter((model) => {
    const alternative = picked.find((other) => other.alternative_of === model.id);
    if (alternative && !runsHere(model) && runsHere(alternative)) {
      warnings.push(`${model.id} is left out: these cards cannot run it, and ${alternative.id} serves the same routes`);
      return false;
    }
    const main = model.alternative_of ? picked.find((other) => other.id === model.alternative_of) : undefined;
    if (!main || (!runsHere(main) && runsHere(model))) return true;
    warnings.push(`${model.id} is left out: ${main.id} serves the same routes and is chosen too`);
    return false;
  });
  const allowedFor = (model: GeneratorModel): number[] | undefined => (scanned ? workerVerdict(model.gpu_support, machine.detected).gpus : undefined);
  const planGenerators: PlanGenerator[] = chosen.map((model) => {
    const allowed = allowedFor(model);
    return { id: model.id, group: model.group, vram_mb: model.vram_mb, min_gpu_vram_mb: model.min_gpu_vram_mb, gpus: model.gpus, borrows: model.borrows, ...(allowed ? { gpus_allowed: allowed } : {}) };
  });
  const plan = proposePlan({ gpus, ram_mb: machine.ram_mb, llms: planLlms, generators: planGenerators, externals: answers.hardware.externals, overrides: answers.hardware.homes });
  warnings.push(...plan.warnings);

  // ---- config.models.llm ----
  const llamaServer = findLlamaServer(answers.llm.binary, layout.home);
  const llm: LlmModelInput[] = [];
  const poolLlm: Record<string, { eligible: number[] }> = {};
  let defaultLlm: string | null = null;
  for (const [id, record] of llmFiles) {
    const placement = plan.llm[id];
    const tuning = placement?.tuning;
    if (!placement || !tuning) {
      warnings.push(`${id}: left out of the config (it does not fit this machine)`);
      continue;
    }
    const isDefault = planLlms.find((model) => model.id === id)?.default ?? false;
    const ctx = record.answer.ctx_per_slot ?? tuning.ctx_per_slot;
    const parallel = record.answer.parallel ?? tuning.parallel;
    const need = planLlms.find((model) => model.id === id)!;
    if (record.entry.llm.engine === 'ninfer') {
      const card = gpus.find((gpu) => gpu.index === placement.home[0]);
      llm.push({
        id,
        type: 'llama-server',
        engine: 'ninfer',
        label: record.entry.title,
        aliases: record.entry.llm.aliases,
        enabled: record.answer.enabled,
        gguf: record.gguf,
        ctx_per_slot: record.answer.ctx_per_slot ?? record.entry.llm.ctx_per_slot ?? 262144,
        parallel: record.answer.parallel ?? record.entry.llm.parallel ?? 4,
        home: placement.home.slice(0, 1),
        gpu_layers: 999,
        // NInfer plans its own memory on the whole card; the pool reserves all of it.
        vram_mb: Math.max(0, (card?.vram_mb ?? need.weights_mb) - 512),
        host_ram_mb: record.entry.llm.host_ram_mb ?? 12288,
        min_replicas: isDefault ? 1 : 0,
        max_replicas: 1,
        extra_args: [],
        ...(record.entry.llm.upstream_idle_timeout_s ? { upstream_idle_timeout_s: record.entry.llm.upstream_idle_timeout_s } : {}),
        ...(record.entry.llm.ninfer ? { ninfer: record.entry.llm.ninfer as Extract<LlmModelInput, { type: 'llama-server' }>['ninfer'] } : {}),
      });
      if (placement.eligible.length > 0) poolLlm[id] = { eligible: placement.eligible };
      if (isDefault) defaultLlm = id;
      continue;
    }
    const vram = placement.home.length === 0 ? 0 : Math.min(need.weights_mb + need.extras_mb + need.overhead_mb + Math.ceil((ctx * parallel * need.vram_per_1k_ctx_mb) / 1000), Math.max(0, (gpus.find((gpu) => gpu.index === placement.home[0])?.vram_mb ?? 0) - 256));
    llm.push({
      id,
      type: 'llama-server',
      label: record.entry.title,
      aliases: record.entry.llm.aliases,
      enabled: record.answer.enabled,
      gguf: record.gguf,
      ...(record.mmproj ? { mmproj: record.mmproj } : {}),
      ...(record.mtp ? { draft: { model: record.mtp, spec_type: 'draft-mtp' as const } } : {}),
      ctx_per_slot: ctx,
      parallel,
      home: placement.home,
      gpu_layers: placement.home.length === 0 ? 0 : 999,
      vram_mb: vram,
      host_ram_mb: placement.home.length === 0 ? need.weights_mb + 2048 : 4096,
      min_replicas: isDefault ? 1 : 0,
      max_replicas: isDefault ? (record.answer.max_replicas ?? tuning.max_replicas) : 1,
      extra_args: record.entry.llm.extra_args,
      ...(record.entry.llm.offload ? { offload: record.entry.llm.offload as Extract<LlmModelInput, { type: 'llama-server' }>['offload'] } : {}),
    });
    if (placement.eligible.length > 0) poolLlm[id] = { eligible: placement.eligible };
    if (isDefault) defaultLlm = id;
  }
  const contextWindows: Record<string, number> = {};
  for (const external of answers.llm.externals) {
    llm.push({ id: external.id, type: 'external', url: external.url, slots: external.slots, aliases: external.aliases, ...(external.upstream_model ? { upstream_model: external.upstream_model } : {}), ctx_per_slot: external.context_window });
    contextWindows[external.id] = external.context_window;
    if (external.default || defaultLlm === null) defaultLlm = external.default ? external.id : (defaultLlm ?? external.id);
  }
  if (llm.some((model) => model.type === 'llama-server') && !llamaServer) {
    warnings.push('llama-server was not found. Build llama.cpp (install.sh offers to) and set llm.binary, or the managed LLM cannot start.');
  }

  // ---- config.pool.models ----
  const poolModels: Record<string, Record<string, unknown>> = {};
  const relocated = layout.runtime !== catalog.legacy_root || layout.hf_home !== catalog.legacy_hf_home;
  const gpuNames = gpus.map((gpu) => gpu.name).join(' ');
  for (const model of chosen) {
    const answer = generatorAnswers[model.id]!;
    const placement = plan.generators[model.id];
    const fit = fitGenerator(model, effective);
    const poolId = model.pool_id ?? model.worker;
    if (!placement?.fits) {
      poolModels[poolId] = { enabled: false, ...(poolId !== model.worker ? { manifest: `${model.worker}/manifest.json` } : {}) };
      warnings.push(`${model.id}: disabled in the config (${placement?.note || fit.reason})`);
      continue;
    }
    if (fit.fit === 'low-ram') warnings.push(`${model.id}: ${fit.reason}`);
    const defaultEnv = relocated ? join(layout.runtime, 'envs', model.env.name) : (model.manifest.python_env ?? join(layout.runtime, 'envs', model.env.name));
    const envPath = answer.env_path ? expandHome(answer.env_path) : defaultEnv;
    const envPresent = existsSync(join(envPath, 'bin', 'python'));
    const workerDir = join(catalog.workers_dir, model.worker);
    const envAction: EnvItem['action'] = answer.env === 'build' && !envPresent ? 'build' : envPresent ? 'reuse' : 'missing';
    envs.push({ model: model.id, name: model.env.name, path: envPath, action: envAction, tool: model.env.tool, python: model.env.python, commands: envAction === 'reuse' ? [] : envCommands(model, envPath, layout, workerDir), special: model.env.special.map((line) => fill(line, { root: layout.runtime })) });
    if (envAction === 'missing') warnings.push(`${model.id}: its Python environment ${envPath} does not exist yet; the worker cannot start until it is built (moonpie-setup doctor lists the commands)`);
    for (const source of model.env.sources) {
      const dest = fill(source.dest, { root: layout.runtime });
      sources.push({ model: model.id, name: source.name, git: source.git, dest, commit: source.commit, present: existsSync(dest), note: source.note });
    }

    const spawnEnv: Record<string, string> = {};
    const spawn: Record<string, unknown> = {};
    if (relocated) {
      for (const [name, value] of Object.entries(model.manifest.spawn?.env ?? {})) {
        const moved = rewrite(String(value), catalog, layout).split('${ENV}').join(envPath);
        if (moved !== value) spawnEnv[name] = moved;
      }
      for (const [name, value] of Object.entries(model.path_env)) spawnEnv[name] = fill(value, { root: layout.runtime });
      const cwd = model.manifest.spawn?.cwd;
      if (cwd) spawn.cwd = rewrite(cwd, catalog, layout);
    }
    if (envPath !== model.manifest.python_env) {
      spawn.cmd = join(envPath, 'bin', 'python');
      for (const [name, value] of Object.entries(model.manifest.spawn?.env ?? {})) if (String(value).includes('${ENV}')) spawnEnv[name] = rewrite(String(value), catalog, layout).split('${ENV}').join(envPath);
      Object.assign(spawnEnv, model.env_set);
    }
    if (model.env_set_unless_gpu_name && !gpuNames.includes(model.env_set_unless_gpu_name.match)) Object.assign(spawnEnv, model.env_set_unless_gpu_name.set);
    if (Object.keys(spawnEnv).length > 0) spawn.env = spawnEnv;

    const entry: Record<string, unknown> = { enabled: true, home: placement.home, eligible: placement.eligible };
    // A worker serving under another model's id (image-sdcpp as `image`) names its manifest.
    if (poolId !== model.worker) entry.manifest = `${model.worker}/manifest.json`;
    if (Object.keys(placement.vram_mb_by_gpu).length > 0 || relocated) entry.vram_mb_by_gpu = placement.vram_mb_by_gpu;
    if (Object.keys(spawn).length > 0) entry.spawn = spawn;
    if (model.gpus === 2 && plan.video) {
      entry.pairs = plan.video.pairs;
      entry.solo_after_s = plan.video.solo_after_s;
      if (plan.video.pairs.length === 0) entry.gpus_per_replica = 1;
    }
    let needBuildSources = false;
    for (const artifact of model.built_artifacts) {
      const vars = { root: layout.runtime, ...Object.fromEntries(Object.entries({ ...(model.manifest.spawn?.env ?? {}), ...spawnEnv }).map(([name, value]) => [name, String(value)])) };
      const found = artifact.paths.flatMap((pattern) => globSimple(fill(pattern, vars)));
      if (found.length < artifact.expect) {
        entry.load_timeout_s = 7200;
        needBuildSources = true;
        warnings.push(`${model.id}: the ${artifact.name} is not built yet (${found.length} of ${artifact.expect} files). The first load builds it and can take over an hour; the load time-out is raised to two hours.`);
      }
    }
    if (answer.choice === 'install') downloads.push(...manifestDownloads(model, catalog, layout, answer.optional_downloads || needBuildSources).filter((item) => fileSize(item.dest) === null));
    poolModels[poolId] = entry;

    // Models that come with this one (the 3D worker's CPU companion `3d-post`: exports, previews) are registered
    // with it, always, and follow the same relocation. Without the entry the server has no 3D exports.
    for (const extra of model.includes) {
      const extraFile = join(workerDir, extra.manifest);
      if (!existsSync(extraFile)) {
        warnings.push(`${model.id}: ${extra.id} is missing (${extraFile})`);
        continue;
      }
      if (!relocated) {
        poolModels[extra.id] = { enabled: true };
        continue;
      }
      const post = expandWorkerPaths(JSON.parse(readFileSync(extraFile, 'utf8')) as WorkerManifestLite, catalog.roots);
      const postEnv: Record<string, string> = {};
      for (const [name, value] of Object.entries(post.spawn?.env ?? {})) postEnv[name] = rewrite(String(value), catalog, layout);
      poolModels[extra.id] = { enabled: true, spawn: { cmd: join(rewrite(post.python_env ?? '', catalog, layout), 'bin', 'python'), env: postEnv } };
    }
  }

  // ---- listeners, hosts ----
  const host = answers.network.bind === 'lan' ? '0.0.0.0' : '127.0.0.1';
  const listeners: ConfigInput['listeners'] = [{ name: 'main', host, port: answers.network.port, profile: 'full' }];
  if (answers.network.public_api_port) listeners.push({ name: 'public-api', host: '127.0.0.1', port: answers.network.public_api_port, profile: 'public-api' });
  for (const [kind, port] of Object.entries(answers.network.studio_ports)) listeners.push({ name: `studio-${kind}`, host: '127.0.0.1', port, profile: `studio:${kind}` as 'studio:images' });
  for (const extra of answers.network.extra_listeners) listeners.push(extra as NonNullable<ConfigInput['listeners']>[number]);

  const publicMode = answers.network.public.mode;
  const tunnelOn = publicMode === 'cloudflare' || publicMode === 'cloudflare-managed';
  const cloudflared = answers.network.public.cloudflared ? expandHome(answers.network.public.cloudflared) : (which('cloudflared') ?? which(join(layout.home, 'bin', 'cloudflared')) ?? 'cloudflared');
  if (tunnelOn && !which(cloudflared)) warnings.push('cloudflared was not found; the tunnel cannot start until it is installed (docs/INSTALL.md, "Cloudflare Tunnel")');
  const webDir = join(layout.repo, 'apps', 'web', 'dist');
  if (!existsSync(join(webDir, 'index.html'))) warnings.push(`the web UI is not built (${webDir}); run npm run build`);

  // NInfer (docs/NINFER.md): the binary scripts/install-ninfer.sh builds for the chosen cards, or one named in the answers.
  const ninferFlavor = answers.hardware.ninfer;
  const ninferBinary = answers.hardware.ninfer_binary ? expandHome(answers.hardware.ninfer_binary) : ninferFlavor ? ninferBinaryPath(layout, ninferFlavor) : null;
  if (llm.some((model) => model.type === 'llama-server' && model.engine === 'ninfer') && !ninferBinary) warnings.push('an NInfer model is chosen but NInfer is not: choose to build it (answers hardware.ninfer) or set settings.llm.ninfer_binary');

  // What runs where (docs/GPU-SUPPORT.md), for the server's GPU pool and Settings → Hardware: state/hardware.json.
  const autoDisabled: Record<string, string> = {};
  for (const model of chosen) {
    const fit = fitGenerator(model, effective);
    if (fit.fit === 'no-support') autoDisabled[model.pool_id ?? model.worker] = fit.reason;
  }
  const hardwareState: HardwareState | null = scanned
    ? HardwareStateSchema.parse({
        scanned_at: new Date().toISOString(),
        gpus: machine.detected,
        tools: machine.gpu_tools,
        llm_backend: llamaBackendOf(llamaServer) ?? machine.llama_build.backend,
        hsa_override: machine.llama_build.hsa_override,
        ninfer_flavor: ninferFlavor,
        auto_disabled: autoDisabled,
      })
    : null;

  const configInput: ConfigInput = {
    listeners,
    hosts: answers.network.hosts as ConfigInput['hosts'],
    // The desktop app's installers (steps/desktop.ts) are published from here at /downloads.
    web: { dir: webDir, ...(answers.desktop.source !== 'skip' ? { downloads_dir: join(layout.home, 'downloads', 'desktop') } : {}) },
    models: { llm, default_llm: defaultLlm },
    pool: {
      enabled: true,
      gpus: gpus.map((gpu) => ({ index: gpu.index, vram_mb: gpu.vram_mb })),
      simulate: answers.hardware.simulate,
      workers_dir: catalog.workers_dir,
      externals: answers.hardware.externals,
      llm: poolLlm,
      models: poolModels,
    },
    generators: {},
    monitor: {
      price_per_kwh: answers.monitor.price_per_kwh,
      prices: { currency: answers.monitor.currency, electricity_per_kwh: answers.monitor.price_per_kwh },
      alerts: { enabled: true, webhook_url: answers.monitor.webhook_url },
      ...(gpus.length === 0 || answers.hardware.simulate ? { nvidia_smi: '' } : {}),
    },
    agents: {
      enabled: true,
      allow_unsandboxed: answers.security.allow_unsandboxed,
      sessions: { max_mode: answers.security.agents_max_mode, ...(Object.keys(contextWindows).length > 0 ? { context_windows: contextWindows } : {}) },
    },
    settings: {
      auth: { session_ttl_s: Math.round(answers.security.session_days * 86400), require_totp: requireTotpFor(layout.config) },
      cors: { origins: answers.network.cors_origins },
      logging: { store_bodies: answers.security.store_bodies },
      llm: { ...(llamaServer ? { binary: llamaServer } : {}), ...(ninferBinary ? { ninfer_binary: ninferBinary } : {}) },
      tunnel: { enabled: tunnelOn, binary: cloudflared, ...(publicMode === 'cloudflare-managed' ? { config_file: join(layout.home, 'cloudflared', 'config.yml') } : {}) },
      // What Settings → Network checks (steps/network.ts writes the same when `moonpie-setup network` changes it).
      network: { mode: NETWORK_MODE_OF[publicMode], trusted_proxies: trustedProxiesFor(publicMode), public_urls: answers.network.public.hostname && publicMode !== 'none' ? [`https://${answers.network.public.hostname}`, ...Object.values(answers.network.public.studio_hostnames).map((host) => `https://${host}`)] : [] },
    },
  };
  const mail = resolveMail(answers);
  if (mail) {
    errors.push(...mail.errors);
    warnings.push(...mail.warnings);
    (configInput.settings as Record<string, unknown>).mail = mail.settings;
  }
  const parsed = ConfigSchema.safeParse(configInput);
  if (!parsed.success) {
    errors.push(...parsed.error.issues.map((issue) => `config ${issue.path.join('.')}: ${issue.message}`));
  }
  const ports = new Set<number>();
  for (const listener of listeners ?? []) {
    if (ports.has(listener.port)) errors.push(`two listeners use port ${listener.port}`);
    ports.add(listener.port);
  }
  return {
    plan,
    config: parsed.success ? parsed.data : ConfigSchema.parse({}),
    configInput,
    downloads,
    links,
    envs,
    sources,
    warnings,
    errors,
    llama_server: llamaServer,
    hardware_state: hardwareState,
    selected: { llm: [...llmFiles.keys(), ...answers.llm.externals.map((external) => external.id)], generators: chosen.map((model) => model.id) },
  };
}

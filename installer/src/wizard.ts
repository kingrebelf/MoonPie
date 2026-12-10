import { existsSync, statSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { join, resolve } from 'node:path';
import * as p from '@clack/prompts';
import pc from 'picocolors';
import { AnswersSchema, generateOwnerPassword, layoutOf, ownerMustChange, type Answers, type AnswersInput, type GeneratorAnswer, type LlmAnswer } from './answers.js';
import { detectLlmFiles, firstExisting, fitGenerator, fitLlm, pickVariant, type Catalog } from './catalog.js';
import { gpuPathSummary, NINFER_FLAVORS } from '@moonpie/shared';
import { MAIL_PRESETS, resolveInstall, type MailPreset, type Resolved } from './config.js';
import { missingDependencies, suggestGenerators } from './models.js';
import type { Machine } from './hardware.js';
import { exposedSockets, listSockets, readSshdConfig, sshPasswordAuth, ufwCommands } from './network.js';
import { askDesktop, askPublicAccess, type Ask } from './steps/network.js';
import { selectWithHelp } from './help.js';
import { checkoutVersion, detectGithubRepo } from './steps/desktop.js';
import { passwordStrength, strengthMeter } from './security.js';
import { renderUnits, unitChange } from './units.js';
import { diskSpace, expandHome, formatBytes, formatMb, run, table, which } from './util.js';
import { creatable, driveOf, KIND_LABEL, listDrives, measureSpeed, speedVerdict, storageCheck, suggestDrive, type Drive } from './drives.js';

export class Cancelled extends Error {
  constructor() {
    super('cancelled');
  }
}

function must<T>(value: T | symbol): T {
  if (p.isCancel(value)) throw new Cancelled();
  return value as T;
}

const text = async (message: string, initial: string, validate?: (value: string) => string | undefined): Promise<string> =>
  (must(await p.text({ message, placeholder: initial, defaultValue: initial, validate: validate ? (value) => validate(value || initial) : undefined })) || initial).trim();
const confirm = async (message: string, initial: boolean): Promise<boolean> => must(await p.confirm({ message, initialValue: initial }));
const select = async <T extends string>(message: string, options: { value: T; label: string; hint?: string }[], initial?: T): Promise<T> =>
  must(await p.select<T>({ message, options: options as Parameters<typeof p.select<T>>[0]['options'], initialValue: initial }));
const numberText = async (message: string, initial: number, min: number, max: number): Promise<number> =>
  Number(await text(message, String(initial), (value) => (Number.isFinite(Number(value)) && Number(value) >= min && Number(value) <= max ? undefined : `a number from ${min} to ${max}`)));

const FIT_MARK: Record<string, string> = { fits: pc.green('fits'), tight: pc.yellow('tight'), 'no-gpu': pc.red('no GPU'), 'too-small': pc.red('too small'), 'low-ram': pc.yellow('low RAM'), 'no-support': pc.red('not on these cards') };
const COMMERCIAL: Record<string, string> = { yes: 'commercial use allowed', restricted: 'commercial use with conditions', check: 'check a dependency licence before commercial use', no: 'NOT for commercial use' };

export interface WizardOptions {
  home?: string;
  repo: string;
  /** Rehearsal: plan for the real hardware, but nothing is ever loaded on a GPU (pool simulated, managed LLMs off). */
  rehearsal: boolean;
  dryRun: boolean;
  initial?: AnswersInput;
}

export interface WizardResult {
  answers: Answers;
  resolved: Resolved;
  /** `browser`: the owner is created in the web UI with the setup token. */
  ownerIn: 'terminal' | 'browser';
  action: 'apply' | 'save';
}

export function hardwareTable(machine: Machine): string {
  if (machine.gpus.length === 0 && machine.detected.length === 0) return 'No GPU found: models run on the CPU (slow).';
  if (machine.detected.length > 0) {
    const live = new Map(machine.gpus.map((gpu) => [gpu.index, gpu]));
    const rows = machine.detected.map((card) => {
      const gpu = live.get(card.index);
      return [String(card.index), card.vendor === 'nvidia' ? 'NVIDIA' : card.vendor === 'amd' ? 'AMD' : card.vendor === 'intel' ? 'Intel' : card.vendor, card.name, card.vram_mb ? formatMb(card.vram_mb) : '-', card.family ?? card.gfx ?? card.compute_capability ?? '-', gpu?.temp_c != null ? `${gpu.temp_c} °C` : '-', gpu?.used_mb != null ? formatMb(gpu.used_mb) : '-'];
    });
    const paths = machine.detected.map((card) => `  GPU ${card.index}: ${gpuPathSummary(card, machine.llama_build.backend === 'cpu' ? null : machine.llama_build.backend)}`);
    return `${table(['GPU', 'Maker', 'Name', 'VRAM', 'Family', 'Temp', 'In use'], rows)}\n\nWhat each card can run:\n${paths.join('\n')}\n\nChat models: ${machine.llama_build.reason}.`;
  }
  return table(
    ['GPU', 'Name', 'VRAM', 'Power cap', 'Temp', 'In use'],
    machine.gpus.map((gpu) => [String(gpu.index), gpu.name, formatMb(gpu.vram_mb), gpu.power_limit_w ? `${Math.round(gpu.power_limit_w)} W` : '-', gpu.temp_c !== null ? `${gpu.temp_c} °C` : '-', gpu.used_mb !== null ? formatMb(gpu.used_mb) : '-']),
  );
}

/** One line on the GPU drivers and toolkits found. */
export function driversLine(machine: Machine): string {
  const tools = machine.gpu_tools;
  const parts = [`NVIDIA driver: ${machine.nvidia.driver ?? (machine.detected.some((gpu) => gpu.vendor === 'nvidia') ? machine.nvidia.error ?? 'not found' : 'none')}`];
  if (machine.detected.some((gpu) => gpu.vendor === 'amd')) parts.push(`ROCm: ${tools.rocm ? 'yes' : 'no'}`);
  if (machine.detected.some((gpu) => gpu.vendor !== 'nvidia') || tools.vulkan) parts.push(`Vulkan: ${tools.vulkan ? 'yes' : 'no (install mesa-vulkan-drivers)'}`);
  return parts.join(' · ');
}

/** Which stable-diffusion.cpp build fits the machine: the same family as the llama.cpp build. */
export function sdcppBackendFor(machine: Machine): 'vulkan' | 'rocm' | 'cuda' | 'cpu' {
  return machine.llama_build.backend;
}

export function planTable(resolved: Resolved): string {
  const plan = resolved.plan;
  const rows = plan.gpus.map((gpu) => [String(gpu.index), gpu.name, formatMb(gpu.vram_mb), gpu.spare ? '(spare: lent to whoever needs it)' : gpu.homes.join(', ')]);
  const lines = [rows.length > 0 ? table(['GPU', 'Name', 'VRAM', 'Home of'], rows) : 'No GPU.'];
  const borrowers = Object.entries(plan.generators).filter(([, placement]) => placement.fits && placement.home.length === 0);
  for (const [id, placement] of borrowers) lines.push(`${id}: ${placement.note}${placement.eligible.length > 0 ? ` (GPU ${placement.eligible.join(', ')})` : ''}`);
  for (const [id, placement] of Object.entries(plan.llm)) {
    const more = placement.eligible.filter((gpu) => !placement.home.includes(gpu));
    if (placement.tuning) lines.push(`${id}: ${placement.note}${more.length > 0 ? `; adds copies on GPU ${more.join(', ')} when requests queue` : ''}`);
  }
  return lines.join('\n');
}

export function reviewText(answers: Answers, resolved: Resolved): string {
  const layout = layoutOf(answers, answers.repo ?? '.');
  const lines: string[] = [];
  lines.push(`Data directory   ${layout.home}`);
  const storage = storageCheck(layout, resolved.downloads);
  lines.push(`Model files      ${storage.path}${storage.drive ? ` (${KIND_LABEL[storage.drive.kind]} ${storage.drive.mount}` : ' ('}${storage.free_mb !== null ? `${storage.drive ? ', ' : ''}${formatMb(storage.free_mb)} free` : ''}; the downloads need ${formatBytes(storage.need_bytes)})`);
  lines.push(`Service          ${answers.service.mode === 'none' ? 'no systemd unit' : `${answers.service.mode} unit, user ${answers.service.user}${answers.service.install ? ' (install and enable)' : ' (rendered only)'}`}`);
  lines.push(`Listeners        ${resolved.config.listeners.map((listener) => `${listener.host}:${listener.port} ${listener.profile}`).join(', ')}`);
  lines.push(`Public access    ${answers.network.public.mode}${answers.network.public.hostname ? ` (${answers.network.public.hostname})` : ''}`);
  lines.push(`Desktop app      ${answers.desktop.source === 'release' ? `GitHub release of ${answers.desktop.repo ?? 'this checkout\'s repository'}${answers.desktop.fallback_build ? ', else built here' : ''}` : answers.desktop.source === 'build' ? 'Linux packages built here' : 'not published'}${answers.desktop.source !== 'skip' ? ' → <data>/downloads/desktop, served at /downloads' : ''}`);
  for (const model of resolved.config.models.llm) {
    lines.push(
      model.type === 'external'
        ? `LLM              ${model.id}: external ${model.url}, ${model.slots} slot(s)`
        : model.type === 'lora'
        ? `LLM              ${model.id}${model.enabled ? '' : ' (disabled)'}: LoRA adapter(s) on ${model.base}`
        : `LLM              ${model.id}${model.enabled ? '' : ' (disabled)'}: ${model.parallel} x ${model.ctx_per_slot} tokens, home GPU ${model.home.join(',') || 'CPU'}, up to ${model.max_replicas} copies${model.mmproj ? ', vision' : ''}${model.draft ? ', MTP' : ''}`,
    );
  }
  lines.push(`Default LLM      ${resolved.config.models.default_llm ?? 'none'}`);
  lines.push(`Generators       ${resolved.selected.generators.join(', ') || 'none'}`);
  const bytes = resolved.downloads.reduce((sum, item) => sum + (item.size_bytes ?? 0), 0);
  lines.push(`Downloads        ${resolved.downloads.length} file(s)${bytes ? `, at least ${formatBytes(bytes)}` : ''}`);
  lines.push(`Links            ${resolved.links.length} existing file(s) linked into models/`);
  lines.push(`Environments     ${resolved.envs.map((env) => `${env.name}: ${env.action}`).join(', ') || 'none'}`);
  lines.push(`Owner            ${answers.security.owner_username}${answers.security.totp ? ' + TOTP' : ''}; sessions last ${answers.security.session_days} days`);
  lines.push(`Mail             ${answers.mail.enabled ? `${answers.mail.preset ?? 'generic'}: ${answers.mail.from}${answers.mail.test_to ? `; test to ${answers.mail.test_to}` : ''}` : 'off (owners reset a lost password on the machine)'}`);
  lines.push(`Agents           max permission mode ${answers.security.agents_max_mode}; body logging ${answers.security.store_bodies ? 'ON' : 'off'}`);
  lines.push(`Monitoring       ${answers.monitor.price_per_kwh} ${answers.monitor.currency}/kWh; sensors helper ${answers.monitor.sensors ? 'yes' : 'no'}; webhook ${answers.monitor.webhook_url ? 'set' : 'none'}`);
  lines.push(`First API key    ${answers.first_key.create ? answers.first_key.name : 'none'}; smoke test ${answers.smoke_test ? 'yes' : 'no'}`);
  const warnings = [...resolved.warnings, ...storage.warnings];
  if (warnings.length > 0) lines.push('', 'Warnings:', ...warnings.map((warning) => `  - ${warning}`));
  if (resolved.errors.length > 0) lines.push('', 'Problems:', ...resolved.errors.map((error) => `  - ${error}`));
  return lines.join('\n');
}

const fileSize = (path: string): number | null => {
  try {
    return statSync(path).size;
  } catch {
    return null;
  }
};

const driveHint = (drive: Drive): string => `${KIND_LABEL[drive.kind]}, ${formatMb(drive.free_mb)} free of ${formatMb(drive.total_mb)}${drive.writable ? '' : ', needs sudo to create a folder'}`;

export function drivesTable(drives: Drive[], dataDrive: Drive | null): string {
  return table(
    ['Drive', 'Type', 'Free', 'Size', 'Device', ''],
    drives.map((drive) => [drive.mount, KIND_LABEL[drive.kind], formatMb(drive.free_mb), formatMb(drive.total_mb), drive.device, drive === dataDrive ? '← data directory' : '']),
  );
}

/** The folder a drive would hold model files in. */
const folderOn = (drive: Drive): string => (drive.mount === '/' ? join(homedir(), 'moonpie-models') : join(drive.mount, 'moonpie-models'));

/**
 * Where model files go: the data directory or a folder on another drive. Lists the drives with their free space and
 * type, tests the read speed of the one chosen (a 256 MB test file), and says when it is too small or too slow.
 * Returns undefined for "in the data directory".
 */
export async function askModelsDir(home: string, initial: string | undefined, needMb: number, needKnown = false): Promise<string | undefined> {
  const drives = listDrives();
  const dataDrive = driveOf(home, drives);
  if (drives.length > 0) p.note(drivesTable(drives, dataDrive), 'Drives on this machine');
  const suggested = suggestDrive(drives, needMb, dataDrive);
  const others = drives.filter((drive) => drive !== dataDrive);
  type Where = 'home' | 'other' | `drive:${string}`;
  const options: { value: Where; label: string; hint?: string }[] = [
    { value: 'home', label: `With the data directory (${join(home, 'models')})`, ...(dataDrive ? { hint: driveHint(dataDrive) } : {}) },
    ...others.map((drive) => ({ value: `drive:${drive.mount}` as Where, label: `On ${drive.mount}: ${folderOn(drive)}`, hint: driveHint(drive) })),
    { value: 'other', label: 'Another folder (type its path)' },
  ];
  let start: Where = initial ? 'other' : suggested && suggested !== dataDrive ? `drive:${suggested.mount}` : 'home';
  for (;;) {
    const where = await select<Where>('Where should model files live? They need room (60 GB and more) and a fast drive: every load reads them whole.', options, start);
    start = where;
    let path: string;
    if (where === 'home') path = join(home, 'models');
    else if (where === 'other') path = await text('Folder for model files (and the workers\' Python environments)', initial ?? '/mnt/models/moonpie', (value) => (!value.startsWith('/') && !value.startsWith('~') ? 'an absolute path, or one starting with ~' : /\s/.test(value) ? 'a path without spaces (systemd units cannot carry them)' : undefined));
    else path = folderOn(drives.find((drive) => `drive:${drive.mount}` === where)!);
    const place = creatable(path);
    if (!place.ok) {
      const me = userInfo().username;
      p.log.warn(`You (${me}) cannot create ${path}: ${place.existing} belongs to someone else. In another terminal run:\n  sudo mkdir -p ${path} && sudo chown ${me}: ${path}`);
      if (!(await confirm('Done? (No: choose another place)', true)) || !creatable(path).ok) continue;
    }
    const drive = driveOf(path, listDrives());
    const free = drive?.free_mb ?? diskSpace(path)?.free_mb ?? null;
    const short = needKnown && free !== null && free < needMb;
    if (short) p.log.warn(`Only ${formatMb(free)} free there; the models you chose need ${formatMb(needMb)}.`);
    else if (!needKnown && free !== null && free < needMb) p.log.warn(`${formatMb(free)} free there: room for the LLM (17 GB) and a few more, not for every studio (about 150 GB). The wizard checks again once you have chosen the models.`);
    let verdict = speedVerdict(drive?.kind ?? 'unknown', null);
    if (await confirm(`Test how fast that drive reads? (writes a 256 MB test file in ${creatable(path).existing} and deletes it; a few seconds, up to half a minute on a slow disk)`, true)) {
      const spin = p.spinner();
      spin.start('Measuring');
      const speed = measureSpeed(creatable(path).existing);
      spin.stop(speed.error ? `The test did not run: ${speed.error}` : `Write ${speed.write_mbps ?? '?'} MB/s, read ${speed.read_mbps ?? '?'} MB/s${speed.cached ? ' (through the cache: the real figure is lower)' : ''}`);
      if (!speed.error) verdict = speedVerdict(drive?.kind ?? 'unknown', speed.cached ? null : speed.read_mbps);
    }
    (verdict.slow ? p.log.warn : p.log.info)(`${path}: ${verdict.text}.`);
    if ((verdict.slow || short) && !(await confirm('Use it anyway?', false))) continue;
    return where === 'home' ? undefined : resolve(expandHome(path));
  }
}

/** The interactive wizard. It only asks and plans; `applyInstall` does the work afterwards. */
export async function runWizard(catalog: Catalog, machine: Machine, options: WizardOptions): Promise<WizardResult> {
  const base = AnswersSchema.parse(options.initial ?? {});
  p.intro(`${pc.bgMagenta(pc.black(' Moon-Pie '))} guided setup${options.rehearsal ? pc.yellow('  (rehearsal: nothing will be loaded on a GPU)') : ''}${options.dryRun ? pc.yellow('  (dry run: nothing will be written)') : ''}`);
  p.note(
    'Nine short steps: where data lives, your hardware, which models to install,\ntheir Python environments, the network, security, monitoring, services,\nand a first API key with a smoke test.\n\nNothing is changed until you approve the summary at the end.\nPress Enter to accept a suggestion. Ctrl+C leaves at any time.',
    'What happens next',
  );

  // ---- 1. Data directory and service user ----
  p.log.step(pc.bold('Step 1 of 10 · Data directory and service user'));
  p.log.message('Moon-Pie keeps everything in one directory: settings, the database, API key hashes, model files,\ngenerated images and sounds, agent workspaces and logs. Put it on a disk with room for models.');
  const home = await text('Data directory', options.home ?? base.home, (value) => (value.startsWith('/') || value.startsWith('~') ? undefined : 'an absolute path, or one starting with ~'));
  const space = diskSpace(home);
  if (space) (space.free_mb < 60_000 ? p.log.warn : p.log.info)(`${formatMb(space.free_mb)} free of ${formatMb(space.total_mb)} on the disk that holds ${space.measured}${space.free_mb < 60_000 ? '. A full install needs 60 GB or more: put the model files on another drive below.' : '.'}`);
  p.log.message('Model files can live on another drive than the data directory: a fast one (SSD or NVMe) with room for them.');
  let modelsDir: string | undefined = await askModelsDir(home, base.storage.models_dir, 60_000);
  const me = userInfo().username;
  const serviceMode = await select<'user' | 'system' | 'none'>(
    'Who runs the server?',
    [
      { value: 'user', label: `You (${me}), as a systemd user service`, hint: 'simplest; starts at boot once lingering is enabled' },
      { value: 'system', label: 'A dedicated "moonpie" user, as a system service', hint: 'stricter sandbox; the installer shows the commands that need root' },
      { value: 'none', label: 'No service: I start it myself', hint: 'for trying it out' },
    ],
    base.service.mode,
  );
  const serviceUser = serviceMode === 'system' ? await text('Service user name', 'moonpie') : me;

  // ---- 2. Hardware ----
  p.log.step(pc.bold('Step 2 of 10 · Hardware'));
  p.note(
    `${machine.os.pretty}\n${machine.cpu.model} (${machine.cpu.threads} threads), ${formatMb(machine.ram_mb)} RAM, ${formatMb(machine.swap_mb)} swap\n${driversLine(machine)}\n\n${hardwareTable(machine)}`,
    'This machine',
  );
  if (!machine.os.supported) p.log.warn('This is not Ubuntu or Debian. Moon-Pie should work, but package names in the hints below are for apt.');

  // ---- 3. Models ----
  p.log.step(pc.bold('Step 3 of 10 · Models'));
  p.log.message('For each model you can install it now (download), use files that are already on this machine\n(they are linked, not copied), or skip it. Skipped models can be added later with `moonpie-setup add-model`.');
  const layoutGuess = layoutOf(AnswersSchema.parse({ home }), options.repo);
  const llmAnswers: LlmAnswer[] = [];
  let ninferChosen: Answers['hardware']['ninfer'] = base.hardware.ninfer;
  // NInfer entries first: choosing one makes the llama.cpp copy of the default model optional.
  const llmOrder = [...catalog.llm.filter((entry) => entry.llm.engine === 'ninfer'), ...catalog.llm.filter((entry) => entry.llm.engine !== 'ninfer')];
  for (const entry of llmOrder) {
    const fit = fitLlm(entry, machine);
    if (entry.llm.engine === 'ninfer') {
      // Offered only where NInfer builds for a card here (V100, RTX 3090 / 4090, RTX 5090).
      if (fit.fit === 'no-support' || !machine.ninfer) {
        if (machine.ninfer && !catalog.llm.some((other) => other.llm.engine === 'ninfer' && other.llm.ninfer_flavors.includes(machine.ninfer!.flavor.id))) {
          p.log.info(`${machine.ninfer.flavor.title} builds for GPU ${machine.ninfer.gpus.join(', ')}, but no catalogue model has an artifact for it yet (it runs ${machine.ninfer.flavor.models}). See docs/NINFER.md to add one by hand.`);
        }
        continue;
      }
      const flavor = machine.ninfer.flavor;
      p.note(
        `${entry.summary}\n\n${flavor.title} runs on GPU ${machine.ninfer.gpus.join(', ')} here: ${fit.reason}.\nIt needs a whole card, CUDA ${flavor.cuda} and a 20 to 60 minute build of NInfer during install.\n${flavor.tested_here ? 'Tested by the Moon-Pie team on this kind of card.' : 'Not yet tested by the Moon-Pie team on this kind of card: llama.cpp stays installed as the fallback.'}\nDownload: ${formatBytes(entry.variants[0]!.file.size_bytes)}\nLicence: ${entry.license.name}: ${COMMERCIAL[entry.license.commercial_use]}.`,
        `${entry.title} · faster engine for your card`,
      );
      const previous = base.llm.models.find((model) => model.id === entry.id);
      const want = await confirm(`Install ${entry.title} on NInfer and make it the default chat model?`, previous ? previous.choice !== 'skip' : fit.fit === 'fits');
      if (!want) {
        llmAnswers.push({ id: entry.id, choice: 'skip', link: true, mmproj: { choice: 'skip' }, mtp: { choice: 'skip' }, enabled: true });
        continue;
      }
      ninferChosen = flavor.id;
      const found = Object.entries(detectLlmFiles(entry, { models: layoutGuess.models }, fileSize).variants)[0];
      if (found) p.log.info(`Using the NInfer artifact found at ${found[1].path} (linked, not copied).`);
      llmAnswers.push({ id: entry.id, choice: found ? 'existing' : 'install', variant: found?.[0] ?? entry.variants[0]!.id, ...(found ? { path: found[1].path } : {}), link: true, mmproj: { choice: 'skip' }, mtp: { choice: 'skip' }, enabled: !options.rehearsal, default: true });
      continue;
    }
    const detected = detectLlmFiles(entry, { models: layoutGuess.models }, fileSize);
    const recommended = pickVariant(entry, machine.gpus.length > 0 ? Math.max(...machine.gpus.map((gpu) => gpu.vram_mb)) : 0) ?? entry.variants[entry.variants.length - 1]!;
    const found = Object.entries(detected.variants)[0];
    p.note(
      `${entry.summary}\n\nLicence: ${entry.license.name}: ${COMMERCIAL[entry.license.commercial_use]}. ${entry.license.note}\nDownload: ${formatBytes(recommended.file.size_bytes)} (${recommended.file.repo}, ${recommended.file.path})\nOn this machine: ${FIT_MARK[fit.fit]}: ${fit.reason}${found ? `\nFound on disk: ${found[1].path} (${formatBytes(found[1].size_bytes)})` : ''}`,
      entry.title,
    );
    const previous = base.llm.models.find((model) => model.id === entry.id);
    // With NInfer chosen, the llama.cpp copy of the default model is optional (a fallback that costs another download).
    const ninferCovers = ninferChosen !== null && entry.llm.default && llmAnswers.some((model) => model.default && model.choice !== 'skip');
    if (ninferCovers) p.log.info('NInfer serves the default chat model. Install this llama.cpp copy too only as a fallback.');
    const initial = previous?.choice ?? (found ? 'existing' : ninferCovers ? 'skip' : fit.fit === 'fits' || fit.fit === 'tight' ? entry.default_choice : 'skip');
    const choice = await select<'install' | 'existing' | 'skip'>(
      `${entry.title}`,
      [
        { value: 'install', label: `Install now (download ${formatBytes(recommended.file.size_bytes)})` },
        { value: 'existing', label: found ? `Use the file found at ${found[1].path}` : 'Use a file that is already on this machine', hint: 'linked into the data directory, not copied' },
        { value: 'skip', label: 'Skip' },
      ],
      initial,
    );
    if (choice === 'skip') {
      llmAnswers.push({ id: entry.id, choice: 'skip', link: true, mmproj: { choice: 'skip' }, mtp: { choice: 'skip' }, enabled: true });
      continue;
    }
    const answer: LlmAnswer = { id: entry.id, choice, link: true, mmproj: { choice: 'skip' }, mtp: { choice: 'skip' }, enabled: !options.rehearsal };
    if (choice === 'install') {
      answer.variant = await select(
        'Which file? Smaller files fit smaller GPUs and answer less well.',
        entry.variants.map((variant) => ({ value: variant.id, label: `${variant.label}`, hint: `${formatBytes(variant.file.size_bytes)}${variant.id === recommended.id ? ', suggested for this machine' : ''}` })),
        recommended.id,
      );
    } else {
      answer.path = await text('Path of the GGUF file', found?.[1].path ?? previous?.path ?? '', (value) => (value && existsSync(expandHome(value)) ? undefined : 'that file does not exist'));
      answer.variant = found?.[0] ?? previous?.variant;
    }
    for (const extra of entry.extras) {
      const have = detected.extras[extra.id];
      const want = await select<'install' | 'existing' | 'skip'>(
        `${extra.title}: ${extra.summary}`,
        [
          ...(have ? [{ value: 'existing' as const, label: `Use ${have.path}` }] : []),
          { value: 'install' as const, label: `Download (${formatBytes(extra.file.size_bytes)})` },
          { value: 'skip' as const, label: 'Skip' },
        ],
        have ? 'existing' : extra.default_choice,
      );
      answer[extra.id] = want === 'existing' && have ? { choice: 'existing', path: have.path } : { choice: want };
    }
    llmAnswers.push(answer);
  }

  const externals: Answers['llm']['externals'] = [...base.llm.externals];
  if (await confirm('Add a model server that is already running (any OpenAI-compatible URL, for example another llama-server)?', externals.length > 0)) {
    const url = await text('Its base URL', externals[0]?.url ?? 'http://127.0.0.1:8000', (value) => (/^https?:\/\//.test(value) ? undefined : 'must start with http:// or https://'));
    const id = await text('Public model id for it', externals[0]?.id ?? 'local-model', (value) => (/^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/.test(value) ? undefined : 'letters, digits, dot, dash, underscore, colon'));
    const upstream = await text('Model name the upstream expects (empty = the same id)', externals[0]?.upstream_model ?? '');
    const slots = await numberText('How many requests may it serve at once?', externals[0]?.slots ?? 1, 1, 1024);
    const context = await numberText('Its context window in tokens', externals[0]?.context_window ?? 32768, 256, 4_000_000);
    externals.splice(0, externals.length, { id, url, slots, aliases: [], context_window: context, default: llmAnswers.every((model) => model.choice === 'skip' || !model.enabled), ...(upstream ? { upstream_model: upstream } : {}) });
  }

  // Which generators to download and keep ready (models.ts has the suggestion rules). Only these are registered by
  // the server, so agent sessions offer only them (GET /v1/capabilities).
  const suggestions = suggestGenerators(catalog, machine, { llmOnGpu: machine.gpus.length > 0 && llmAnswers.some((model) => model.choice !== 'skip') });
  const genRows = catalog.generators.map((model) => ({ model, fit: fitGenerator(model, machine), suggestion: suggestions[model.id]! }));
  p.note(
    table(
      ['Model', 'Does', 'Licence', 'Download', 'VRAM', 'GPUs', 'RAM', 'Suggested here'],
      genRows.map(({ model, suggestion }) => [model.id, model.title, `${model.license.name} (${model.license.commercial_use === 'yes' ? 'commercial ok' : COMMERCIAL[model.license.commercial_use]})`, formatBytes(model.download_bytes), formatMb(model.vram_mb), String(model.gpus), formatMb(model.host_ram_mb), `${suggestion.choice === 'install' ? 'yes' : 'no'}: ${suggestion.reason}`]),
    ),
    'Image, 3D, sound, video, avatar and voice models',
  );
  p.log.message(
    'Tick the models to download and keep ready; untick any you do not want. Agent sessions and the API offer only\nthe ones installed here. Add one later with `moonpie-setup add-model <id>`.\n' +
      genRows.flatMap(({ model }) => [...(model.also_needs.length > 0 ? [`  ${model.id} needs ${model.also_needs.join(', ')} (added with it)`] : []), ...model.includes.map((extra) => `  ${model.id} comes with ${extra.id}: ${extra.summary}`)]).join('\n'),
  );
  const runtimeGuess = { root: layoutGuess.runtime };
  const legacyVars = { root: catalog.legacy_root };
  const fromAnswers = Object.keys(base.generators).length > 0;
  const preselected = catalog.generators.filter((model) => (fromAnswers ? (base.generators[model.id]?.choice ?? 'skip') !== 'skip' : suggestions[model.id]?.choice === 'install')).map((model) => model.id);
  const ticked = must(
    await p.multiselect<string>({
      message: 'Which of these do you want? (space to tick or untick, Enter to continue; none is fine)',
      options: genRows.map(({ model, suggestion }) => ({ value: model.id, label: `${model.title}`, hint: `${formatBytes(model.download_bytes)}, ${formatMb(model.vram_mb)} VRAM${model.gpus === 2 ? ' x 2' : ''}, ${formatMb(model.host_ram_mb)} RAM; ${model.license.commercial_use === 'yes' ? '' : `${COMMERCIAL[model.license.commercial_use]}; `}${suggestion.reason}` })),
      initialValues: preselected,
      required: false,
    }),
  );
  const added = missingDependencies(catalog, ticked);
  for (const id of added) p.log.info(`${id} is added: ${catalog.generators.filter((model) => ticked.includes(model.id) && model.also_needs.includes(id)).map((model) => model.id).join(', ')} need${added.length === 1 ? 's' : ''} it.`);
  const chosen = catalog.generators.map((model) => model.id).filter((id) => ticked.includes(id) || added.includes(id));
  for (const id of chosen) {
    const suggestion = suggestions[id];
    if (suggestion?.choice === 'skip' && suggestion.warning) p.log.warn(suggestion.warning);
  }
  const generators: Record<string, GeneratorAnswer> = {};
  let runtimeRoot: string | undefined = base.runtime.root;
  let hfHome: string | undefined = base.runtime.hf_home;
  const legacyPresent = chosen.some((id) => firstExisting(catalog.generators.find((model) => model.id === id)?.detect_env ?? [], legacyVars));
  if (chosen.length > 0 && legacyPresent && !runtimeRoot) {
    if (await confirm(`Worker environments already exist under ${catalog.legacy_root}. Use them, and the weights beside them, instead of building and downloading again?`, true)) {
      runtimeRoot = catalog.legacy_root;
      hfHome = catalog.legacy_hf_home;
    }
  }
  let hfTokenNeeded = false;
  for (const id of chosen) {
    const model = catalog.generators.find((item) => item.id === id)!;
    const vars = runtimeRoot ? { root: runtimeRoot } : runtimeGuess;
    const env = firstExisting(model.detect_env, vars);
    const reuse = runtimeRoot === catalog.legacy_root;
    const weights = reuse ? 'existing' : await select<'install' | 'existing'>(`${model.title}: weights`, [{ value: 'install', label: `Download now (${formatBytes(model.download_bytes)})` }, { value: 'existing', label: 'They are already in place' }], 'install');
    const envChoice = env ? 'existing' : await select<'build' | 'skip'>(`${model.title}: Python environment "${model.env.name}" (${model.env.tool}, Python ${model.env.python})`, [{ value: 'build', label: 'Build it during install' }, { value: 'skip', label: 'Later: show me the commands' }], 'build');
    let optional = false;
    if (weights === 'install' && model.optional_bytes > 0) optional = await confirm(`${model.title}: also download the optional extras (${formatBytes(model.optional_bytes)})?`, false);
    if (weights === 'install' && model.gated_repos.length > 0) {
      hfTokenNeeded = true;
      p.log.warn(`${model.title} needs gated repositories: ${model.gated_repos.join(', ')}.\nOpen each on huggingface.co, accept its licence with your account, then give a token below.`);
    }
    if (model.env.special.length > 0 && envChoice !== 'existing') p.log.info(`${model.title}, special cases:\n${model.env.special.map((line) => `  - ${line.replace(/\{root\}/g, vars.root)}`).join('\n')}`);
    generators[id] = { choice: weights, env: envChoice, optional_downloads: optional, ...(env ? { env_path: env } : {}) };
  }
  if (hfTokenNeeded && !process.env.HF_TOKEN) {
    const token = must(await p.password({ message: 'Hugging Face token (read access; stored only in secrets/hf-token; Enter to skip)' }));
    if (token) process.env.HF_TOKEN = token;
  }

  // ---- GPU homes ----
  const assemble = (extra: AnswersInput = {}): Answers =>
    AnswersSchema.parse({
      ...base,
      home,
      repo: options.repo,
      storage: { ...base.storage, models_dir: modelsDir },
      service: { ...base.service, mode: serviceMode, user: serviceUser },
      hardware: { ...base.hardware, ninfer: ninferChosen, sdcpp_backend: base.hardware.sdcpp_backend ?? (machine.detected.length > 0 ? sdcppBackendFor(machine) : null), simulate: options.rehearsal || base.hardware.simulate, ...(options.rehearsal ? { gpus: machine.gpus.map((gpu) => ({ index: gpu.index, vram_mb: gpu.vram_mb, name: gpu.name })) } : {}) },
      runtime: { ...base.runtime, ...(runtimeRoot ? { root: runtimeRoot } : {}), ...(hfHome ? { hf_home: hfHome } : {}) },
      llm: { binary: base.llm.binary, models: llmAnswers, externals },
      generators,
      ...extra,
    });
  let draft = assemble();
  let resolved = resolveInstall(draft, catalog, machine, layoutOf(draft, options.repo));
  // Room for the chosen models where their files go; another drive can be chosen until they fit.
  for (;;) {
    const check = storageCheck(layoutOf(draft, options.repo), resolved.downloads);
    if (check.need_bytes === 0) break;
    const line = `The chosen models download at least ${formatBytes(check.need_bytes)} into ${check.path}${check.free_mb !== null ? ` (${formatMb(check.free_mb)} free there)` : ''}.`;
    if (check.enough) {
      p.log.info(line);
      break;
    }
    p.log.warn(`${line} That does not fit.`);
    if (!(await confirm('Choose another drive for the model files? (No: keep it, and untick models later)', true))) break;
    modelsDir = await askModelsDir(home, modelsDir, Math.ceil(check.need_bytes / 1048576) + 2048, true);
    draft = assemble();
    resolved = resolveInstall(draft, catalog, machine, layoutOf(draft, options.repo));
  }
  p.note(`${planTable(resolved)}\n\nA home is where a model normally lives. Idle GPUs are lent to whoever has work,\nand a home model gets its card back as soon as it has a job waiting.`, 'Proposed GPU homes');
  const homes: Record<string, number[]> = { ...base.hardware.homes };
  if (machine.gpus.length > 1 && (await confirm('Change any home GPU?', false))) {
    const placed = [...Object.entries(resolved.plan.llm), ...Object.entries(resolved.plan.generators)].filter(([, placement]) => placement.home.length > 0);
    for (const [id, placement] of placed) {
      const value = await text(`Home GPU for ${id}`, placement.home.join(','), (input) => (input.split(',').every((part) => machine.gpus.some((gpu) => String(gpu.index) === part.trim())) ? undefined : `GPU numbers from ${machine.gpus.map((gpu) => gpu.index).join(', ')}`));
      const list = value.split(',').map((part) => Number(part.trim()));
      if (list.join(',') !== placement.home.join(',')) homes[id] = list;
    }
    draft = assemble({ hardware: { ...draft.hardware, homes } });
    resolved = resolveInstall(draft, catalog, machine, layoutOf(draft, options.repo));
    p.note(planTable(resolved), 'GPU homes');
  }

  // ---- LLM tuning ----
  for (const answer of llmAnswers.filter((model) => model.choice !== 'skip')) {
    const tuning = resolved.plan.llm[answer.id]?.tuning;
    if (!tuning) continue;
    const isDefault = catalog.llm.find((entry) => entry.id === answer.id)?.llm.default ?? false;
    p.log.info(`${pc.bold(answer.id)}: suggested ${tuning.parallel} parallel slot(s) of ${tuning.ctx_per_slot} tokens${isDefault ? `, up to ${tuning.max_replicas} copies for agent fan-out` : ''}.\n${tuning.why}\n(The VRAM figures are estimates; the monitor shows the real use.)`);
    if (!(await confirm(`Use these suggestions for ${answer.id}?`, true))) {
      answer.ctx_per_slot = await numberText('Context tokens per slot', tuning.ctx_per_slot, 1024, 1_048_576);
      answer.parallel = await numberText('Parallel slots (requests served at once by one copy)', tuning.parallel, 1, 64);
      if (isDefault) answer.max_replicas = await numberText('Most copies at once (each needs a whole GPU)', tuning.max_replicas, 1, Math.max(1, machine.gpus.length));
    }
  }
  if (llmAnswers.some((model) => model.choice !== 'skip') && !resolved.llama_server) {
    p.log.warn('llama-server was not found. `./install.sh` can build llama.cpp with CUDA, or give the path of a binary you built.');
    const binary = await text('Path of llama-server (empty = set it later)', '');
    if (binary) draft = assemble({ llm: { binary, models: llmAnswers, externals } });
  } else if (resolved.llama_server) p.log.info(`llama-server: ${resolved.llama_server}`);

  // ---- 4. Python environments ----
  p.log.step(pc.bold('Step 4 of 10 · Python environments'));
  if (resolved.envs.length === 0) p.log.message('No generator model was selected, so no Python environment is needed. The LLM runs in llama-server.');
  else {
    p.log.message('Each model worker runs in its own Python environment, because the models pin different PyTorch builds.');
    p.note(table(['Worker', 'Environment', 'Tool', 'Python', 'Status'], resolved.envs.map((env) => [env.model, env.path, env.tool, env.python, env.action === 'reuse' ? 'found, will be reused' : env.action === 'build' ? 'will be built' : 'missing: build it later'])), 'Environments');
    for (const tool of new Set(resolved.envs.filter((env) => env.action !== 'reuse').map((env) => env.tool))) {
      if (!which(tool)) p.log.warn(`${tool} is not installed. ${tool === 'uv' ? 'See https://docs.astral.sh/uv/ (one static binary).' : 'See https://mamba.readthedocs.io/ (one static binary).'} docs/INSTALL.md has the exact commands.`);
    }
    for (const source of resolved.sources.filter((item) => !item.present)) p.log.info(`${source.model}: needs the source tree ${source.name} at ${source.dest}${source.commit ? ` (commit ${source.commit})` : ''}. ${source.note}`);
  }

  // ---- 5. Network ----
  p.log.step(pc.bold('Step 5 of 10 · Network'));
  p.log.message('The server listens on this machine only, unless you say otherwise. To reach it from elsewhere,\nuse a Cloudflare Tunnel or your own reverse proxy rather than opening the port.');
  const bind = await selectWithHelp<'loopback' | 'lan'>(
    select, (body, title) => p.note(body, title), 'listeners.*.host',
    'Who may connect directly?',
    [
      { value: 'loopback', label: 'This machine only (127.0.0.1)', hint: 'safest; use a tunnel or proxy for the rest' },
      { value: 'lan', label: 'Any machine on my network (0.0.0.0)', hint: 'the web UI and admin API become reachable on the LAN; add a firewall' },
    ],
    base.network.bind,
  );
  const port = await numberText('Port for the web UI and API', base.network.port, 1, 65535);
  // The way to the internet: steps/network.ts (LAN first; the tunnel or proxy is set up after the install).
  const ask: Ask = { text, select, confirm, password: async (message) => must(await p.password({ message })) ?? '', note: (body, title) => p.note(body, title), info: (line) => p.log.info(line), warn: (line) => p.log.warn(line) };
  const publicChoice = await askPublicAccess(ask, base, port, bind);
  const publicMode = publicChoice.mode;
  const hostname = publicChoice.hostname;
  const publicApiPort = publicChoice.publicApiPort;
  const listenersPreview = [
    { name: 'main', host: bind === 'lan' ? '0.0.0.0' : '127.0.0.1', port, profile: 'full' as const },
    ...(publicApiPort ? [{ name: 'public-api', host: '127.0.0.1', port: publicApiPort, profile: 'public-api' as const }] : []),
  ];
  const corsText = await text('Browser origins allowed to call the API from other sites (comma separated; empty = none)', base.network.cors_origins.join(','));
  const corsOrigins = corsText.split(',').map((origin) => origin.trim()).filter(Boolean);

  // ---- 6. Security ----
  p.log.step(pc.bold('Step 6 of 10 · Security'));
  const ownerIn = await select<'terminal' | 'browser'>(
    'Create the owner account (it can do everything)',
    [
      { value: 'terminal', label: 'Here, in the terminal' },
      { value: 'browser', label: 'Continue in the browser', hint: 'the server starts and prints a link and the one-time setup token the page asks for' },
    ],
    'terminal',
  );
  let ownerName = base.security.owner_username;
  let totp = false;
  let mustChange: boolean | undefined = base.security.owner_must_change_password;
  if (ownerIn === 'terminal') {
    ownerName = await text('Owner user name', base.security.owner_username, (value) => (/^[a-zA-Z0-9._-]{2,64}$/.test(value) ? undefined : 'letters, digits, dot, dash and underscore; 2 to 64 characters'));
    if (process.env.MOONPIE_OWNER_PASSWORD) {
      p.log.info('Using the owner password from MOONPIE_OWNER_PASSWORD. The owner chooses their own at first sign-in.');
      mustChange = ownerMustChange('env', base.security.owner_must_change_password);
    } else {
      const how = await select<'typed' | 'generated'>(
        'Owner password',
        [
          { value: 'typed', label: 'Type a password' },
          { value: 'generated', label: 'Generate a strong one for me', hint: 'shown once; you choose your own at first sign-in' },
        ],
        'typed',
      );
      mustChange = ownerMustChange(how);
      if (how === 'generated') {
        const generated = generateOwnerPassword();
        p.note(`    ${pc.bold(pc.cyan(generated))}\n\nShown this once. Sign in with it; you are then asked to choose your own password\n(and to add a recovery email).`, `Password of ${ownerName}`);
        if (!(await confirm('Have you copied it?', true))) throw new Cancelled();
        process.env.MOONPIE_OWNER_PASSWORD = generated;
      } else {
        for (;;) {
          const first = must(await p.password({ message: 'Owner password (10 characters or more)', validate: (value) => ((value ?? '').length >= 10 ? undefined : '10 characters or more') }));
          const strength = passwordStrength(first, ownerName);
          p.log.info(`Strength ${strengthMeter(strength)}  ${strength.hint}`);
          if (strength.score < 2 && !(await confirm('That password is weak. Use it anyway?', false))) continue;
          const again = must(await p.password({ message: 'Again' }));
          if (again !== first) {
            p.log.warn('The two entries differ. Try again.');
            continue;
          }
          process.env.MOONPIE_OWNER_PASSWORD = first;
          break;
        }
      }
    }
    totp = await confirm(mustChange ? 'Add a second factor (TOTP: an authenticator app code at sign-in)? It is set up in the browser once you have chosen your own password.' : 'Add a second factor (TOTP: an authenticator app code at sign-in)? A QR code is shown after the server starts.', base.security.totp);
  }
  const sessionDays = await numberText('Days a sign-in lasts', base.security.session_days, 1, 365);
  p.log.message('Default limits for new API keys (0 = no limit). Each key can be changed later in the web UI.');
  const rpm = await numberText('Requests per minute per key', base.security.key_defaults.rpm, 0, 1_000_000);
  const maxConcurrent = await numberText('Requests at once per key', base.security.key_defaults.max_concurrent, 0, 10_000);
  const storeBodies = await confirm('Store prompts and answers with each request record? (Off is the private choice.)', base.security.store_bodies);

  const sockets = exposedSockets(await listSockets(), listenersPreview.map((listener) => listener.port));
  if (sockets.length > 0) {
    p.note(table(['Proto', 'Address', 'Port', 'Program'], sockets.map((socket) => [socket.proto, socket.address, String(socket.port), socket.process ?? '(another user; run `sudo ss -lntup` to see)'])), 'Other services on this machine that accept connections from the network');
    p.log.warn('Moon-Pie does not manage these. Check that each one is meant to be reachable.');
  }
  const ssh = sshPasswordAuth(readSshdConfig());
  if (ssh === true) p.log.warn('SSH accepts passwords. Keys only is safer: set `PasswordAuthentication no` in /etc/ssh/sshd_config.d/ once your key works. The installer does not change SSH.');
  const ufwActive = (await run('systemctl', ['is-active', 'ufw'])).stdout.trim() === 'active';
  const ufw = ufwCommands(listenersPreview);
  p.note(`${ufwActive ? 'ufw is active.' : 'No ufw firewall is active.'} A matching profile would be:\n\n${ufw.map((command) => `  sudo ${command}`).join('\n')}`, 'Firewall');
  const firewall = (await confirm('Apply this firewall profile during install? (You are asked once more before it runs.)', false)) ? 'apply' : 'show';

  const bwrap = which('bwrap');
  const sandboxOk = bwrap ? (await run(bwrap, ['--unshare-user', '--unshare-pid', '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', 'true'], { timeoutMs: 8000 })).ok : false;
  if (sandboxOk) p.log.success('Agent sandbox: bubblewrap works. Commands of server-side agents run confined to their project.');
  else p.log.warn(`Agent sandbox: ${bwrap ? 'bubblewrap is installed but cannot create a user namespace' : 'bubblewrap is not installed (sudo apt install bubblewrap)'}. Server-side agents can edit files but not run commands until this is fixed.`);
  const maxMode = await selectWithHelp<'ask' | 'auto' | 'bypass'>(
    select, (body, title) => p.note(body, title), 'agents.sessions.max_mode',
    'Highest permission mode a server-side agent may use',
    [
      { value: 'ask', label: 'ask', hint: 'every command and edit needs approval' },
      { value: 'auto', label: 'auto', hint: 'safe actions run, risky ones ask (suggested)' },
      { value: 'bypass', label: 'bypass', hint: 'nothing asks; only the sandbox holds the agent' },
    ],
    base.security.agents_max_mode,
  );

  // ---- 7. Outgoing mail ----
  p.log.step(pc.bold('Step 7 of 10 · Outgoing mail (optional)'));
  p.log.message('With outgoing mail, the owner adds a recovery email and can reset a forgotten password by email\n(two-factor still applies). Without it, a lost password is reset on this machine with\n`moonpie-server reset-password`. It can be set up later under Settings → Mail.');
  let mail: AnswersInput['mail'] = { ...base.mail, enabled: false };
  if (await confirm('Set up outgoing mail now?', base.mail.enabled)) {
    const preset = await select<MailPreset>('Mail provider', (Object.keys(MAIL_PRESETS) as MailPreset[]).map((id) => ({ value: id, label: MAIL_PRESETS[id].label })), base.mail.preset ?? 'gmail');
    const info = MAIL_PRESETS[preset];
    p.note(info.note, info.label);
    let host = info.host;
    let mailPort = info.port;
    let secure = info.secure;
    let username = '';
    let from: string;
    if (preset === 'generic') {
      host = await text('SMTP server host name', base.mail.host ?? 'smtp.example.com', (value) => (/^[A-Za-z0-9.-]+$/.test(value) ? undefined : 'a host name'));
      secure = await selectWithHelp<'starttls' | 'tls' | 'none'>(select, (body, title) => p.note(body, title), 'settings.mail.secure', 'Encryption', [
        { value: 'starttls', label: 'STARTTLS', hint: 'usually port 587' },
        { value: 'tls', label: 'TLS from the start', hint: 'usually port 465' },
        { value: 'none', label: 'None', hint: 'only for a relay on this machine' },
      ], base.mail.secure ?? 'starttls');
      mailPort = await numberText('SMTP port', base.mail.port ?? (secure === 'tls' ? 465 : secure === 'none' ? 25 : 587), 1, 65535);
      username = (await text('SMTP user name (empty = no sign-in)', base.mail.username || ' ')).trim();
      from = await text('Sender address', base.mail.from || 'Moon-Pie <moonpie@example.com>', (value) => (/@/.test(value) ? undefined : 'an email address'));
    } else {
      const address = await text(`${preset === 'gmail' ? 'Gmail' : 'Mailbox'} address (user name and sender)`, base.mail.username || 'you@example.com', (value) => (/^[^\s@]+@[^\s@]+$/.test(value) ? undefined : 'an email address'));
      username = address;
      from = `Moon-Pie <${address}>`;
    }
    if (username) {
      const smtpPassword = must(await p.password({ message: `${preset === 'generic' ? 'SMTP password' : 'App password'} (stored only sealed in secrets/smtp-password; Enter to add it later)` }));
      if (smtpPassword) process.env.MOONPIE_SMTP_PASSWORD = smtpPassword;
    }
    const baseUrl = await text('Address people open Moon-Pie at, for links in emails (empty = codes only)', base.mail.base_url || (hostname ? `https://${hostname}` : ' '));
    const testTo = (await text('Send a test email at the end to (empty = no test)', base.mail.test_to ?? ' ')).trim();
    mail = { ...base.mail, enabled: true, preset, host, port: mailPort, secure, username, from, base_url: baseUrl.trim(), ...(testTo ? { test_to: testTo } : { test_to: undefined }) };
  }

  // ---- 8. Monitoring ----
  p.log.step(pc.bold('Step 8 of 10 · Monitoring'));
  const currency = await text('Currency for cost figures', base.monitor.currency, (value) => (/^[A-Za-z]{3}$/.test(value) ? undefined : 'a three-letter code such as USD or EUR'));
  const price = Number(await text('Electricity price per kWh', String(base.monitor.price_per_kwh), (value) => (Number(value) >= 0 ? undefined : 'a number, 0 or more')));
  p.log.message('Wall power and CPU power can only be read by root (the BMC device and the RAPL counters). A small\nhelper, `moonpie-sensors`, does only that: no network, no capabilities, one writable file.\nWithout it the monitor shows GPU power only. Its unit is sensors/moonpie-sensors.service.');
  const sensors = await confirm('Install the root sensors helper? (Needs sudo; shown before it runs.)', base.monitor.sensors);
  const webhook = await text('Alert webhook URL (empty = none)', base.monitor.webhook_url ?? '', (value) => (!value || /^https?:\/\//.test(value) ? undefined : 'must start with http:// or https://'));

  // ---- 8. Services ----
  // ---- Desktop app (steps/desktop.ts) ----
  p.log.step(pc.bold('Desktop app'));
  const desktop = await askDesktop(ask, base, await detectGithubRepo(options.repo), checkoutVersion(options.repo));

  p.log.step(pc.bold('Step 9 of 10 · Services'));
  let installUnits = false;
  let startUnits = false;
  draft = assemble({
    llm: { binary: draft.llm.binary, models: llmAnswers, externals },
    hardware: { ...draft.hardware, homes },
    network: { ...base.network, bind, port, public_api_port: publicApiPort, cors_origins: corsOrigins, public: { ...base.network.public, mode: publicMode, ...(hostname ? { hostname } : {}) } },
    security: { ...base.security, owner_username: ownerName, totp, session_days: sessionDays, key_defaults: { rpm, tpm: base.security.key_defaults.tpm, max_concurrent: maxConcurrent }, store_bodies: storeBodies, firewall, agents_max_mode: maxMode, ...(ownerIn === 'terminal' && mustChange !== undefined ? { owner_must_change_password: mustChange } : {}) },
    mail,
    desktop,
    monitor: { price_per_kwh: price, currency: currency.toUpperCase(), sensors, webhook_url: webhook || null },
  });
  if (serviceMode === 'none') p.log.message('No unit will be written. Start the server with: apps/server/bin/moonpie-server start');
  else {
    const units = renderUnits(draft, layoutOf(draft, options.repo));
    for (const unit of units) {
      const change = unitChange(unit);
      p.note(change.state === 'same' ? 'Identical to the installed unit.' : change.state === 'new' ? unit.content : change.diff, `${unit.name} → ${unit.target} (${change.state})`);
    }
    p.log.message('Hardened where it is compatible: no new privileges, restart on failure, limits, and a kill mode\nthat makes sure GPU workers die with the server. deploy/systemd/README.md explains each line.');
    installUnits = await confirm(`Install and enable ${units.map((unit) => unit.name).join(' and ')} at the end?${units.some((unit) => unit.root) ? ' (uses sudo)' : ''}`, false);
    if (installUnits) startUnits = await confirm('Start the service right away?', true);
  }

  // ---- 9. First key and smoke test ----
  p.log.step(pc.bold('Step 10 of 10 · First API key and smoke test'));
  const makeKey = await confirm('Create a first API key? (Shown once at the end.)', base.first_key.create);
  const keyName = makeKey ? await text('Name of the key', base.first_key.name) : base.first_key.name;
  const smoke = await confirm('Run a smoke test at the end (health, model list, a short chat, the queue snapshot)?', base.smoke_test);

  const answers = assemble({
    llm: { binary: draft.llm.binary, models: llmAnswers, externals },
    hardware: { ...draft.hardware, homes },
    network: draft.network,
    security: draft.security,
    mail: draft.mail,
    desktop: draft.desktop,
    monitor: draft.monitor,
    service: { ...draft.service, install: installUnits, start: startUnits },
    first_key: { ...base.first_key, create: makeKey, name: keyName },
    smoke_test: smoke,
  });
  const finalResolved = resolveInstall(answers, catalog, machine, layoutOf(answers, options.repo));
  p.note(reviewText(answers, finalResolved), 'Review');
  const action = await select<'apply' | 'save' | 'cancel'>(
    finalResolved.errors.length > 0 ? 'There are problems (above). What now?' : 'Apply this setup?',
    [
      ...(finalResolved.errors.length === 0 ? [{ value: 'apply' as const, label: options.dryRun ? 'Yes: show what would be done (dry run)' : 'Yes, apply' }] : []),
      { value: 'save', label: 'Save my answers and stop', hint: `${join(layoutOf(answers, options.repo).install, 'answers.json')}; run again with --config` },
      { value: 'cancel', label: 'Cancel: change nothing' },
    ],
    finalResolved.errors.length === 0 ? 'apply' : 'save',
  );
  if (action === 'cancel') throw new Cancelled();
  return { answers, resolved: finalResolved, ownerIn, action };
}

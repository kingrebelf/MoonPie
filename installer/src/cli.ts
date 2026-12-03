import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import * as p from '@clack/prompts';
import pc from 'picocolors';
import { AnswersSchema, layoutOf, loadAnswers, saveAnswers, type Answers } from './answers.js';
import { applyInstall, serverEnv, type ApplyResult } from './apply.js';
import { loadCatalog } from './catalog.js';
import { addGeneratorToAnswers, addModelNextSteps } from './models.js';
import { answersFor, catalogText, doctor, printFindings, uninstall, upgrade } from './commands.js';
import { resolveInstall } from './config.js';
import { scanMachine, syntheticMachine } from './hardware.js';
import { tunnelTable } from './network.js';
import { installDesktopApps } from './steps/desktop.js';
import { afterInstallNetwork, networkCommand, updateDesktop } from './steps/network-command.js';
import { localAccessText } from './steps/network.js';
import { writeAgentNotes } from './steps/agent-notes.js';
import { setupHandOver } from './security.js';
import { fancyUi, plainUi } from './ui.js';
import { renderUnits } from './units.js';
import { errorMessage, expandHome, repoRoot, table, writeFileAtomic } from './util.js';
import { Cancelled, hardwareTable, planTable, reviewText, runWizard } from './wizard.js';

const USAGE = `moonpie-setup: the Moon-Pie guided installer

Usage: moonpie-setup [command] [options]

Commands:
  (none)            The interactive wizard: ten steps, a review, then apply
  doctor            Re-validate an install (read-only); exit code 1 on a failure
  scan              Show this machine's hardware and the proposed GPU homes
  catalog           List the model catalogue and whether each model fits here
  add-model [<id>]  Add a model to an existing install, or remove one with --choice skip (interactive, or
                    <id> / --id with --choice). The server reloads config.json and offers it to sessions
  render-units      Write the systemd unit files to a directory, without installing them
  upgrade           Backup, git pull, build, migrate, restart
  uninstall         Remove an install. Models and outputs are kept unless you type a confirmation phrase
  network           LAN addresses, then make it reachable from the internet (Cloudflare Tunnel, Tailscale, your own
                    proxy), then check DNS, TLS and Moon-Pie through every address. --check: only the checks
  update-desktop    Fetch the desktop app installers of this version again (or --source build) into <home>/downloads
  publish-desktop   Publish desktop builds from a folder (--dir) into the server's downloads (moonpie-server publish-desktop)

Options:
  --home <dir>      Data directory (default: $MOONPIE_HOME, then ~/moonpie-data)
  --config <file>   Answers file for an unattended install (see docs/INSTALL.md); use with --yes
  --yes             Do not ask; take the answers file and the defaults. Never installs units, changes the
                    firewall or deletes models unless the answers file says so explicitly
  --dry-run         Show what would be done; write nothing
  --rehearsal       Plan for the real hardware but load nothing on a GPU (pool simulated, managed LLMs
                    disabled). For trying the installer on a machine that is busy
  --keep-server     Leave the test server running after the smoke test
  --json            Machine-readable result (doctor, scan, and installs with --yes)
  --gpus <list>     scan / catalog: pretend the machine has these GPUs, in GB: --gpus 24,24
  --out <dir>       render-units: where to write (default <home>/install/units)
  --id <id> --choice <install|existing|skip> [--path <file>] [--variant <id>]     add-model
  --skip-pull --skip-build --restart                                              upgrade
  --check [--explain] [--json]                                                    network
  --source <release|build>                                                        update-desktop
  --dir <folder> [--keep <n>]                                                     publish-desktop
  -h, --help

Secrets are never read from the answers file or the command line:
  MOONPIE_OWNER_PASSWORD   owner password   (or security.owner_password_file); the owner chooses a
                           new one at first sign-in unless security.owner_must_change_password is false
  MOONPIE_SMTP_PASSWORD    SMTP password for outgoing mail (or mail.password_file)
  MOONPIE_TUNNEL_TOKEN     Cloudflare token (or network.public.token_file)
  HF_TOKEN                 Hugging Face token for gated repositories (or runtime.hf_token_file)
`;

const out = (line: string): void => void process.stdout.write(`${line}\n`);

function fail(message: string): never {
  process.stderr.write(`moonpie-setup: ${message}\n`);
  process.exit(1);
}

async function machineFor(gpus: string | undefined) {
  if (gpus === undefined) return scanMachine();
  const real = await scanMachine();
  const list = gpus.split(',').map((part) => part.trim()).filter(Boolean).map((part) => Math.round(Number(part) * 1024));
  if (list.some((value) => !Number.isFinite(value) || value < 0)) fail('--gpus takes sizes in GB, for example --gpus 24,24 (or --gpus "" for none)');
  return { ...syntheticMachine(list, real.ram_mb), os: real.os, cpu: real.cpu };
}

function whatNext(answers: Answers, result: ApplyResult, setupToken: string | null, showToken: boolean): string {
  const layout = layoutOf(answers, answers.repo ?? repoRoot());
  const lines: string[] = setupHandOver(result.server.url, join(layout.secrets, 'setup-token'), setupToken, showToken);
  lines.push(`API             ${result.server.url}/v1   (OpenAI and Anthropic compatible)`);
  if (answers.network.public.hostname) lines.push(`Public          https://${answers.network.public.hostname}/v1 once the ${answers.network.public.mode === 'cloudflare' ? 'tunnel rows are entered in Cloudflare' : 'proxy is configured'}`);
  lines.push(`Config          ${layout.config}`);
  lines.push(`Units           ${result.units.map((unit) => `${unit.rendered}${unit.installed ? ' (installed)' : ''}`).join(', ') || 'none'}`);
  lines.push(`Start by hand   ${layout.server_bin} start --home ${layout.home}`);
  lines.push(`Check again     moonpie-setup doctor --home ${layout.home}`);
  lines.push(answers.desktop.source === 'skip' ? 'Desktop app     not published (moonpie-setup update-desktop); docs/DESKTOP.md' : `Desktop app     ${result.server.url}/downloads (Windows, macOS, Linux); connect it with an API key. docs/DESKTOP.md`);
  lines.push('Internet        moonpie-setup network (Cloudflare Tunnel, Tailscale or your own proxy); docs/NETWORK.md');
  lines.push(`Go online later? Run \`${layout.server_bin} setup-brief --home ${layout.home}\` and give it to your AI assistant (docs/AI-SETUP-BRIEF.md)`);
  lines.push('Docs            docs/INSTALL.md, docs/OPERATIONS.md, docs/API.md, docs/GPU-POOL.md');
  return lines.join('\n');
}

/** Sign in as the owner, start TOTP enrolment, show the QR code, confirm with a code. */
async function enrolTotp(url: string, username: string): Promise<void> {
  const password = process.env.MOONPIE_OWNER_PASSWORD;
  if (!password) return;
  const login = await fetch(`${url}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username, password }) });
  if (!login.ok) return void p.log.warn(`Could not sign in to set up TOTP (HTTP ${login.status}). Do it in the web UI: Settings → Security.`);
  const cookie = (login.headers.getSetCookie?.() ?? []).map((value) => value.split(';')[0]).join('; ');
  const csrf = ((await login.json()) as { csrf: string }).csrf;
  const headers = { 'content-type': 'application/json', cookie, 'x-moonpie-csrf': csrf };
  const begun = await fetch(`${url}/api/auth/totp/setup`, { method: 'POST', headers, body: '{}' });
  if (begun.status === 403) {
    const code = ((await begun.json().catch(() => ({}))) as { error?: { code?: string } }).error?.code;
    if (code === 'password_change_required') return void p.log.info('Two-factor sign-in is set up in the browser: sign in, choose your own password, then Settings → Account.');
  }
  if (!begun.ok) return void p.log.warn(`TOTP setup failed (HTTP ${begun.status}). Do it in the web UI: Settings → Account.`);
  const setup = (await begun.json()) as { secret: string; otpauth_url: string };
  const qrcode = (await import('qrcode-terminal')).default as { generate(text: string, options: { small: boolean }, callback: (code: string) => void): void };
  const picture = await new Promise<string>((done) => qrcode.generate(setup.otpauth_url, { small: true }, done));
  p.note(`${picture}\nScan this with an authenticator app, or enter the secret by hand:\n\n    ${setup.secret}`, 'Two-factor sign-in');
  for (let tries = 0; tries < 3; tries += 1) {
    const code = await p.text({ message: 'The 6-digit code the app shows now (Enter to skip)', placeholder: '123456' });
    if (p.isCancel(code) || !code) return void p.log.warn('TOTP was not switched on. You can do it later in the web UI.');
    const enabled = await fetch(`${url}/api/auth/totp/enable`, { method: 'POST', headers, body: JSON.stringify({ code: String(code).trim() }) });
    if (enabled.ok) {
      p.log.success('Two-factor sign-in is on.');
      const codes = ((await enabled.json().catch(() => ({}))) as { backup_codes?: string[] }).backup_codes ?? [];
      if (codes.length > 0) {
        p.note(`${codes.map((backup) => `    ${backup}`).join('\n')}\n\nEach works once, in place of an authenticator code (at sign-in and in account\nrecovery). Store them somewhere safe now: they are not shown again (new ones: Settings → Account).`, 'Backup codes');
      }
      return;
    }
    p.log.warn('That code was not accepted. Try the next one.');
  }
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      home: { type: 'string' },
      config: { type: 'string' },
      yes: { type: 'boolean', short: 'y' },
      'dry-run': { type: 'boolean' },
      rehearsal: { type: 'boolean' },
      'keep-server': { type: 'boolean' },
      json: { type: 'boolean' },
      gpus: { type: 'string' },
      out: { type: 'string' },
      id: { type: 'string' },
      choice: { type: 'string' },
      path: { type: 'string' },
      variant: { type: 'string' },
      'skip-pull': { type: 'boolean' },
      'skip-build': { type: 'boolean' },
      restart: { type: 'boolean' },
      check: { type: 'boolean' },
      explain: { type: 'boolean' },
      source: { type: 'string' },
      dir: { type: 'string' },
      keep: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) return void process.stdout.write(USAGE);
  const repo = repoRoot();
  const command = positionals[0] ?? 'install';
  const dryRun = values['dry-run'] ?? false;
  const yes = values.yes ?? false;
  const homeArg = values.home ?? process.env.MOONPIE_HOME;
  const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY) && !yes;
  const ui = interactive ? fancyUi(async (question, fallback) => { const answer = await p.confirm({ message: question, initialValue: fallback }); return p.isCancel(answer) ? false : answer; }) : plainUi({ assumeYes: yes });

  switch (command) {
    case 'scan': {
      const machine = await machineFor(values.gpus);
      const catalog = loadCatalog();
      const answers = AnswersSchema.parse({
        home: homeArg ?? '~/moonpie-data',
        repo,
        llm: { models: catalog.llm.map((entry) => ({ id: entry.id, choice: 'install' })) },
        generators: Object.fromEntries(catalog.generators.map((model) => [model.id, { choice: 'install' }])),
      });
      const resolved = resolveInstall(answers, catalog, machine, layoutOf(answers, repo));
      if (values.json) return out(JSON.stringify({ machine, plan: resolved.plan }, null, 2));
      out(`${machine.os.pretty}; ${machine.cpu.model} (${machine.cpu.threads} threads); ${Math.round(machine.ram_mb / 1024)} GB RAM`);
      out(`NVIDIA driver: ${machine.nvidia.driver ?? machine.nvidia.error ?? 'n/a (synthetic)'}\n`);
      out(hardwareTable(machine));
      out('\nProposed GPU homes if every catalogue model were installed:\n');
      out(planTable(resolved));
      for (const [id, placement] of Object.entries(resolved.plan.llm)) if (placement.tuning) out(`\n${id}: ${placement.tuning.why}`);
      if (resolved.plan.warnings.length > 0) out(`\nNotes:\n${resolved.plan.warnings.map((warning) => `  - ${warning}`).join('\n')}`);
      return;
    }
    case 'catalog':
      return out(catalogText(loadCatalog(), await machineFor(values.gpus)));
    case 'doctor': {
      const findings = await doctor(homeArg ?? '~/moonpie-data', repo, loadCatalog(), await scanMachine());
      if (values.json) out(JSON.stringify(findings, null, 2));
      const failed = values.json ? findings.filter((finding) => finding.level === 'fail').length : printFindings(findings, out);
      process.exit(failed === 0 ? 0 : 1);
      break;
    }
    case 'render-units': {
      const answers = values.config ? loadAnswers(values.config) : answersFor(homeArg ?? '~/moonpie-data', repo);
      if (homeArg) answers.home = homeArg;
      const layout = layoutOf(answers, repo);
      const dir = values.out ? expandHome(values.out) : layout.units;
      const units = renderUnits(answers, layout);
      if (units.length === 0) return out('service.mode is "none": there is no unit to render');
      for (const unit of units) {
        if (dryRun) out(`# would write ${join(dir, unit.name)} (target ${unit.target})\n${unit.content}`);
        else {
          writeFileAtomic(join(dir, unit.name), unit.content, 0o644);
          out(`wrote ${join(dir, unit.name)}   (install target: ${unit.target})`);
        }
      }
      return;
    }
    case 'upgrade': {
      const problems = await upgrade(homeArg ?? '~/moonpie-data', repo, ui, { dryRun, skipPull: values['skip-pull'], skipBuild: values['skip-build'], restart: values.restart });
      // The desktop installers follow the new version (steps/desktop.ts). A failure there is a warning, not a failed upgrade.
      if (problems.length === 0) await updateDesktop(homeArg ?? '~/moonpie-data', repo, ui, { dryRun, interactive });
      if (problems.length === 0 && !dryRun) try { writeAgentNotes(layoutOf(answersFor(homeArg ?? '~/moonpie-data', repo), repo)); } catch { /* optional */ }
      for (const problem of problems) ui.warn(problem);
      process.exit(problems.length === 0 ? 0 : 1);
      break;
    }
    case 'network':
      process.exit(await networkCommand(homeArg ?? '~/moonpie-data', repo, { check: values.check ?? false, json: values.json ?? false, interactive, explain: values.explain ?? false }, out));
      break;
    case 'publish-desktop': {
      if (!values.dir) fail('publish-desktop needs --dir <folder with the release files>');
      const layout = layoutOf(answersFor(homeArg ?? '~/moonpie-data', repo), repo);
      const done = spawnSync(process.execPath, [layout.server_bin, 'publish-desktop', '--home', layout.home, '--dir', expandHome(values.dir), ...(values.keep ? ['--keep', values.keep] : [])], { stdio: 'inherit', env: serverEnv() });
      process.exit(done.status ?? 1);
      break;
    }
    case 'update-desktop': {
      const problems = await updateDesktop(homeArg ?? '~/moonpie-data', repo, ui, { dryRun, interactive, ...(values.source ? { source: values.source } : {}) });
      process.exit(problems.length === 0 ? 0 : 1);
      break;
    }
    case 'uninstall': {
      const problems = await uninstall(homeArg ?? '~/moonpie-data', repo, plainUi({ assumeYes: yes }), { dryRun, yes, interactive: !yes && !dryRun });
      for (const problem of problems) out(` ! ${problem}`);
      process.exit(problems.length === 0 ? 0 : 1);
      break;
    }
    case 'add-model': {
      const home = homeArg ?? '~/moonpie-data';
      let answers = answersFor(home, repo);
      answers.home = home;
      const catalog = loadCatalog();
      const machine = await scanMachine();
      let id = values.id ?? positionals[1];
      let choice = values.choice as 'install' | 'existing' | 'skip' | undefined;
      let path = values.path;
      if (!id) {
        if (!interactive) fail('add-model needs --id (see `moonpie-setup catalog`) when it cannot ask');
        out(catalogText(catalog, machine));
        const picked = await p.select({ message: 'Which model?', options: [...catalog.llm.map((entry) => ({ value: entry.id, label: entry.title })), ...catalog.generators.map((model) => ({ value: model.id, label: model.title }))] });
        if (p.isCancel(picked)) return;
        id = picked;
        const how = await p.select({ message: 'How?', options: [{ value: 'install', label: 'Download it now' }, { value: 'existing', label: 'Use files already on this machine' }, { value: 'skip', label: 'Remove it from the config (files are kept)' }] });
        if (p.isCancel(how)) return;
        choice = how as typeof choice;
        if (choice === 'existing' && catalog.llm.some((entry) => entry.id === id)) {
          const typed = await p.text({ message: 'Path of the GGUF file', validate: (value) => (value && existsSync(expandHome(value)) ? undefined : 'that file does not exist') });
          if (p.isCancel(typed)) return;
          path = typed;
        }
      }
      choice ??= 'install';
      if (!['install', 'existing', 'skip'].includes(choice)) fail('--choice is install, existing or skip');
      if (catalog.llm.some((entry) => entry.id === id)) {
        const others = answers.llm.models.filter((model) => model.id !== id);
        answers.llm.models = [...others, { id, choice, link: true, mmproj: { choice: 'skip' }, mtp: { choice: 'skip' }, enabled: !answers.hardware.simulate, ...(path ? { path } : {}), ...(values.variant ? { variant: values.variant } : {}) }];
      } else if (catalog.generators.some((model) => model.id === id)) {
        // The model and what it needs (3D brings cutout and its 3d-post companion; avatar brings voice).
        const changed = addGeneratorToAnswers(answers, catalog, id, choice, path ? { envPath: path } : {});
        if (changed.errors.length > 0) fail(changed.errors.join('; '));
        answers = changed.answers;
        for (const note of changed.notes) ui.info(note);
      } else fail(`"${id}" is not in the catalogue; run \`moonpie-setup catalog\``);
      const layout = layoutOf(answers, repo);
      const resolved = resolveInstall(answers, catalog, machine, layout);
      out(reviewText(answers, resolved));
      if (resolved.errors.length > 0) process.exit(1);
      if (interactive && !dryRun) {
        const go = await p.confirm({ message: 'Apply?', initialValue: true });
        if (p.isCancel(go) || !go) return;
      }
      const result = await applyInstall({ ...answers, first_key: { ...answers.first_key, create: false }, smoke_test: false }, layout, resolved, ui, { dryRun, noServer: true, modelsOnly: true });
      if (!dryRun) saveAnswers(layout.answers, answers);
      for (const problem of result.problems) ui.warn(problem);
      ui.info(dryRun ? 'dry run: nothing was written' : addModelNextSteps(answers, id));
      process.exit(result.ok ? 0 : 1);
      break;
    }
    case 'install': {
      const catalog = loadCatalog();
      const machine = await scanMachine();
      let answers: Answers;
      let ownerIn: 'terminal' | 'browser' = 'terminal';
      if (values.config) {
        answers = loadAnswers(values.config);
        if (homeArg) answers.home = homeArg;
        answers.repo ??= repo;
        if (values.rehearsal) {
          answers.hardware.simulate = true;
          answers.hardware.gpus ??= machine.gpus.map((gpu) => ({ index: gpu.index, vram_mb: gpu.vram_mb, name: gpu.name }));
          for (const model of answers.llm.models) model.enabled = false;
        }
        if (!yes && !dryRun && !interactive) fail('an unattended install needs --yes (or --dry-run to only look)');
      } else if (!interactive) {
        fail('no terminal to ask questions in. Use `moonpie-setup --config answers.json --yes` (docs/INSTALL.md, "Unattended install")');
      } else {
        try {
          const done = await runWizard(catalog, machine, { home: homeArg, repo, rehearsal: values.rehearsal ?? false, dryRun });
          answers = done.answers;
          ownerIn = done.ownerIn;
          if (done.action === 'save') {
            const layout = layoutOf(answers, repo);
            saveAnswers(layout.answers, answers);
            p.outro(`Saved to ${layout.answers}. Continue with: moonpie-setup --config ${layout.answers} --yes`);
            return;
          }
        } catch (error) {
          if (error instanceof Cancelled) {
            p.cancel('Cancelled. Nothing was changed.');
            process.exit(130);
          }
          throw error;
        }
      }
      const layout = layoutOf(answers, repo);
      const resolved = resolveInstall(answers, catalog, machine, layout);
      if (!interactive) {
        out(reviewText(answers, resolved));
        if (answers.network.public.mode === 'cloudflare' && answers.network.public.hostname) {
          out('\nCloudflare dashboard → Zero Trust → Networks → Tunnels → Public Hostnames (in this order):\n');
          out(table(['Hostname', 'Path', 'Service'], tunnelTable(answers.network.public.hostname, resolved.config.listeners).map((row) => [row.hostname, row.path || '(empty)', row.service])));
        }
      }
      if (resolved.errors.length > 0) fail(`the answers cannot be applied:\n  - ${resolved.errors.join('\n  - ')}`);
      const wantTotp = interactive && answers.security.totp && ownerIn === 'terminal';
      if (ownerIn === 'browser') delete process.env.MOONPIE_OWNER_PASSWORD;
      const keep = (values['keep-server'] ?? false) || ownerIn === 'browser' || wantTotp;
      const result = await applyInstall(answers, layout, resolved, ui, { dryRun, keepServer: keep });
      // Desktop installers and the way to the internet (steps/): after the config exists, never failing the install.
      if (result.ok || resolved.errors.length === 0) {
        ui.step('Desktop app');
        await installDesktopApps(answers, layout, ui, { dryRun, ...(interactive ? { askToken: async () => { const token = await p.password({ message: 'GitHub token with read access (private repository; stored only in secrets/github-token; Enter to skip)' }); return p.isCancel(token) || !token ? null : token; } } : {}) });
        if (!dryRun && answers.network.public.mode !== 'none') await afterInstallNetwork(answers, repo, interactive, ui);
        // Notes for an AI agent opened in the data directory (the checkout has its own AGENTS.md). Never fails the install.
        if (!dryRun) try { writeAgentNotes(layout); } catch { /* optional */ }
        if (!dryRun) ui.info(`\n${await localAccessText(resolved.config.listeners)}`);
      }
      const tokenFile = join(layout.secrets, 'setup-token');
      const setupToken = !dryRun && result.owner !== 'created' && result.owner !== 'exists' && existsSync(tokenFile) ? readFileSync(tokenFile, 'utf8').trim() : null;
      if (wantTotp && result.owner === 'created' && result.owner_must_change) p.log.info('Two-factor sign-in is set up in the browser: the owner first chooses their own password there, then Settings → Account.');
      else if (wantTotp && result.owner === 'created' && result.server.left_running) await enrolTotp(result.server.url, answers.security.owner_username);
      if (result.server.left_running && result.server.pid && !(values['keep-server'] ?? false) && ownerIn !== 'browser') {
        try {
          process.kill(-result.server.pid, 'SIGTERM');
        } catch {
          // already gone
        }
      }
      if (values.json) out(JSON.stringify({ ...result, key: result.key }, null, 2));
      if (interactive) {
        if (!dryRun) p.note(whatNext(answers, result, setupToken, true), result.ok ? 'Done. What next' : 'Finished with problems. What next');
        if (ownerIn === 'browser' && result.server.left_running) p.log.info(`The server is running (pid ${result.server.pid}). Open the link above in a browser and paste the setup token there\n(it is asked for on this machine too, and stops working when setup is finished). Stop the server with: kill ${result.server.pid}`);
        for (const problem of result.problems) p.log.error(problem);
        p.outro(dryRun ? 'Dry run finished: nothing was written.' : result.ok ? pc.green('Moon-Pie is set up.') : pc.yellow('Set up, with the problems listed above.'));
      } else {
        if (!dryRun) out(`\n${whatNext(answers, result, setupToken, false)}`);
        for (const problem of result.problems) out(` ! ${problem}`);
        out(dryRun ? '\ndry run finished: nothing was written' : result.ok ? '\ninstall finished' : '\ninstall finished with problems');
      }
      process.exit(result.ok ? 0 : 1);
      break;
    }
    default:
      process.stderr.write(USAGE);
      process.exit(1);
  }
}

// What the installer creates in the data directory (secrets, the database, logs) is the install user's alone, whatever
// the shell's umask. Units and other files installed outside it are given explicit modes (units.ts).
process.umask(0o077);
main().catch((error: unknown) => {
  process.stderr.write(`moonpie-setup: ${errorMessage(error)}\n`);
  process.exit(1);
});

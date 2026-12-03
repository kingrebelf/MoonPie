import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { Answers, Layout } from './answers.js';
import { expandHome } from './util.js';

export interface UnitContext {
  mode: 'user' | 'system';
  user: string;
  group: string;
  userHome: string;
  home: string;
  repo: string;
  node: string;
  /** Extra directories the service must write to (system unit). */
  rwPaths: string[];
}

export interface RenderedUnit {
  name: string;
  content: string;
  /** Where it would be installed. */
  target: string;
  /** Needs root to install. */
  root: boolean;
}

export function renderTemplate(template: string, values: Record<string, string>): string {
  const missing = new Set<string>();
  const out = template.replace(/\{\{([A-Z_]+)\}\}/g, (_whole, name: string) => {
    const value = values[name];
    if (value === undefined) {
      missing.add(name);
      return '';
    }
    return value;
  });
  if (missing.size > 0) throw new Error(`unit template has placeholders without a value: ${[...missing].join(', ')}`);
  return out;
}

const underHome = (path: string): boolean => /^\/(home|root|run\/user)\//.test(`${path}/`);

/** systemd reads unit values up to the newline; a path with a newline or a leading/trailing space cannot be expressed safely. */
function assertUnitSafe(name: string, value: string): void {
  if (/[\n\r]/.test(value) || value !== value.trim() || /\s/.test(value)) throw new Error(`${name} "${value}" contains whitespace, which a systemd unit cannot carry safely; use a path without spaces`);
}

export function renderServerUnit(context: UnitContext, templatesDir: string): RenderedUnit {
  for (const [name, value] of Object.entries({ 'data directory': context.home, 'repository path': context.repo, 'node path': context.node, user: context.user })) assertUnitSafe(name, value);
  const template = readFileSync(join(templatesDir, `moonpie-server.${context.mode}.service.tmpl`), 'utf8');
  const path = [dirname(context.node), '/usr/local/sbin', '/usr/local/bin', '/usr/sbin', '/usr/bin', '/sbin', '/bin'].filter((dir, index, list) => list.indexOf(dir) === index).join(':');
  const rw = [context.home, ...context.rwPaths].filter((dir, index, list) => list.indexOf(dir) === index);
  for (const dir of rw) assertUnitSafe('writable path', dir);
  const needsHome = [context.home, context.repo, context.node, ...context.rwPaths].some(underHome);
  const content = renderTemplate(template, {
    USER: context.user,
    GROUP: context.group,
    USER_HOME: context.userHome,
    HOME: context.home,
    REPO: context.repo,
    NODE: context.node,
    PATH: path,
    RW_PATHS: rw.join(' '),
    PROTECT_HOME: needsHome ? 'read-only' : 'yes',
    PROTECT_HOME_NOTE: needsHome ? 'Home directories are visible read-only, because Moon-Pie itself lives under one.' : 'Home directories are invisible to the service.',
  });
  const target = context.mode === 'user' ? join(context.userHome, '.config', 'systemd', 'user', 'moonpie-server.service') : '/etc/systemd/system/moonpie-server.service';
  return { name: 'moonpie-server.service', content, target, root: context.mode === 'system' };
}

export function renderUnits(answers: Answers, layout: Layout, options: { node?: string; templatesDir?: string; userHome?: string } = {}): RenderedUnit[] {
  if (answers.service.mode === 'none') return [];
  const templatesDir = options.templatesDir ?? join(layout.repo, 'deploy', 'systemd');
  const user = answers.service.user;
  const userHome = options.userHome ?? (answers.service.mode === 'user' ? homedir() : `/home/${user}`);
  const units = [
    renderServerUnit(
      { mode: answers.service.mode, user, group: user, userHome, home: layout.home, repo: layout.repo, node: options.node ?? process.execPath, rwPaths: [layout.runtime, layout.hf_home, ...(layout.storage ? [join(layout.storage, 'models')] : [])] },
      templatesDir,
    ),
  ];
  if (answers.monitor.sensors) {
    const sensors = join(layout.repo, 'sensors', 'moonpie-sensors.service');
    if (existsSync(sensors)) units.push({ name: 'moonpie-sensors.service', content: readFileSync(sensors, 'utf8'), target: '/etc/systemd/system/moonpie-sensors.service', root: true });
  }
  return units;
}

/** A small line diff (longest common subsequence), unified-style, for "show what would change". */
export function diffLines(before: string, after: string): string {
  if (before === after) return '';
  const a = before.split('\n');
  const b = after.split('\n');
  const table: number[][] = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i -= 1) for (let j = b.length - 1; j >= 0; j -= 1) table[i]![j] = a[i] === b[j] ? table[i + 1]![j + 1]! + 1 : Math.max(table[i + 1]![j]!, table[i]![j + 1]!);
  const out: string[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      i += 1;
      j += 1;
    } else if (table[i + 1]![j]! >= table[i]![j + 1]!) {
      out.push(`- ${a[i]}`);
      i += 1;
    } else {
      out.push(`+ ${b[j]}`);
      j += 1;
    }
  }
  while (i < a.length) out.push(`- ${a[i++]}`);
  while (j < b.length) out.push(`+ ${b[j++]}`);
  return out.join('\n');
}

/** What installing a unit would change: `new`, `same`, or a diff. */
export function unitChange(unit: RenderedUnit): { state: 'new' | 'same' | 'changed'; diff: string } {
  if (!existsSync(unit.target)) return { state: 'new', diff: unit.content.split('\n').map((line) => `+ ${line}`).join('\n') };
  const current = readFileSync(unit.target, 'utf8');
  if (current === unit.content) return { state: 'same', diff: '' };
  return { state: 'changed', diff: diffLines(current, unit.content) };
}

function userExists(name: string): boolean {
  try {
    return readFileSync('/etc/passwd', 'utf8').split('\n').some((line) => line.startsWith(`${name}:`));
  } catch {
    return false;
  }
}

/** The commands that install and start the units. Returned for display; run only on confirmation. */
export function installCommands(units: RenderedUnit[], renderedDir: string, answers: Answers, repo: string): string[] {
  const commands: string[] = [];
  const dataDir = resolve(expandHome(answers.home));
  for (const unit of units) {
    const source = join(renderedDir, unit.name);
    if (unit.name === 'moonpie-sensors.service') {
      commands.push(`sudo install -D -m 0755 ${join(repo, 'sensors', 'moonpie-sensors.py')} /usr/local/lib/moonpie/moonpie-sensors.py`);
      commands.push(`sudo install -m 0644 ${source} ${unit.target}`);
      commands.push('sudo systemctl daemon-reload', 'sudo systemctl enable --now moonpie-sensors');
    } else if (unit.root) {
      const user = answers.service.user;
      // A dedicated service user: create it when it is missing, and hand it the data directory.
      if (!userExists(user)) commands.push(`sudo useradd --system --create-home --shell /usr/sbin/nologin ${user}`);
      commands.push(`sudo chown -R ${user}: ${dataDir}`);
      commands.push(`sudo install -m 0644 ${source} ${unit.target}`, 'sudo systemctl daemon-reload', `sudo systemctl enable${answers.service.start ? ' --now' : ''} moonpie-server`);
    } else {
      commands.push(`install -D -m 0644 ${source} ${unit.target}`, 'systemctl --user daemon-reload', `systemctl --user enable${answers.service.start ? ' --now' : ''} moonpie-server`, `sudo loginctl enable-linger ${answers.service.user}`);
    }
  }
  return commands;
}

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { AnswersSchema, layoutOf } from '../src/answers.js';
import { diffLines, installCommands, renderServerUnit, renderTemplate, renderUnits, unitChange } from '../src/units.js';
import { run, which } from '../src/util.js';
import { repo, tempDir } from './helpers.js';

const templates = join(repo, 'deploy', 'systemd');
const base = { user: 'moonpie', group: 'moonpie', userHome: '/home/moonpie', home: '/srv/moonpie-data', repo: '/opt/moonpie', node: '/usr/bin/node', rwPaths: ['/srv/moonpie-data/runtime'] };

describe('systemd units', () => {
  it('renders the user unit with no placeholder left', () => {
    const unit = renderServerUnit({ ...base, mode: 'user' }, templates);
    expect(unit.content).not.toMatch(/\{\{|\}\}/);
    expect(unit.target).toBe('/home/moonpie/.config/systemd/user/moonpie-server.service');
    expect(unit.root).toBe(false);
    expect(unit.content).toContain('ExecStart=/usr/bin/node /opt/moonpie/apps/server/bin/moonpie-server start --home /srv/moonpie-data --log file');
    for (const line of ['NoNewPrivileges=yes', 'Restart=on-failure', 'KillMode=mixed', 'TimeoutStopSec=75', 'OOMPolicy=continue', 'LimitNOFILE=65536', 'WantedBy=default.target', 'Environment=MOONPIE_HOME=/srv/moonpie-data']) expect(unit.content, line).toContain(line);
    // A user unit cannot name a user, and these need privileges it does not have.
    expect(unit.content).not.toMatch(/^(User|ProtectSystem|ProtectHome|PrivateTmp)=/m);
  });

  it('renders the system unit hardened, with the data directory writable', () => {
    const unit = renderServerUnit({ ...base, mode: 'system' }, templates);
    expect(unit.content).not.toMatch(/\{\{|\}\}/);
    expect(unit.target).toBe('/etc/systemd/system/moonpie-server.service');
    expect(unit.root).toBe(true);
    for (const line of ['User=moonpie', 'NoNewPrivileges=yes', 'ProtectSystem=strict', 'ProtectHome=yes', 'PrivateTmp=yes', 'ReadWritePaths=/srv/moonpie-data /srv/moonpie-data/runtime', 'KillMode=mixed', 'Restart=on-failure', 'CapabilityBoundingSet=', 'WantedBy=multi-user.target']) expect(unit.content, line).toContain(line);
    // The GPU workers and the agent sandbox must keep working.
    expect(unit.content).not.toMatch(/^(PrivateDevices|RestrictNamespaces|MemoryDenyWriteExecute)=/m);
  });

  it('keeps home directories readable when Moon-Pie lives under one', () => {
    const unit = renderServerUnit({ ...base, mode: 'system', home: '/home/moonpie/moonpie-data', repo: '/home/moonpie/Moon-pie' }, templates);
    expect(unit.content).toContain('ProtectHome=read-only');
    expect(unit.content).toContain('ReadWritePaths=/home/moonpie/moonpie-data /srv/moonpie-data/runtime');
  });

  it('refuses paths a unit file cannot carry', () => {
    expect(() => renderServerUnit({ ...base, mode: 'user', home: '/srv/moon pie' }, templates)).toThrow(/whitespace/);
    expect(() => renderServerUnit({ ...base, mode: 'user', repo: '/opt/x\nExecStartPre=/bin/evil' }, templates)).toThrow(/whitespace/);
    expect(() => renderTemplate('A={{A}} B={{B}}', { A: '1' })).toThrow(/B/);
  });

  it('renders from answers, adds the sensors unit on request, and lists install commands without running them', () => {
    const home = tempDir('units');
    const answers = AnswersSchema.parse({ home, repo, service: { mode: 'user', user: 'tester' }, monitor: { sensors: true } });
    const layout = layoutOf(answers, repo);
    const units = renderUnits(answers, layout, { node: '/usr/bin/node', userHome: home });
    expect(units.map((unit) => unit.name)).toEqual(['moonpie-server.service', 'moonpie-sensors.service']);
    expect(units[1]!.root).toBe(true);
    expect(units[0]!.content).toContain(`--home ${home}`);
    const commands = installCommands(units, layout.units, answers, repo);
    expect(commands).toContain('systemctl --user daemon-reload');
    expect(commands).toContain('systemctl --user enable moonpie-server');
    expect(commands).toContain('sudo loginctl enable-linger tester');
    expect(commands.some((command) => command.includes('/usr/local/lib/moonpie/moonpie-sensors.py'))).toBe(true);
    expect(renderUnits(AnswersSchema.parse({ home, service: { mode: 'none' } }), layout)).toEqual([]);
    // A dedicated user that does not exist yet is created, and gets the data directory, before the unit is installed.
    const system = AnswersSchema.parse({ home, repo, service: { mode: 'system', user: 'moonpie-test-user-that-is-not-there', start: true } });
    const systemCommands = installCommands(renderUnits(system, layoutOf(system, repo), { node: '/usr/bin/node' }), layout.units, system, repo);
    expect(systemCommands.slice(0, 2)).toEqual(['sudo useradd --system --create-home --shell /usr/sbin/nologin moonpie-test-user-that-is-not-there', `sudo chown -R moonpie-test-user-that-is-not-there: ${home}`]);
    expect(systemCommands).toContain('sudo systemctl enable --now moonpie-server');
    const asRoot = AnswersSchema.parse({ home, repo, service: { mode: 'system', user: 'root' } });
    expect(installCommands(renderUnits(asRoot, layoutOf(asRoot, repo), { node: '/usr/bin/node' }), layout.units, asRoot, repo).join('\n')).not.toContain('useradd');
  });

  it('reports new, same and changed against an installed unit, with a diff', () => {
    const home = tempDir('unitdiff');
    const unit = renderServerUnit({ ...base, mode: 'user', userHome: home }, templates);
    expect(unitChange(unit).state).toBe('new');
    mkdirSync(join(home, '.config', 'systemd', 'user'), { recursive: true });
    writeFileSync(unit.target, unit.content);
    expect(unitChange(unit)).toEqual({ state: 'same', diff: '' });
    writeFileSync(unit.target, unit.content.replace('TimeoutStopSec=75', 'TimeoutStopSec=10'));
    const change = unitChange(unit);
    expect(change.state).toBe('changed');
    expect(change.diff).toBe('- TimeoutStopSec=10\n+ TimeoutStopSec=75');
    expect(diffLines('a\nb\nc', 'a\nc\nd')).toBe('- b\n+ d');
  });

  it.runIf(which('systemd-analyze') !== null)('passes systemd-analyze verify (read-only check; nothing is installed)', async () => {
    const dir = tempDir('verify');
    for (const mode of ['user', 'system'] as const) {
      const unit = renderServerUnit({ ...base, mode, user: 'root', group: 'root', userHome: '/root', home: dir, repo, node: process.execPath, rwPaths: [] }, templates);
      const file = join(dir, mode, 'moonpie-server.service');
      mkdirSync(join(dir, mode), { recursive: true });
      writeFileSync(file, unit.content);
      const result = await run('systemd-analyze', [mode === 'user' ? '--user' : '--system', 'verify', file], { timeoutMs: 30_000 });
      const complaints = (result.stdout + result.stderr).split('\n').filter((line) => line.includes('moonpie-server.service'));
      expect(complaints, `${mode}: ${complaints.join(' | ')}`).toEqual([]);
    }
  });
});

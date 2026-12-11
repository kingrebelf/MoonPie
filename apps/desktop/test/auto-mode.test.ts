import { describe, expect, it } from 'vitest';
import { AUTO_CATEGORIES, PermissionEngine } from '@moonpie/harness';
import { AUTO_KINDS, AUTO_PRESETS, AutoModeInputSchema, defaultAutoMode, fullPolicy, matchingPreset, presetPolicy, splitPolicy } from '../src/shared/auto-mode';
import { defaultSettings, migrateSettings } from '../src/shared/settings';
import { SETTINGS_VERSION } from '../src/shared/types';
import { withBrowserPolicy } from '../src/main/browser/policy';

describe('Auto mode settings', () => {
  it('has a box for every kind the harness knows, and nothing else but the browser form one', () => {
    const ids = AUTO_KINDS.map((k) => k.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect([...ids].filter((k) => k !== 'browser_submit').sort()).toEqual([...AUTO_CATEGORIES].sort());
    for (const p of AUTO_PRESETS) for (const k of p.allow) expect(ids).toContain(k);
  });

  it('defaults to what Auto mode did before, which is the Careful preset', () => {
    const d = defaultSettings();
    expect(d.permissions.auto).toEqual(defaultAutoMode());
    const full = fullPolicy(d.permissions.auto, d.permissions.autoApproveWebFetch, d.browser.autoSubmit);
    expect(matchingPreset(full)).toBe('careful');
    const engine = new PermissionEngine({ mode: 'auto', workspaceRoots: ['/w'], os: 'linux', autoPolicy: d.permissions.auto.policy });
    const plain = new PermissionEngine({ mode: 'auto', workspaceRoots: ['/w'], os: 'linux' });
    for (const command of ['npm test', 'rm a.txt', 'rm -rf dist', 'npm install x', 'git push', 'ssh box ls', 'cat /etc/hosts']) {
      expect(engine.check({ tool: 'bash', risk: 'exec', command, cwd: '/w' }).behavior).toBe(plain.check({ tool: 'bash', risk: 'exec', command, cwd: '/w' }).behavior);
    }
  });

  it('reads settings files written before the Auto mode tab, and repairs broken values', () => {
    const old = migrateSettings({ version: SETTINGS_VERSION, permissions: { protectedPaths: { enabled: true, extra: [] }, workspaces: {}, autoApproveWebFetch: true } });
    expect(old.settings.permissions.auto).toEqual(defaultAutoMode());
    expect(old.settings.permissions.autoApproveWebFetch).toBe(true);
    const broken = migrateSettings({ version: SETTINGS_VERSION, permissions: { protectedPaths: { enabled: true, extra: [] }, workspaces: {}, autoApproveWebFetch: false, auto: { policy: { delete: 'allow', install: 'maybe' }, reviewer: { enabled: true, strictness: 'wild' } } } });
    expect(broken.settings.permissions.auto.policy.delete).toBe('allow');
    expect(broken.settings.permissions.auto.policy.install).toBe('ask');
    expect(broken.settings.permissions.auto.policy.edit_workspace).toBe('allow');
    expect(broken.settings.permissions.auto.reviewer).toMatchObject({ enabled: true, strictness: 'balanced', model: null, includeDangerous: false });
  });

  it('splits web pages and browser forms out to their own settings and back', () => {
    const full = presetPolicy('hands_off');
    const split = splitPolicy(full);
    expect(split.autoApproveWebFetch).toBe(true);
    expect(split.autoSubmit).toBe(false);
    expect(split.policy.delete_recursive).toBe('allow');
    expect('web_fetch' in split.policy).toBe(false);
    expect(fullPolicy({ policy: split.policy, reviewer: defaultAutoMode().reviewer }, split.autoApproveWebFetch, split.autoSubmit)).toEqual(full);
    expect(matchingPreset(full)).toBe('hands_off');
    expect(AutoModeInputSchema.safeParse({ policy: full, reviewer: defaultAutoMode().reviewer }).success).toBe(true);
  });

  it('browser form submits follow the box in Auto mode only', () => {
    expect(withBrowserPolicy({ allow: [], ask: [], deny: [] }, { mode: 'auto', autoApproveOpen: false, autoSubmit: true, browserEnabled: true }).allow).toContain('browser(submit:*)');
    expect(withBrowserPolicy({ allow: [], ask: [], deny: [] }, { mode: 'ask', autoApproveOpen: false, autoSubmit: true, browserEnabled: true }).allow).not.toContain('browser(submit:*)');
  });
});

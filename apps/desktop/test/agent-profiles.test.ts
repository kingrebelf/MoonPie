import { describe, expect, it } from 'vitest';
import { BUILTIN_AGENT_PROFILES } from '@moonpie/shared';
import { draftFromProfile, emptyDraft, profileFromDraft, profileToolsSummary, upsertProfile } from '../src/shared/agent-profiles';
import { SettingsPatchSchema } from '../src/shared/api';
import { applySettingsPatch, defaultSettings, migrateSettings } from '../src/shared/settings';

describe('sub-agent profiles: settings', () => {
  it('defaults to the built-ins and no custom profiles', () => {
    expect(defaultSettings().agentProfiles).toEqual({ builtins: true, custom: [] });
    expect(migrateSettings({ version: defaultSettings().version }).settings.agentProfiles).toEqual({ builtins: true, custom: [] });
  });

  it('drops a broken stored profile on its own and keeps the rest', () => {
    const { settings } = migrateSettings({
      ...defaultSettings(),
      agentProfiles: { builtins: false, custom: [{ name: 'tester', description: 'Tests.' }, { name: 'BAD NAME' }, 42, { name: 'tester', description: 'second wins' }, { name: 'quick', model: 'small', max_turns: 5 }] },
    });
    expect(settings.agentProfiles.builtins).toBe(false);
    expect(settings.agentProfiles.custom.map((p) => [p.name, p.description])).toEqual([['tester', 'second wins'], ['quick', '']]);
    expect(settings.agentProfiles.custom[1]).toMatchObject({ model: 'small', max_turns: 5, permission_mode: 'inherit' });
  });

  it('validates patches from the renderer', () => {
    expect(SettingsPatchSchema.safeParse({ agentProfiles: { builtins: false } }).success).toBe(true);
    expect(SettingsPatchSchema.safeParse({ agentProfiles: { custom: [{ name: 'ok', permission_mode: 'read-only' }] } }).success).toBe(true);
    expect(SettingsPatchSchema.safeParse({ agentProfiles: { custom: [{ name: 'x', permission_mode: 'bypass' }] } }).success).toBe(false);
    expect(SettingsPatchSchema.safeParse({ agentProfiles: { custom: [{ name: '../evil' }] } }).success).toBe(false);
    const next = applySettingsPatch(defaultSettings(), { agentProfiles: { custom: [{ name: 'docs', description: 'Docs.', permission_mode: 'inherit' }] } });
    expect(next.agentProfiles).toEqual({ builtins: true, custom: [{ name: 'docs', description: 'Docs.', permission_mode: 'inherit' }] });
  });
});

describe('sub-agent profiles: editor drafts', () => {
  it('turns a draft into a profile with plain-English errors', () => {
    const base = { ...emptyDraft(), name: ' Tester ', description: ' Writes tests. ', tools: ['read', 'bash', 'read', ' '], max_turns: '12', system_prompt: '  Be thorough.  ' };
    expect(profileFromDraft(base, [])).toEqual({
      profile: { name: 'tester', description: 'Writes tests.', tools: ['read', 'bash'], permission_mode: 'inherit', system_prompt: 'Be thorough.', max_turns: 12 },
    });
    expect(profileFromDraft({ ...base, name: '' }, [])).toMatchObject({ field: 'name', error: 'Give the profile a name.' });
    expect(profileFromDraft({ ...base, name: 'has space' }, [])).toMatchObject({ field: 'name' });
    expect(profileFromDraft(base, ['tester'])).toMatchObject({ field: 'name', error: 'There is already a profile called "tester".' });
    expect(profileFromDraft({ ...base, max_turns: '0' }, [])).toMatchObject({ field: 'max_turns' });
    expect(profileFromDraft({ ...base, max_turns: '2.5' }, [])).toMatchObject({ field: 'max_turns' });
    // A built-in's name is fine: the custom profile replaces it.
    expect(profileFromDraft({ ...base, name: 'reviewer' }, [])).toHaveProperty('profile');
    // Empty fields are left out, so the profile falls back to the session's model, tools and turn limit.
    expect(profileFromDraft({ ...emptyDraft(), name: 'plain' }, [])).toEqual({ profile: { name: 'plain', description: '', permission_mode: 'inherit' } });
  });

  it('round-trips a profile through a draft and replaces in place', () => {
    const reviewer = BUILTIN_AGENT_PROFILES[0]!;
    const res = profileFromDraft(draftFromProfile(reviewer), []);
    expect('profile' in res && res.profile).toEqual(reviewer);
    const list = [{ name: 'a', description: '', permission_mode: 'inherit' as const }, { name: 'b', description: '', permission_mode: 'inherit' as const }];
    expect(upsertProfile(list, { name: 'c', description: 'renamed', permission_mode: 'ask' }, 'a').map((p) => p.name)).toEqual(['c', 'b']);
    expect(upsertProfile(list, { name: 'd', description: '', permission_mode: 'ask' }, null).map((p) => p.name)).toEqual(['a', 'b', 'd']);
    expect(profileToolsSummary({})).toBe('All of the session’s tools');
    expect(profileToolsSummary({ tools: ['a', 'b', 'c', 'd', 'e', 'f', 'g'] })).toBe('a, b, c, d, e and 2 more');
  });
});

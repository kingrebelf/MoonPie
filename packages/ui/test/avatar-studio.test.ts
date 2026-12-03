import { describe, expect, it } from 'vitest';
import { AVATAR_RENDER_DEFAULTS, type AvatarProfileView } from '@moonpie/shared';
import { estimateRenderMinutes, estimateSeconds, formatSeconds, isActiveState, profileBusy } from '../src/avatar-studio/model';

describe('avatar studio helpers', () => {
  it('estimates the length of a script from its words', () => {
    expect(estimateSeconds('')).toBe(0);
    expect(estimateSeconds('one two three four five')).toBe(2);
    expect(estimateSeconds('word '.repeat(150))).toBe(60);
  });

  it('formats seconds for people', () => {
    expect(formatSeconds(null)).toBe('–');
    expect(formatSeconds(42.4)).toBe('42 s');
    expect(formatSeconds(125)).toBe('2 min 05 s');
  });

  it('estimates render time: the generative engine and finishing cost more', () => {
    const base = { ...AVATAR_RENDER_DEFAULTS };
    const instant = estimateRenderMinutes(60, base);
    expect(estimateRenderMinutes(60, { ...base, engine: 'talk' })).toBeGreaterThan(instant);
    expect(estimateRenderMinutes(60, { ...base, face_restore: true, background: 'blur' })).toBeGreaterThan(instant);
    expect(estimateRenderMinutes(60, { ...base, quality: 'fast' })).toBeLessThan(instant);
    expect(estimateRenderMinutes(0, base)).toBeGreaterThanOrEqual(1);
  });

  it('knows when a profile is busy', () => {
    const idle = { clips: [{ analysis: { state: 'done' } }], prepare: { state: 'done' }, trainings: [{ state: 'succeeded' }] } as unknown as AvatarProfileView;
    expect(profileBusy(idle)).toBe(false);
    expect(profileBusy({ ...idle, prepare: { ...idle.prepare, state: 'running' } })).toBe(true);
    expect(profileBusy({ ...idle, trainings: [{ state: 'queued' }] } as unknown as AvatarProfileView)).toBe(true);
    expect(isActiveState('loading')).toBe(true);
    expect(isActiveState('cancelled')).toBe(false);
  });
});

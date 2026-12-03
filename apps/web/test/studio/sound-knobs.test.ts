import { describe, expect, it } from 'vitest';
import { SOUND_ENGINE_MAX_SECONDS as SOUND_MAX_SECONDS, clampSoundSeconds as clampSeconds, fitSoundWindow as fitWindow, soundWindowField as windowField, soundWindowFloor as windowFloor, soundWindowLabel as windowLabel } from '@moonpie/shared';

describe('sound form knobs', () => {
  it('each engine keeps its own length cap', () => {
    expect(SOUND_MAX_SECONDS).toEqual({ moss: 30, sa3: 47 });
    expect(clampSeconds(40, 'sa3')).toBe(40);
    expect(clampSeconds(40, 'moss')).toBe(30);
    expect(clampSeconds(60, 'sa3')).toBe(47);
    expect(clampSeconds(0.1, 'moss')).toBe(0.5);
  });

  it('the MOSS window is never shorter than the sound and stays within 2..30', () => {
    expect(windowFloor(0.5)).toBe(2);
    expect(windowFloor(5)).toBe(5);
    expect(windowFloor(5.5)).toBe(6);
    expect(windowFloor(30)).toBe(30);
    expect(fitWindow(4, 7.5)).toBe(8);
    expect(fitWindow(12, 7.5)).toBe(12);
    expect(fitWindow(50, 3)).toBe(30);
  });

  it('only a shorter-than-automatic MOSS window goes into the request', () => {
    expect(windowField('moss', 30, 5)).toEqual({});
    expect(windowField('moss', 8, 5)).toEqual({ window_seconds: 8 });
    expect(windowField('moss', 3, 5)).toEqual({ window_seconds: 5 });
    expect(windowField('sa3', 8, 5)).toEqual({});
  });

  it('labels say how much faster a short window is', () => {
    expect(windowLabel(30)).toBe('Auto (30 s)');
    expect(windowLabel(10)).toBe('10 s · about 3× faster');
    expect(windowLabel(28)).toBe('28 s');
  });
});

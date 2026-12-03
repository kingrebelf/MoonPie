/** UI-F07: recording quality of life (the local level check, the device choice, the last takes). */
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { KEEP_TAKES, TakeCheckNote, addFrame, checkTake, createTakeStats, keepTake, labelDevices, withDevice, type Recording } from '../src/studio';

/** A byte frame of a sine at `amp` (0..1 of full scale), clipped at the rails like an analyser would. */
const sine = (amp: number, n = 1024): Uint8Array => Uint8Array.from({ length: n }, (_, i) => Math.max(0, Math.min(255, Math.round(128 + 128 * amp * Math.sin((i / n) * Math.PI * 16)))));
const statsOf = (frames: Uint8Array[]) => {
  const s = createTakeStats();
  for (const f of frames) addFrame(s, f);
  return s;
};

describe('take check', () => {
  it('passes a take at a healthy level', () => {
    const c = checkTake(statsOf(Array.from({ length: 50 }, () => sine(0.4))));
    expect(c.verdict).toBe('ok');
    expect(c.message).toBe('');
    expect(c.peakDb).toBeGreaterThan(-10);
  });
  it('flags clipping', () => {
    const c = checkTake(statsOf([...Array.from({ length: 40 }, () => sine(0.4)), ...Array.from({ length: 5 }, () => sine(1.4))]));
    expect(c.verdict).toBe('clipping');
    expect(c.clippedShare).toBeGreaterThan(0);
    expect(c.message).toMatch(/too loud/);
  });
  it('flags a quiet take and a silent one', () => {
    expect(checkTake(statsOf(Array.from({ length: 50 }, () => sine(0.03)))).verdict).toBe('quiet');
    expect(checkTake(statsOf(Array.from({ length: 50 }, () => new Uint8Array(1024).fill(128)))).verdict).toBe('silent');
  });
  it('says nothing when no frame was measured', () => {
    expect(checkTake(createTakeStats()).verdict).toBe('unknown');
    expect(renderToStaticMarkup(<TakeCheckNote check={checkTake(createTakeStats())} />)).toBe('');
  });
  it('shows the problem in one line', () => {
    const html = renderToStaticMarkup(<TakeCheckNote check={checkTake(statsOf(Array.from({ length: 50 }, () => sine(0.03))))} />);
    expect(html).toContain('data-verdict="quiet"');
    expect(html).toContain('very quiet');
  });
});

describe('device choice', () => {
  it('asks for the picked device without failing when it is gone', () => {
    expect(withDevice({ echoCancellation: false }, 'mic-2')).toEqual({ echoCancellation: false, deviceId: { ideal: 'mic-2' } });
    expect(withDevice({ echoCancellation: false }, null)).toEqual({ echoCancellation: false });
    expect(withDevice(undefined, null)).toBe(true);
    expect(withDevice(true, 'cam')).toEqual({ deviceId: { ideal: 'cam' } });
  });
  it('names devices the browser lists without a label', () => {
    const list = [
      { kind: 'audioinput', deviceId: 'default', label: 'Default - USB mic' },
      { kind: 'audioinput', deviceId: 'communications', label: 'Comms' },
      { kind: 'audioinput', deviceId: 'a1', label: '' },
      { kind: 'videoinput', deviceId: 'v1', label: 'Webcam' },
      { kind: 'audioinput', deviceId: '', label: '' },
    ];
    expect(labelDevices(list, 'audioinput')).toEqual([{ deviceId: 'default', label: 'System default (USB mic)' }, { deviceId: 'a1', label: 'Microphone 2' }]);
    expect(labelDevices(list, 'videoinput')).toEqual([{ deviceId: 'v1', label: 'Webcam' }]);
  });
});

describe('last takes', () => {
  const take = (n: number): Recording => ({ blob: new Blob([String(n)]), seconds: n, filename: 'r.webm', at: n });
  it('keeps the newest first, at most three', () => {
    let list: Recording[] = [];
    for (const n of [1, 2, 3, 4]) list = keepTake(list, take(n));
    expect(list.map((t) => t.seconds)).toEqual([4, 3, 2]);
    expect(list).toHaveLength(KEEP_TAKES);
  });
  it('does not list a picked take twice', () => {
    const a = take(1);
    const list = keepTake(keepTake([], a), take(2));
    expect(keepTake(list, a).map((t) => t.seconds)).toEqual([1, 2]);
  });
});

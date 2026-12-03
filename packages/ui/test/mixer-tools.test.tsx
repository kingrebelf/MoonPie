/** UI-F08: the mixer's undo/redo, loop and snapshots, and the strip's level meter. */
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { defaultMix } from '@moonpie/shared';
import { setStem } from '../src/studio/music-mixer-model';
import { createLevelSource } from '../src/studio/recorder';
import { StemStrip } from '../src/studio/MixerDialog';
import {
  COALESCE_MS, HISTORY_LIMIT, SNAPSHOT_LIMIT, addSnapshot, canRedo, canUndo, loadSnapshots, loopPosition, loopStart, nextSnapshotName, normaliseLoop, pushMix, redoMix,
  removeSnapshot, startHistory, undoMix,
} from '../src/studio/mixer-tools';

const base = defaultMix(['vocals', 'instrumental']);
const gain = (db: number) => setStem(base, 'vocals', { gain_db: db });

describe('undo and redo', () => {
  it('undoes and redoes steps, and a new change drops the redo', () => {
    let h = startHistory(base);
    expect(canUndo(h)).toBe(false);
    h = pushMix(h, gain(1), null, 0);
    h = pushMix(h, gain(2), null, 10);
    expect(h.present.stems.vocals!.gain_db).toBe(2);
    h = undoMix(h);
    expect(h.present.stems.vocals!.gain_db).toBe(1);
    expect(canRedo(h)).toBe(true);
    h = redoMix(h);
    expect(h.present.stems.vocals!.gain_db).toBe(2);
    h = undoMix(undoMix(h));
    expect(h.present).toBe(base);
    expect(undoMix(h)).toBe(h);
    h = pushMix(h, gain(5), null, 20);
    expect(canRedo(h)).toBe(false);
  });
  it('makes one step of a slider drag on one control', () => {
    let h = startHistory(base);
    for (let i = 1; i <= 10; i += 1) h = pushMix(h, gain(i), 'vocals:gain', i * 50);
    expect(h.past).toHaveLength(1);
    // Another control, or a pause longer than the window, is a new step.
    h = pushMix(h, setStem(h.present, 'vocals', { pan: 0.5 }), 'vocals:pan', 600);
    h = pushMix(h, gain(11), 'vocals:gain', 600 + COALESCE_MS + 1);
    expect(h.past).toHaveLength(3);
    expect(undoMix(h).present.stems.vocals!.gain_db).toBe(10);
  });
  it('keeps a bounded history', () => {
    let h = startHistory(base);
    for (let i = 0; i < HISTORY_LIMIT + 20; i += 1) h = pushMix(h, gain(i % 12), null, i);
    expect(h.past.length).toBe(HISTORY_LIMIT);
  });
});

describe('loop', () => {
  it('wraps the playhead inside the region', () => {
    const loop = { start: 10, end: 20 };
    expect(loopPosition(12, 3, loop)).toBe(15);
    expect(loopPosition(12, 8, loop)).toBe(10);
    expect(loopPosition(12, 31, loop)).toBe(13);
    expect(loopPosition(12, 3, null)).toBe(15);
  });
  it('starts inside the loop', () => {
    expect(loopStart(14, { start: 10, end: 20 })).toBe(14);
    expect(loopStart(25, { start: 10, end: 20 })).toBe(10);
    expect(loopStart(25, null)).toBe(25);
  });
  it('orders and bounds a region, and refuses a too short one', () => {
    expect(normaliseLoop(30, 10, 25)).toEqual({ start: 10, end: 25 });
    expect(normaliseLoop(-3, 4, 60)).toEqual({ start: 0, end: 4 });
    expect(normaliseLoop(5, 5.2, 60)).toBeNull();
  });
});

describe('snapshots', () => {
  const memory = () => {
    const m = new Map<string, string>();
    return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) };
  };
  it('saves, replaces by name, lists newest first and deletes', () => {
    const s = memory();
    addSnapshot('j1', 'Loud vocals', gain(6), s, 1);
    addSnapshot('j1', 'Quiet', gain(-6), s, 2);
    expect(loadSnapshots('j1', s).map((x) => x.name)).toEqual(['Quiet', 'Loud vocals']);
    addSnapshot('j1', 'Loud vocals', gain(9), s, 3);
    const list = loadSnapshots('j1', s);
    expect(list.map((x) => x.name)).toEqual(['Loud vocals', 'Quiet']);
    expect(list[0]!.mix.stems.vocals!.gain_db).toBe(9);
    expect(loadSnapshots('j2', s)).toEqual([]);
    expect(removeSnapshot('j1', 'Quiet', s).map((x) => x.name)).toEqual(['Loud vocals']);
    expect(addSnapshot('j1', '   ', gain(1), s)).toHaveLength(1);
  });
  it('keeps at most the limit and survives bad storage', () => {
    const s = memory();
    for (let i = 0; i < SNAPSHOT_LIMIT + 5; i += 1) addSnapshot('j', `S${i}`, base, s, i);
    expect(loadSnapshots('j', s)).toHaveLength(SNAPSHOT_LIMIT);
    s.setItem('moonpie.mixer.snapshots.bad', '{not json');
    expect(loadSnapshots('bad', s)).toEqual([]);
    expect(loadSnapshots('x', null)).toEqual([]);
  });
  it('names the next snapshot', () => {
    expect(nextSnapshotName([])).toBe('Mix 1');
    expect(nextSnapshotName([{ name: 'Mix 1', mix: base, at: 0 }, { name: 'Mix 3', mix: base, at: 0 }])).toBe('Mix 2');
  });
});

describe('stem strip meter', () => {
  it('draws a level meter named after the stem', () => {
    const html = renderToStaticMarkup(<StemStrip name="vocals" label="Vocals" stem={base.stems.vocals} onChange={() => {}} meter={createLevelSource()} />);
    expect(html).toContain('aria-label="Vocals level"');
    expect(html).toContain('mx-meter');
  });
});

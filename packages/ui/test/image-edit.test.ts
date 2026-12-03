import { describe, expect, it } from 'vitest';
import {
  ASPECTS, EMPTY_EDIT, baseSize, body, clampBox, cropRatio, describe as describeEdit, dragCrop, fitAspect, isChanged, linked, outputSize, previewPlan, problem, scaled, turn,
} from '../src/media/image-edit';
import type { AspectPreset, EditState } from '../src/media/image-edit';

const SRC = { width: 1344, height: 768 };
const preset = (id: string): AspectPreset => ASPECTS.find((a) => a.id === id) as AspectPreset;
const edit = (e: Partial<EditState>): EditState => ({ ...EMPTY_EDIT, ...e });

describe('image editor geometry', () => {
  it('normalises turns', () => {
    expect(turn(0, -90)).toBe(270);
    expect(turn(270, 90)).toBe(0);
    expect(turn(450)).toBe(90);
    expect(turn(-180)).toBe(180);
  });

  it('fits a preset shape, centred, and swaps it when the picture turns sideways', () => {
    expect(fitAspect(SRC, 1)).toEqual({ x: 288, y: 0, w: 768, h: 768 });
    expect(fitAspect({ width: 768, height: 1344 }, 16 / 9)).toEqual({ x: 0, y: 456, w: 768, h: 432 });
    expect(cropRatio(preset('free'), SRC, 0)).toBeNull();
    expect(cropRatio(preset('16:9'), SRC, 0)).toBeCloseTo(16 / 9);
    expect(cropRatio(preset('16:9'), SRC, 90)).toBeCloseTo(9 / 16);
    expect(cropRatio(preset('source'), SRC, 90)).toBeCloseTo(1344 / 768);
  });

  it('keeps the crop box inside the picture', () => {
    expect(clampBox({ x: -10, y: 700, w: 100, h: 100 }, SRC)).toEqual({ x: 0, y: 668, w: 100, h: 100 });
    expect(clampBox({ x: 0, y: 0, w: 2, h: 99999 }, SRC)).toEqual({ x: 0, y: 0, w: 16, h: 768 });
  });

  it('moves and resizes the box with the pointer', () => {
    const start = { x: 100, y: 100, w: 200, h: 200 };
    expect(dragCrop(start, 'move', 50, -500, SRC, null)).toEqual({ x: 150, y: 0, w: 200, h: 200 });
    expect(dragCrop(start, 'se', 40, 10, SRC, null)).toEqual({ x: 100, y: 100, w: 240, h: 210 });
    expect(dragCrop(start, 'nw', -500, -500, SRC, null)).toEqual({ x: 0, y: 0, w: 300, h: 300 });
    expect(dragCrop(start, 'e', -500, 0, SRC, null).w).toBe(16);
    // With a shape the opposite corner stays put and the ratio holds.
    const sq = dragCrop(start, 'se', 100, 0, SRC, 1);
    expect(sq).toEqual({ x: 100, y: 100, w: 300, h: 300 });
    const nw = dragCrop(start, 'nw', -50, -10, SRC, 1);
    expect(nw.x + nw.w).toBe(300);
    expect(nw.y + nw.h).toBe(300);
    expect(nw.w).toBe(nw.h);
    // Never past the edge, still square.
    const big = dragCrop(start, 'se', 5000, 5000, SRC, 1);
    expect(big.y + big.h).toBeLessThanOrEqual(768);
    expect(big.w).toBe(big.h);
  });

  it('works out the result size in the worker order (crop, rotate, resize)', () => {
    const e = edit({ crop: { x: 0, y: 0, w: 400, h: 300 }, rotate: 90 });
    expect(baseSize(SRC, e)).toEqual({ width: 300, height: 400 });
    expect(outputSize(SRC, { ...e, width: 150, height: null })).toEqual({ width: 150, height: 200 });
    expect(outputSize(SRC, { ...e, width: null, height: 100 })).toEqual({ width: 75, height: 100 });
  });

  it('scales within the limits and links the sides', () => {
    expect(scaled(SRC, 0.5)).toEqual({ width: 672, height: 384 });
    expect(scaled(SRC, 100).width).toBe(8192);
    expect(scaled({ width: 20, height: 400 }, 0.01)).toEqual({ width: 16, height: 320 });
    expect(linked(SRC, 'width', 672)).toEqual({ width: 672, height: 384 });
    expect(linked(SRC, 'height', 384)).toEqual({ width: 672, height: 384 });
  });

  it('sends only what changes', () => {
    expect(body(SRC, EMPTY_EDIT, 'x')).toBeNull();
    expect(isChanged(SRC, edit({ crop: { x: 0, y: 0, w: 1344, h: 768 } }))).toBe(false);
    expect(body(SRC, edit({ rotate: 270, flipY: true }), '  Turned  ')).toEqual({ rotate: 270, flip_y: true, name: 'Turned' });
    expect(body(SRC, edit({ crop: { x: 10, y: 20, w: 300, h: 200 }, width: 150, height: 100 }), null)).toEqual({ crop: [10, 20, 300, 200], width: 150, height: 100 });
    expect(body(SRC, edit({ width: 1344, height: 768 }), null)).toBeNull();
    expect(describeEdit(SRC, edit({ crop: { x: 0, y: 0, w: 64, h: 64 }, rotate: 90, flipX: true, width: 32, height: 32 }))).toEqual(['Crop to 64 × 64', 'Rotate 90°', 'Flip left-right', 'Resize to 32 × 32']);
  });

  it('explains what cannot be saved', () => {
    expect(problem(SRC, EMPTY_EDIT)).toBeNull();
    expect(problem(SRC, edit({ width: 9000, height: null }))).toMatch(/16 to 8192/);
    expect(problem(SRC, edit({ crop: { x: 1300, y: 0, w: 100, h: 100 } }))).toMatch(/outside/);
    expect(problem(SRC, edit({ width: 16, height: 16, crop: { x: 0, y: 0, w: 16, h: 16 } }))).toBeNull();
  });

  it('plans the canvas preview', () => {
    const plan = previewPlan(SRC, edit({ rotate: 90, flipX: true }), 900);
    expect([plan.width, plan.height]).toEqual([514, 900]);
    expect([plan.dw, plan.dh]).toEqual([900, 514]);
    expect(plan.scaleX).toBe(-1);
    expect(plan.radians).toBeCloseTo(Math.PI / 2);
  });
});

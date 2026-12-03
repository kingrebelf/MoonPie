import { describe, expect, it } from 'vitest';
import { LocalEnvironment } from '../src/env/local.js';
import { computerTool, fitWithin, toImage, toScreen, type ComputerController, type ComputerOptions } from '../src/tools/computer.js';
import { prepareArgs } from '../src/tools/args.js';
import { makeCtx } from './helpers/ctx.js';
import { tmpDir } from './helpers/tmp.js';

/** Records every call; pretends to be a 2560x1440 screen and downsizes screenshots like a real host would. */
function fakeController(screen = { width: 2560, height: 1440 }) {
  const calls: string[] = [];
  const controller: ComputerController = {
    async screenshot({ maxWidth, maxHeight }) {
      const fit = fitWithin(screen.width, screen.height, maxWidth, maxHeight);
      calls.push(`screenshot ${fit.width}x${fit.height}`);
      return { data: 'UE5H', mimeType: 'image/png', width: fit.width, height: fit.height, screenWidth: screen.width, screenHeight: screen.height };
    },
    async screenSize() {
      return screen;
    },
    async click(x, y, button, count) {
      calls.push(`click ${x},${y} ${button} x${count}`);
    },
    async move(x, y) {
      calls.push(`move ${x},${y}`);
    },
    async drag(fx, fy, tx, ty) {
      calls.push(`drag ${fx},${fy} -> ${tx},${ty}`);
    },
    async scroll(x, y, dx, dy) {
      calls.push(`scroll ${x},${y} ${dx},${dy}`);
    },
    async type(text) {
      calls.push(`type ${text}`);
    },
    async key(combo) {
      calls.push(`key ${combo}`);
    },
    async cursorPosition() {
      return { x: 1280, y: 720 };
    },
  };
  return { controller, calls };
}

async function ctxWith(controller: ComputerController | undefined, options: ComputerOptions = { screenshotAfterAction: false }) {
  const env = new LocalEnvironment({ cwd: await tmpDir() });
  return makeCtx(env, { services: { todos: { get: () => [], set: () => {} }, computer: controller, computerOptions: options } });
}

describe('coordinate scaling', () => {
  it('fits within the maximum without upscaling and keeps the aspect ratio', () => {
    expect(fitWithin(2560, 1440, 1280, 800)).toEqual({ width: 1280, height: 720, scale: 0.5 });
    expect(fitWithin(1920, 1200, 1280, 800)).toMatchObject({ width: 1280, height: 800 });
    expect(fitWithin(3840, 1080, 1280, 800)).toMatchObject({ width: 1280, height: 360 });
    expect(fitWithin(1080, 1920, 1280, 800)).toMatchObject({ width: 450, height: 800 });
    expect(fitWithin(800, 600, 1280, 800)).toEqual({ width: 800, height: 600, scale: 1 });
    expect(fitWithin(0, 0, 1280, 800)).toEqual({ width: 0, height: 0, scale: 1 });
  });

  it('maps between screenshot and screen space, clamping to the screen', () => {
    const s = { imageWidth: 1280, imageHeight: 720, screenWidth: 2560, screenHeight: 1440 };
    expect(toScreen([640, 360], s)).toEqual([1280, 720]);
    expect(toScreen([0, 0], s)).toEqual([0, 0]);
    expect(toScreen([1280, 720], s)).toEqual([2559, 1439]);
    expect(toImage([1280, 720], s)).toEqual([640, 360]);
    expect(toImage(toScreen([333, 77], s), s)).toEqual([333, 77]);
    // HiDPI: image larger than the logical input space.
    const retina = { imageWidth: 1280, imageHeight: 800, screenWidth: 1440, screenHeight: 900 };
    expect(toScreen([640, 400], retina)).toEqual([720, 450]);
    // Non-uniform fit still maps each axis independently.
    expect(toScreen([100, 100], { imageWidth: 1000, imageHeight: 500, screenWidth: 2000, screenHeight: 2000 })).toEqual([200, 400]);
  });
});

describe('computer tool', () => {
  it('takes a screenshot at the configured maximum size and returns it as an image', async () => {
    const { controller, calls } = fakeController();
    const ctx = await ctxWith(controller, { maxScreenshotWidth: 1024, maxScreenshotHeight: 768, screenshotAfterAction: false });
    const res = await computerTool.execute({ action: 'screenshot' }, ctx);
    expect(calls).toEqual(['screenshot 1024x576']);
    expect(res.images).toEqual([{ mimeType: 'image/png', data: 'UE5H' }]);
    expect(res.content).toContain('1024x576');
    expect(res.meta?.scale).toEqual({ imageWidth: 1024, imageHeight: 576, screenWidth: 2560, screenHeight: 1440 });
  });

  it('scales model coordinates to the real screen for every pointer action', async () => {
    const { controller, calls } = fakeController();
    const ctx = await ctxWith(controller);
    await computerTool.execute({ action: 'screenshot' }, ctx);
    await computerTool.execute({ action: 'click', coordinate: [100, 50] }, ctx);
    await computerTool.execute({ action: 'double_click', coordinate: [640, 360] }, ctx);
    await computerTool.execute({ action: 'right_click', coordinate: [10, 10] }, ctx);
    await computerTool.execute({ action: 'move', coordinate: [1, 1] }, ctx);
    await computerTool.execute({ action: 'drag', coordinate: [100, 100], end_coordinate: [200, 300] }, ctx);
    await computerTool.execute({ action: 'scroll', coordinate: [640, 360], direction: 'up', amount: 5 }, ctx);
    await computerTool.execute({ action: 'scroll', coordinate: [640, 360] }, ctx);
    await computerTool.execute({ action: 'scroll', coordinate: [640, 360], direction: 'right' }, ctx);
    expect(calls.slice(1)).toEqual([
      'click 200,100 left x1',
      'click 1280,720 left x2',
      'click 20,20 right x1',
      'move 2,2',
      'drag 200,200 -> 400,600',
      'scroll 1280,720 0,-5',
      'scroll 1280,720 0,3',
      'scroll 1280,720 3,0',
    ]);
  });

  it('scales correctly before any screenshot by asking the host for the screen size', async () => {
    const { controller, calls } = fakeController({ width: 1920, height: 1080 });
    const ctx = await ctxWith(controller);
    await computerTool.execute({ action: 'click', coordinate: [640, 360] }, ctx);
    expect(calls).toEqual(['click 960,540 left x1']);
  });

  it('types, presses keys, waits and reports the cursor in screenshot coordinates', async () => {
    const { controller, calls } = fakeController();
    const ctx = await ctxWith(controller);
    expect((await computerTool.execute({ action: 'type', text: 'hello' }, ctx)).content).toBe('Typed 5 characters.');
    expect((await computerTool.execute({ action: 'key', key: 'ctrl+s' }, ctx)).content).toBe('Pressed ctrl+s.');
    const started = Date.now();
    await computerTool.execute({ action: 'wait', duration_ms: 60 }, ctx);
    expect(Date.now() - started).toBeGreaterThanOrEqual(50);
    expect((await computerTool.execute({ action: 'cursor_position' }, ctx)).content).toBe('Cursor is at (640, 360).');
    expect(calls).toEqual(['type hello', 'key ctrl+s']);
  });

  it('returns a follow-up screenshot after input actions by default', async () => {
    const { controller, calls } = fakeController();
    const ctx = await ctxWith(controller, { settleMs: 10 });
    await computerTool.execute({ action: 'screenshot' }, ctx);
    const res = await computerTool.execute({ action: 'click', coordinate: [5, 5] }, ctx);
    expect(calls).toEqual(['screenshot 1280x720', 'click 10,10 left x1', 'screenshot 1280x720']);
    expect(res.images).toHaveLength(1);
    expect(res.content).toBe('Clicked at (5, 5). Screenshot after the action is attached.');
  });

  it('rejects missing or out-of-range arguments with corrective messages', async () => {
    const { controller, calls } = fakeController();
    const ctx = await ctxWith(controller);
    await computerTool.execute({ action: 'screenshot' }, ctx);
    expect((await computerTool.execute({ action: 'click' }, ctx)).content).toMatch(/needs "coordinate"/);
    expect((await computerTool.execute({ action: 'click', coordinate: [5000, 10] }, ctx)).content).toMatch(/outside the screenshot \(1280x720\)/);
    expect((await computerTool.execute({ action: 'drag', coordinate: [1, 1] }, ctx)).content).toMatch(/needs "end_coordinate"/);
    expect((await computerTool.execute({ action: 'type' }, ctx)).content).toMatch(/needs "text"/);
    expect((await computerTool.execute({ action: 'key' }, ctx)).content).toMatch(/needs "key"/);
    expect(calls).toEqual(['screenshot 1280x720']);
    expect((await computerTool.execute({ action: 'screenshot' }, await ctxWith(undefined))).content).toMatch(/not available/);
  });

  it('accepts coordinates in the shapes models tend to produce', () => {
    expect(prepareArgs(computerTool, '{"action": "click", "coordinate": {"x": 10, "y": 20}}')).toMatchObject({ ok: true, args: { coordinate: [10, 20] } });
    expect(prepareArgs(computerTool, '{"action": "click", "coordinate": "[10, 20]"}')).toMatchObject({ ok: true, args: { coordinate: [10, 20] } });
    expect(prepareArgs(computerTool, '{"action": "click", "coordinate": "(10, 20)"}')).toMatchObject({ ok: true, args: { coordinate: [10, 20] } });
    expect(prepareArgs(computerTool, '{"action": "Click", "coordinates": ["10", "20"]}')).toMatchObject({ ok: true, args: { action: 'click', coordinate: [10, 20] } });
    expect(prepareArgs(computerTool, '{"action": "teleport"}')).toMatchObject({ ok: false });
  });

  it('classifies the pointer position as read, and screenshots and acting as computer risk', () => {
    const risk = computerTool.risk as (a: { action: string }) => string;
    expect(risk({ action: 'screenshot' })).toBe('computer');
    expect(risk({ action: 'wait' })).toBe('read');
    expect(risk({ action: 'cursor_position' })).toBe('read');
    expect(risk({ action: 'click' })).toBe('computer');
    expect(risk({ action: 'type' })).toBe('computer');
    expect(computerTool.summarize({ action: 'drag', coordinate: [1, 2], end_coordinate: [3, 4] } as never, { cwd: '/' })).toBe('Drag from (1, 2) to (3, 4)');
    expect(computerTool.summarize({ action: 'type', text: 'hi' } as never, { cwd: '/' })).toBe('Type "hi"');
  });
});

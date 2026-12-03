import { z } from 'zod';
import { sleep } from '../util/async.js';
import { clip } from '../util/truncate.js';
import { defineTool, type ToolResult } from './types.js';

export interface Screenshot {
  /** Base64 image data. */
  data: string;
  mimeType: string;
  /** Pixel size of the returned image. */
  width: number;
  height: number;
  /** Size of the screen in the coordinate space the input methods use. Defaults to the image size. */
  screenWidth?: number;
  screenHeight?: number;
}

export type MouseButton = 'left' | 'right' | 'middle';

/**
 * Implemented by the host (the harness ships no native code). All coordinates
 * passed to these methods are in screen space; the tool handles scaling
 * between the screenshot the model sees and the real screen.
 */
export interface ComputerController {
  /** Capture the screen, downscaled by the host to fit within `maxWidth` x `maxHeight` if it can. */
  screenshot(options: { maxWidth: number; maxHeight: number }): Promise<Screenshot>;
  /** Screen size in input coordinates. Used to scale before the first screenshot. */
  screenSize?(): Promise<{ width: number; height: number }>;
  click(x: number, y: number, button: MouseButton, count: 1 | 2): Promise<void>;
  move(x: number, y: number): Promise<void>;
  drag(fromX: number, fromY: number, toX: number, toY: number): Promise<void>;
  /** Scroll at a position. Positive dy scrolls down, positive dx scrolls right; units are wheel notches. */
  scroll(x: number, y: number, dx: number, dy: number): Promise<void>;
  type(text: string): Promise<void>;
  /** Press a key or chord, e.g. `Enter`, `ctrl+c`, `cmd+shift+p`. */
  key(combo: string): Promise<void>;
  cursorPosition(): Promise<{ x: number; y: number }>;
}

export interface ComputerOptions {
  /** Longest edge budget for screenshots shown to the model. Defaults 1280 x 800. */
  maxScreenshotWidth?: number;
  maxScreenshotHeight?: number;
  /** Take a screenshot after each input action and return it. Default true. */
  screenshotAfterAction?: boolean;
  /** Delay before the follow-up screenshot so the UI can settle. Default 400 ms. */
  settleMs?: number;
}

export interface ScaleInfo {
  /** Size of the image the model sees. */
  imageWidth: number;
  imageHeight: number;
  /** Size of the real screen in input coordinates. */
  screenWidth: number;
  screenHeight: number;
}

/** Size an image should be scaled to so it fits within the maximum, keeping aspect ratio (never upscales). */
export function fitWithin(width: number, height: number, maxWidth: number, maxHeight: number): { width: number; height: number; scale: number } {
  if (width <= 0 || height <= 0) return { width: 0, height: 0, scale: 1 };
  const scale = Math.min(1, maxWidth / width, maxHeight / height);
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)), scale };
}

/** Map a point in screenshot (model) space to screen space. */
export function toScreen(point: [number, number], s: ScaleInfo): [number, number] {
  const x = Math.round((point[0] * s.screenWidth) / s.imageWidth);
  const y = Math.round((point[1] * s.screenHeight) / s.imageHeight);
  return [Math.min(Math.max(0, x), Math.max(0, s.screenWidth - 1)), Math.min(Math.max(0, y), Math.max(0, s.screenHeight - 1))];
}

/** Map a point in screen space to screenshot (model) space. */
export function toImage(point: [number, number], s: ScaleInfo): [number, number] {
  return [Math.round((point[0] * s.imageWidth) / s.screenWidth), Math.round((point[1] * s.imageHeight) / s.screenHeight)];
}

const ACTIONS = ['screenshot', 'click', 'double_click', 'right_click', 'move', 'drag', 'scroll', 'type', 'key', 'wait', 'cursor_position'] as const;
/**
 * Actions that change nothing and show nothing of the screen. A screenshot is not one of them: it sends the whole
 * screen (other apps, messages, passwords on show) to the model, so it is a computer action and asks like a click
 * unless a rule such as `computer(screenshot)` allows it.
 */
const READ_ACTIONS = new Set(['cursor_position', 'wait']);

const point = z.preprocess((v) => {
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    const o = v as Record<string, unknown>;
    if (typeof o.x === 'number' && typeof o.y === 'number') return [o.x, o.y];
  }
  if (typeof v === 'string') {
    const m = /^\s*[[(]?\s*(-?\d+(?:\.\d+)?)\s*[, ]\s*(-?\d+(?:\.\d+)?)\s*[\])]?\s*$/.exec(v);
    if (m) return [Number(m[1]), Number(m[2])];
  }
  return v;
}, z.tuple([z.number(), z.number()]));

export const computerTool = defineTool({
  name: 'computer',
  description:
    'Control the desktop: take a screenshot, move/click the mouse, type, press keys, scroll. Coordinates are [x, y] pixels in the most recent screenshot. Take a screenshot first, and again after actions to check the result.',
  schema: z.object({
    action: z.enum(ACTIONS),
    coordinate: point.optional().describe('[x, y] in screenshot pixels (click, double_click, right_click, move, scroll, drag start)'),
    end_coordinate: point.optional().describe('[x, y] drag destination'),
    text: z.string().optional().describe('Text to type (action "type")'),
    key: z.string().optional().describe('Key or chord for action "key", e.g. "Enter", "ctrl+s"'),
    direction: z.enum(['up', 'down', 'left', 'right']).optional().describe('Scroll direction'),
    amount: z.number().int().min(1).max(50).optional().describe('Scroll notches (default 3)'),
    duration_ms: z.number().int().min(0).max(30_000).optional().describe('How long to wait (action "wait", default 1000)'),
  }),
  aliases: { coordinates: 'coordinate', position: 'coordinate', start_coordinate: 'coordinate', to: 'end_coordinate', end: 'end_coordinate', keys: 'key', duration: 'duration_ms', scroll_direction: 'direction', scroll_amount: 'amount' },
  risk: (a) => (READ_ACTIONS.has(a.action) ? 'read' : 'computer'),
  concurrencySafe: false,
  summarize: (a) => {
    const at = a.coordinate ? ` at (${a.coordinate[0]}, ${a.coordinate[1]})` : '';
    switch (a.action) {
      case 'type': return `Type "${clip(a.text ?? '', 80)}"`;
      case 'key': return `Press ${a.key ?? '?'}`;
      case 'drag': return `Drag from (${a.coordinate?.join(', ')}) to (${a.end_coordinate?.join(', ')})`;
      case 'scroll': return `Scroll ${a.direction ?? 'down'} ${a.amount ?? 3}${at}`;
      case 'wait': return `Wait ${a.duration_ms ?? 1000} ms`;
      case 'screenshot': return 'Take a screenshot';
      case 'cursor_position': return 'Get the cursor position';
      default: return `${a.action.replace('_', ' ')}${at}`;
    }
  },
  permission: (a) => ({ key: a.action }),
  async execute(args, ctx): Promise<ToolResult> {
    const controller = ctx.services.computer;
    if (!controller) return { isError: true, content: 'Computer control is not available in this session.' };
    const opts = ctx.services.computerOptions ?? {};
    const maxW = opts.maxScreenshotWidth ?? 1280;
    const maxH = opts.maxScreenshotHeight ?? 800;

    const shoot = async (): Promise<{ result: ToolResult; scale: ScaleInfo }> => {
      const shot = await controller.screenshot({ maxWidth: maxW, maxHeight: maxH });
      const scale: ScaleInfo = { imageWidth: shot.width, imageHeight: shot.height, screenWidth: shot.screenWidth ?? shot.width, screenHeight: shot.screenHeight ?? shot.height };
      ctx.state.set('computer.scale', scale);
      return { scale, result: { content: `Screenshot ${shot.width}x${shot.height}. Coordinates you give must be pixels in this image.`, images: [{ mimeType: shot.mimeType, data: shot.data }], meta: { scale } } };
    };
    const currentScale = async (): Promise<ScaleInfo> => {
      const known = ctx.state.get('computer.scale') as ScaleInfo | undefined;
      if (known) return known;
      if (controller.screenSize) {
        const size = await controller.screenSize();
        const fit = fitWithin(size.width, size.height, maxW, maxH);
        const scale: ScaleInfo = { imageWidth: fit.width, imageHeight: fit.height, screenWidth: size.width, screenHeight: size.height };
        ctx.state.set('computer.scale', scale);
        return scale;
      }
      return (await shoot()).scale;
    };
    const need = (name: 'coordinate' | 'end_coordinate'): [number, number] | ToolResult => {
      const v = args[name];
      if (!v) return { isError: true, content: `Action "${args.action}" needs "${name}": [x, y] in screenshot pixels.` };
      return v as [number, number];
    };
    const after = async (what: string): Promise<ToolResult> => {
      if (opts.screenshotAfterAction === false) return { content: `${what}.` };
      try {
        await sleep(opts.settleMs ?? 400, ctx.signal);
      } catch {
        return { content: `${what}.` };
      }
      const { result } = await shoot();
      return { ...result, content: `${what}. Screenshot after the action is attached.` };
    };

    switch (args.action) {
      case 'screenshot':
        return (await shoot()).result;
      case 'cursor_position': {
        const scale = await currentScale();
        const pos = await controller.cursorPosition();
        const [x, y] = toImage([pos.x, pos.y], scale);
        return { content: `Cursor is at (${x}, ${y}).`, meta: { x, y } };
      }
      case 'wait': {
        await sleep(args.duration_ms ?? 1000, ctx.signal);
        return after(`Waited ${args.duration_ms ?? 1000} ms`);
      }
      case 'type':
        if (args.text === undefined || args.text === '') return { isError: true, content: 'Action "type" needs "text".' };
        await controller.type(args.text);
        return after(`Typed ${args.text.length} characters`);
      case 'key':
        if (!args.key) return { isError: true, content: 'Action "key" needs "key", e.g. "Enter" or "ctrl+c".' };
        await controller.key(args.key);
        return after(`Pressed ${args.key}`);
    }

    const scale = await currentScale();
    const c = need('coordinate');
    if (!Array.isArray(c)) return c;
    if (c[0] < 0 || c[1] < 0 || c[0] > scale.imageWidth || c[1] > scale.imageHeight) {
      return { isError: true, content: `Coordinate (${c[0]}, ${c[1]}) is outside the screenshot (${scale.imageWidth}x${scale.imageHeight}). Take a new screenshot and use pixel positions from it.` };
    }
    const [x, y] = toScreen(c, scale);
    switch (args.action) {
      case 'click':
        await controller.click(x, y, 'left', 1);
        return after(`Clicked at (${c[0]}, ${c[1]})`);
      case 'double_click':
        await controller.click(x, y, 'left', 2);
        return after(`Double-clicked at (${c[0]}, ${c[1]})`);
      case 'right_click':
        await controller.click(x, y, 'right', 1);
        return after(`Right-clicked at (${c[0]}, ${c[1]})`);
      case 'move':
        await controller.move(x, y);
        return after(`Moved the cursor to (${c[0]}, ${c[1]})`);
      case 'drag': {
        const e = need('end_coordinate');
        if (!Array.isArray(e)) return e;
        const [ex, ey] = toScreen(e, scale);
        await controller.drag(x, y, ex, ey);
        return after(`Dragged from (${c[0]}, ${c[1]}) to (${e[0]}, ${e[1]})`);
      }
      case 'scroll': {
        const n = args.amount ?? 3;
        const dir = args.direction ?? 'down';
        await controller.scroll(x, y, dir === 'left' ? -n : dir === 'right' ? n : 0, dir === 'up' ? -n : dir === 'down' ? n : 0);
        return after(`Scrolled ${dir} ${n} at (${c[0]}, ${c[1]})`);
      }
    }
    return { isError: true, content: `Unknown action ${String(args.action)}` };
  },
});

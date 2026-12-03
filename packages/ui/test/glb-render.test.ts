/** UI-23: the 3D viewer renders on demand and has keyboard control. */
import { describe, expect, it } from 'vitest';
import { glbKeyAction, wantsNextFrame } from '../src/media/GlbViewer';

describe('GlbViewer render loop', () => {
  const idle = { autoRotate: false, moved: false, interacting: false, visible: true, hidden: false };

  it('stops asking for frames once an idle model has settled', () => {
    expect(wantsNextFrame(idle)).toBe(false);
  });

  it('keeps going while it turns, damps or is dragged, and never off screen', () => {
    expect(wantsNextFrame({ ...idle, autoRotate: true })).toBe(true);
    expect(wantsNextFrame({ ...idle, moved: true })).toBe(true);
    expect(wantsNextFrame({ ...idle, interacting: true })).toBe(true);
    expect(wantsNextFrame({ ...idle, autoRotate: true, visible: false })).toBe(false);
    expect(wantsNextFrame({ ...idle, autoRotate: true, hidden: true })).toBe(false);
  });

  it('maps the keys: arrows rotate, + and - zoom, 0 fits again', () => {
    expect(glbKeyAction('ArrowLeft')).toMatchObject({ rotate: [expect.any(Number), 0] });
    expect(glbKeyAction('ArrowUp')).toMatchObject({ rotate: [0, expect.any(Number)] });
    const zoomIn = glbKeyAction('+') as { zoom: number };
    const zoomOut = glbKeyAction('-') as { zoom: number };
    expect(zoomIn.zoom).toBeLessThan(1);
    expect(zoomOut.zoom).toBeGreaterThan(1);
    expect(glbKeyAction('0')).toEqual({ reset: true });
    expect(glbKeyAction('a')).toBeNull();
  });
});

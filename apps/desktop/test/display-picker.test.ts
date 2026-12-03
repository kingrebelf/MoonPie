/** The display picker on Computer control: screens drawn to scale with live pictures, the chosen one marked. */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../src/renderer/lib/ipc', () => ({ call: vi.fn(), platform: 'linux' }));
const { DisplayMap } = await import('../src/renderer/screens/DesktopExtras');

const D = (id: string, x: number, primary = false) => ({ id, label: `Screen ${id}: 2560 × 1440${primary ? ' (main)' : ''}`, width: 2560, height: 1440, scaleFactor: 1, x, y: 0, primary });
const displays = [D('a', -2560), D('b', 0, true), D('c', 2560)];

describe('DisplayMap', () => {
  it('draws every display with its number, name and the main tag', () => {
    const html = renderToStaticMarkup(createElement(DisplayMap, { displays, chosen: 'b', following: true, previews: {}, onPick: () => undefined }));
    for (const n of [1, 2, 3]) expect(html).toContain(`computer-display-${n}`);
    expect(html).toContain('Screen a');
    expect(html.match(/>Main</g)).toHaveLength(1);
    expect(html.match(/aria-checked="true"/g)).toHaveLength(1);
    expect(html).not.toContain('<img');
  });

  it('shows a picture where one was taken and keeps the layout left to right', () => {
    const html = renderToStaticMarkup(createElement(DisplayMap, { displays, chosen: 'c', following: false, previews: { c: 'data:image/jpeg;base64,AAAA' }, onPick: () => undefined }));
    expect(html.match(/<img/g)).toHaveLength(1);
    const lefts = [...html.matchAll(/left:(\d+)px/g)].map((m) => Number(m[1]));
    expect(lefts).toEqual([...lefts].sort((x, y) => x - y));
    expect(html).toMatch(/aria-checked="true"[^>]*dx__screen--on/);
  });
});

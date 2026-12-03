// Shared by the shoot.mjs of the app explainers: takes a screenshot of one element of the mock app and notes where
// things are inside it (in CSS pixels), so the scene can ring and point at them without measuring by hand.
// The notes go to shots/coords.js as `window.COORDS = { <shot>: { _w, _h, <mark>: [x, y, w, h] } }`.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function shooter(page, out) {
  mkdirSync(out, { recursive: true });
  const coords = {};
  const find = (target) => (typeof target === 'string' ? page.locator(target).first() : target);
  const round = (n) => Math.round(n * 10) / 10;
  async function note(name, box, marks) {
    coords[name] = { _w: round(box.width), _h: round(box.height) };
    for (const [key, target] of Object.entries(marks)) {
      const b = await find(target).boundingBox({ timeout: 2000 }).catch(() => null);
      if (b) coords[name][key] = [b.x - box.x, b.y - box.y, b.width, b.height].map(round);
      else console.warn(`  ${name}: nothing found for the mark "${key}"`);
    }
  }
  return {
    /** A screenshot of one element; `marks` are things inside it to find later: { key: selector or locator }. */
    async shot(name, target, marks = {}) {
      const el = find(target);
      await el.scrollIntoViewIfNeeded();
      const file = { path: join(out, `${name}.jpg`), type: 'jpeg', quality: 86 };
      // A big element takes a while on a busy machine. One that never stops moving (a live chart) cannot be
      // photographed as an element at all: after the wait, take its rectangle of the page instead.
      try {
        await el.screenshot({ ...file, timeout: 60000 });
      } catch {
        await page.waitForTimeout(800);
        await el.scrollIntoViewIfNeeded();
        await page.screenshot({ ...file, clip: await el.boundingBox() });
      }
      await note(name, await el.boundingBox(), marks);
    },
    /** A screenshot of a rectangle of the page as it is now (viewport pixels). */
    async region(name, box, marks = {}) {
      await page.screenshot({ path: join(out, `${name}.jpg`), type: 'jpeg', quality: 86, clip: box });
      await note(name, box, marks);
    },
    save() {
      writeFileSync(join(out, 'coords.js'), `// Written by shoot.mjs: where things are in each screenshot (CSS pixels).\nwindow.COORDS = ${JSON.stringify(coords, null, 1)};\n`);
    },
  };
}

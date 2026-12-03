/**
 * UI-30: the desktop uses the shared modules of @moonpie/ui (studio, schedules) instead of copies, and never reaches
 * into the web app's source by a relative path.
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = join(__dirname, '../src');

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : /\.(ts|tsx|css)$/.test(name) ? [path] : [];
  });
}

describe('shared modules', () => {
  it('no desktop file imports the web app by relative path', () => {
    const offenders = files(SRC).filter((f) => /(from\s+|import\s+|import\()['"](\.\.\/)+web\/src\//.test(readFileSync(f, 'utf8')));
    expect(offenders.map((f) => relative(SRC, f))).toEqual([]);
  });

  it('the forked copies are gone', () => {
    for (const copy of ['studio/recorder.ts', 'studio/voice-model.ts', 'studio/music-mixer-model.ts', 'studio/music-mixer.css', 'studio/multiview.css', 'schedules/lib.ts', 'schedules/WhenEditor.tsx']) {
      expect(existsSync(join(SRC, 'renderer/screens', copy)), copy).toBe(false);
    }
  });
});

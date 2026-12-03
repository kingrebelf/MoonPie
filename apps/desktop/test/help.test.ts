/**
 * The desktop shows the same settings help as the web UI (the registry of @moonpie/shared). Every help key the
 * screens name must exist, and every permission mode of the desktop has its own entry.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { helpFor } from '@moonpie/shared';
import { PERMISSION_MODES } from '../src/shared/types';

const src = (file: string): string => readFileSync(resolve(import.meta.dirname, '../src/renderer', file), 'utf8');

describe('desktop settings help', () => {
  it('has an entry for every help key the screens use', () => {
    const files = ['screens/Settings.tsx', 'screens/Permissions.tsx'];
    const keys = files.flatMap((f) => [...src(f).matchAll(/helpKey="([^"]+)"/g)].map((m) => m[1] as string));
    expect(keys.length).toBeGreaterThanOrEqual(4);
    expect(keys.filter((k) => !helpFor(k))).toEqual([]);
  });

  it('explains every permission mode, with Don\'t ask marked dangerous', () => {
    for (const m of PERMISSION_MODES) expect(helpFor(`ui.desktop.modes.${m.id}`)?.summary, m.id).toBeTruthy();
    expect(helpFor('ui.desktop.modes.bypass')?.risk).toBe('danger');
    expect(helpFor('ui.desktop.weak_secrets')?.riskyWhen).toEqual({ equals: [true] });
  });
});

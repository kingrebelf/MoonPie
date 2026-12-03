import { describe, expect, it } from 'vitest';
import { isMac, keyLabel } from '@moonpie/ui';
import { homeFor, homeLabel } from '../../src/app/nav';

// UI-38: the search box shows ⌘ K on a Mac, Ctrl K elsewhere; "Go to …" follows the role's start page.
describe('shell labels', () => {
  it('names the modifier key per platform', () => {
    expect(isMac({ platform: 'MacIntel', userAgent: '' })).toBe(true);
    expect(isMac({ platform: 'Win32', userAgent: 'Mozilla/5.0 (Windows NT 10.0)' })).toBe(false);
    expect(isMac({ platform: '', userAgent: 'Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X)' })).toBe(true);
    expect([keyLabel('Mod', true), keyLabel('Mod', false), keyLabel('Shift', true), keyLabel('K', true)]).toEqual(['⌘', 'Ctrl', '⇧', 'K']);
  });

  it('labels the no-access button after the page it opens', () => {
    expect(homeFor('viewer')).toBe('/monitor');
    expect(homeLabel('viewer')).toBe('Go to the monitor');
  });
});

import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { formatFindings, scanTree } from '../../../../packages/ui/test/colour-lint';

/**
 * The web app defines no colours of its own: everything comes from the `--mp-*` tokens of @moonpie/ui, so every
 * palette (dark and light) reaches every view. `packages/ui/test/colour-lint.ts` says what counts as a literal
 * (a `var()` fallback, a mask, neutral black / white with alpha and a line marked `colour-ok: <why>` do not).
 * These are the only places allowed to hold literals:
 */
export const WEB_COLOUR_ALLOW: Record<string, string> = {
  'api/mock/': 'the in-app mock server draws its stand-in media (pictures, posters) with fixed colours',
  'pages/oven/scenes.tsx': 'the Oven Window\'s drawn scenes behind the glass are pictures (a skyline, a record, a cube) with colours of their own',
};

describe('no hard-coded colours in the web app', () => {
  it('views use tokens', () => {
    const findings = scanTree(resolve(import.meta.dirname, '../../src'), ['.ts', '.tsx', '.css'], WEB_COLOUR_ALLOW);
    expect(findings.length, `hard-coded colours (use a --mp-* token):\n${formatFindings(findings)}`).toBe(0);
  });
});
